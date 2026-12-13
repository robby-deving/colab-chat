import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export type Attachment = { name: string; text: string; jpeg?: string };
export type Message = {
  id: string; parent: string | null; role: "user" | "assistant"; text: string;
  thinking: string; attachments: Attachment[]; created: number; state: string;
};
export type Conversation = {
  id: string; title: string; pinned: number; model: string; leaf: string | null; updated: number;
};

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL DEFAULT '', leaf TEXT, updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        parent TEXT REFERENCES messages(id), role TEXT NOT NULL, text TEXT NOT NULL,
        thinking TEXT NOT NULL DEFAULT '', attachments TEXT NOT NULL DEFAULT '[]',
        created INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat);
      CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(chat UNINDEXED, message UNINDEXED, body);
      CREATE TRIGGER IF NOT EXISTS search_chat_insert AFTER INSERT ON chats BEGIN
        INSERT INTO search VALUES(new.id, '', new.title);
      END;
      CREATE TRIGGER IF NOT EXISTS search_chat_update AFTER UPDATE OF title ON chats BEGIN
        UPDATE search SET body = new.title WHERE chat = new.id AND message = '';
      END;
      CREATE TRIGGER IF NOT EXISTS search_chat_delete AFTER DELETE ON chats BEGIN
        DELETE FROM search WHERE chat = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS search_message_insert AFTER INSERT ON messages BEGIN
        INSERT INTO search VALUES(new.chat, new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS search_message_update AFTER UPDATE OF text ON messages BEGIN
        UPDATE search SET body = new.text WHERE chat = new.chat AND message = new.id;
      END;
      CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      UPDATE messages SET state = 'interrupted' WHERE state = 'running';
    `);
  }

  close() { this.db.close(); }

  list(query = "") {
    const terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 20) ?? [];
    if (!terms.length) return this.db.prepare("SELECT * FROM chats ORDER BY pinned DESC, updated DESC").all() as Conversation[];
    const match = terms.map(term => `"${term}"*`).join(" AND ");
    return this.db.prepare(`SELECT * FROM chats WHERE id IN (SELECT chat FROM search WHERE search MATCH ?)
                           ORDER BY pinned DESC, updated DESC`).all(match) as Conversation[];
  }

  get(id: string) {
    return this.db.prepare("SELECT * FROM chats WHERE id = ?").get(id) as Conversation | undefined;
  }

  messages(id: string): Message[] {
    const rows = this.db.prepare("SELECT id,parent,role,text,thinking,attachments,created,state FROM messages WHERE chat = ? ORDER BY created,rowid").all(id);
    return rows.map(row => ({ ...row, attachments: JSON.parse(String(row.attachments)) }) as Message);
  }

  create(model = "") {
    const id = randomUUID();
    this.db.prepare("INSERT INTO chats(id,title,model,updated) VALUES(?, 'New chat', ?, ?)").run(id, model, Date.now());
    return this.get(id)!;
  }

  update(id: string, patch: { title?: string; pinned?: boolean; model?: string; leaf?: string }) {
    if (patch.leaf && !this.db.prepare("SELECT 1 FROM messages WHERE chat=? AND id=?").get(id, patch.leaf)) {
      throw new Error("The selected branch does not belong to this conversation.");
    }
    this.db.prepare(`UPDATE chats SET title=coalesce(?,title), pinned=coalesce(?,pinned),
      model=coalesce(?,model), leaf=coalesce(?,leaf), updated=? WHERE id=?`)
      .run(patch.title ?? null, patch.pinned === undefined ? null : Number(patch.pinned),
        patch.model ?? null, patch.leaf ?? null, Date.now(), id);
    return this.get(id);
  }

  delete(id: string) { this.db.prepare("DELETE FROM chats WHERE id = ?").run(id); }

  begin(id: string, model: string, parent: string | null, user: Message | null, assistant: Message) {
    this.db.exec("BEGIN");
    try {
      const chat = this.get(id);
      if (!chat) throw new Error("Conversation does not exist.");
      if (parent && !this.db.prepare("SELECT 1 FROM messages WHERE chat=? AND id=?").get(id, parent)) {
        throw new Error("The parent does not belong to this conversation.");
      }
      const insert = this.db.prepare(`INSERT INTO messages (id,chat,parent,role,text,thinking,attachments,created,state)
                                     VALUES(?,?,?,?,?,?,?,?,?)`);
      for (const item of user ? [user, assistant] : [assistant]) {
        insert.run(item.id, id, item.parent, item.role, item.text, item.thinking,
          JSON.stringify(item.attachments), item.created, item.state);
      }
      const title = chat.title === "New chat" && user?.text.trim() ? user.text.trim().slice(0, 70) : chat.title;
      this.db.prepare("UPDATE chats SET title=?,model=?,leaf=?,updated=? WHERE id=?")
        .run(title, model, assistant.id, Date.now(), id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  save(message: Message) {
    this.db.prepare("UPDATE messages SET text=?,thinking=?,state=?,attachments=? WHERE id=?")
      .run(message.text, message.thinking, message.state, JSON.stringify(message.attachments), message.id);
  }

  preference<T>(key: string, fallback: T): T {
    const row = this.db.prepare("SELECT value FROM preferences WHERE key=?").get(key);
    return row ? JSON.parse(String(row.value)) as T : fallback;
  }

  setPreference(key: string, data: unknown) {
    this.db.prepare("INSERT INTO preferences VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(key, JSON.stringify(data));
  }
}

export function branch(messages: Message[], leaf: string | null): Message[] {
  const byId = new Map(messages.map(message => [message.id, message]));
  const path: Message[] = [];
  for (let node = leaf && byId.get(leaf); node; node = node.parent && byId.get(node.parent)) path.push(node);
  return path.reverse();
}

export function context(path: Message[], system: string | undefined, maxTokens = 8192) {
  const messages: { role: string; content: string }[] = [];
  // Approximate a conservative text budget. Ollama tokenizes and enforces num_ctx.
  let remaining = Math.min(180_000, Math.max(1024, maxTokens * 3)) - (system?.length ?? 0);
  for (const item of path.toReversed()) {
    if (item.role === "assistant" && !item.text) continue;
    const content = [item.text, ...item.attachments.map(file => `\n--- Attachment: ${file.name} ---\n${file.text}`)].join("\n");
    if (content.length > remaining) {
      if (!messages.length) throw new Error("The message and its attachments exceed the selected context length.");
      break;
    }
    remaining -= content.length;
    messages.unshift({ role: item.role, content });
  }
  if (system?.trim()) messages.unshift({ role: "system", content: system });
  return messages;
}

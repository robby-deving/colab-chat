import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, branch, context, type Message } from "../apps/server/src/store.ts";
import { pythonCall, readCellId, readReply } from "../apps/server/src/protocol.ts";
import { Cursor, follow, type Poll, type Remote } from "../apps/server/src/jobs.ts";

test("SQLite preserves history, search, branch selection, presets and interrupted partial output", () => {
  const folder = mkdtempSync(join(tmpdir(), "colab-chat-test-"));
  const file = join(folder, "history.sqlite");
  const make = (id: string, parent: string | null, role: Message["role"], text: string): Message =>
    ({ id, parent, role, text, attachments: [], thinking: "", created: Date.now(), state: role === "user" ? "done" : "running" });
  let store = new Store(file);
  try {
    const chat = store.create("model:tag");
    const user = make("a", null, "user", "How do GPUs work?");
    const first = make("b", "a", "assistant", "parallel processing");
    const second = make("c", "a", "assistant", "many cores");
    store.begin(chat.id, "model:tag", null, user, first);
    store.begin(chat.id, "model:tag", "a", null, second);
    store.update(chat.id, { pinned: true, leaf: "b" });
    store.setPreference("settings", { temperature: 0.25 });
    assert.throws(() => store.update(chat.id, { leaf: "other" }), /does not belong/);
    store.close();
    store = new Store(file);
    assert.equal(store.list('parallel OR "').length, 0);
    assert.equal(store.list("parall")[0].id, chat.id);
    assert.equal(store.list("gpu")[0].pinned, 1);
    assert.equal(store.list("cores")[0].id, chat.id);
    assert.equal(store.preference("settings", {}).temperature, 0.25);
    const selected = branch(store.messages(chat.id), store.get(chat.id)!.leaf);
    assert.deepEqual(selected.map(item => item.id), ["a", "b"]);
    assert.equal(selected[1].state, "interrupted");
    store.delete(chat.id);
    assert.equal(store.list("gpu").length, 0);
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("chat context only contains its selected branch and preserves the system prompt", () => {
  const user: Message = {
    id: "1", parent: null, role: "user", text: "Read this", state: "done", thinking: "", created: 1,
    attachments: [{ name: "report.txt", text: "secret content" }],
  };
  assert.deepEqual(context([user], "Be concise.").map(item => item.role), ["system", "user"]);
  assert.match(context([user], undefined)[0].content, /secret content/);
  assert.throws(() => context([{ ...user, text: "x".repeat(10_000) }], "", 512), /context length/);
});

test("notebook cells contain base64 request data and parse nonce-tagged nested output", () => {
  const payload = { text: "'\nimport os\n🧪" };
  const { source, marker } = pythonCall("generate", payload);
  const encoded = source.match(/b64decode\('([A-Za-z0-9+/=]+)'\)/)?.[1];
  assert.ok(encoded);
  assert.equal(source.includes(payload.text), false);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64").toString()), { action: "generate", data: payload });
  const output = { content: [{ type: "text", text: JSON.stringify({ output: ["noise\n", marker + '{"value":{"ok":true}}\n'] }) }] };
  assert.deepEqual(readReply(output, marker), { ok: true });
  assert.equal(readCellId({ content: [{ text: '{"cellId":"cell_21"}' }] }), "cell_21");
  assert.throws(() => readReply(marker + '{"error":"Runtime reset"}', marker), /Runtime reset/);
});

test("polling resumes at the acknowledged sequence and requests cancellation", async () => {
  const controller = new AbortController();
  const actions: Array<[string, unknown]> = [];
  const poll: Poll = { state: "running", more: true, chunks: [{ sequence: 0, content: "a", thinking: "" }], error: null, stats: null, progress: null };
  const remote = { invoke: async (action: string, value: unknown) => {
    actions.push([action, value]);
    if (action === "cancel") return { requested: true };
    return actions.length === 1 ? poll : { ...poll, chunks: [...poll.chunks, { sequence: 1, content: "b", thinking: "" }], more: false, state: "cancelled" };
  } } as Remote;
  const collected: string[] = [];
  const result = await follow(remote, "remote-job", update => {
    collected.push(...update.chunks.map(chunk => chunk.content));
    controller.abort();
  }, controller.signal);
  assert.deepEqual(actions, [["poll", { id: "remote-job", after: 0 }], ["cancel", { id: "remote-job" }], ["poll", { id: "remote-job", after: 1 }]]);
  assert.equal(result.state, "cancelled");
  assert.deepEqual(collected, ["a", "b"]);
  assert.throws(() => new Cursor().receive([{ sequence: 2, content: "gap", thinking: "" }]), /gap/);
});

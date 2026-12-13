import { randomUUID } from "node:crypto";

export function pythonCall(action: string, data: unknown) {
  const marker = "CHAT_" + randomUUID().replaceAll("-", "") + ":";
  const encoded = Buffer.from(JSON.stringify({ action, data })).toString("base64");
  const source = [
    "import base64 as _chat_b64, json as _chat_json",
    `_chat_req = _chat_json.loads(_chat_b64.b64decode('${encoded}'))`,
    "try:",
    "    _chat_result = {'value': colab_chat(_chat_req['action'], _chat_req['data'])}",
    "except Exception as _chat_exc:",
    "    _chat_result = {'error': str(_chat_exc)[:1000]}",
    `print('${marker}' + _chat_json.dumps(_chat_result, ensure_ascii=True))`,
  ].join("\n");
  return { source, marker };
}

export function* strings(input: unknown): Generator<string> {
  if (typeof input === "string") {
    yield input;
    if (/^[{[]/.test(input.trim())) {
      try { yield* strings(JSON.parse(input)); } catch { /* Plain output. */ }
    }
  } else if (input && typeof input === "object") {
    for (const item of Object.values(input)) yield* strings(item);
    if (Array.isArray(input) && input.every(value => typeof value === "string")) yield input.join("");
  }
}

export function readReply<T>(output: unknown, marker: string): T | undefined {
  for (const value of strings(output)) {
    for (const line of value.split(/\r?\n/)) {
      const start = line.indexOf(marker);
      if (start < 0) continue;
      let reply: { value?: T; error?: string };
      try { reply = JSON.parse(line.slice(start + marker.length)); } catch { continue; }
      if (reply.error) throw new Error(reply.error);
      return reply.value;
    }
  }
}

export function readCellId(input: unknown, depth = 0): string | undefined {
  if (depth > 10 || !input) return;
  if (typeof input === "string") {
    try { return readCellId(JSON.parse(input), depth + 1); } catch {
      const value = input.trim();
      if (/^[\w-]{8,80}$/.test(value) && /[0-9_-]/.test(value)) return value;
      return value.match(/(?:cell\s*(?:id|identifier))\s*[:=]\s*["'`]?([\w-]+)/i)?.[1];
    }
  }
  if (typeof input !== "object") return;
  const fields = input as Record<string, unknown>;
  for (const key of ["cellId", "cell_id", "id"]) {
    const value = fields[key];
    if (typeof value === "string" && /^[\w-]+$/.test(value)) return value;
  }
  for (const value of Object.values(fields)) {
    const id = readCellId(value, depth + 1);
    if (id) return id;
  }
}

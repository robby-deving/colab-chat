export const imageModel = "stabilityai/sd-turbo";
export type Attachment = { name: string; text: string; jpeg?: string };
export type Chat = { id: string; title: string; pinned: number; model: string; leaf: string | null; updated: number };
export type Message = { id: string; parent: string | null; role: "user" | "assistant"; text: string;
  thinking: string; attachments: Attachment[]; state: string; created: number };
export type Status = { phase: string; detail: string; ready: boolean; preparing: boolean; error: string; setupDetail?: string };
export type Config = { options: Record<string, number>; system?: string; think?: boolean | "low" | "medium" | "high" };
export type Preferences = { model: string; rate: number; delivery: "streaming" | "complete";
  current: Config; presets: { name: string; value: Config }[] };
export type Model = { name: string; size: number; details: { parameter_size: string; quantization_level: string } };
export type ModelInfo = { capabilities: string[]; context: number | null };
export type Stats = { model: string; tokens: number; firstTokenMs: number | null; durationMs: number; tokensPerSecond: number | null };
export type Metrics = { runtime: { gpu: string; vramUsed: number; vramTotal: number; utilization: number; temperature: number;
  ramAvailable: number; diskUsed: number; diskTotal: number; uptime: number; loaded: { name: string; size_vram: number }[] }; generation: Stats | null };

export const initial: Preferences = { model: "", rate: 0, delivery: "streaming", current: { options: {} }, presets: [] };
export const size = (bytes: number | null) => bytes == null ? "—" : bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(0)} MB`;
export const shortModel = (model: string) => model.split("/").at(-1) || "";
export async function api<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const reply = await fetch("/api" + path, {
    method, headers: { "Content-Type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(data ?? {}),
  });
  const result = await reply.json();
  if (!reply.ok) throw new Error(result.error || reply.statusText);
  return result;
}

export async function sse(path: string, data: unknown, handle: (event: string, payload: any) => void) {
  const response = await fetch("/api" + path, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  if (!response.ok) throw new Error((await response.json()).error || response.statusText);
  if (!response.body) throw new Error("The local API returned an empty response.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let terminal = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = block.match(/^event: (.+)$/m)?.[1];
        const json = block.match(/^data: (.+)$/m)?.[1];
        if (event && json) {
          const payload = JSON.parse(json);
          if (event === "done" || event === "failure") terminal = true;
          handle(event, payload);
        }
      }
    }
    if (!terminal) throw new Error("The connection to the local backend was interrupted.");
  } finally { await reader.cancel().catch(() => {}); }
}

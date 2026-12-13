import { setTimeout as delay } from "node:timers/promises";
import type { Colab } from "./mcp.ts";

export type Chunk = { sequence: number; content: string; thinking: string };
export type ToolCall = { function: { name: string; arguments: Record<string, unknown>; index?: number } };
export type Completion = { content: string; thinking: string; stats: Stats; tool_calls?: ToolCall[] };
export type Stats = { promptTokens?: number; tokens: number; tokensPerSecond: number | null; firstTokenMs: number | null; durationMs: number; model: string };
export type Poll = {
  tool_calls?: ToolCall[]; chunks: Chunk[]; state: "running" | "done" | "error" | "cancelled"; error: string | null;
  more: boolean; stats: Stats | null; progress: { status: string; completed: number; total: number } | null;
};

export class Cursor {
  offset = 0;

  receive(chunks: Chunk[]) {
    const accepted: Chunk[] = [];
    for (const chunk of chunks) {
      if (chunk.sequence < this.offset) continue;
      if (chunk.sequence !== this.offset) throw new Error("Colab returned a gap in the generation stream.");
      this.offset += 1;
      accepted.push(chunk);
    }
    return accepted;
  }
}

export type Remote = Pick<Colab, "invoke">;

export async function follow(remote: Remote, id: string, publish: (poll: Poll) => void, signal?: AbortSignal) {
  const cursor = new Cursor();
  let failed = 0;
  let cancelled = false;
  for (;;) {
    if (signal?.aborted && !cancelled) {
      await remote.invoke("cancel", { id });
      cancelled = true;
    }
    let poll: Poll;
    try {
      poll = await remote.invoke<Poll>("poll", { id, after: cursor.offset });
      failed = 0;
    } catch (error) {
      if (++failed === 3) throw error;
      await delay(750 * failed);
      continue;
    }
    publish({ ...poll, chunks: cursor.receive(poll.chunks) });
    if (poll.state !== "running" && !poll.more) return poll;
    if (!poll.more) await delay(650);
  }
}

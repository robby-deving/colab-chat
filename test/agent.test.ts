import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "../apps/server/src/agent.ts";
import { Approvals } from "../apps/server/src/approvals.ts";
import type { Remote } from "../apps/server/src/jobs.ts";

const input = { model: "local", messages: [{ role: "user", content: "Fix the last line" }], options: {} };
for (const delivery of ["complete", "streaming"] as const) {
  test(delivery + " agent reads a large file, requests an edit and returns a final answer", async t => {
    const root = await mkdtemp(join(tmpdir(), "agent-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = "source.ts";
    const original = "irrelevant".repeat(20_000) + "\nwrong";
    await writeFile(join(root, path), original);
    const approvals = new Approvals();
    const replies = [
      { name: "read_file", arguments: { path, startLine: 2 } },
      { name: "replace_text", arguments: { path, oldText: "wrong", newText: "correct" } },
    ];
    let index = 0;
    const remote: Remote = { async invoke<T>(action: string, data: any) {
      if (action === "inspect") return { capabilities: ["tools"], context: 16384 } as T;
      if (action !== "poll") {
        assert.ok(data.tools.some((tool: any) => tool.function.name === "replace_text"));
        assert.ok(!JSON.stringify(data).includes("irrelevant"));
        if (index === 1) assert.match(data.messages.at(-1).content, /2: wrong/);
        if (index === 2) assert.equal(data.messages.at(-1).content, "Saved source.ts");
        if (action === "generate") return { id: "job" } as T;
      }
      const next = replies[index++];
      const content = next ? "" : "Fixed.";
      return { state: "done", more: false, chunks: [{ sequence: 0, content, thinking: "" }],
        tool_calls: next ? [{ function: next }] : [], content, thinking: "", stats: { promptTokens: 800 } } as T;
    }};
    let output = "";
    let approval = "";
    await runAgent(remote, input, { workspace: root, mode: "agent", delivery, approvals,
      signal: new AbortController().signal, send(event, data: any) {
        if (event === "approval") {
          approval = data.id;
          assert.match(data.detail, /wrong[\s\S]+correct/);
          approvals.decide(approval, true);
        }
        if (event === "chunk") output += data.content;
      } });
    assert.equal(output, "Fixed.");
    assert.equal(index, 3);
    assert.throws(() => approvals.decide(approval, true), /no longer pending/);
    assert.ok((await readFile(join(root, path), "utf8")).endsWith("\ncorrect"));
  });
}

test("stopping or timing out an approval denies it", async () => {
  const approvals = new Approvals();
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let id = "";
    const pending = approvals.request("create_file", "change", (_, data: any) => { id = data.id; }, controller.signal, 10);
    if (cancel) controller.abort();
    assert.equal(await pending, false);
    assert.throws(() => approvals.decide(id, true));
  }
});

test("Ask compacts tool exchanges while retaining the task and latest result", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "file"), "x".repeat(9800));
  let step = 0;
  const remote: Remote = { async invoke<T>(action: string, data: any) {
    if (action === "inspect") return { capabilities: ["tools"] } as T;
    assert.equal(data.messages[1].content, input.messages[0].content);
    assert.equal(data.tools.length, 4);
    if (step > 0) {
      assert.equal(data.messages.length, 4);
      assert.match(data.messages.at(-1).content, /^1: x/);
    }
    return { content: "", thinking: "", tool_calls: step++ < 4 ?
      [{ function: { name: "read_file", arguments: { path: "file" } } }] : [] } as T;
  }};
  await runAgent(remote, input, { workspace: root, mode: "ask", delivery: "complete", approvals: new Approvals(),
    signal: new AbortController().signal, send() {} });
  assert.equal(step, 5);
});

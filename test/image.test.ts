import { test } from "node:test";
import assert from "node:assert/strict";
import { generateImage, imageModel } from "../apps/server/src/image.ts";
import { context, Store, type Message } from "../apps/server/src/store.ts";
import type { Remote } from "../apps/server/src/jobs.ts";

test("image jobs reassemble ordered chunks and persist JPEGs outside text context", async t => {
  const jpeg = Buffer.from("ffd8ff00112233445566ffd9", "hex").toString("base64");
  const remote: Remote = { async invoke<T>(action: string, data: any) {
    if (action === "image") {
      assert.deepEqual(data, { model: imageModel, prompt: "Forest" });
      return { id: "job" } as T;
    }
    assert.equal(action, "poll");
    const sequence = data.after;
    return { state: "done", more: sequence === 0,
      chunks: [{ sequence, content: sequence ? jpeg.slice(8) : jpeg.slice(0, 8) }] } as T;
  }};
  const file = await generateImage(remote, "Forest", new AbortController().signal, () => {});
  assert.equal(file.jpeg, jpeg);
  const db = new Store(":memory:");
  t.after(() => db.close());
  const chat = db.create(imageModel);
  const user: Message = { id: "u", role: "user", text: "Forest", attachments: [], parent: null, created: 1, thinking: "", state: "done" };
  const reply: Message = { ...user, id: "a", role: "assistant", parent: "u", text: "", state: "running" };
  db.begin(chat.id, imageModel, null, user, reply);
  db.save({ ...reply, state: "done", attachments: [file] });
  const history = db.messages(chat.id);
  assert.deepEqual(history[1].attachments, [file]);
  assert.deepEqual(context(history, ""), [{ role: "user", content: "Forest" }]);
});

test("truncated images never reach chat", async () => {
  const remote: Remote = { async invoke<T>() {
    return { id: "job", state: "done", chunks: [{ sequence: 0, content: "/9j/" }] } as T;
  }};
  await assert.rejects(generateImage(remote, "Forest", new AbortController().signal, () => {}), /Incomplete image/);
});

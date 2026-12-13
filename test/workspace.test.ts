import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, readFile, link, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWorkspace } from "../apps/server/src/workspace.ts";

async function project(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "workspace-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "project");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/index.ts"), "first\nsecond\nthird");
  return root;
}

test("Ask explores large text files in bounded ranges and cannot write", async t => {
  const root = await project(t);
  await writeFile(join(root, "large.txt"), "x".repeat(200_000) + "\nlast");
  const { tools, execute } = await openWorkspace(root, "ask");
  assert.equal(tools.length, 4);
  assert.match(await execute("list_directory", {}), /src\//);
  assert.equal(await execute("find_files", { pattern: "index" }), "src/index.ts\n");
  assert.equal(await execute("search_code", { pattern: "second" }), "src/index.ts:2: second\n");
  assert.equal(await execute("read_file", { path: "large.txt", startLine: 2 }), "2: last\n");
  assert.match(await execute("read_file", { path: "large.txt" }), /Truncated/);
  assert.match(await execute("create_file", { path: "test", newText: "x" }), /unavailable/);
});

test("Tools restrict paths, links, binary data and common secrets", async t => {
  const root = await project(t);
  await writeFile(join(root, "../outside"), "private");
  await symlink("..", join(root, "escape"));
  await link(join(root, "../outside"), join(root, "hardlink"));
  await writeFile(join(root, "binary"), "private\0");
  for (const name of [".env", "credentials.json", "id_rsa", "api.pem"]) await writeFile(join(root, name), "private");
  const { execute } = await openWorkspace(root, "agent", async () => true);
  for (const path of ["../outside", "/etc/passwd", "escape/outside", "hardlink", "binary", ".env", "credentials.json", "id_rsa", "api.pem"]) {
    assert.match(await execute("read_file", { path }), /^Error/);
  }
  assert.doesNotMatch(await execute("search_code", { pattern: "private" }), /private/);
  assert.match(await execute("create_file", { path: "escape/oops", newText: "x" }), /^Error/);
});

test("Each edit requires approval and only exact unique replacements or new files are accepted", async t => {
  const root = await project(t);
  const path = "src/index.ts";
  let requests = 0;
  const { execute } = await openWorkspace(root, "agent", async () => ++requests !== 1);
  const edit = { path, oldText: "second", newText: "$&" };
  assert.match(await execute("replace_text", { ...edit, oldText: "i" }), /unique/);
  assert.match(await execute("replace_text", edit), /denied/);
  assert.match(await execute("replace_text", edit), /Saved/);
  assert.match(await execute("create_file", { path, newText: "never" }), /^Error/);
  assert.equal(await readFile(join(root, path), "utf8"), "first\n$&\nthird");
  assert.match(await execute("create_file", { path: "new.ts", newText: "test" }), /Saved/);
  assert.equal(await readFile(join(root, "new.ts"), "utf8"), "test");
});

test("Stale and cancelled approvals cannot overwrite local changes", async t => {
  const root = await project(t);
  const path = "src/index.ts";
  const change = { path, oldText: "first", newText: "second" };
  const stale = await openWorkspace(root, "agent", async () => {
    await writeFile(join(root, path), "first updated");
    return true;
  });
  assert.match(await stale.execute("replace_text", change), /changed/);
  const controller = new AbortController();
  const cancelled = await openWorkspace(root, "agent", async () => {
    controller.abort();
    return true;
  }, controller.signal);
  assert.match(await cancelled.execute("replace_text", change), /^Error/);
  assert.equal(await readFile(join(root, path), "utf8"), "first updated");
});

test("Long-line pages preserve Unicode and reset the column for subsequent lines", async t => {
  const root = await project(t);
  const path = "long.txt";
  const first = "x".repeat(9995);
  await writeFile(join(root, path), first + "🌵tail\nnext");
  const { execute } = await openWorkspace(root, "ask");
  const page = await execute("read_file", { path });
  assert.ok(page.startsWith("1: " + first + "\n"));
  assert.match(page, /Continue with startLine=1, startColumn=9996/);
  assert.equal(await execute("read_file", { path, startLine: 1, startColumn: 9996 }), "1: 🌵tail\n2: next\n");
  assert.match(await execute("read_file", { path, startColumn: 9997 }), /Invalid startColumn/);
});

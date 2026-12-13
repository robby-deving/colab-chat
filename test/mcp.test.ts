import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Colab } from "../apps/server/src/mcp.ts";

const fixture = fileURLToPath(new URL("./colab-stdio-fixture.mjs", import.meta.url));

test("the official SDK refreshes advertised notebook tools and retrieves a cell output over stdio", async () => {
  process.env.COLAB_MCP_EXECUTABLE = fixture;
  const colab = new Colab();
  try {
    await colab.start();
    assert.deepEqual(colab.status().tools, ["open_colab_browser_connection"]);
    await colab.connect();
    assert.ok(colab.status().tools.includes("run_code_cell"));
    assert.deepEqual(await colab.invoke("probe", {}), { ok: true });
    await colab.connect(true);
    assert.deepEqual(await colab.invoke("probe", {}), { ok: true });
  } finally {
    await colab.close();
    delete process.env.COLAB_MCP_EXECUTABLE;
  }
});

test("a failed browser approval discards the old session and allows retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "colab-approval-"));
  const declined = join(directory, "mcp-declined.mjs");
  await writeFile(declined, `#!/usr/bin/env node
process.argv.push("--decline");
await import(${JSON.stringify(new URL("./colab-stdio-fixture.mjs", import.meta.url).href)});
`, { mode: 0o700 });
  process.env.COLAB_MCP_EXECUTABLE = declined;
  const colab = new Colab();
  try {
    await assert.rejects(colab.connect(), /Colab never opened its notebook tools/);
    assert.equal(colab.status().phase, "disconnected");
    assert.deepEqual(colab.status().tools, []);
    process.env.COLAB_MCP_EXECUTABLE = fixture;
    await colab.connect();
    assert.equal(colab.status().phase, "connected");
    assert.ok(colab.status().tools.includes("run_code_cell"));
  } finally {
    await colab.close();
    delete process.env.COLAB_MCP_EXECUTABLE;
    await rm(directory, { recursive: true, force: true });
  }
});

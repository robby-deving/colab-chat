import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { pythonCall, readCellId, readReply, strings } from "./protocol.ts";

const launcher = "git+https://github.com/googlecolab/colab-mcp";
const browserTool = "open_colab_browser_connection";
const bridgeFile = new URL("../../../colab/bridge.py", import.meta.url);
const localAdapter = fileURLToPath(new URL("../../../colab/launcher", import.meta.url));

export class Colab {
  private client?: Client;
  private tools = new Map<string, Tool>();
  private connecting?: Promise<void>;
  private refreshing?: Promise<void>;
  private refreshAgain = false;
  private queue: Promise<unknown> = Promise.resolve();
  phase = "disconnected";
  detail = "";
  private startedAt: number | null = null;

  status() {
    return { phase: this.phase, detail: this.detail, startedAt: this.startedAt, tools: [...this.tools.keys()] };
  }

  async start() {
    if (this.client) return;
    const client = new Client({ name: "colab-chat", version: "1.0.0" });
    this.client = client;
    client.onclose = () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.tools.clear();
      this.phase = "disconnected";
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      // A request can complete at the same time as a notification.
      void this.refresh().catch(() => {});
    });
    const executable = process.env.COLAB_MCP_EXECUTABLE;
    const transport = new StdioClientTransport({
      command: executable || "uvx",
      args: executable ? [] : [launcher],
      env: executable ? undefined : {
        COLAB_CHAT_LOOPBACK: "ipv4",
        PYTHONPATH: localAdapter,
        PYTHONDONTWRITEBYTECODE: "1",
      },
      stderr: "pipe",
    });
    let launchError = "";
    transport.stderr?.on("data", chunk => {
      const output = String(chunk);
      if (/operation not permitted|permissionerror.*bind/i.test(output)) {
        launchError = "The Colab MCP server could not bind its localhost socket. Start the app from your Mac terminal.";
      } else if (/could not load the official Colab MCP loopback adapter/i.test(output)) {
        launchError = "The official Colab MCP package could not load its loopback adapter.";
      }
    });
    try {
      await client.connect(transport, { timeout: 25_000 });
      await this.refresh();
    } catch (error) {
      await client.close().catch(() => {});
      if (launchError) throw new Error(launchError);
      if (error instanceof Error && /ENOENT/.test(error.message)) throw new Error("uvx was not found. Start the app from a terminal that has uvx on PATH.");
      throw new Error("Could not start the official Colab MCP server. Check uvx and its network access.");
    }
  }

  private supportsExecution() {
    return ["add_code_cell", "run_code_cell", "delete_cell"].every(name => this.tools.has(name));
  }

  private refresh() {
    this.refreshAgain = true;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      while (this.refreshAgain) {
        this.refreshAgain = false;
        const client = this.client;
        if (!client) return;
        const tools = new Map<string, Tool>();
        let cursor: string | undefined;
        do {
          const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: 8000 });
          for (const tool of result.tools) tools.set(tool.name, tool);
          cursor = result.nextCursor;
        } while (cursor);
        if (this.client === client) this.tools = tools;
      }
    })().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  connect(restart = false) {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      this.startedAt = Date.now();
      this.phase = "starting";
      this.detail = "Starting the official Colab MCP server.";
      let openingBrowser = false;
      try {
        if (restart) await this.close();
        this.phase = "starting";
        await this.start();
        if (!this.supportsExecution()) {
          openingBrowser = true;
          this.phase = "browser-approval";
          this.detail = process.platform === "darwin"
            ? "In the new Google Chrome tab, approve the MCP connection. Allow local network access if Chrome asks."
            : "In the new Colab tab, approve the MCP connection. Allow local network access if your browser asks.";
          await this.call(browserTool, {}, 68_000);
          for (let attempt = 0; attempt < 3 && !this.supportsExecution(); attempt += 1) {
            if (attempt) await delay(350);
            await this.refresh();
          }
        } else {
          await this.refresh();
          if (!this.supportsExecution()) throw new Error("The Colab tab disconnected. Select Connect to Colab to open a fresh connection.");
        }
        if (!this.supportsExecution()) {
          throw new Error("Colab never opened its notebook tools. Retry with the new Colab tab and allow local network access in your browser’s site settings.");
        }
        this.phase = "connected";
        this.detail = "Notebook MCP tools are connected.";
      } catch (error) {
        // Upstream cancels its one-time browser handshake when approval times out.
        // Close our unconnected child so a retry gets a new listener and token.
        if (openingBrowser || !this.supportsExecution()) await this.close().catch(() => {});
        this.phase = "disconnected";
        this.detail = error instanceof Error ? error.message : "Colab connection failed.";
        throw error;
      } finally {
        this.startedAt = null;
      }
    })().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async call(name: string, args: Record<string, unknown>, timeout = 15_000, signal?: AbortSignal) {
    if (!this.client || !this.tools.has(name)) throw new Error("Connect to Colab to use notebook tools.");
    try {
      const result = await this.client.callTool({ name, arguments: args }, undefined, { timeout, signal });
      if (result.isError) throw new Error(`Colab rejected ${name}. Check the connected notebook and runtime.`);
      return result;
    } catch (error) {
      if (name !== browserTool) {
        await this.refresh().catch(() => {});
        if (!this.supportsExecution()) {
          this.phase = "disconnected";
          this.detail = "The browser bridge disconnected. Reopen the official Colab connection.";
        }
      }
      throw error;
    }
  }

  private cellArgs(name: string, values: Record<string, unknown>) {
    const properties = this.tools.get(name)?.inputSchema.properties;
    return properties ? Object.fromEntries(Object.entries(values).filter(([key]) => key in properties)) : values;
  }

  execute<T>(source: string, marker: string, timeout = 25_000, signal?: AbortSignal): Promise<T> {
    const task = this.queue.then(async () => {
      const added = await this.call("add_code_cell", this.cellArgs("add_code_cell", {
        code: "# Colab Chat · temporary execution cell\n" + source, cellIndex: 0, language: "python",
      }));
      let cellId = readCellId(added);
      if (!cellId && this.tools.has("get_cells")) {
        const first = await this.call("get_cells", this.cellArgs("get_cells", { start: 0, end: 1, cellIndexStart: 0, cellIndexEnd: 0, includeOutputs: false }));
        if ([...strings(first)].some(text => text.includes(marker))) cellId = readCellId(first);
      }
      if (!cellId) throw new Error("Colab did not return the temporary cell ID. Remove the temporary cell in the notebook.");
      const cell = this.cellArgs("run_code_cell", { cellId, cell_id: cellId });
      try {
        const deadline = Date.now() + timeout;
        const output = await this.call("run_code_cell", cell, timeout, signal);
        const reply = readReply<T>(output, marker);
        if (reply !== undefined) return reply;
        if (this.tools.has("get_cells")) {
          while (Date.now() < deadline) {
            await delay(450, undefined, { signal });
            const first = await this.call("get_cells", this.cellArgs("get_cells", { start: 0, end: 1, cellIndexStart: 0, cellIndexEnd: 0, includeOutputs: true }));
            const buffered = readReply<T>(first, marker);
            if (buffered !== undefined) return buffered;
          }
        }
        throw new Error("The notebook returned no execution result. Check that its runtime is attached.");
      } finally {
        await this.call("delete_cell", this.cellArgs("delete_cell", { cellId, cell_id: cellId }), 5000).catch(() => {});
      }
    });
    this.queue = task.catch(() => {});
    return task;
  }

  async bootstrap() {
    const source = await readFile(bridgeFile, "utf8");
    const probe = pythonCall("probe", {});
    // Preserve running workers on the same Python kernel.
    const code = `if not globals().get('_colab_chat_bridge_v3'):\n${source.split("\n").map(line => "    " + line).join("\n")}\n    _colab_chat_bridge_v3 = True\n${probe.source}`;
    return this.execute(code, probe.marker);
  }

  invoke<T = unknown>(action: string, data: unknown, timeout?: number, signal?: AbortSignal) {
    const request = pythonCall(action, data);
    return this.execute<T>(request.source, request.marker, timeout, signal).catch(error => {
      if (error instanceof Error && /name 'colab_chat' is not defined|colab runtime may have reset/i.test(error.message)) {
        this.phase = "runtime-reset";
        this.detail = "The Colab runtime reset. Recheck the connected notebook to recover Ollama.";
      }
      throw error;
    });
  }

  async close() {
    const client = this.client;
    this.client = undefined;
    this.tools.clear();
    await client?.close();
    this.phase = "disconnected";
  }
}

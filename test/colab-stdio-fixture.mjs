#!/usr/bin/env node
import { createInterface } from "node:readline";
const input = createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const schema = (...keys) => ({ type: "object", properties: Object.fromEntries(keys.map(key => [key, { type: "string" }])) });
const tool = (name, ...keys) => ({ name, inputSchema: schema(...keys) });
const open = tool("open_colab_browser_connection");
let tools = [open];
let source = "";
let ran = false;
for await (const line of input) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const respond = result => send({ id, result });
  if (method === "initialize") respond({ protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true } },
    serverInfo: { name: "notebook-protocol-test", version: "1" } });
  if (method === "tools/list") respond({ tools });
  if (method === "tools/call") {
    switch (params.name) {
      case open.name:
        if (process.argv.includes("--decline")) {
          respond({ content: [{ type: "text", text: "false" }], structuredContent: { result: false } });
          break;
        }
        tools = [open, tool("add_code_cell", "code", "language", "cellIndex"), tool("run_code_cell", "cellId"),
          tool("get_cells", "start", "end", "includeOutputs"), tool("delete_cell", "cellId")];
        send({ method: "notifications/tools/list_changed" });
        respond({ content: [], structuredContent: { result: true } });
        break;
      case "add_code_cell":
        source = params.arguments.code;
        ran = false;
        respond({ content: [{ type: "text", text: '{"cellId":"cell_1"}' }] });
        break;
      case "run_code_cell":
        ran = true;
        respond({ content: [{ type: "text", text: "Execution started" }] });
        break;
      case "get_cells": {
        const marker = source.match(/CHAT_[a-f0-9]+:/)?.[0];
        respond({ content: [{ type: "text", text: ran ? marker + '{"value":{"ok":true}}' : source }] });
        break;
      }
      case "delete_cell":
        source = "";
        respond({ content: [] });
        break;
    }
  }
}

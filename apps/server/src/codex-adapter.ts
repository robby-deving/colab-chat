import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Reuse the app's persistent session. This adapter never starts a second bridge.
const app = "http://127.0.0.1:8787/api";
const server = new McpServer({ name: "colab-chat", version: "1.0.0" });
async function request(path: string, body?: unknown) {
  try {
    const response = await fetch(app + path, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const value = await response.json();
    return { isError: !response.ok, content: [{ type: "text" as const, text: JSON.stringify(value) }] };
  } catch {
    return { isError: true, content: [{ type: "text" as const, text: "Start the local Colab Chat backend with pnpm dev." }] };
  }
}
server.registerTool("colab_status", { description: "Inspect browser, discovery and GPU runtime status for the shared Colab Chat session." },
  () => request("/status"));
server.registerTool("colab_connect", {
  description: "Open the official Colab browser workflow using the shared app session.",
  inputSchema: { eligibleRuntime: z.boolean() },
}, ({ eligibleRuntime }) => request("/connect", { entitlement: eligibleRuntime }));
server.registerTool("colab_gpu_metrics", { description: "Retrieve actual GPU metrics from the attached Colab notebook via MCP." },
  () => request("/metrics"));
await server.connect(new StdioServerTransport());

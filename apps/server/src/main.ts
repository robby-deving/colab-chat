import { generateImage, imageModel } from "./image.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { Colab } from "./mcp.ts";
import { branch, context, Store, type Message } from "./store.ts";
import { follow, type Stats } from "./jobs.ts";

import { runAgent } from "./agent.ts";
import { Approvals } from "./approvals.ts";

const approvals = new Approvals();
const directory = fileURLToPath(new URL("../../../.data", import.meta.url));
mkdirSync(directory, { recursive: true, mode: 0o700 });
const store = new Store(directory + "/chat.sqlite");
const colab = new Colab();
const app = Fastify({ bodyLimit: 1024 * 1024 });
const port = 8787;
const allowed = new Set([`http://127.0.0.1:${port}`, "http://127.0.0.1:5173"]);
const model = z.string().max(160).regex(/^(?:[\w.-]+\/)?[\w][\w.-]*(?::[\w][\w.-]*)?$/)
  .refine(value => !value.toLowerCase().split(":").at(-1)?.includes("cloud"), "Use an Ollama identifier with downloadable weights.");
const id = z.uuid();
const options = z.object({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  top_k: z.number().int().min(0).max(1000).optional(),
  num_ctx: z.number().int().min(512).max(262144).optional(),
  num_predict: z.number().int().min(1).max(32768).optional(),
  repeat_penalty: z.number().min(0).max(3).optional(),
  seed: z.number().int().min(0).max(2147483647).optional(),
});
const generation = z.object({
  model, options: options.default({}), system: z.string().max(30_000).optional(),
  think: z.union([z.boolean(), z.enum(["low", "medium", "high"])]).optional(),
});
const chatInput = generation.extend({
  agentMode: z.enum(["chat", "ask", "agent"]).default("chat"),
  workspace: z.string().max(4096).optional(),
  chat: id.optional(), at: id.optional(), mode: z.enum(["send", "edit", "regenerate"]).default("send"),
  text: z.string().max(90_000).default(""), temporary: z.boolean().default(false),
  delivery: z.enum(["streaming", "complete"]).default("streaming"),
  attachments: z.array(z.object({ name: z.string().max(240), text: z.string().max(90_000) })).max(6).default([]),
});
const preferences = z.object({
  model: model.or(z.literal("")).default(""),
  rate: z.number().min(0).max(10000).default(0),
  delivery: z.enum(["streaming", "complete"]).default("streaming"),
  current: generation.omit({ model: true }).default({ options: {} }),
  presets: z.array(z.object({ name: z.string().trim().min(1).max(40), value: generation.omit({ model: true }) })).max(25).default([]),
});
const params = (request: FastifyRequest) => z.object({ id }).parse(request.params).id;
const temporary = new Map<string, Message[]>();
let lastStats: Stats | null = null;
let busy: { controller: AbortController; chat: string } | undefined;
let preparing: Promise<void> | undefined;
let downloading = false;
let ready = false;
let preparationError = "";
let setupDetail = "";

app.addHook("onRequest", async (request, reply) => {
  const origin = request.headers.origin;
  if (request.headers.host !== `127.0.0.1:${port}` || (origin && !allowed.has(origin))) {
    return reply.code(403).send({ error: "This application accepts requests from its local interface." });
  }
  if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method) && !request.headers["content-type"]?.startsWith("application/json")) {
    return reply.code(415).send({ error: "Expected an application/json request." });
  }
});
app.setErrorHandler((error, _request, reply) => {
  const message = error instanceof z.ZodError ? error.issues[0]?.message : error instanceof Error ? error.message : "The request failed.";
  reply.code(error instanceof z.ZodError ? 400 : 409).send({ error: message });
});

function requireRuntime() {
  if (!ready || colab.phase !== "connected") throw new Error("Connect to Colab and prepare its GPU runtime.");
}

function events(reply: FastifyReply) {
  reply.hijack();
  reply.raw.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform", "X-Content-Type-Options": "nosniff" });
  reply.raw.flushHeaders();
  const keepAlive = setInterval(() => { if (!reply.raw.destroyed) reply.raw.write(": heartbeat\n\n"); }, 12_000);
  reply.raw.once("close", () => clearInterval(keepAlive));
  return {
    send(event: string, data: unknown) {
      if (!reply.raw.destroyed) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() { clearInterval(keepAlive); reply.raw.end(); },
  };
}

app.get("/api/status", async () => ({
  ...colab.status(), setupDetail, delivery: store.preference("settings", preferences.parse({})).delivery,
  ready: ready && colab.phase === "connected", preparing: Boolean(preparing), error: preparationError,
}));
app.post("/api/connect", async (request, reply) => {
  const { restart, entitlement } = z.object({ restart: z.boolean().default(false), entitlement: z.boolean() }).parse(request.body);
  if (!entitlement) throw new Error("Use a Colab runtime eligible for external interfaces.");
  if (busy || downloading) throw new Error("Wait for the current runtime job before reconnecting.");
  if (!preparing) {
    ready = false;
    preparationError = "";
    setupDetail = "";
    preparing = (async () => {
      await colab.connect(restart);
      setupDetail = "Colab connected. Checking the notebook GPU runtime.";
      await colab.bootstrap();
      setupDetail = "Preparing Ollama in Colab. A first-time install can take several minutes.";
      const { id } = await colab.invoke<{ id: string }>("install", {});
      const result = await follow(colab, id, () => {});
      if (result.state !== "done") throw new Error(result.error || "Ollama setup failed.");
      ready = true;
    })().catch(error => {
      preparationError = error instanceof Error ? error.message : "Could not prepare Colab.";
    }).finally(() => { preparing = undefined; setupDetail = ""; });
  }
  return reply.code(202).send({ started: true });
});
app.get("/api/metrics", async () => {
  requireRuntime();
  return { runtime: await colab.invoke("metrics", {}), generation: lastStats };
});
app.get("/api/models", async () => { requireRuntime(); return colab.invoke("models", {}); });
app.post("/api/models/action", async request => {
  requireRuntime();
  const input = z.object({ model, action: z.enum(["inspect", "verify", "unload", "delete"]) }).parse(request.body);
  if (["unload", "delete"].includes(input.action) && (busy || downloading)) throw new Error("Wait for active jobs to finish.");
  return colab.invoke(input.action, { model: input.model });
});
app.post("/api/models/download", async (request, reply) => {
  requireRuntime();
  if (downloading) throw new Error("A download is already running.");
  const input = z.object({ model }).parse(request.body);
  downloading = true;
  const stream = events(reply);
  const abort = new AbortController();
  reply.raw.once("close", () => abort.abort());
  try {
    const { id } = await colab.invoke<{ id: string }>("download", input);
    const result = await follow(colab, id, poll => { if (poll.progress) stream.send("progress", poll.progress); }, abort.signal);
    if (result.state !== "done") throw new Error(result.error || "Download stopped.");
    stream.send("done", { model: input.model });
  } catch (error) {
    stream.send("failure", { error: error instanceof Error ? error.message : "Download failed." });
  } finally { downloading = false; stream.end(); }
});

app.get("/api/preferences", async () => store.preference("settings", preferences.parse({})));
app.put("/api/preferences", async request => {
  const settings = preferences.parse(request.body);
  store.setPreference("settings", settings);
  return settings;
});
app.get("/api/chats", async request => store.list(z.object({ q: z.string().max(400).optional() }).parse(request.query).q));
app.post("/api/chats", async request => store.create(z.object({ model: model.optional() }).parse(request.body).model));
app.get("/api/chats/:id", async (request, reply) => {
  const chat = store.get(params(request));
  return chat ? { ...chat, messages: store.messages(chat.id) } : reply.code(404).send({ error: "Conversation not found." });
});
app.patch("/api/chats/:id", async request => store.update(params(request), z.object({
  title: z.string().trim().min(1).max(150).optional(), pinned: z.boolean().optional(),
  leaf: id.optional(), model: model.optional(),
}).parse(request.body)));
app.delete("/api/chats/:id", async request => {
  const id = params(request);
  if (busy?.chat === id) throw new Error("Stop generation before deleting this conversation.");
  store.delete(id);
  temporary.delete(id);
  return { deleted: true };
});
app.post("/api/stop", async request => {
  const { id: chatId } = z.object({ id }).parse(request.body);
  if (busy?.chat === chatId) busy.controller.abort();
  return { requested: true };
});

app.post("/api/approvals/:id", async request => {
  const { allow } = z.object({ allow: z.boolean() }).parse(request.body);
  approvals.decide(params(request), allow);
  return { accepted: true };
});

app.post("/api/generate", async (request, reply) => {
  requireRuntime();
  if (busy) throw new Error("A response is already generating.");
  const input = chatInput.parse(request.body);
  if (input.agentMode !== "chat" && !input.workspace?.trim()) throw new Error("Choose a workspace folder.");
  const existing = input.chat && store.get(input.chat);
  const knownTemporary = input.chat && temporary.get(input.chat);
  if (input.chat && !(input.temporary ? knownTemporary && !existing : existing)) throw new Error("Conversation not found.");
  const messages = input.temporary ? knownTemporary || [] : input.chat ? store.messages(input.chat) : [];
  const selected = messages.find(message => message.id === input.at);
  if (input.at && !selected) throw new Error("Message not found.");
  if (input.mode !== "send" && selected?.role !== (input.mode === "edit" ? "user" : "assistant")) {
    throw new Error("Select a message to edit or regenerate.");
  }
  const parent = (input.mode === "send" ? selected?.id ?? (existing || undefined)?.leaf ?? messages.at(-1)?.id : selected?.parent) ?? null;
  const base = branch(messages, parent);
  if (input.mode !== "regenerate" && !input.text.trim() && !input.attachments.length) throw new Error("Enter a message or attach a text file.");
  const makeMessage = (role: Message["role"], link: string | null, text: string, state: string): Message => ({
    id: randomUUID(), parent: link, role, text, thinking: "", attachments: [], created: Date.now(), state,
  });
  const user = input.mode === "regenerate" ? null : makeMessage("user", parent, input.text, "done");
  if (user) user.attachments = input.attachments;
  const assistant = makeMessage("assistant", user?.id ?? parent, "", "running");
  const imagePrompt = user ?? base.at(-1);
  const image = input.model === imageModel;
  if (image && (input.agentMode !== "chat" || !imagePrompt?.text.trim() || imagePrompt.attachments.length)) {
    throw new Error("SD-Turbo needs a text prompt without attachments in Chat mode.");
  }
  const contextMessages = image ? [] : context(user ? [...base, user] : base, input.system, input.options.num_ctx);
  const chat = input.chat || (input.temporary ? randomUUID() : store.create(input.model).id);
  const controller = new AbortController();
  const remote = { model: input.model, messages: contextMessages, options: input.options, think: input.think };
  busy = { chat, controller };
  if (user) messages.push(user);
  messages.push(assistant);
  try {
    if (input.temporary) {
      if (temporary.size >= 20 && !temporary.has(chat)) temporary.delete(temporary.keys().next().value!);
      temporary.set(chat, messages);
    } else store.begin(chat, input.model, parent, user, assistant);
  } catch (error) { busy = undefined; throw error; }
  const stream = events(reply);
  reply.raw.once("close", () => controller.abort());
  stream.send("start", { chat, user, assistant });
  let remoteId: string | undefined;
  try {
    if (image) {
      const file = await generateImage(colab, imagePrompt!.text, controller.signal,
        status => stream.send("image_progress", { status }));
      assistant.attachments.push(file);
      assistant.state = "done";
      stream.send("image", file);
      stream.send("done", { state: "done", stats: null });
    } else if (input.agentMode !== "chat") {
      const stats = await runAgent(colab, remote, {
        mode: input.agentMode, workspace: input.workspace!, delivery: input.delivery, approvals,
        signal: controller.signal,
        send(event, data) {
          if (event === "chunk") {
            const chunk = data as { content: string; thinking: string };
            assistant.text += chunk.content;
            assistant.thinking += chunk.thinking;
          }
          stream.send(event, data);
        },
      });
      assistant.state = "done";
      if (!input.temporary) lastStats = stats;
      stream.send("done", { state: assistant.state, stats });
    } else if (input.delivery === "complete") {
      const response = await colab.invoke<{ content: string; thinking: string; stats: Stats }>(
        "complete", remote, 110_000, controller.signal,
      );
      assistant.text = response.content;
      assistant.thinking = response.thinking;
      assistant.state = "done";
      if (!input.temporary) lastStats = response.stats;
      stream.send("chunk", { sequence: 0, content: assistant.text, thinking: assistant.thinking });
      stream.send("done", { state: assistant.state, stats: response.stats });
    } else {
      const started = await colab.invoke<{ id: string }>("generate", remote);
      remoteId = started.id;
      const result = await follow(colab, remoteId, poll => {
        for (const chunk of poll.chunks) {
          assistant.text += chunk.content;
          assistant.thinking += chunk.thinking;
          stream.send("chunk", chunk);
        }
        if (poll.chunks.length && !input.temporary) store.save(assistant);
      }, controller.signal);
      assistant.state = result.state;
      if (result.stats && !input.temporary) lastStats = result.stats;
      if (result.state === "error") stream.send("failure", { error: result.error || "Ollama generation failed." });
      stream.send("done", { state: assistant.state, stats: result.stats });
    }
  } catch (error) {
    assistant.state = controller.signal.aborted ? "cancelled" : "interrupted";
    if (controller.signal.aborted) stream.send("done", { state: assistant.state, stats: null });
    else stream.send("failure", { error: error instanceof Error ? error.message : "Generation interrupted." });
    if (remoteId) await colab.invoke("cancel", { id: remoteId }).catch(() => {});
  } finally {
    try { if (!input.temporary) store.save(assistant); }
    finally { busy = undefined; stream.end(); }
  }
});

app.addHook("onClose", async () => { await colab.close(); store.close(); });
try {
  await app.listen({ host: "127.0.0.1", port });
  console.log(`Colab Chat API listening at http://127.0.0.1:${port}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    busy?.controller.abort();
    void app.close();
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start the local API.");
  process.exitCode = 1;
}

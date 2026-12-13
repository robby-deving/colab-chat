import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity, ArrowUp, ArrowUpRight, ChevronLeft, ChevronRight, CircuitBoard, Cloud, Code2, Copy, Cpu,
  Download, FileText, GitBranch, Library, Menu, MessageSquare, Moon, Paperclip, Pencil, Pin, Plus,
  RotateCcw, Search, Settings2, Square, Sun, Trash2, X,
} from "lucide-react";
import { api, imageModel, initial, shortModel, sse, type Attachment, type Chat, type Message, type Model, type ModelInfo, type Preferences, type Status } from "./api";
import { Dashboard, Models, Settings } from "./panels";
import { Button, Dialog } from "./ui";
import { Markdown } from "./Markdown";
import { ActivityLog, ReviewChange, WorkspaceField, type AgentMode, type Approval, type ToolCall } from "./Workspace";
import "./style.css";

const emptyStatus: Status = { phase: "disconnected", detail: "", ready: false, preparing: false, error: "" };
const prompts = [
  { icon: Code2, title: "Write some code", text: "Help me write a Python script that organizes files by extension." },
  { icon: FileText, title: "Improve my writing", text: "Help me revise a short note for clarity and tone." },
  { icon: Activity, title: "Learn something", text: "Explain how a GPU runs a language model, from the prompt to the first token." },
];

const imagePrompts = [
  { icon: Cloud, title: "Cloud city", text: "A floating city above the clouds at sunset, intricate watercolor illustration" },
  { icon: Moon, title: "Moonlit forest", text: "A moonlit forest of luminous mushrooms, dreamy blue and gold, cinematic lighting" },
  { icon: Sun, title: "Desert sunrise", text: "Aerial photo of red sand dunes at sunrise, long shadows, minimalist composition" },
];

const workspacePrompts = [
  { icon: GitBranch, title: "Map this project", text: "Explore the workspace. Explain the main entry points and how the code is organized, with file references." },
  { icon: Search, title: "Trace a feature", text: "Trace how this feature works across the project, starting with " },
  { icon: FileText, title: "Review a file", text: "Review this file for bugs and missing tests, citing specific lines: " },
];

function visiblePath(messages: Message[], leaf: string | null) {
  const index = new Map(messages.map(message => [message.id, message]));
  const path: Message[] = [];
  for (let node = leaf && index.get(leaf); node; node = node.parent && index.get(node.parent)) path.push(node);
  return path.reverse();
}

const thinkingPhrases = [
  "Thinking", "Rumbling in the dark", "Connecting the dots", "Untangling a thought",
  "Herding tokens", "Turning it over", "Following a hunch", "Letting it simmer",
];

function ThinkingIndicator() {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: number | undefined;
    function update() {
      window.clearInterval(timer);
      if (motion.matches) setIndex(0);
      else timer = window.setInterval(() => setIndex(i => (i + 1) % thinkingPhrases.length), 4000);
    }
    update();
    motion.addEventListener("change", update);
    return () => {
      motion.removeEventListener("change", update);
      window.clearInterval(timer);
    };
  }, []);
  return <span className="thinking-status" role="status">
    <span className="sr-only">Thinking…</span>
    <span className="thinking-orbit" aria-hidden="true" />
    <span key={index} className="thinking-phrase" aria-hidden="true">{thinkingPhrases[index]}…</span>
  </span>;
}

function App() {
  const [dark, setDark] = useState(() => (localStorage.getItem("theme") ?? "dark") === "dark");
  const [sidebar, setSidebar] = useState(() => window.innerWidth >= 720);
  const [status, setStatus] = useState(emptyStatus);
  const [preferences, setPreferences] = useState(initial);
  const [chats, setChats] = useState<Chat[]>([]);
  const [chat, setChat] = useState<Chat>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [leaf, setLeaf] = useState<string | null>(null);
  const [temporary, setTemporary] = useState(false);
  const [query, setQuery] = useState("");
  const [activeModel, setActiveModel] = useState("");
  const imageMode = activeModel === imageModel;
  const [imageStatus, setImageStatus] = useState("");
  const [models, setModels] = useState<Model[]>([]);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [agentMode, setAgentMode] = useState<AgentMode>("chat");
  const [workspace, setWorkspace] = useState("");
  const [calls, setCalls] = useState<Record<string, ToolCall[]>>({});
  const [approval, setApproval] = useState<Approval>();
  const needsWorkspace = !imageMode && agentMode !== "chat" && !workspace.trim().startsWith("/");
  const [edit, setEdit] = useState<string>();
  const [pendingReply, setPendingReply] = useState<string>();
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<"models" | "metrics" | "settings" | "connect">();
  const composer = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const chatId = useRef<string | undefined>(undefined);
  const path = visiblePath(messages, leaf);
  const connected = status.ready;
  const modelThinking = capabilities.includes("thinking");
  const levelThinking = activeModel.toLowerCase().includes("gpt-oss");
  const thinking = preferences.current.think;
  const supportedThinking = modelThinking && (levelThinking ? typeof thinking === "string" : typeof thinking === "boolean") ? thinking : undefined;
  const showError = (error: unknown) => setError(error instanceof Error ? error.message : String(error));

  function reloadChats() {
    return api<Chat[]>(`/chats?q=${encodeURIComponent(query)}`).then(setChats);
  }
  async function reloadModels() {
    const result = await api<{ models: Model[] }>("/models");
    setModels(result.models);
    setActiveModel(current => current === imageModel || result.models.some(model => model.name === current) ? current : result.models[0]?.name || "");
  }
  async function savePreferences(value: Preferences) {
    setPreferences(await api<Preferences>("/preferences", "PUT", value));
  }
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    localStorage.setItem("theme", dark ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const value = await api<Status>("/status");
        if (!disposed) setStatus(value);
      } catch {
        if (!disposed) setStatus({ ...emptyStatus, detail: "Local backend unavailable." });
      } finally { if (!disposed) timer = setTimeout(refresh, 1800); }
    }
    void refresh();
    void api<Preferences>("/preferences").then(value => { setPreferences(value); setActiveModel(value.model); }).catch(showError);
    return () => { disposed = true; clearTimeout(timer); };
  }, []);
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      void api<Chat[]>(`/chats?q=${encodeURIComponent(query)}`).then(value => { if (alive) setChats(value); }).catch(showError);
    }, 120);
    return () => { alive = false; clearTimeout(timer); };
  }, [query]);
  useEffect(() => {
    if (connected) void reloadModels().catch(showError);
    else setModels([]);
  }, [connected]);
  useEffect(() => {
    setCapabilities([]);
    if (!connected || !activeModel || activeModel === imageModel) return;
    let current = true;
    void api<ModelInfo>("/models/action", "POST", { action: "inspect", model: activeModel })
      .then(value => { if (current) setCapabilities(value.capabilities); }).catch(() => {});
    return () => { current = false; };
  }, [connected, activeModel]);
  useLayoutEffect(() => {
    if (!composer.current) return;
    composer.current.style.height = "0px";
    composer.current.style.height = Math.min(172, Math.max(52, composer.current.scrollHeight)) + "px";
  }, [draft]);
  useLayoutEffect(() => {
    if (followTail.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, leaf, calls]);

  function clearWorkspace() {
    setAgentMode("chat");
    setWorkspace("");
    setCalls({});
  }

  function reset(isTemporary = false) {
    if (running) return;
    clearWorkspace();
    chatId.current = undefined;
    setChat(undefined); setMessages([]); setLeaf(null); setTemporary(isTemporary);
    setDraft(""); setAttachments([]); setEdit(undefined); setError("");
    setSidebar(window.innerWidth >= 720);
    composer.current?.focus();
  }

  async function open(item: Chat) {
    if (running) return;
    const target = item.id;
    chatId.current = target;
    setError("");
    try {
      const response = await api<Chat & { messages: Message[] }>(`/chats/${target}`);
      if (chatId.current !== target) return;
      followTail.current = true;
      clearWorkspace();
      setChat(response); setTemporary(false); setMessages(response.messages); setLeaf(response.leaf);
      setDraft(""); setAttachments([]); setEdit(undefined);
      if (response.model && (!connected || response.model === imageModel || models.some(model => model.name === response.model))) setActiveModel(response.model);
      if (window.innerWidth < 720) setSidebar(false);
    } catch (error) { showError(error); }
  }

  async function changeChat(item: Chat, data: Partial<Omit<Chat, "pinned">> & { pinned?: boolean }) {
    const updated = await api<Chat>(`/chats/${item.id}`, "PATCH", data);
    if (chatId.current === item.id) setChat(updated);
    await reloadChats();
  }

  async function selectModel(model: string) {
    if (model === imageModel) setAgentMode("chat");
    setActiveModel(model);
    setPanel(undefined);
    try {
      await savePreferences({ ...preferences, model });
      if (chat && !temporary) await changeChat(chat, { model });
    } catch (error) { showError(error); }
  }

  async function connect(restart = false) {
    setError("");
    setStatus({ ...emptyStatus, phase: "starting", preparing: true, detail: "Starting the official Colab MCP server." });
    try { await api("/connect", "POST", { restart, entitlement: true }); }
    catch (error) { setStatus({ ...emptyStatus, error: error instanceof Error ? error.message : String(error) }); }
  }

  async function generate(mode: "send" | "edit" | "regenerate" = "send", at?: string) {
    if (running || needsWorkspace || !connected || !activeModel || (mode !== "regenerate" && !draft.trim() && !attachments.length)) return;
    setImageStatus("Preparing image");
    setRunning(true); setStopping(false); setError(""); followTail.current = true;
    let active: string | undefined;
    let finished = false;
    let restored = false;
    try {
      const { options, system } = preferences.current;
      await sse("/generate", {
        options, system, think: supportedThinking,
        agentMode, workspace: agentMode === "chat" ? undefined : workspace.trim(),
        chat: chatId.current, temporary, model: activeModel, mode, at: at ?? leaf ?? undefined,
        text: mode === "regenerate" ? "" : draft, attachments: mode === "regenerate" ? [] : attachments, delivery: preferences.delivery,
      }, (event, data) => {
        if (event === "start") {
          chatId.current = data.chat;
          const assistant: Message = data.assistant;
          active = assistant.id;
          setPendingReply(active);
          setMessages(previous => [...previous, ...(data.user ? [data.user as Message] : []), assistant]);
          setLeaf(assistant.id);
          if (mode !== "regenerate") { setDraft(""); setAttachments([]); setEdit(undefined); }
        }
        if (event === "image_progress") setImageStatus(data.status);
        if (event === "image") {
          setPendingReply(undefined);
          setMessages(previous => previous.map(item => item.id === active ? { ...item, attachments: [data] } : item));
        }
        if (event === "tool" && active) {
          setPendingReply(active);
          const id = active;
          setCalls(previous => ({ ...previous, [id]: [...(previous[id] ?? []), data] }));
        }
        if (event === "edit_result" && active) {
          const id = active;
          setCalls(previous => ({ ...previous, [id]: [...(previous[id] ?? []).slice(0, -1), data] }));
        }
        if (event === "approval" && agentMode === "agent") {
          setPanel(undefined);
          setApproval(data);
        }
        if (event === "approval_expired") setApproval(current => current?.id === data.id ? undefined : current);
        if (event === "chunk" && data.content?.trim()) setPendingReply(undefined);
        if (event === "chunk") setMessages(previous => previous.map(item => item.id === active ?
          { ...item, text: item.text + data.content, thinking: item.thinking + data.thinking } : item));
        if (event === "failure") { setError(data.error); restored = true; }
        if (event === "done") {
          finished = true;
          setMessages(previous => previous.map(item => item.id === active ? { ...item, state: data.state } : item));
        }
      });
    } catch (error) { showError(error); }
    finally {
      setPendingReply(undefined);
      setApproval(undefined);
      if (!finished && active) setMessages(previous => previous.map(item => item.id === active ? { ...item, state: "interrupted" } : item));
      if (!temporary && chatId.current) {
        try {
          const current = await api<Chat & { messages: Message[] }>(`/chats/${chatId.current}`);
          setChat(current); setMessages(current.messages); setLeaf(current.leaf); await reloadChats();
        } catch (error) { if (!restored) showError(error); }
      }
      setRunning(false); setStopping(false);
    }
  }

  async function stop() {
    if (!chatId.current || stopping) return;
    setStopping(true);
    try { await api("/stop", "POST", { id: chatId.current }); }
    catch (error) { setStopping(false); showError(error); }
  }

  async function files(event: ChangeEvent<HTMLInputElement>) {
    try {
      const selected = Array.from(event.target.files || []);
      if (selected.length + attachments.length > 6) throw new Error("Attach up to six text files.");
      const loaded = await Promise.all(selected.map(async file => {
        if (file.size > 90000) throw new Error(`${file.name} exceeds the 90 KB limit.`);
        const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
        if (text.includes("\0")) throw new Error(`${file.name} is not a text file.`);
        return { name: file.name, text };
      }));
      setAttachments(previous => [...previous, ...loaded]);
    } catch (error) { showError(error); }
    finally { event.target.value = ""; }
  }

  function selectBranch(sibling: Message) {
    if (running) return;
    let next = sibling;
    for (;;) {
      const child = messages.findLast(message => message.parent === next.id);
      if (!child) break;
      next = child;
    }
    setLeaf(next.id);
    if (chat) void changeChat(chat, { leaf: next.id }).catch(showError);
  }

  function exportChat() {
    const blob = new Blob([JSON.stringify({ title: chat?.title ?? "Temporary chat", leaf, messages }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a"); link.href = url; link.download = "colab-chat.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const label = connected ? "GPU connected"
    : status.setupDetail ? "Preparing Colab runtime"
    : status.phase === "browser-approval" ? "Waiting for browser approval"
    : status.preparing ? "Starting Colab MCP"
    : "Colab disconnected";
  return <div className={`app ${sidebar ? "sidebar-open" : ""}`}>
    <button className="mobile-scrim" aria-label="Close sidebar" onClick={() => setSidebar(false)} />
    <aside className="sidebar" aria-label="Conversations">
      <div className="brand"><span className="brand-mark"><CircuitBoard size={21} /></span><strong>Colab Chat</strong>
        <Button className="icon mobile-close" title="Close sidebar" onClick={() => setSidebar(false)}><X size={18} /></Button></div>
      <Button className="new-chat primary" onClick={() => reset()} disabled={running}><Plus size={19} /> New chat</Button>
      <label className="search"><Search size={16} /><input value={query} placeholder="Search history" onChange={event => setQuery(event.target.value)} aria-label="Search history" /></label>
      <nav className="history">
        {([["Pinned", chats.filter(item => item.pinned)], ["History", chats.filter(item => !item.pinned)]] as const)
          .filter(([title, items]) => title === "History" || items.length).map(([title, items]) => <div className="history-group" key={title}>
            <h2>{title}</h2>
            {items.length === 0 && <p className="empty-history">{query ? "No matching conversations" : "Your chats will appear here."}</p>}
            {items.map(item => <div className={`history-row ${chatId.current === item.id ? "selected" : ""}`} key={item.id}>
              <Button className="history-title" onClick={() => void open(item)} disabled={running}><MessageSquare size={15} /><span>{item.title}</span></Button>
              <div className="history-actions">
                <Button className="icon" title={item.pinned ? "Unpin" : "Pin"} onClick={() => void changeChat(item, { pinned: !item.pinned }).catch(showError)}><Pin size={13} /></Button>
                <Button className="icon" title="Rename" onClick={() => {
                  const title = prompt("Conversation name", item.title); if (title?.trim()) void changeChat(item, { title }).catch(showError);
                }}><Pencil size={13} /></Button>
                <Button className="icon" disabled={running} title="Delete" onClick={() => {
                  if (confirm(`Delete “${item.title}”?`)) void api(`/chats/${item.id}`, "DELETE").then(() => {
                    if (chatId.current === item.id) reset(); return reloadChats();
                  }).catch(showError);
                }}><Trash2 size={13} /></Button>
              </div>
            </div>)}
          </div>)}
      </nav>
      <div className="sidebar-bottom">
        <Button className="nav-item" onClick={() => setPanel("models")}><Library size={17} /> Model library</Button>
        <Button className="nav-item" onClick={() => setPanel("metrics")}><Activity size={17} /> GPU dashboard</Button>
        <Button className="nav-item" onClick={() => setPanel("settings")}><Settings2 size={17} /> Settings</Button>
        <Button className="connection" onClick={() => setPanel("connect")}><span className={`dot ${connected ? "online" : status.preparing ? "waiting" : ""}`} />
          {label}<ArrowUpRight size={14} /></Button>
      </div>
    </aside>

    <main className="main">
      <header className="toolbar">
        <div className="toolbar-left">
          <Button className="icon" title="Toggle sidebar" onClick={() => setSidebar(!sidebar)}><Menu size={19} /></Button>
          <div className="toolbar-model"><Cpu size={17} /><select aria-label="Chat model" value={activeModel} disabled={running || !connected}
            onChange={event => void selectModel(event.target.value)}>
            {!imageMode && !models.some(model => model.name === activeModel) && <option value={activeModel}>{activeModel ? shortModel(activeModel) : "Select model"}</option>}
            {models.map(model => <option key={model.name} value={model.name}>{shortModel(model.name)}</option>)}
            <option value={imageModel}>SD-Turbo · Image</option>
          </select></div>
        </div>
        <div className="toolbar-right">
          <Button className={temporary ? "selected" : ""} disabled={running} onClick={() => reset(!temporary)}><GitBranch size={15} /><span>Temporary chat</span></Button>
          {messages.length > 0 && <Button className="icon" title="Export conversation" onClick={exportChat}><Download size={17} /></Button>}
          <Button className="icon" title={dark ? "Light mode" : "Dark mode"} onClick={() => setDark(!dark)}>{dark ? <Sun size={18} /> : <Moon size={18} />}</Button>
        </div>
      </header>

      <div className={`chat-scroll ${!path.length ? "empty" : ""}`} ref={scroll} onScroll={event => {
        const target = event.currentTarget; followTail.current = target.scrollHeight - target.scrollTop - target.clientHeight < 120;
      }}>
        {!path.length && <div className="welcome">
          <span className="welcome-mark"><CircuitBoard strokeWidth={1.45} size={34} /></span>
          <h1>What are we working on?</h1>
          <p>Your chat history stays on this Mac. Models run on your Colab GPU.</p>
          {!connected && <Button className="primary" disabled={status.preparing} onClick={() => setPanel("connect")}><Cloud size={17} />
            {status.preparing ? "Connecting…" : "Connect to Colab"}</Button>}
          {connected && !imageMode && !models.length && <Button className="primary" onClick={() => setPanel("models")}><Library size={17} /> Browse models</Button>}
          <div className="suggestions">{(imageMode ? imagePrompts : agentMode === "chat" ? prompts : workspacePrompts).map(({ title, text, icon: Icon }) => <Button key={title} onClick={() => { setDraft(text); composer.current?.focus(); }}>
            <Icon size={17} />{title}<ArrowUpRight size={14} /></Button>)}</div>
        </div>}
        {path.length > 0 && <div className="transcript">
          {path.map(message => {
            const siblings = messages.filter(item => item.parent === message.parent && item.role === message.role);
            const index = siblings.findIndex(item => item.id === message.id);
            const live = running && message.state === "running";
            return <article className={`message ${message.role}`} key={message.id}>
              {message.role === "assistant" && <span className="avatar"><CircuitBoard size={18} /></span>}
              <div className="message-content">
                {calls[message.id] && <ActivityLog calls={calls[message.id]} />}
                {message.thinking && <details className="thinking"><summary>Model thinking</summary><Markdown text={message.thinking} dark={dark} live={live} /></details>}
                {message.role === "assistant" ? <Markdown text={message.text} dark={dark} live={live} />
                  : <div className="user-text">{message.text}</div>}
                {live && !approval && (stopping ? <span role="status">Stopping…</span>
                  : pendingReply === message.id && (imageMode
                    ? <span className="thinking-status" role="status"><span className="thinking-orbit" aria-hidden="true" />{imageStatus}…</span>
                    : <ThinkingIndicator />))}
                {message.attachments.map((file, i) => file.jpeg ? <figure key={i} className="generated-image">
                  <img src={"data:image/jpeg;base64," + file.jpeg} width="512" height="512"
                    alt={"Generated image: " + (messages.find(item => item.id === message.parent)?.text ?? "SD-Turbo")} />
                  <figcaption>SD-Turbo · 512 × 512
                    <a href={"data:image/jpeg;base64," + file.jpeg} download={file.name}><Download size={15} /> Download</a>
                  </figcaption>
                </figure> : <span className="attachment" key={i}><Paperclip size={13} />{file.name}</span>)}
                {message.state !== "done" && message.state !== "running" && <small className="muted">{message.state}</small>}
                <div className="message-actions">
                  {message.text && <Button className="icon" title="Copy message" onClick={() => void navigator.clipboard.writeText(message.text)}><Copy size={15} /></Button>}
                  {message.role === "assistant" ? <Button className="icon" disabled={running || needsWorkspace} title="Regenerate as branch" onClick={() => void generate("regenerate", message.id)}><RotateCcw size={15} /></Button>
                    : <Button className="icon" disabled={running} title="Edit as branch" onClick={() => {
                      setEdit(message.id); setDraft(message.text); setAttachments(message.attachments); composer.current?.focus();
                    }}><Pencil size={15} /></Button>}
                  {siblings.length > 1 && <div className="branches" aria-label="Conversation branch">
                    <Button className="icon" title="Previous branch" disabled={running || index === 0} onClick={() => selectBranch(siblings[index - 1])}><ChevronLeft size={15} /></Button>
                    {index + 1}/{siblings.length}
                    <Button className="icon" title="Next branch" disabled={running || index === siblings.length - 1} onClick={() => selectBranch(siblings[index + 1])}><ChevronRight size={15} /></Button>
                  </div>}
                </div>
              </div>
            </article>;
          })}
        </div>}
      </div>

      <div className="composer-wrap">
        {(error || status.error) && <div className="error alert" role="alert">{error || status.error}
          <Button className="icon" title="Dismiss" onClick={() => { setError(""); setStatus(previous => ({ ...previous, error: "" })); }}><X size={16} /></Button></div>}
        {edit && <div className="edit-banner">Editing creates a new branch <Button title="Cancel edit" className="icon" onClick={() => { setEdit(undefined); setDraft(""); setAttachments([]); }}><X size={16} /></Button></div>}
        <form className="composer" onSubmit={event => { event.preventDefault(); void generate(edit ? "edit" : "send", edit); }}>
          {imageMode && <div className="edit-banner">512 × 512 · Text prompt only · First use installs Diffusers and downloads SD-Turbo in Colab.</div>}
          <WorkspaceField mode={agentMode} path={workspace} disabled={running} onChange={setWorkspace} />
          {attachments.length > 0 && <div className="attachments">{attachments.map((file, i) => <span className="attachment" key={i}><Paperclip size={14} />{file.name}
            <button type="button" aria-label={`Remove ${file.name}`} onClick={() => setAttachments(previous => previous.filter((_, index) => i !== index))}><X size={14} /></button></span>)}</div>}
          <textarea ref={composer} aria-label="Message" placeholder={imageMode ? "Describe the image you want to generate…" : agentMode === "chat" ? "Message Colab Chat…" : agentMode === "ask" ? "Ask about your workspace…" : "Describe a change to make…"} value={draft} maxLength={90000}
            onChange={event => setDraft(event.target.value)} onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault(); void generate(edit ? "edit" : "send", edit);
              }
            }} />
          <div className="composer-tools">
            <div className="tool-left">
              <select className="mode" aria-label="Chat mode" value={agentMode} disabled={running || imageMode}
                onChange={event => setAgentMode(event.target.value as AgentMode)}>
                <option value="chat">Chat</option>
                <option value="ask">Ask</option>
                <option value="agent">Agent</option>
              </select>
              <input type="file" ref={picker} multiple hidden onChange={event => void files(event)} />
              <Button type="button" className="icon attach" title="Attach text files" disabled={running || imageMode} onClick={() => picker.current?.click()}><Paperclip size={18} /></Button>
              <Button type="button" title="Choose a model" disabled={running} onClick={() => setPanel("models")}><Cpu size={15} /> {activeModel ? shortModel(activeModel) : "Model"}</Button>
              {modelThinking && <select aria-label="Thinking mode" disabled={running} value={String(supportedThinking ?? "")}
                onChange={event => {
                  const value = event.target.value;
                  const think = !value ? undefined : value === "true" ? true : value === "false" ? false : value as "low" | "medium" | "high";
                  void savePreferences({ ...preferences, current: { ...preferences.current, think } }).catch(showError);
                }}>
                <option value="">Thinking · default</option>
                {levelThinking ? <><option value="low">Thinking · low</option><option value="medium">Thinking · medium</option><option value="high">Thinking · high</option></>
                  : <><option value="true">Thinking · on</option><option value="false">Thinking · off</option></>}
              </select>}
            </div>
            {running ? <Button type="button" className="send" aria-label="Stop generation" title="Stop generation" disabled={stopping} onClick={() => void stop()}><Square size={15} fill="currentColor" /></Button>
              : <Button type="submit" className="send" aria-label="Send message" title="Send message" disabled={(imageMode && attachments.length > 0) || needsWorkspace || !connected || !activeModel || (!draft.trim() && !attachments.length)}><ArrowUp size={21} /></Button>}
          </div>
        </form>
        <div className="composer-footer"><span className={`dot ${connected ? "online" : ""}`} />{temporary ? "Temporary · " : ""}{connected ? "Colab MCP" : status.preparing ? "Waiting for Colab" : "Colab disconnected"}
          {connected && ` · ${preferences.delivery === "streaming" ? "Progressive responses" : "Complete responses"}`}</div>
      </div>
    </main>

    {approval && <ReviewChange key={approval.id} request={approval} workspace={workspace.trim()} stop={() => void stop()}
      resolved={() => setApproval(current => current?.id === approval.id ? undefined : current)} />}
    <Dialog name={panel === "models" ? "Model library" : panel === "metrics" ? "GPU dashboard" : panel === "settings" ? "Settings" : "Colab connection"}
      open={Boolean(panel)} close={() => setPanel(undefined)}>
      {panel === "models" && <Models models={models} ready={connected} selected={activeModel} onSelect={model => void selectModel(model)} reload={reloadModels} />}
      {panel === "metrics" && <Dashboard ready={connected} rate={preferences.rate} />}
      {panel === "settings" && <Settings preferences={preferences} save={savePreferences} dark={dark} toggleTheme={() => setDark(!dark)} />}
      {panel === "connect" && <div className="panel-body">
        <h3>{label}</h3>
        <p>{status.error || status.setupDetail || status.detail || "Use the official Colab browser connection, then attach a GPU runtime in the notebook."}</p>
        <p className="muted">To recover a saved notebook, open its command palette and choose Connect to a local Colab MCP server. Keep the connected notebook tab open.</p>
        <p className="muted">Use a Colab runtime eligible for external interfaces. For managed Colab, Google requires a positive compute-unit balance for this workflow. <a href="https://research.google.com/colaboratory/faq.html" target="_blank" rel="noreferrer">Colab usage policy</a></p>
        <div className="section-row">
          {status.phase !== "disconnected" && <Button disabled={running || status.preparing} onClick={() => void connect(true)}>Restart bridge</Button>}
          <Button className="primary" disabled={running || status.preparing} onClick={() => void connect()}><Cloud size={17} /> {connected ? "Recheck runtime" : "Connect to Colab"}</Button>
        </div>
      </div>}
    </Dialog>
  </div>;
}

createRoot(document.getElementById("root")!).render(<App />);

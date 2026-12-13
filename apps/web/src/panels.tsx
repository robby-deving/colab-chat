import { useEffect, useState } from "react";
import { Download, HardDrive, RefreshCw, Trash2, Unplug } from "lucide-react";
import { api, imageModel, size, sse, type Config, type Metrics, type Model, type ModelInfo, type Preferences } from "./api";
import { Button } from "./ui";

const catalog = [
  { model: "huihui_ai/qwen3-abliterated:1.7b", parameters: "1.7B", bytes: 1.1e9, context: "40K" },
  { model: "huihui_ai/qwen3-abliterated:4b", parameters: "4B", bytes: 2.5e9, context: "40K" },
  { model: "huihui_ai/qwen3-abliterated:8b", parameters: "8B", bytes: 5e9, context: "40K" },
  { model: "huihui_ai/qwen3-abliterated:14b", parameters: "14B", bytes: 9e9, context: "40K" },
  { model: "huihui_ai/qwen3-vl-abliterated:4b", parameters: "4B", bytes: 3.3e9, context: "256K" },
];

export function Models({ models, ready, selected, onSelect, reload }: {
  models: Model[]; ready: boolean; selected: string; onSelect: (model: string) => void; reload: () => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [custom, setCustom] = useState("");
  const [active, setActive] = useState("");
  const [working, setWorking] = useState("");
  const [info, setInfo] = useState<Record<string, ModelInfo>>({});
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [hardware, setHardware] = useState<Metrics["runtime"]>();
  useEffect(() => {
    if (ready) void api<Metrics>("/metrics").then(result => setHardware(result.runtime)).catch(() => {});
  }, [ready]);
  const free = hardware ? (hardware.vramTotal - hardware.vramUsed) * 1048576 : undefined;
  const candidate = free === undefined ? undefined : catalog.slice(0, 4).findLast(item => item.bytes * 1.8 < free && item.bytes * 1.25 < hardware!.diskTotal - hardware!.diskUsed);
  async function download(model: string) {
    setError(""); setActive(model); setProgress(0); setWorking("Verifying model tag");
    try {
      const verified = await api<{ size: number }>("/models/action", "POST", { action: "verify", model });
      if (hardware && verified.size > hardware.diskTotal - hardware.diskUsed) throw new Error("The Colab runtime has insufficient disk space.");
      await sse("/models/download", { model }, (event, data) => {
        if (event === "progress") {
          setWorking(data.status || "Downloading"); setProgress(data.total ? Math.min(100, data.completed / data.total * 100) : 0);
        }
        if (event === "failure") setError(data.error);
        if (event === "done") void reload();
      });
    } catch (err) { setError((err as Error).message); }
    finally { setActive(""); setWorking(""); }
  }
  async function action(name: string, action: "inspect" | "delete" | "unload") {
    setError("");
    try {
      const result = await api<ModelInfo>("/models/action", "POST", { model: name, action });
      if (action === "inspect") setInfo(previous => ({ ...previous, [name]: result }));
      else await reload();
    } catch (err) { setError((err as Error).message); }
  }
  return <div className="panel-body">
    {error && <p role="alert" className="error">{error}</p>}
    {active && <div className="model-progress"><strong>{active}</strong><span>{working}</span><progress value={progress} max={100} /></div>}
    <div className="section-row"><h3>Installed in Colab</h3><Button className="icon" disabled={!ready} onClick={() => void reload().catch(err => setError(err.message))} title="Refresh"><RefreshCw size={16} /></Button></div>
    <div className="model-row">
      <div><strong>SD-Turbo · Image generation</strong>
        <small>512 × 512 · Diffusers · Downloads weights on the first prompt in Colab.</small></div>
      <Button disabled={!ready || selected === imageModel} onClick={() => onSelect(imageModel)}>
        {selected === imageModel ? "Selected" : "Use"}</Button>
    </div>
    {!models.length && <p className="muted">{ready ? "Download a model to start chatting." : "Connect a Colab GPU runtime to list models."}</p>}
    {models.map(model => <div className="model-row" key={model.name}>
      <div><strong>{model.name}</strong><small>{model.details?.parameter_size} · {model.details?.quantization_level} · {size(model.size)} · est. VRAM {size(model.size * 1.5)}
        {info[model.name]?.context ? ` · ${info[model.name].context?.toLocaleString()} context` : ""}</small></div>
      <div className="row-actions">
        <Button onClick={() => void action(model.name, "inspect")}>Details</Button>
        <Button onClick={() => onSelect(model.name)} disabled={selected === model.name}>{selected === model.name ? "Selected" : "Use"}</Button>
        <Button className="icon" title="Unload model" onClick={() => void action(model.name, "unload")}><Unplug size={15} /></Button>
        <Button className="icon" title="Delete model" onClick={() => { if (confirm(`Delete ${model.name} from Colab?`)) void action(model.name, "delete"); }}><Trash2 size={15} /></Button>
      </div>
    </div>)}
    <h3>Discover models</h3>
    {candidate && <p className="muted">Fits the current GPU and disk estimate: {candidate.model}</p>}
    <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search the abliterated model catalog" aria-label="Search model catalog" />
    {catalog.filter(item => item.model.includes(query.toLowerCase())).map(item => <div className="model-row" key={item.model}>
      <div><strong>{item.model}</strong><small>{item.parameters} · {size(item.bytes)} · {item.context} context · est. VRAM {size(item.bytes * 1.5)}</small></div>
      <Button className="icon" title={`Download ${item.model}`} disabled={!ready || Boolean(active) || models.some(model => model.name === item.model)} onClick={() => void download(item.model)}><Download size={17} /></Button>
    </div>)}
    <form className="inline-form" onSubmit={event => { event.preventDefault(); void download(custom.trim()); }}>
      <input value={custom} onChange={event => setCustom(event.target.value)} required placeholder="namespace/model:tag" aria-label="Ollama model identifier" />
      <Button type="submit" disabled={!ready || Boolean(active)}>Verify & download</Button>
    </form>
  </div>;
}

const numeric = [
  ["temperature", "Temperature", 0, 2, .05], ["top_p", "Top P", 0, 1, .05], ["top_k", "Top K", 0, 1000, 1],
  ["num_ctx", "Context length", 512, 262144, 1], ["num_predict", "Maximum output tokens", 1, 32768, 1],
  ["repeat_penalty", "Repeat penalty", 0, 3, .05], ["seed", "Seed", 0, 2147483647, 1],
] as const;

export function Settings({ preferences, save, dark, toggleTheme }: {
  preferences: Preferences; save: (value: Preferences) => Promise<void>; dark: boolean; toggleTheme: () => void;
}) {
  const [draft, setDraft] = useState(preferences);
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const current = (config: Config) => setDraft({ ...draft, current: config });
  return <form className="panel-body" onSubmit={event => {
    event.preventDefault(); void save(draft).then(() => setMessage("Settings saved.")).catch(error => setMessage(error.message));
  }}>
    <div className="section-row"><h3>Appearance</h3><Button type="button" onClick={toggleTheme}>{dark ? "Use light mode" : "Use dark mode"}</Button></div>
    <h3>Generation</h3>
    <div className="settings-grid">{numeric.map(([key, label, min, max, step]) => <label key={key}>{label}
      <input type="number" min={min} max={max} step={step} placeholder="Model default" value={draft.current.options[key] ?? ""}
        onChange={event => {
          const options = { ...draft.current.options }; if (event.target.value === "") delete options[key];
          else options[key] = Number(event.target.value); current({ ...draft.current, options });
        }} /></label>)}
      <label>Delivery<select value={draft.delivery} onChange={event => setDraft({ ...draft, delivery: event.target.value as Preferences["delivery"] })}>
        <option value="streaming">Progressive via MCP</option><option value="complete">Complete response</option>
      </select></label>
    </div>
    <label>System prompt<textarea rows={3} maxLength={30000} value={draft.current.system || ""} onChange={event => current({ ...draft.current, system: event.target.value })} placeholder="Model default" /></label>
    <label>Estimated compute units per hour<input type="number" min="0" max="10000" step="any" value={draft.rate}
      onChange={event => setDraft({ ...draft, rate: Number(event.target.value) })} /></label>
    <h3>Presets</h3>
    <div className="inline-form"><input value={name} maxLength={40} onChange={event => setName(event.target.value)} placeholder="Preset name" aria-label="Preset name" />
      <Button type="button" disabled={!name.trim() || draft.presets.length >= 25} onClick={() => {
        setDraft({ ...draft, presets: [...draft.presets.filter(preset => preset.name !== name.trim()), { name: name.trim(), value: draft.current }] }); setName("");
      }}>Add preset</Button></div>
    {draft.presets.map(preset => <div className="model-row" key={preset.name}><strong>{preset.name}</strong><div className="row-actions">
      <Button type="button" onClick={() => current(preset.value)}>Load</Button>
      <Button type="button" title="Remove preset" className="icon" onClick={() => setDraft({ ...draft, presets: draft.presets.filter(item => item !== preset) })}><Trash2 size={15} /></Button>
    </div></div>)}
    <div className="section-row"><span role="status">{message}</span><Button className="primary" type="submit">Save settings</Button></div>
  </form>;
}

export function Dashboard({ ready, rate }: { ready: boolean; rate: number }) {
  const [metrics, setMetrics] = useState<Metrics>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function refresh() {
    setLoading(true); setError("");
    try { setMetrics(await api<Metrics>("/metrics")); }
    catch (err) { setError((err as Error).message); }
    finally { setLoading(false); }
  }
  useEffect(() => { if (ready) void refresh(); }, [ready]);
  const runtime = metrics?.runtime;
  const generation = metrics?.generation;
  const values = runtime ? [
    ["GPU utilization", runtime.utilization == null ? "—" : `${runtime.utilization}%`],
    ["VRAM", `${runtime.vramUsed} / ${runtime.vramTotal} MiB`],
    ["GPU temperature", runtime.temperature == null ? "—" : `${runtime.temperature} °C`],
    ["RAM available", size(runtime.ramAvailable)], ["Disk usage", `${size(runtime.diskUsed)} / ${size(runtime.diskTotal)}`],
    ["Runtime uptime", `${(runtime.uptime / 3600).toFixed(2)} h`],
    ["Last generation", generation ? `${(generation.durationMs / 1000).toFixed(2)} s` : "—"],
    ["Time to first token", generation?.firstTokenMs == null ? "—" : `${Math.round(generation.firstTokenMs)} ms`],
    ["Tokens per second", generation?.tokensPerSecond?.toFixed(1) ?? "—"],
    ["Estimated compute units", rate ? (runtime.uptime / 3600 * rate).toFixed(2) : "Set hourly rate"],
  ] : [];
  return <div className="panel-body"><div className="section-row"><h3>{runtime?.gpu || "Colab runtime"}</h3>
    <Button disabled={!ready || loading} onClick={() => void refresh()}><RefreshCw size={15} /> Refresh</Button></div>
    {error && <p role="alert" className="error">{error}</p>}
    {!runtime && <p className="muted">{ready ? "Reading GPU metrics…" : "Connect a Colab GPU runtime to view hardware metrics."}</p>}
    <div className="metric-grid">{values.map(([name, value]) => <div key={name}><small>{name}</small><strong>{value}</strong></div>)}</div>
    {runtime && <><p className="muted">Estimate uses runtime uptime × your hourly rate. Actual billing appears in Google Colab.</p>
      <h3>Loaded models</h3>
      {runtime.loaded.length ? runtime.loaded.map(model => <p className="model-row" key={model.name}><HardDrive size={16} /> {model.name}<small>{size(model.size_vram)} VRAM</small></p>) : <p className="muted">No models loaded.</p>}</>}
  </div>;
}

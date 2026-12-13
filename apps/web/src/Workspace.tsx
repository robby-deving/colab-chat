import { useState } from "react";
import { FolderOpen } from "lucide-react";
import { api } from "./api";
import { Button, Dialog } from "./ui";

export type AgentMode = "chat" | "ask" | "agent";
export type ToolCall = { name: string; detail: string };
export type Approval = ToolCall & { id: string };

export function WorkspaceField({ mode, path, disabled, onChange }: {
  mode: AgentMode; path: string; disabled: boolean; onChange: (value: string) => void;
}) {
  if (mode === "chat") return null;
  return <div className="workspace">
    <label><FolderOpen size={16} /> Workspace
      <input value={path} onChange={event => onChange(event.target.value)} placeholder="/Users/you/projects/my-app"
        disabled={disabled} spellCheck={false} autoComplete="off" aria-describedby="workspace-hint" />
    </label>
    <small id="workspace-hint">
      {!path.trim().startsWith("/") && "Enter an absolute folder path. "}
      {mode === "ask" ? "Read only." : "Review each edit before it runs."} File excerpts go to Colab.
    </small>
  </div>;
}

export function ActivityLog({ calls }: { calls: ToolCall[] }) {
  const last = calls.at(-1)!;
  return <details className="thinking activity-log">
    <summary aria-live="polite">{calls.length} tool {calls.length === 1 ? "call" : "calls"} · {last.name} {last.detail}</summary>
    <ol>{calls.map((call, i) => <li key={i}><strong>{call.name}</strong> {call.detail}</li>)}</ol>
  </details>;
}

export function ReviewChange({ request, workspace, resolved, stop }: {
  request: Approval; workspace: string; resolved: () => void; stop: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function decide(allow: boolean) {
    if (pending) return;
    setPending(true);
    try {
      await api(`/approvals/${encodeURIComponent(request.id)}`, "POST", { allow });
      resolved();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setPending(false);
    }
  }
  return <Dialog open name="Review workspace change" close={() => void decide(false)}>
    <div className="panel-body review">
      <h3>{request.name}</h3>
      <p className="muted">{workspace}</p>
      <pre tabIndex={0}>{request.detail}</pre>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="section-row">
        <Button disabled={pending} onClick={stop}>Stop agent</Button>
        <div className="row-actions">
          <Button disabled={pending} onClick={() => void decide(false)}>Deny</Button>
          <Button className="primary" disabled={pending} onClick={() => void decide(true)}>Allow once</Button>
        </div>
      </div>
    </div>
  </Dialog>;
}

import { randomUUID } from "node:crypto";

export type Publish = (event: string, data: unknown) => void;

export class Approvals {
  private pending = new Map<string, (allow: boolean) => void>();

  decide(id: string, allow: boolean) {
    const finish = this.pending.get(id);
    if (!finish) throw new Error("This approval is no longer pending.");
    finish(allow);
  }

  request(name: string, detail: string, send: Publish, signal: AbortSignal, timeout = 180_000) {
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise<boolean>(resolve => {
      const expire = () => {
        finish(false);
        send("approval_expired", { id });
      };
      const timer = setTimeout(expire, timeout);
      const finish = (allow: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", expire);
        this.pending.delete(id);
        resolve(allow);
      };
      signal.addEventListener("abort", expire, { once: true });
      this.pending.set(id, finish);
      send("approval", { id, name, detail });
    });
  }
}

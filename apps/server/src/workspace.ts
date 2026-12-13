import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";

export type Change = { path: string; oldText: string; newText: string; create: boolean };
const path = z.string().min(1).max(1024);
const folder = path.optional();
const pattern = z.string().min(1).max(256);
const snippet = z.string().max(12_000).refine(value => !value.includes("\0"));
const definitions = {
  list_directory: ["List immediate entries. Defaults to workspace root.", z.strictObject({ path: folder })],
  find_files: ["Find files by case-insensitive literal path substring under a directory.", z.strictObject({ path: folder, pattern })],
  search_code: ["Search text files under a directory for a case-sensitive literal string.", z.strictObject({ path: folder, pattern })],
  read_file: ["Read numbered lines of a relative file, 1-based inclusive. Defaults to 150 lines. startColumn is a 1-based UTF-16 offset on the first requested line only.", z.strictObject({
    path, startColumn: z.int().positive().optional(), startLine: z.int().positive().optional(), endLine: z.int().positive().optional(),
  })],
  replace_text: ["Replace one unique exact snippet after user approval. Omit line numbers from text.", z.strictObject({
    path, oldText: snippet.refine(value => value.length > 0), newText: snippet,
  })],
  create_file: ["Create a new text file in an existing folder after user approval.", z.strictObject({ path, newText: snippet })],
} as const;

const excluded = /^(?:\.|node_modules$|dist$|build$|vendor$|target$|__pycache__$|id_(?:rsa|ecdsa|ed25519)|.*(?:secret|credential|password|private[_-]?key)|.*\.(?:pem|key|p12|pfx|jks|env|sqlite|db)(?:\.|$))/i;
const allowed = (name: string) => !excluded.test(name) && !/[\\\p{Cc}\p{Cf}]/u.test(name);
const MB = 1024 * 1024;
const limit = 10_000;
class ToolError extends Error {}

export async function openWorkspace(directory: string, mode: "ask" | "agent", approve?: (change: Change) => Promise<boolean>, signal?: AbortSignal) {
  if (!isAbsolute(directory)) throw new Error("Choose an absolute workspace directory.");
  const root = await realpath(directory);
  if (dirname(root) === root || !(await lstat(root)).isDirectory()) throw new Error("Select a project folder.");
  const tools = Object.entries(definitions).filter(([name]) =>
    mode === "agent" || (name !== "replace_text" && name !== "create_file")
  ).map(([name, [description, schema]]) => ({
    type: "function" as const,
    function: { name, description, parameters: z.toJSONSchema(schema, { target: "draft-7" }) },
  }));

  async function resolvePath(input: string, create = false) {
    if (isAbsolute(input)) throw new ToolError("Use a workspace-relative path.");
    const parts = input.split("/").filter(part => part && part !== ".");
    if (!parts.every(allowed) || (create && !parts.length)) throw new ToolError("Restricted workspace path.");
    const file = join(root, ...parts);
    const check = create ? dirname(file) : file;
    if (await realpath(check) !== check) throw new ToolError("Symbolic links are restricted.");
    return file;
  }

  async function load(file: string, budget: number) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw new ToolError("Expected a regular file without hard links.");
      if (stat.size > budget) throw new ToolError("File exceeds the read limit.");
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) throw new ToolError("File changed during read.");
        offset += bytesRead;
      }
      if (bytes.includes(0)) throw new ToolError("Expected UTF-8 text.");
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return { text, stat };
    } finally {
      await handle.close();
    }
  }

  async function inspect(name: string, args: { path?: string; pattern?: string; startLine?: number; startColumn?: number; endLine?: number }) {
    const start = await resolvePath(args.path ?? ".");
    let output = "";
    let resume = "";
    let visited = 0;
    let remaining = 32 * MB;
    let skipped = 0;
    function add(line: string) {
      output += line.slice(0, limit - output.length) + "\n";
      return output.length >= limit;
    }
    function lines(text: string, prefix = "") {
      let line = 0;
      for (let offset = 0; offset < text.length;) {
        const next = text.indexOf("\n", offset);
        const value = text.slice(offset, next < 0 ? text.length : next);
        offset = next < 0 ? text.length : next + 1;
        line++;
        if (line < (args.startLine ?? 1) || (args.pattern && !value.includes(args.pattern))) continue;
        if (prefix) {
          if (add(prefix + line + ": " + value)) return true;
          continue;
        }
        const first = args.startLine ?? 1;
        const column = line === first ? (args.startColumn ?? 1) - 1 : 0;
        if (column > value.length || /[\uDC00-\uDFFF]/.test(value.charAt(column))) throw new ToolError("Invalid startColumn.");
        const label = line + ": ";
        let end = column + Math.max(0, limit - output.length - label.length - 1);
        if (end < value.length) {
          // Keep the continuation at a Unicode code point boundary.
          if (/[\uDC00-\uDFFF]/.test(value.charAt(end))) end--;
          if (end > column) add(label + value.slice(column, end));
          resume = "Continue with startLine=" + line + ", startColumn=" + (end + 1) + ".";
          return true;
        }
        add(label + value.slice(column));
        if (line === (args.endLine ?? first + 149)) {
          if (offset < text.length && !args.endLine) resume = "Continue with startLine=" + (line + 1) + ".";
          return !!resume;
        }
      }
      return false;
    }
    async function walk(dir: string, depth: number): Promise<boolean> {
      if (depth > 32) { skipped++; return false; }
      const entries = await opendir(dir);
      for await (const entry of entries) {
        signal?.throwIfAborted();
        if (++visited > 5000) return true;
        if (!allowed(entry.name) || !(entry.isFile() || entry.isDirectory())) continue;
        const file = join(dir, entry.name);
        const key = relative(root, file);
        if (name === "list_directory") {
          if (add(key + (entry.isDirectory() ? "/" : ""))) return true;
        } else if (entry.isDirectory()) {
          if (await walk(await resolvePath(key), depth + 1)) return true;
        } else if (name === "find_files") {
          if (key.toLowerCase().includes(args.pattern!.toLowerCase()) && add(key)) return true;
        } else {
          try {
            const size = (await lstat(file)).size;
            if (size > remaining) { skipped++; continue; }
            remaining -= size;
            const { text } = await load(await resolvePath(key), size);
            if (lines(text, key + ":")) return true;
          } catch { skipped++; }
        }
      }
      return false;
    }
    if (name === "read_file" && (args.endLine ?? Infinity) < (args.startLine ?? 1)) throw new ToolError("Invalid line range.");
    const truncated = name === "read_file" ? lines((await load(start, 64 * MB)).text) : await walk(start, 0);
    return (output || "No results.") + (truncated ? "\n[Truncated. " + (resume || "Narrow the request.") + "]" : "") +
      (skipped ? "\n[Skipped " + skipped + " entries due to size, format or access limits.]" : "");
  }

  async function edit(change: Change) {
    const file = await resolvePath(change.path, change.create);
    const original = change.create ? null : await load(file, 16 * MB);
    const text = original?.text ?? "";
    const index = text.indexOf(change.oldText);
    if (index < 0 || index !== text.lastIndexOf(change.oldText)) throw new ToolError("Expected one unique match.");
    const next = text.slice(0, index) + change.newText + text.slice(index + change.oldText.length);
    if (!await approve?.({ ...change })) return "Edit denied.";
    await resolvePath(change.path, change.create);
    const target = original ? join(dirname(file), "." + randomUUID()) : file;
    signal?.throwIfAborted();
    const handle = await open(target, "wx", 0o600);
    try {
      await handle.writeFile(next, { signal });
      if (original) {
        await handle.chmod(original.stat.mode & 0o777);
        const current = await load(await resolvePath(change.path), 16 * MB);
        if (current.stat.ino !== original.stat.ino || current.text !== text) throw new ToolError("File changed since approval was requested.");
        signal?.throwIfAborted();
        await rename(target, file);
      }
    } catch (error) {
      await unlink(target).catch(() => {});
      throw error;
    } finally { await handle.close(); }
    return "Saved " + change.path;
  }

  async function execute(name: string, args: unknown): Promise<string> {
    try {
      if (!tools.some(tool => tool.function.name === name)) throw new ToolError("Tool unavailable.");
      signal?.throwIfAborted();
      if (name === "create_file" || name === "replace_text") {
        const result = definitions[name][1].safeParse(args);
        if (!result.success) throw new ToolError("Invalid edit arguments.");
        return await edit({ oldText: "", ...result.data, create: name === "create_file" });
      }
      const result = definitions[name as keyof typeof definitions][1].safeParse(args);
      if (!result.success) throw new ToolError("Invalid arguments. Check the tool schema.");
      const data = result.data;
      return await inspect(name, data);
    } catch (error) {
      return "Error: " + (error instanceof ToolError ? error.message : "Check the relative path, permissions and UTF-8 encoding.");
    }
  }
  return { root, tools, execute };
}

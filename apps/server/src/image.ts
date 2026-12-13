import { follow, type Remote } from "./jobs.ts";

export const imageModel = "stabilityai/sd-turbo";

export async function generateImage(remote: Remote, prompt: string, signal: AbortSignal, progress: (label: string) => void) {
  signal.throwIfAborted();
  const { id } = await remote.invoke<{ id: string }>("image", { model: imageModel, prompt });
  let encoded = "";
  let status = "";
  try {
    const result = await follow(remote, id, poll => {
      signal.throwIfAborted();
      if (poll.progress && poll.progress.status !== status) {
        status = poll.progress.status;
        progress(status);
      }
      for (const chunk of poll.chunks) {
        encoded += chunk.content;
        if (encoded.length > 1_400_000) throw new Error("Image exceeds the transfer limit.");
      }
    }, signal);
    signal.throwIfAborted();
    if (result.state !== "done") throw new Error(result.error || "Image generation stopped.");
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded || bytes.length < 5 || bytes.readUIntBE(0, 3) !== 0xffd8ff ||
        bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) throw new Error("Incomplete image from Colab.");
    return { name: "sd-turbo.jpg", text: "", jpeg: encoded };
  } catch (error) {
    if (!signal.aborted) await remote.invoke("cancel", { id }).catch(() => {});
    throw error;
  }
}

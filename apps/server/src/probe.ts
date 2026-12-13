import { Colab } from "./mcp.ts";
import { follow } from "./jobs.ts";

const colab = new Colab();
try {
  await colab.start();
  console.log("Official MCP tools:", colab.status().tools);
  if (process.argv.includes("--connect") || process.argv.includes("--smoke")) {
    console.log("Approve the connection in the Colab browser tab and attach the GPU runtime.");
    await colab.connect();
    console.log("Notebook tools:", colab.status().tools);
    const result = await colab.bootstrap();
    console.log("Remote GPU probe:", result);
  }
  if (process.argv.includes("--smoke")) {
    const { id } = await colab.invoke<{ id: string }>("install", {});
    const install = await follow(colab, id, () => {});
    if (install.state !== "done") throw new Error(install.error || "Ollama install failed.");
    const { models } = await colab.invoke<{ models: Array<{ name: string }> }>("models", {});
    const requested = process.argv.find(arg => arg.startsWith("--model="))?.slice(8);
    const model = requested ?? models.find(item => /abliterat|obliterat/i.test(item.name))?.name ?? "huihui_ai/qwen3-abliterated:1.7b";
    if (!models.some(item => item.name === model)) {
      console.log("Downloading to Colab:", model);
      const initiated = await colab.invoke<{ id: string }>("download", { model });
      let last = "";
      const pull = await follow(colab, initiated.id, poll => {
        if (poll.progress && poll.progress.status !== last) {
          last = poll.progress.status;
          console.log(last);
        }
      });
      if (pull.state !== "done") throw new Error(pull.error || "Remote download failed.");
    }
    const job = await colab.invoke<{ id: string }>("generate", {
      model, messages: [{ role: "user", content: "Write a numbered list of 25 cities with one short sentence about each." }],
      options: { num_predict: 384 },
    });
    let increments = 0;
    let beforeCompletion = false;
    let answer = "";
    let peakGpu = 0;
    let samples = true;
    const measure = async () => {
      while (samples) {
        const snapshot = await colab.invoke<{ utilization: number }>("metrics", {}).catch(() => null);
        peakGpu = Math.max(peakGpu, snapshot?.utilization ?? 0);
        if (samples) await new Promise(resolve => setTimeout(resolve, 600));
      }
    };
    const measuring = measure();
    try {
      const generated = await follow(colab, job.id, poll => {
        if (poll.chunks.length) {
          increments += 1;
          if (poll.state === "running") beforeCompletion = true;
          answer += poll.chunks.map(chunk => chunk.content).join("");
        }
      });
      if (generated.state !== "done" || !answer) throw new Error(generated.error || "The real inference test returned no answer.");
      const hardware = await colab.invoke<{ loaded: { name: string; size_vram: number }[] }>("metrics", {});
      console.log("Inference:", { characters: answer.length, increments, beforeCompletion, peakGpu, loaded: hardware.loaded, stats: generated.stats });
      if (!hardware.loaded.some(item => item.name === model && item.size_vram > 0)) throw new Error("The test model was not observed on the GPU.");
      if (!beforeCompletion) throw new Error("Inference succeeded on the GPU, but no token reached the client before completion.");
    } finally {
      samples = false;
      await measuring;
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Colab probe failed.");
  process.exitCode = 1;
} finally {
  await colab.close();
}

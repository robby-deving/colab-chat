# Colab Chat

Chat with open-weight models, explore a codebase, and generate images from a local web app on your Mac. Google Colab supplies the GPU. You run the app yourself and connect your own Google account.

| Mode | What you can do |
| --- | --- |
| **Chat** | Stream replies from Ollama, attach text files, and branch conversations. |
| **Ask** | Search a local project and read selected passages from large files. |
| **Agent** | Review and approve individual file edits before they are saved. |
| **SD-Turbo** | Turn a text prompt into a downloadable image. |

## Before you start

- **Mac** with Apple Silicon and Google Chrome. The browser launcher targets macOS.
- **Developer tools** including Git, Node.js 24 or newer, pnpm 10, and [uv](https://docs.astral.sh/uv/) for the `uvx` command.
- **Your own Google Colab account** with access to a GPU runtime. For managed Colab, use a paid plan with a positive compute-unit balance. This app uses an external web UI, which Google restricts on free runtimes. Check the [Colab usage policy](https://research.google.com/colaboratory/faq.html) before connecting. The app does not verify your balance.

You do not need Codex, a local Ollama installation, or a shared API key. Each person runs a separate copy. Never share account credentials, browser connection URLs, or a live runtime.

## Quick start

If you use Homebrew and need the command-line tools, install them with `brew install git node pnpm uv`. Check `node --version`, `pnpm --version`, and `uvx --version` before continuing.

Clone the repository in Terminal. If you downloaded the ZIP, extract it, open Terminal in the extracted folder, and start with the install command.

```sh
git clone https://github.com/robby-deving/colab-chat.git
cd colab-chat
pnpm install --frozen-lockfile
pnpm dev
```

1. Open [http://127.0.0.1:5173](http://127.0.0.1:5173) and select **Connect to Colab**.
2. Approve the browser connection in Chrome. In the notebook, choose **Runtime → Change runtime type**, select a GPU, and connect. Select **Recheck runtime** in the app if setup timed out.
3. Open **Model library**. Download a small text model, wait for it to finish, then select **Use**. Review the model card and license before downloading. Some catalog models have reduced safety filtering.
4. Send a first message, such as “Explain how this app connects to Colab.” Keep the notebook tab and Terminal open while you work.
5. When finished, stop the local servers with **Ctrl+C** and disconnect the GPU runtime in Colab to avoid further compute use.

## How it works

The Vite interface runs on port 5173 and the Fastify API runs on port 8787. Both bind to the local loopback address. The [official Colab MCP server](https://github.com/googlecolab/colab-mcp) connects to the notebook through Chrome. Temporary notebook cells run a Python bridge that calls Ollama inside Colab or starts a Diffusers image worker.

Regular conversations and generated images are stored in `.data/chat.sqlite` on your Mac. Prompts, selected history, text attachments, and workspace excerpts are sent to Colab. Keep private files out of the selected workspace. The local database is excluded from Git.

## Generating images

Select **SD-Turbo · Image** from the model picker and send a short description. The first prompt installs Diffusers dependencies and downloads [SD-Turbo](https://huggingface.co/stabilityai/sd-turbo) on the Colab GPU runtime. This consumes compute units and disk space. Unload other models in the model library if GPU memory is tight.

Images use a dedicated Diffusers worker with progress polling in either delivery mode. Each prompt generates one 512 × 512 JPEG without earlier conversation context, attachments, or workspace tools. Download it beneath the preview or regenerate to create a branch. Regular chats keep the image in local SQLite history and JSON exports. Temporary chats keep it in memory.

## Working with local projects

Select a downloaded model that supports tools. In the composer, switch from **Chat** to **Ask** or **Agent**, then paste the absolute path of a project folder on your Mac. For a large file, select its containing folder and mention the relative filename in the prompt. The paperclip still attaches small text files directly.

- **Ask** can list folders, find files by name, search for literal text, and read numbered ranges. Try “Trace how this project handles cancellation. Cite the files and lines.”
- **Agent** adds file creation and unique text replacements. Review the path and proposed text before allowing each edit. Denying, stopping, disconnecting or waiting three minutes declines a pending edit. Previously saved edits remain on disk. There is no terminal or test execution tool.
- **Chat** exposes no workspace tools. Switching conversations clears the selected workspace.

Choose a folder you trust and are comfortable sharing. The server reads files locally and sends tool results, including matching text and paths, through the notebook to Ollama. Hidden files, common secret filenames, links and several generated folders are excluded. These filters cannot detect embedded credentials or every sensitive file. Tool activity is temporary. Assistant replies can contain code and are saved with regular chats.

Workspace reads support UTF-8 files up to 64 MiB. Each read defaults to 150 lines and returns about 10,000 characters at most. The model can request additional lines or columns. Recursive searches scan up to 5,000 entries and 32 MiB of text. Replacements support files up to 16 MiB. Progressive delivery limits tool calls to 12,000 ASCII-escaped JSON characters per turn.

A request allows 16 rounds of up to eight tool calls each, then a final answer. Context defaults to 8,192 tokens, capped by the reported model limit. The server estimates usage, adjusts using Ollama prompt counts, reserves output space, and drops older exchanges or clips results as needed. Ollama performs tokenization. Increase context in Settings if the prompt and tool definitions do not fit. A search or partial read does not guarantee exhaustive coverage.

## Recovery

If the app is waiting for browser approval, use the new Colab tab opened by the app. In Chrome, allow local network access if prompted. If you previously blocked it, reset the Local network access permission for Colab in the site's settings and retry from the app. The app launches the official server on a single IPv4 loopback address to avoid a macOS issue where upstream can advertise one port and bind a different port for the other address family. [Upstream connection discussion](https://github.com/googlecolab/colab-mcp/discussions/84)

- After a kernel reset, attach a GPU again and select **Recheck runtime**. A fresh runtime may need to download the model again. The app keeps local history in `.data/chat.sqlite`.
- The official launcher opens a scratch notebook. To reattach a saved notebook, use that notebook's **Tools → Command palette → Connect to a local Colab MCP server** command with the connection information shown in the scratch workflow. Use the app's existing server session and avoid starting separate probes while the app is connected. [Official repository discussion on reconnecting a notebook](https://github.com/googlecolab/colab-mcp/issues/75)
- [Recovery notebook](colab/bootstrap.ipynb) contains the reusable Python bridge and GPU probe. The app can inject the same bridge through MCP during setup. If a browser or kernel disconnect leaves a temporary app cell in the notebook, remove that cell before saving or sharing the notebook.
- Progressive mode sends incrementally numbered Ollama chunks through bounded notebook polls and SSE. For a browser bridge that only reliably returns a complete cell result, select **Settings → Complete response**. Stop in that mode requests MCP cancellation. If the browser bridge does not honor it, interrupt the active cell in Colab.
- Attachments support UTF-8 text files. Prompts, system instructions, and selected chat context, including attached text for those messages, pass through Colab. Temporary chats live in app memory.

## Verification

```sh
pnpm test
uv run --no-project --with requests python -B -m unittest discover -s test -p '*_test.py'
pnpm build
```

The tests cover SQLite persistence, branches, context selection, safe serialization, sequence and cancellation handling, and dynamic MCP discovery and reconnection via a stdio fixture.

Run the remote GPU probe from a normal Mac terminal with the app stopped. The smoke test can consume Colab compute units and download a model in the attached runtime. It prints Ollama's generation statistics, whether chunks arrived before completion, sampled GPU utilization, and VRAM occupied by the loaded model.

```sh
pnpm probe --connect
pnpm probe --smoke
```

The application launches `uvx git+https://github.com/googlecolab/colab-mcp` on demand. An optional static adapter for Codex exposes status, connection, and GPU metrics through the running app. It reuses that session:

```toml
[mcp_servers.colab_chat]
command = "node"
args = ["/absolute/path/to/colab-chat/apps/server/src/codex-adapter.ts"]
```

The Codex configuration is optional. The standalone app handles MCP tool discovery and `notifications/tools/list_changed` itself. [Official Colab MCP repository](https://github.com/googlecolab/colab-mcp)

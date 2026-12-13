"""Runs inside a Google Colab GPU runtime."""

import base64
import json
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid

import requests

_OLLAMA = "http://127.0.0.1:11434"
_MODEL = re.compile(r"(?:[\w][\w.-]*/)?[\w][\w.-]*(?::[\w][\w.-]*)?", re.ASCII)
_JOB_LOCK = threading.RLock()
_JOBS = {}
_HTTP = threading.local()


def _session():
    if not hasattr(_HTTP, "session"):
        _HTTP.session = requests.Session()
        _HTTP.session.trust_env = False
    return _HTTP.session


def _ollama(path, data=None, stream=False, timeout=15, method=None):
    response = _session().request(
        method or ("GET" if data is None else "POST"), _OLLAMA + "/api/" + path,
        json=data, stream=stream, timeout=(5, timeout),
    )
    if not response.ok:
        with response:
            raise RuntimeError(response.text[:600])
    return response


def _metrics():
    import google.colab
    if not os.path.isdir("/content"):
        raise RuntimeError("Attach a hosted Google Colab GPU runtime before running setup.")
    if not shutil.which("nvidia-smi"):
        raise RuntimeError("Select a GPU in Colab using Runtime → Change runtime type.")
    result = subprocess.check_output([
        "nvidia-smi", "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
        "--format=csv,noheader,nounits",
    ], text=True, timeout=6)
    fields = result.splitlines()[0].split(", ")
    def number(value):
        return int(value) if value.isdigit() else None
    disk = shutil.disk_usage("/content")
    with open("/proc/meminfo") as ram, open("/proc/uptime") as uptime:
        available = re.search(r"^MemAvailable:\s+(\d+)", ram.read(), re.M)
        return dict(gpu=fields[0], vramUsed=number(fields[1]), vramTotal=number(fields[2]),
                    utilization=number(fields[3]), temperature=number(fields[4]),
                    ramAvailable=int(available[1]) * 1024 if available else None,
                    diskUsed=disk.used, diskTotal=disk.total, uptime=float(uptime.read().split()[0]))


def _stats(payload, model, first=None):
    count, elapsed = payload.get("eval_count", 0), payload.get("eval_duration", 0)
    return dict(tokens=count, promptTokens=payload.get("prompt_eval_count", 0),
                tokensPerSecond=count * 1e9 / elapsed if elapsed else None,
                firstTokenMs=first, durationMs=payload.get("total_duration", 0) / 1e6,
                model=model)


# A short-lived process releases GPU memory before the next text request.
_IMAGE_SCRIPT = """
import sys
import io
sys.stdout = sys.stderr
import torch
from diffusers import AutoPipelineForText2Image
pipe = AutoPipelineForText2Image.from_pretrained(
    "stabilityai/sd-turbo", torch_dtype=torch.float16, variant="fp16",
    use_safetensors=True,
).to("cuda")
result = pipe(prompt=sys.stdin.read(), num_inference_steps=2, guidance_scale=0.0,
              width=512, height=512)
if getattr(result, "nsfw_content_detected", None) and any(result.nsfw_content_detected):
    raise ValueError("Image blocked by model safety check.")
output = io.BytesIO()
result.images[0].convert("RGB").save(output, format="JPEG", quality=94)
sys.__stdout__.buffer.write(output.getvalue())
"""


def _render_image(job, prompt):
    import sys
    import tempfile
    def run(args, text, limit):
        with tempfile.TemporaryFile() as log:
            process = subprocess.Popen([sys.executable, *args], stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=log)
            deadline = time.monotonic() + limit
            try:
                while not job["cancel"].is_set():
                    if time.monotonic() > deadline:
                        raise RuntimeError("Image job timed out. Check the GPU and model download.")
                    try:
                        output, _ = process.communicate(text, timeout=1)
                        if process.returncode:
                            log.seek(max(0, log.tell() - 500))
                            raise RuntimeError(log.read().decode(errors="replace"))
                        return output
                    except subprocess.TimeoutExpired:
                        text = None
                return b""
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait()

    job["progress"] = dict(status="Preparing Diffusers", completed=0, total=2)
    run(["-m", "pip", "install", "-q", "diffusers>=0.30,<1", "transformers", "accelerate", "safetensors"], b"", 300)
    if job["cancel"].is_set():
        return b""
    job["progress"] = dict(status="Loading SD-Turbo and rendering", completed=1, total=2)
    return run(["-c", _IMAGE_SCRIPT], prompt.encode(), 900)


def _worker(job, action, data):
    started = time.monotonic()
    try:
        if action == "image":
            image = _render_image(job, data["prompt"])
            if not job["cancel"].is_set():
                if not image.startswith(b"\xff\xd8\xff") or len(image) > 1024 * 1024:
                    raise RuntimeError("Invalid or oversized image output.")
                encoded = base64.b64encode(image).decode("ascii")
                with _JOB_LOCK:
                    job["chunks"] = [dict(sequence=i // 11000, content=encoded[i:i+11000], thinking="")
                                     for i in range(0, len(encoded), 11000)]
                    job["progress"] = dict(status="Receiving image", completed=2, total=2)
        elif action == "install":
            metrics = _metrics()
            if not shutil.which("ollama"):
                if not shutil.which("zstd"):
                    for command in (["apt-get", "update"], ["apt-get", "install", "-y", "zstd"]):
                        subprocess.run(command, timeout=120, check=True, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL)
                installer = subprocess.check_output(
                    ["curl", "-fsSL", "https://ollama.com/install.sh"], timeout=60,
                )
                subprocess.run(["/bin/bash"], input=installer, check=True, timeout=600,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                _ollama("version", timeout=2).close()
            except requests.RequestException:
                with open("/tmp/colab-chat-ollama.log", "ab") as log:
                    subprocess.Popen(
                        ["ollama", "serve"], env={**os.environ, "OLLAMA_HOST": "127.0.0.1:11434",
                                                  "OLLAMA_NO_CLOUD": "1"},
                        start_new_session=True, stdout=log, stderr=log,
                    )
            for _ in range(30):
                try:
                    version = _ollama("version", timeout=2).json()
                    break
                except requests.RequestException:
                    time.sleep(1)
            else:
                raise RuntimeError("Ollama did not start. Inspect /tmp/colab-chat-ollama.log.")
            job["stats"] = {**metrics, **version}
        else:
            path = "pull" if action == "download" else "chat"
            with _ollama(path, {**data, "stream": True}, stream=True, timeout=180) as response:
                with _JOB_LOCK:
                    job["response"] = response
                    if job["cancel"].is_set():
                        job["state"] = "cancelled"
                        return
                digests = {}
                tool_calls = []
                complete = False
                for line in response.iter_lines(chunk_size=512):
                    if job["cancel"].is_set():
                        break
                    if not line:
                        continue
                    payload = json.loads(line)
                    if payload.get("error"):
                        raise RuntimeError(payload["error"])
                    if action == "download":
                        if payload.get("digest"):
                            digests[payload["digest"]] = (
                                payload.get("completed", 0), payload.get("total", 0),
                            )
                        with _JOB_LOCK:
                            job["progress"] = dict(status=payload.get("status"),
                                completed=sum(pair[0] for pair in digests.values()),
                                total=sum(pair[1] for pair in digests.values()))
                        complete = payload.get("status") == "success"
                    else:
                        message = payload.get("message", {})
                        if message.get("tool_calls"):
                            tool_calls.extend(message["tool_calls"])
                            if len(json.dumps(tool_calls, ensure_ascii=True)) > 12000:
                                raise RuntimeError("Tool calls exceed the notebook poll limit. Request smaller edits.")
                        content, thinking = message.get("content", ""), message.get("thinking", "")
                        with _JOB_LOCK:
                            if content or thinking:
                                if job["first"] is None:
                                    job["first"] = (time.monotonic() - started) * 1000
                                if len(job["chunks"]) >= 131072:
                                    raise RuntimeError("Output exceeds the notebook buffer limit.")
                                job["chunks"].append(dict(sequence=len(job["chunks"]), content=content,
                                                          thinking=thinking))
                            if payload.get("done"):
                                job["stats"] = _stats(payload, data["model"], job["first"])
                                job["tool_calls"] = tool_calls
                                complete = True
                    if complete:
                        break
                if not complete and not job["cancel"].is_set():
                    raise RuntimeError("Ollama closed the stream before completion.")
        with _JOB_LOCK:
            job["state"] = "cancelled" if job["cancel"].is_set() else "done"
    except Exception as error:
        with _JOB_LOCK:
            job["state"] = "cancelled" if job["cancel"].is_set() else "error"
            job["error"] = str(error)[:1000]
    finally:
        with _JOB_LOCK:
            job["response"] = None
            job["finished"] = time.monotonic()


def _close_stream(response):
    # urllib3's underlying socket can be shut down without waiting for a buffered read.
    connection = getattr(response.raw, "connection", None)
    sock = getattr(connection, "sock", None)
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
    response.close()


def _verify(model):
    name, _, tag = model.partition(":")
    if "/" not in name:
        name = "library/" + name
    req = urllib.request.Request(
        "https://registry.ollama.ai/v2/" + name + "/manifests/" + (tag or "latest"),
        headers={"Accept": "application/vnd.docker.distribution.manifest.v2+json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            manifest = json.load(response)
    except urllib.error.HTTPError as error:
        raise ValueError(f"Could not verify the Ollama tag (registry HTTP {error.code}).") from error
    layers = manifest.get("layers", [])
    if not any(layer.get("mediaType") == "application/vnd.ollama.image.model" for layer in layers):
        raise ValueError("The registry tag does not contain downloadable model weights.")
    return {"size": sum(layer.get("size", 0) for layer in layers)}


def _installed(model):
    names = {item["name"] for item in _ollama("tags").json().get("models", [])}
    if (model if ":" in model else model + ":latest") not in names:
        raise ValueError("Download and select an installed Colab model first.")


def colab_chat(action, data):
    if action == "probe":
        return {"metrics": _metrics()}
    if action in ("poll", "cancel"):
        with _JOB_LOCK:
            job = _JOBS.get(data["id"])
            if job is None:
                raise RuntimeError("Job was lost. The Colab runtime may have reset.")
            if action == "poll":
                after = data.get("after", 0)
                chunks = []
                budget = 12000
                for chunk in job["chunks"][after:after + 64]:
                    cost = len(json.dumps(chunk, ensure_ascii=True))
                    if chunks and cost > budget:
                        break
                    chunks.append(chunk)
                    budget -= cost
                more = after + len(chunks) < len(job["chunks"])
                # Keep calls private until the entire turn succeeded and its text was delivered.
                calls = job.get("tool_calls") if job["state"] == "done" and not more else None
                if calls and chunks and len(json.dumps(calls, ensure_ascii=True)) > budget:
                    more, calls = True, None
                return dict(chunks=chunks, state=job["state"], error=job["error"],
                            more=more, tool_calls=calls or [],
                            progress=job["progress"], stats=job["stats"])
            job["cancel"].set()
            response = job["response"]
        if response is not None:
            # Closing a socket can block while another thread is reading it.
            threading.Thread(target=_close_stream, args=(response,), daemon=True).start()
        return {"requested": True}
    model = data.get("model")
    if action in ("generate", "complete", "download", "inspect", "verify", "delete", "unload"):
        if not isinstance(model, str) or not _MODEL.fullmatch(model) or "cloud" in model.lower().split(":")[-1]:
            raise ValueError("Use a downloadable Ollama model identifier.")
    if action == "verify":
        return _verify(model)
    if action in ("generate", "complete"):
        _installed(model)
    if action == "complete":
        with _ollama("chat", {**data, "stream": False}, timeout=100) as response:
            payload = response.json()
        message = payload.get("message", {})
        return dict(content=message.get("content", ""), thinking=message.get("thinking", ""),
                    tool_calls=message.get("tool_calls") or [], stats=_stats(payload, model))
    if action == "image":
        if model != "stabilityai/sd-turbo" or not isinstance(data.get("prompt"), str) or not data["prompt"].strip():
            raise ValueError("Select SD-Turbo and provide a text prompt.")
    if action in ("generate", "download", "install", "image"):
        if action == "download":
            _verify(model)
        with _JOB_LOCK:
            for key, existing in list(_JOBS.items()):
                if existing["finished"] and time.monotonic() - existing["finished"] > 600:
                    del _JOBS[key]
            if any(item["state"] == "running" and item["action"] == action for item in _JOBS.values()):
                raise RuntimeError("A notebook job of this type is already running.")
            key = uuid.uuid4().hex
            job = dict(action=action, state="running", chunks=[], error=None, response=None,
                       progress=None, stats=None, first=None, cancel=threading.Event(), finished=None)
            _JOBS[key] = job
            threading.Thread(target=_worker, args=(job, action, data), daemon=True).start()
            return {"id": key}
    if action == "models":
        return _ollama("tags").json()
    if action == "inspect":
        item = _ollama("show", {"model": model}).json()
        context = next((value for key, value in item.get("model_info", {}).items()
                        if key.endswith(".context_length")), None)
        return dict(details=item.get("details"), capabilities=item.get("capabilities", []), context=context)
    if action == "metrics":
        return {**_metrics(), "loaded": _ollama("ps").json()["models"]}
    if action == "delete":
        _ollama("delete", {"model": model}, method="DELETE").close()
        return {"ok": True}
    if action == "unload":
        _ollama("generate", {"model": model, "keep_alive": 0}).close()
        return {"ok": True}
    raise ValueError("Unknown bridge operation.")

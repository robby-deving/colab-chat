import importlib.util
import json
from pathlib import Path
import threading
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "colab_bridge", Path(__file__).resolve().parent.parent / "colab" / "bridge.py",
)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class Response:
    def __init__(self):
        self.resume = threading.Event()
        self.closed = False
        self.raw = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    def close(self):
        self.closed = True
        self.resume.set()

    def iter_lines(self, **kwargs):
        yield json.dumps({"message": {"content": "first "}})
        if not self.resume.wait(3):
            raise RuntimeError("Test did not release the worker.")
        if not self.closed:
            yield json.dumps({"message": {"content": "second"}, "done": True,
                              "eval_count": 2, "eval_duration": 1000000000})


def until(job, condition, offset=0):
    expires = time.monotonic() + 4
    while time.monotonic() < expires:
        result = bridge.colab_chat("poll", {"id": job, "after": offset})
        if condition(result):
            return result
        time.sleep(.01)
    raise AssertionError("Worker did not reach the requested state.")


class BackgroundWorkerTests(unittest.TestCase):
    def test_image_output_uses_bounded_ordered_polls(self):
        import base64
        data = {"model": "stabilityai/sd-turbo", "prompt": "forest"}
        image = bytes.fromhex("ffd8ff") + bytes(24000) + bytes.fromhex("ffd9")
        with patch.object(bridge, "_render_image", return_value=image):
            job = bridge.colab_chat("image", data)["id"]
            poll = until(job, lambda item: item["state"] == "done")
            self.assertTrue(poll["more"])
            parts = []
            while True:
                self.assertLess(len(json.dumps(poll)), 12000)
                self.assertEqual(poll["chunks"][0]["sequence"], len(parts))
                parts.append(poll["chunks"][0]["content"])
                if not poll["more"]:
                    break
                poll = bridge.colab_chat("poll", {"id": job, "after": len(parts)})
            self.assertEqual(base64.b64decode("".join(parts)), image)
        with self.assertRaises(ValueError):
            bridge.colab_chat("image", {**data, "model": "other"})
        compile(bridge._IMAGE_SCRIPT, "<image>", "exec")

    def test_notebook_embeds_current_bridge(self):
        source = Path(bridge.__file__)
        notebook = json.loads(source.with_name("bootstrap.ipynb").read_text())
        self.assertEqual("".join(notebook["cells"][1]["source"]),
                         source.read_text() + "\n_colab_chat_bridge_v3 = True\n")

    def test_tools_are_forwarded_and_complete_calls_are_preserved(self):
        request = {"model": "test:tag", "tools": [{"type": "function", "function": {"name": "read_file"}}],
                   "messages": [{"role": "tool", "tool_name": "read_file", "content": "example"}]}
        call = {"function": {"name": "read_file", "arguments": {"path": "file.ts"}}}
        response = Response()
        response.json = lambda: {"message": {"tool_calls": [call]}, "prompt_eval_count": 42}
        with patch.object(bridge, "_installed"), patch.object(bridge, "_ollama", return_value=response) as send:
            result = bridge.colab_chat("complete", request)
            self.assertEqual(send.call_args.args[1], {**request, "stream": False})
            self.assertEqual(result["tool_calls"], [call])
            self.assertEqual(result["stats"]["promptTokens"], 42)

    def test_streamed_calls_are_collected_only_on_final_poll(self):
        calls = [{"function": {"name": "read_file", "arguments": {"path": path}}}
                 for path in ("one.ts", "two.ts")]
        response = Response()
        response.iter_lines = lambda **kwargs: iter([
            json.dumps({"message": {"tool_calls": calls[:1], "content": "x" * 11900}}),
            json.dumps({"message": {"tool_calls": calls[1:]}}),
            json.dumps({"done": True, "prompt_eval_count": 100}),
        ])
        with patch.object(bridge, "_installed"), patch.object(bridge, "_ollama", return_value=response):
            job = bridge.colab_chat("generate", {"model": "test:tag"})["id"]
            first = until(job, lambda result: result["state"] == "done")
            self.assertTrue(first["more"])
            self.assertEqual(first["tool_calls"], [])
            final = bridge.colab_chat("poll", {"id": job, "after": 1})
            self.assertFalse(final["more"])
            self.assertEqual(final["tool_calls"], calls)
            self.assertEqual(final["stats"]["promptTokens"], 100)

    def test_interrupted_stream_never_returns_tool_calls(self):
        response = Response()
        response.iter_lines = lambda **kwargs: iter([json.dumps({
            "message": {"tool_calls": [{"function": {"name": "write_file", "arguments": {}}}]}
        })])
        with patch.object(bridge, "_installed"), patch.object(bridge, "_ollama", return_value=response):
            job = bridge.colab_chat("generate", {"model": "test:tag"})["id"]
            result = until(job, lambda result: result["state"] == "error")
            self.assertEqual(result["tool_calls"], [])

    def test_output_is_visible_before_the_worker_completes(self):
        response = Response()
        with patch.object(bridge, "_installed"), patch.object(bridge, "_ollama", return_value=response):
            job = bridge.colab_chat("generate", {"model": "test:tag"})["id"]
            first = until(job, lambda result: result["chunks"])
            self.assertEqual(first["state"], "running")
            self.assertEqual(first["chunks"][0]["sequence"], 0)
            response.resume.set()
            final = until(job, lambda result: result["state"] == "done", 1)
            self.assertEqual(final["chunks"], [{"sequence": 1, "content": "second", "thinking": ""}])
            self.assertEqual(final["stats"]["tokensPerSecond"], 2)

    def test_cancel_closes_the_stream_and_keeps_partial_output(self):
        response = Response()
        with patch.object(bridge, "_installed"), patch.object(bridge, "_ollama", return_value=response):
            job = bridge.colab_chat("generate", {"model": "test:tag"})["id"]
            until(job, lambda result: result["chunks"])
            bridge.colab_chat("cancel", {"id": job})
            final = until(job, lambda result: result["state"] == "cancelled")
            self.assertTrue(response.closed)
            self.assertEqual(len(final["chunks"]), 1)


if __name__ == "__main__":
    unittest.main()

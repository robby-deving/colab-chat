"""Configure the app's subprocess for Google's official Colab MCP server."""

import os
import subprocess
import sys
import webbrowser


class ChromeBrowser(webbrowser.BaseBrowser):
    def open(self, url, new=0, autoraise=True):
        try:
            subprocess.run(
                ["/usr/bin/open", "-b", "com.google.Chrome", url],
                check=True,
                timeout=10,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except (OSError, subprocess.SubprocessError):
            # The URL includes the temporary bridge token. Keep it out of errors.
            raise webbrowser.Error("Could not open Google Chrome for Colab.") from None
        return True

if os.environ.get("COLAB_CHAT_LOOPBACK") == "ipv4":
    # Changes apply only to the app's official launcher subprocess.
    if sys.platform == "darwin":
        webbrowser.register("colab-chat-chrome", None, ChromeBrowser("Google Chrome"), preferred=True)

    try:
        from functools import wraps
        from colab_mcp.websocket_server import ColabWebSocketServer
    except ImportError:
        print("Colab Chat could not load the official Colab MCP loopback adapter.", file=sys.stderr)
    else:
        original_init = ColabWebSocketServer.__init__

        @wraps(original_init)
        def init(self, host="localhost", *args, **kwargs):
            original_init(self, "127.0.0.1" if host == "localhost" else host, *args, **kwargs)

        ColabWebSocketServer.__init__ = init

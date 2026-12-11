"""A minimal OpenAI-shaped completion endpoint for the local-model tests.

Binds 127.0.0.1 on the port given as argv[1]. POST /v1/chat/completions
returns {"choices":[{"message":{"content":"local-ok"}}]}. GET /health
returns ok. Any other path returns 404. No TLS, no proxy, nothing remote.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        data = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send(200, "ok", "text/plain")

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self._send(404, "{}")
            return
        try:
            parsed = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
        except Exception:
            self._send(200, "not-json", "text/plain")
            return
        if not isinstance(parsed, dict) or "model" not in parsed:
            self._send(200, "{}")
            return
        self._send(200, json.dumps({"choices": [{"message": {"role": "assistant", "content": "local-ok"}}]}))

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()

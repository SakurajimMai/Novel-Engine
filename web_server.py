"""Loopback adapter for a trusted, single-author workstation."""
import json
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from backend import Harness, engine

WEB = Path(__file__).resolve().parent / "web"
OPS = {"hello", "list", "create", "open", "propose", "draft", "approve", "reject", "search"}
TYPES = {".html": "text/html", ".css": "text/css", ".js": "text/javascript",
         ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon"}
LIMIT = 2 * 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, *args):
        pass  # Avoid recording manuscript data in URLs.

    def reply(self, status, data, mime="application/json"):
        if not isinstance(data, bytes):
            data = json.dumps(data, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
        self.end_headers()
        self.wfile.write(data)

    def fail(self, status, code):
        self.reply(status, dict(contract=1, status="error", code=code, reason=code,
                                retryable=False, version=None, warnings=[], sources=[], next=[]))

    def local(self):
        host = f"127.0.0.1:{self.server.server_port}"
        return (self.headers.get_all("Host") == [host] and
                self.headers.get_all("Origin") in ([f"http://{host}"], None if self.command == "GET" else []))

    def do_GET(self):
        if not self.local():
            return self.fail(403, "ORIGIN")
        path = self.path.partition("?")[0]
        if path == "/":
            path = "/index.html"
        if not re.fullmatch(r"/(?:[\w-]+/)*[\w-]+(?:\.[\w-]+)+", path):
            return self.fail(404, "NOT_FOUND")
        root = self.server.web
        file = root / path[1:]
        try:
            if (file.suffix not in TYPES or file.resolve() != file or
                    not file.is_file() or file.stat().st_nlink != 1):
                return self.fail(404, "NOT_FOUND")
            data = file.read_bytes()
        except (OSError, RuntimeError):
            return self.fail(404, "NOT_FOUND")
        self.reply(200, data, TYPES[file.suffix])

    def do_POST(self):
        if self.path != "/api":
            return self.fail(404, "NOT_FOUND")
        h = self.headers
        if not self.local() or h.get_all("X-Novel-Client") != ["workspace"]:
            return self.fail(403, "ORIGIN")
        if len(h.get_all("Content-Type", [])) != 1 or not re.fullmatch(
                r'application/json(?:\s*;\s*charset="?utf-8"?)?', h["Content-Type"], re.I):
            return self.fail(415, "CONTENT_TYPE")
        lengths = h.get_all("Content-Length", [])
        if "Transfer-Encoding" in h or len(lengths) != 1 or not re.fullmatch("[0-9]+", lengths[0]):
            return self.fail(400, "LENGTH")
        if len(lengths[0]) > 8 or int(lengths[0]) > LIMIT:
            return self.fail(413, "TOO_LARGE")
        try:
            body = self.rfile.read(int(lengths[0]))
            if len(body) != int(lengths[0]):
                return self.fail(400, "LENGTH")
            request = json.loads(body.decode("utf-8"))
            json.dumps(request, ensure_ascii=False, allow_nan=False).encode()
            if not isinstance(request, dict) or not isinstance(request.get("op"), str):
                return self.fail(400, "INVALID")
            if request["op"] not in OPS:
                return self.fail(403, "DENIED")
            result = self.server.harness.call(request)
        except (ValueError, RecursionError):
            return self.fail(400, "INVALID")
        self.reply(200, result)


def make_server(database, port=8765, web=WEB):
    app = engine(str(database))
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.web = Path(web).absolute()
    server.harness = Harness(app, (str(os.getuid()), "*", "author"),
                             confirm=True, resume=False, model=False)
    return server


if __name__ == "__main__":
    os.umask(0o077)
    with make_server(sys.argv[1] if len(sys.argv) > 1 else "novel.sqlite") as server:
        print("http://127.0.0.1:8765/", flush=True)
        server.serve_forever()

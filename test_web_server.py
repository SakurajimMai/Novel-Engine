import json
import tempfile
import unittest
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread

from web_server import make_server


class WebTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.web = root / "web"
        self.web.mkdir()
        server = make_server(root / "test.sqlite", 0, self.web)
        self.addCleanup(server.server_close)
        self.port = server.server_port
        self.headers = {"Origin": f"http://127.0.0.1:{self.port}",
                        "Content-Type": "application/json", "X-Novel-Client": "workspace"}
        thread = Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

    def request(self, status, body=None, path="/api", headers=None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request("GET" if body is None else "POST", path, body, headers or {})
            response = conn.getresponse()
            data = response.read()
            self.assertEqual(response.status, status, data)
            self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
            return data
        finally:
            conn.close()

    def api(self, op, **kw):
        body = json.dumps(dict(contract=1, op=op, **kw))
        return json.loads(self.request(200, body, headers=self.headers))

    def test_boundary(self):
        for key, value, status in [("Host", "evil.test", 403), ("Origin", "null", 403),
                                   ("Origin", None, 403), ("X-Novel-Client", None, 403),
                                   ("Content-Type", "text/plain", 415)]:
            headers = self.headers.copy()
            if value is None:
                del headers[key]
            else:
                headers[key] = value
            self.request(status, '{"contract":1,"op":"list"}', headers=headers)
        self.request(400, "{", headers=self.headers)
        self.request(403, '{"contract":1,"op":"export"}', headers=self.headers)
        self.request(404, "{}", "/other", self.headers)

    def test_static(self):
        (self.web / "index.html").write_text("OK")
        secret = self.web.parent / "private.js"
        secret.write_text("secret")
        (self.web / "link.js").symlink_to(secret)
        self.assertEqual(self.request(200, path="/"), b"OK")
        for path in ("/../private.js", "/%2e%2e/private.js", "/link.js", "/test.sqlite"):
            self.request(404, path=path)

    def test_pending_and_replay(self):
        book = self.api("create", base=0, key="new", params=dict(title="雨", genre="幻想"))["book"]
        self.assertEqual(self.api("list")["books"][0]["book"], book)
        def propose(key):
            changes = [dict(type="chapter", id="c", order=1, text="春雨")]
            d = self.api("propose", book=book, base=0, key=key, params=dict(changes=changes))
            self.assertEqual(d["status"], "pending")
            return dict(draft=d["draft"], preview=d["preview"])

        old, current, other = map(propose, ["a", "b", "c"])
        self.assertEqual(self.api("reject", book=book, base=0, key="r", params=other)["status"], "rejected")
        self.assertEqual(self.api("open", book=book)["version"], 0)
        args = dict(book=book, base=0, key="ok", params=current)
        bad = dict(args, params=dict(current, preview="wrong"))
        self.assertEqual(self.api("approve", **bad)["code"], "STALE")
        approved = self.api("approve", **args)
        self.assertEqual(approved["status"], "approved")
        self.assertEqual(self.api("approve", **args), approved)
        self.assertEqual(self.api("approve", book=book, base=0, key="late", params=old)["code"], "STALE")
        self.assertEqual(self.api("search", book=book, params=dict(keyword="春"))["sources"], ["c"])

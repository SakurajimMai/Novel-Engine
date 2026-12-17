"""Exercise the process boundary and Web handoff with a disposable library."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread

from backend import Harness, engine
from web_server import make_server

BRIDGE = Path(__file__).resolve().with_name("dsh_bridge.py")
CHAPTER = dict(id="c", type="chapter", order=1, text="春雨来了。")


class BridgeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "本地 书库" / "novel.sqlite"
        self.env = dict(os.environ, HOME=tmp.name, NOVEL_DB=str(self.db))

    def raw(self, data):
        proc = subprocess.run([sys.executable, "-B", str(BRIDGE)], input=data,
                              env=self.env, cwd=self.root, timeout=10,
                              capture_output=True, check=True)
        self.assertEqual(proc.stderr, b"")
        self.assertEqual(proc.stdout.count(b"\n"), 1)
        out = json.loads(proc.stdout.decode("utf-8"))
        self.assertEqual(out["contract"], 1)
        self.assertTrue({"status", "version", "sources", "warnings", "next"} <= out.keys())
        if out["status"] == "error":
            self.assertTrue({"reason", "code", "retryable"} <= out.keys())
        return out

    def call(self, op, contract=1, **kw):
        return self.raw(json.dumps(dict(contract=contract, op=op, **kw), ensure_ascii=False).encode())

    def create(self):
        return self.call("create", key="new", base=0, params=dict(title="雨"))["book"]

    def test_handshake_and_default_path(self):
        del self.env["NOVEL_DB"]
        hello = self.call("hello")
        self.assertEqual(hello["capabilities"], dict(confirm=False, stream=False,
                                                     model=True, resume=True))
        self.assertIn("confirm", hello["degraded"])
        book = self.create()
        self.assertEqual(self.call("list")["books"][0]["book"], book)
        path = self.root / ".novel-engine" / "novel.sqlite"
        self.assertTrue(path.is_file())
        for entry in (path, path.parent):
            self.assertEqual(entry.stat().st_mode & 0o077, 0)

    def test_input_boundary(self):
        for data in (b"", b"\xff", b"{}{}", b'{"contract":1,"op":"list"}' * 2,
                     b'{"contract":1,"op":"approve","op":"list"}',
                     b'{"contract":1,"op":[]}', b'{"contract":1,"op":"hello","params":[]}',
                     b'{"contract":1,"op":"create","params":{"title":"\\ud800"}}',
                     b'{"contract":1,"op":"list","params":{"budget":NaN}}'):
            with self.subTest(data=data):
                self.assertEqual(self.raw(data)["code"], "INVALID")
        self.assertEqual(self.raw(b" " * (2 * 1024 * 1024 + 1))["code"], "TOO_LARGE")
        for value in (True, "1", 2, 1.0):
            self.assertEqual(self.call("hello", contract=value)["code"], "CONTRACT")
        self.assertFalse(self.db.exists())

    def test_closed_operations_and_identity(self):
        for op in ("approve", "reject", "rewrite", "rollback", "import", "export",
                   "audit", "retry", "fail", "run_step", "exec", "unknown"):
            with self.subTest(op=op):
                self.assertEqual(self.call(op)["code"], "DENIED")
        for field in ("confirm", "principal", "scope", "db", "caps", "config"):
            self.assertEqual(self.call("list", **{field: "other"})["code"], "DENIED")
        self.assertFalse(self.db.exists())

    def test_invalid_and_unavailable_database(self):
        self.env["NOVEL_DB"] = "relative.sqlite"
        self.assertEqual(self.call("list")["code"], "INVALID")
        self.assertFalse((self.root / "relative.sqlite").exists())
        self.env["NOVEL_DB"] = str(self.root)
        failure = self.call("list")
        self.assertEqual(failure["code"], "STORE")
        self.assertTrue(failure["retryable"])

    def test_foreign_owner(self):
        self.db.parent.mkdir()
        other = Harness(engine(str(self.db)), ("other", "*", "author"))
        book = other.call(dict(contract=1, op="create", base=0, key="new",
                               params=dict(title="雨")))["book"]
        self.assertEqual(self.call("list")["books"], [])
        for op in ("open", "propose", "draft", "checkpoint"):
            self.assertEqual(self.call(op, book=book, params=dict(user="other"))["code"], "DENIED")

    def test_proposal_web_approval_and_search(self):
        book = self.create()
        args = dict(book=book, key="proposal", base=0, params=dict(changes=[CHAPTER]))
        proposal = self.call("propose", **args)
        self.assertEqual(proposal["status"], "pending")
        self.assertEqual(self.call("propose", **args), proposal)
        self.assertEqual(self.call("propose", **dict(args, params={}))["code"], "KEY_REUSED")
        ref = dict(draft=proposal["draft"])
        decision = dict(book=book, base=0, key="author", params=dict(ref, preview=proposal["preview"]))
        self.assertEqual(self.call("approve", **decision)["code"], "DENIED")
        self.assertEqual(self.call("open", book=book)["records"], {})
        self.assertEqual(self.call("search", book=book)["sources"], [])

        with make_server(self.db, 0) as server:
            thread = Thread(target=server.serve_forever, args=(0.02,))
            thread.start()
            try:
                def web(op, **kw):
                    port = server.server_port
                    conn = HTTPConnection("127.0.0.1", port, timeout=5)
                    try:
                        headers = {"Origin": f"http://127.0.0.1:{port}",
                                   "Content-Type": "application/json", "X-Novel-Client": "workspace"}
                        body = json.dumps(dict(contract=1, op=op, **kw))
                        conn.request("POST", "/api", body, headers)
                        response = conn.getresponse()
                        self.assertEqual(response.status, 200)
                        return json.loads(response.read())
                    finally:
                        conn.close()

                self.assertEqual(web("draft", book=book, params=ref), proposal)
                self.assertEqual(web("approve", **decision)["status"], "approved")
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(self.call("draft", book=book, params=ref)["status"], "approved")
        result = self.call("search", book=book, params=dict(keyword="春"))
        self.assertEqual(result["version"], 1)
        self.assertEqual(result["records"], [CHAPTER])
        self.assertEqual(self.call("propose", **dict(args, key="late"))["code"], "STALE")

    def advance(self, state, op, key, **params):
        token = {k: state[k] for k in ("task", "step", "ticket")}
        return self.call(op, book=state["book"], base=state["base"], key=key,
                         params=dict(token, **params))

    def test_recovery_and_cancel(self):
        book = self.create()
        task = self.call("start", book=book, base=0, key="start", params=dict(target="c"))
        paused = self.advance(task, "pause", "pause")
        self.assertEqual(paused["status"], "paused")
        saved = self.call("checkpoint", book=book, params=dict(task=task["task"]))
        self.assertEqual(saved, paused)
        current = self.advance(saved, "resume", "resume")
        self.assertEqual(current["status"], "running")
        self.assertEqual(self.advance(task, "submit", "old", report="迟到")["code"], "TICKET")
        self.assertEqual(self.advance(current, "cancel", "cancel")["status"], "cancelled")
        self.assertEqual(self.advance(current, "submit", "late", report="迟到")["code"], "TERMINAL")

    def test_manual_route_pending(self):
        book = self.create()
        state = self.call("start", book=book, base=0, key="start",
                          params=dict(target="c", mode="new", goal="第一章"))
        summary = dict(id="s", type="summary", text="下雨", source="c", quote="春雨")
        for role in ("总编剧", "策划", "世界观", "人物", "规划", "写作", "审稿", "记忆管理"):
            self.assertEqual(state["role"], role)
            if role == "审稿":
                invalid = self.advance(state, "submit", "invalid", report="越权", changes=[CHAPTER])
                self.assertEqual(invalid["code"], "DENIED")
            changes = {"写作": [CHAPTER], "记忆管理": [summary]}.get(role, [])
            previous = state
            state = self.advance(previous, "submit", role, report="已检查", changes=changes)
        self.assertEqual(state["status"], "pending")
        replay = self.advance(previous, "submit", "记忆管理", report="已检查", changes=[summary])
        self.assertEqual(replay, state)
        draft = self.call("draft", book=book, params=dict(draft=state["draft"]))
        self.assertEqual(draft["status"], "pending")
        self.assertEqual([item["after"] for item in draft["changes"]], [CHAPTER, summary])
        self.assertEqual(self.call("open", book=book)["records"], {})

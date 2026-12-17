"""Trusted local composition root. No network transport."""
import json
import os
import sqlite3
import sys
from contextlib import closing, contextmanager
from pathlib import Path

from application import Engine, Model, digest, encode, snapshot, uid
from domain import DUTIES, ROLES, Fault, check, check_secrets, string, validate


class SQLite:
    def __init__(self, path):
        self.path = path
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute("CREATE TABLE IF NOT EXISTS library(id INTEGER PRIMARY KEY, data TEXT)")
            conn.execute("INSERT OR IGNORE INTO library VALUES(1, ?)",
                         (encode(dict(schema=1, books={}, requests={})),))

    @contextmanager
    def transaction(self, write):
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            db = json.loads(conn.execute("SELECT data FROM library WHERE id=1").fetchone()[0])
            check(db["schema"] == 1, "SCHEMA")
            yield db
            if write:
                conn.execute("UPDATE library SET data=? WHERE id=1", (encode(db),))

    def backup(self, dest):
        with self.transaction(False) as data:
            with open(dest, "x", encoding="utf8") as f:
                f.write(encode(dict(data=data, checksum=digest(data))))

    @classmethod
    def restore(cls, src, dest):
        package = json.loads(Path(src).read_text(encoding="utf8"))
        data = package["data"]
        check(data["schema"] == 1 and digest(data) == package["checksum"], "CORRUPT")
        for book in data["books"].values():
            for version in book["versions"]:
                validate(version["rows"], book["types"])
                check(snapshot(version["rows"]) == version, "CORRUPT")
        Path(dest).touch(exist_ok=False)
        store = cls(dest)
        with store.transaction(True) as db:
            db.update(data)
        return store


def assemble(config, role):
    cfg = config.get(role, {})
    prompts = []
    for item in cfg.get("skills", []):
        check(type(item.get("enabled", True)) is bool, "SKILL_PATH")
        if not item.get("enabled", True):
            continue
        check(("file" in item) != ("inline" in item), "SKILL_PATH")
        if "file" in item:
            path = Path(item["file"])
            check(path.is_absolute() and path.name == "SKILL.md" and path.resolve() == path, "SKILL_PATH")
            check(path.is_file(), "SKILL_MISSING", str(path))
            prompts.append(path.read_text(encoding="utf8"))
        else:
            prompts.append(item["inline"])
    for prompt in prompts:
        check(string(prompt), "SKILL_EMPTY")
        check_secrets(prompt, "SKILL_SECRET")
    check(all(string(cfg.get(k, role)) for k in ("name", "model", "duty")))
    return dict(name=cfg.get("name", role), duty=cfg.get("duty", DUTIES[role]),
                model=cfg.get("model", "manual"), skills=prompts,
                write=bool(ROLES.get(role, role == "编辑")) and cfg.get("write", True) is True)


def search(index, params):
    return [key for key, text in index.items() if params.get("id", key) == key
            and params.get("keyword", "").casefold() in text]


def engine(path, config=None):
    config = {} if config is None else config
    app = Engine(SQLite(path), search, lambda b, event:b["audit"].append(event),
                 lambda role:assemble(config, role))
    app.book_staff = lambda book, role: assemble(config.get("books", {}).get(book, config), role)
    return app


class Harness:
    def __init__(self, app, principal, *, confirm=False, resume=True, model=True):
        self.app, self.principal = app, principal
        self.caps = dict(confirm=confirm, model=model, resume=resume, stream=False)

    def call(self, q):
        out = dict(contract=1, status="ok", version=None, warnings=[], sources=[], next=[])
        try:
            check(isinstance(q, dict) and type(q.get("contract")) is int and q["contract"] == 1, "CONTRACT")
            check(isinstance(q.get("params", {}), dict))
            if q["op"] == "hello":
                out.update(capabilities=self.caps, mode="poll", scope=self.principal[1],
                           degraded=[k for k,v in self.caps.items() if not v])
            else:
                out.update(self.app.execute(self.principal, self.caps, q))
        except Fault as e:
            out.update(status="error", code=e.args[0], reason=e.args[1], retryable=False)
        except sqlite3.Error:
            out.update(status="error", code="STORE", reason="Storage unavailable", retryable=True)
        except (KeyError, ValueError, IndexError, TypeError, AttributeError, OSError, OverflowError):
            out.update(status="error", code="INVALID", reason="Invalid request or configuration", retryable=False)
        return out

    def run_step(self, book, task, models: dict[str, Model]):
        t = self.call(dict(contract=1, op="checkpoint", book=book, params=dict(task=task)))
        if t["status"] != "running":
            return t
        if not self.caps["model"] or not self.caps["resume"] or t["base"] != t["version"]:
            return dict(t, status="error", code="STALE" if t["base"] != t["version"] else "CAPABILITY",
                        reason="Cannot dispatch", retryable=False)
        name = t["assistant"]["model"]
        if name not in models:
            return dict(t, status="error", code="MODEL", reason="Model not registered", retryable=False)
        params = {k:t[k] for k in ("task", "step", "ticket")}
        failure = "model"
        try:
            result = models[name].generate({k:t[k] for k in
                ("assistant","role","goal","target","rows","reports","warnings","defaults",
                 "styles","style_version","mode","span","editable") if k in t})
            failure = "invalid"
            check(isinstance(result, dict) and result.keys() <= {"report","changes","usage"}, "MODEL")
            check(string(result.get("report")), "MODEL")
            encode(result)
            params.update(result)
            op = "submit"
        except TimeoutError:
            params.update(reason="timeout")
            op = "retry" if t["attempts"] < 2 else "fail"
        except Exception:
            params.update(reason=failure)
            op = "fail"
        request = dict(contract=1, op=op, book=book, base=t["base"], key=uid(), params=params)
        response = self.call(request)
        if op == "submit" and response.get("code") in ("EMPTY", "INVALID", "DENIED", "EVIDENCE", "ORDER"):
            params = {k:t[k] for k in ("task", "step", "ticket")}
            response = self.call(dict(request, op="fail", params=dict(params, reason="invalid")))
        if response.get("status") == "paused" and response.get("failure") in ("model", "invalid"):
            return dict(response, status="error", code="MODEL", retryable=False,
                        reason="Invalid model output" if response["failure"] == "invalid" else "Model failed")
        return response


class JsonLines(Harness):
    def line(self, line):
        try:
            q = json.loads(line)
        except ValueError:
            q = None
        return encode(self.call(q))


def main():
    os.umask(0o077)
    cfg = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else {}
    app = engine(sys.argv[1] if len(sys.argv)>1 else "novel.sqlite", cfg)
    local = JsonLines(app, (str(os.getuid()), "*", "author"), confirm=True)
    for line in sys.stdin:
        print(local.line(line), flush=True)


if __name__ == "__main__":
    main()

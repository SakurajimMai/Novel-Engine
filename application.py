import hashlib
import json
import secrets
from typing import Protocol

from domain import EDIT, ROLES, change, check, check_secrets, diff, links, review, string, validate

READ = {"list", "open", "search", "review", "compare", "export", "render", "beats"}
PRIVATE = {"draft", "checkpoint", "audit"}
DECIDE = {"approve", "reject", "rewrite", "rollback", "import"}


class Repository(Protocol):
    def transaction(self, write): ...


class Model(Protocol):
    def generate(self, context): ...


class Search(Protocol):
    def __call__(self, index, params): ...


class Audit(Protocol):
    def __call__(self, book, event): ...


def encode(data):
    return json.dumps(data, sort_keys=True, ensure_ascii=False, allow_nan=False)


def digest(data):
    return hashlib.sha256(encode(data).encode()).hexdigest()


def uid():
    return secrets.token_hex(16)


def snapshot(rows):
    return dict(rows=rows, index={k: r["text"].casefold() for k, r in rows.items()})


def propose(b, rows, parent=None):
    base = len(b["versions"]) - 1
    old = b["versions"][base]["rows"]
    changes = diff(old, rows)
    check(changes, "EMPTY")
    touched = {item["id"] for item in changes}
    while True:
        more = {k for k, r in old.items() if touched.intersection(links(r))} - touched
        if not more:
            break
        touched.update(more)
    draft = dict(book=b["id"], draft=uid(), base=base, parent=parent,
                 changes=changes, affected=sorted(touched), warnings=review(rows, official=old))
    draft.update(preview=digest(draft), status="pending", next=["approve", "reject", "rewrite"])
    b["drafts"][draft["draft"]] = draft
    return draft


def decide(b, op, p, base):
    d = b["drafts"][p["draft"]]
    check(d["status"] == "pending", "TERMINAL")
    check(d["base"] == base and d["preview"] == p["preview"], "STALE")
    if op == "reject":
        d.update(status="rejected", next=[])
        return d
    old = b["versions"][-1]["rows"]
    if op == "rewrite":
        rows = change(old, p["changes"], b["types"])
        d.update(status="superseded", next=[])
        return propose(b, rows, d["draft"])
    patches = []
    for item in d["changes"]:
        if not item["after"] and item["before"]["type"] == "chapter":
            check(item["id"] in p.get("confirm_delete", []), "CONFIRM_DELETE")
        patches.append(item["after"] or dict(id=item["id"], delete=True))
    rows = change(old, patches, b["types"])
    for item in d["changes"]:
        if item["after"]:
            rows[item["id"]] = item["after"]
    validate(rows, b["types"])
    check(diff(old, rows) == d["changes"], "STALE")
    b["types"].update({k: r["type"] for k, r in rows.items()})
    b["versions"].append(snapshot(rows))
    d.update(status="approved", next=["open"])
    return dict(status="approved", draft=d["draft"])


def assemble(snap, p, search):
    rows = snap["rows"]
    budget = p.get("budget", 10000)
    check(type(budget) is int and budget >= 0)
    if "recent" in p:
        check(type(p["recent"]) is int and p["recent"] >= 0)

    matches = []
    for key in search(snap["index"], p):
        r = rows[key]
        if "source" in p and p["source"] != r.get("source"):
            continue
        if p.get("unresolved") and (r["type"] != "thread" or r.get("resolved")):
            continue
        if "recent" not in p or r["type"] == "summary":
            matches.append(r)

    if "recent" in p:
        def newest_first(summary):
            chapter = rows[summary["source"]]
            return -chapter.get("volume", 1), -chapter["order"], summary["id"]

        matches.sort(key=newest_first)
        matches = matches[:p["recent"]]

    found, omitted = [], []
    for r in matches:
        cost = len(encode(r))
        if cost > budget:
            omitted.append(r["id"])
        else:
            budget -= cost
            found.append(r)
    return dict(records=found, omitted=omitted, sources=[r["id"] for r in found])


def read(b, version, op, p, search):
    snap = b["versions"][version]
    rows = snap["rows"]
    if op == "open":
        ordered = sorted((r for r in rows.values() if r["type"] in ("chapter", "outline", "volume")),
                         key=lambda r: (r.get("volume", 1), r["order"], r["id"]))
        return dict(title=b["title"], genre=b["genre"], records=rows,
                    order=[r["id"] for r in ordered])
    if op == "audit":
        return dict(events=b["audit"])
    if op == "draft":
        return b["drafts"][p["draft"]]
    if op == "compare":
        start = p["from"]
        check(type(start) is int and 0 <= start < len(b["versions"]))
        return dict(changes=diff(b["versions"][start]["rows"], rows))
    if op == "review":
        candidate = change(rows, p["changes"], b["types"]) if "changes" in p else rows
        warnings = review(candidate, p.get("target"), rows)
        return dict(warnings=warnings, sources=sorted({i for w in warnings for i in w["sources"]}))
    if op == "export":
        data = dict(schema=1, title=b["title"], genre=b["genre"], records=rows)
        check_secrets(data)
        return dict(package=data, checksum=digest(data))
    if op == "search":
        return assemble(snap, p, search)
    chapters = sorted((r for r in rows.values() if r["type"] == "chapter"
                       and p.get("volume", r.get("volume", 1)) == r.get("volume", 1)),
                      key=lambda r: (r.get("volume", 1), r["order"]))
    if op == "beats":
        positions = {r["id"]: i for i, r in enumerate(chapters)}
        return dict(beats=[dict(record=r, delay=positions[r["actual"]] - positions[r["goal"]])
                           for r in rows.values() if r["type"] == "beat"
                           and r.get("actual") in positions and r.get("goal") in positions])
    start = p.get("start", 1)
    end = p.get("end", max((r["order"] for r in chapters), default=0))
    heading = "## " if p.get("markdown") else ""
    parts, warnings, last = [], [], {}
    for r in chapters:
        volume, n = r.get("volume", 1), r["order"]
        if start <= n <= end:
            if n != last.get(volume, start-1) + 1:
                warnings.append([volume, n])
            last[volume] = n
            parts.append(heading + r.get("title", f"第{n}章") + "\n" + r["text"])
    if not parts or "end" in p and any(n < end for n in last.values()):
        warnings.append("MISSING")
    return dict(text="\n\n".join(parts), warnings=warnings)


class Engine:
    def __init__(self, store: Repository, search: Search, audit: Audit, staff):
        self.store, self.search, self.audit, self.staff = store, search, audit, staff
        self.book_staff = lambda book, role: self.staff(role)

    def execute(self, principal, caps, q):
        op, book, p = q["op"], q.get("book"), q.get("params", {})
        user, scope, access = principal
        check(string(user) and access in ("author", "reader"), "DENIED")
        check(scope == "*" or isinstance(scope, (list, tuple)), "DENIED")
        write = op not in READ | PRIVATE
        if op in ("start", "submit", "retry", "resume"):
            check(caps["resume"] and caps["model"], "CAPABILITY")
        if op in DECIDE:
            check(caps["confirm"], "CONFIRMATION_REQUIRED")
        if op not in READ:
            check(access == "author", "DENIED")
        with self.store.transaction(write) as db:
            books = db["books"]

            def visible(k):
                return (scope == "*" or k in scope) and (access == "reader" or books[k]["owner"] == user)

            if op == "list":
                return dict(books=[dict(book=k, title=b["title"], genre=b["genre"],
                                        version=len(b["versions"])-1)
                                   for k, b in books.items() if visible(k)])
            creating = op in ("create", "import")
            if creating:
                check(scope == "*" and not book, "DENIED")
            else:
                check(book in books and visible(book), "DENIED")
            if write:
                check(string(q["key"]) and type(q["base"]) is int)
                token = digest([user, book, q["key"]])
                prior = db["requests"].get(token)
                if prior:
                    check(prior[0] == digest(q), "KEY_REUSED")
                    return prior[1]
            if creating:
                data = p if op == "create" else p["package"]
                check(string(data["title"]) and string(data.get("genre", "其他")))
                book = uid()
                books[book] = dict(id=book, owner=user, title=data["title"],
                                   genre=data.get("genre", "其他"), versions=[snapshot({})],
                                   types={}, drafts={}, tasks={}, audit=[])
            b = books[book]
            base = len(b["versions"]) - 1
            if write:
                check(q["base"] == base, "STALE")
            else:
                base = p.get("version", base)
                check(type(base) is int and 0 <= base < len(b["versions"]))
            if op == "create":
                result = dict(title=b["title"], genre=b["genre"], next=["open", "propose"])
            elif op == "import":
                check(data["schema"] == 1 and digest(data) == p["checksum"], "CORRUPT")
                check_secrets(data)
                validate(data["records"], {})
                result = (propose(b, data["records"]) if data["records"] else
                          dict(title=b["title"], genre=b["genre"], next=["open", "propose"]))
            elif op in READ | (PRIVATE - {"checkpoint"}):
                result = read(b, base, op, p, self.search)
            elif op in ("approve", "reject", "rewrite"):
                result = decide(b, op, p, base)
            elif op in ("propose", "rollback"):
                old = b["versions"][-1]["rows"]
                if op == "rollback":
                    check(type(p["version"]) is int and 0 <= p["version"] < base)
                    rows = b["versions"][p["version"]]["rows"]
                    for k, r in old.items():
                        check(not (r.get("locked") or r.get("protected")) or rows.get(k) == r, "LOCKED")
                else:
                    rows = change(old, p["changes"], b["types"])
                result = propose(b, rows)
            else:
                result = self.task(b, op, p, base)
            if write:
                base = len(b["versions"]) - 1
                self.audit(b, dict(seq=len(b["audit"])+1, actor=user, op=op, version=base,
                                   draft=result.get("draft"), task=result.get("task"), request=digest(q)))
            out = dict(book=book, version=base, **{k:v for k,v in result.items() if k != "book"})
            if write:
                db["requests"][token] = [digest(q), out]
            return out

    def task(self, b, op, p, base):
        if op == "start":
            route = EDIT if p.get("edit") else list(ROLES)
            t = dict(task=uid(), base=base, route=route, step=0, status="running",
                     ticket=uid(), reports=[], target=p["target"], attempts=0,
                     staff={role:self.book_staff(b["id"], role) for role in dict.fromkeys(route)},
                     rows=b["versions"][-1]["rows"], goal=p.get("goal", ""))
            check(string(t["target"]) and isinstance(t["goal"], str))
            if "mode" in p:
                mode = p["mode"]
                chapter = t["rows"].get(t["target"])
                check(mode in ("new", "append", "range", "replace"))
                check(chapter is None if mode == "new" else chapter and chapter["type"] == "chapter")
                t["mode"] = mode
                if mode == "range":
                    a, end = p["span"]
                    check(type(a) is type(end) is int and 0 <= a <= end <= len(chapter["text"]))
                    t["span"] = [a, end]
                else:
                    check("span" not in p)
            else:
                check("span" not in p)
            b["tasks"][t["task"]] = t
        else:
            check(op in ("checkpoint", "submit", "retry", "cancel", "pause", "resume", "fail"), "OP")
            t = b["tasks"][p["task"]]
            if op != "checkpoint":
                check(op == "cancel" or t["base"] == base, "STALE")
                check(t["status"] in ("running", "paused"), "TERMINAL")
                check(t["step"] == p["step"] and secrets.compare_digest(t["ticket"], p["ticket"]), "TICKET")
                t["ticket"] = uid()
                if op == "fail":
                    check(t["status"] == "running" and p["reason"] in ("timeout", "model", "invalid"))
                    t.update(status="paused", failure=p["reason"])
                elif op in ("cancel", "pause", "resume"):
                    check(op == "cancel" or (op == "resume") == (t["status"] == "paused"))
                    t["status"] = {"cancel":"cancelled", "pause":"paused", "resume":"running"}[op]
                else:
                    check(t["status"] == "running", "PAUSED")
                    if op == "retry":
                        check(t["attempts"] < 2 and p["reason"] in ("timeout", "busy"), "RETRY")
                        t["attempts"] += 1
                        t["failure"] = p["reason"]
                    else:
                        role = t["route"][t["step"]]
                        config = t["staff"][role]
                        check("error" not in p and string(p["report"]), "EMPTY")
                        patches = p.get("changes", [])
                        check(isinstance(patches, list) and (not patches or config["write"]), "DENIED")
                        if role in ("写作", "编辑"):
                            check(len(patches) == 1 and string(patches[0]["text"]), "EMPTY")
                            check(patches[0].get("type", "chapter") == "chapter", "DENIED")
                            if role == "写作" and "mode" in t:
                                expected = "replace" if t["mode"] == "new" else t["mode"]
                                check(patches[0].get("mode", "replace") == expected and
                                      patches[0].get("span") == t.get("span"), "DENIED")
                            if role == "编辑" and "editable" in t:
                                left, right = patches[0].get("span", (None, None))
                                check(type(left) is type(right) is int and
                                      t["editable"][0] <= left <= right <= t["editable"][1], "DENIED")
                        if role == "写作" and t.get("mode") in ("append", "range"):
                            start = t["span"][0] if "span" in t else len(t["rows"][t["target"]]["text"])
                            t["editable"] = [start, start + len(patches[0]["text"])]
                        t["rows"] = change(t["rows"], patches, b["types"], role, t["target"])
                        t["reports"].append(dict(role=role, report=p["report"], verified=False,
                                                 assessment="待核实", assistant=config["name"],
                                                 model=config["model"], usage=p.get("usage")))
                        t.update(step=t["step"]+1, attempts=0, failure=None)
                        if t["step"] == len(t["route"]):
                            d = propose(b, t["rows"])
                            t.update(status="pending", draft=d["draft"])
        role = t["route"][t["step"]] if t["step"] < len(t["route"]) else None
        out = {k:v for k,v in t.items() if k != "staff"}
        out["rows"] = {k:r for k,r in t["rows"].items()
                       if r["type"] != "style" or r.get("enabled", True)
                       and r.get("source", t["target"]) == t["target"]}
        official = b["versions"][t["base"]]["rows"]
        out.update(role=role, event=digest([t["task"], t["ticket"]]),
                   defaults={k:r for k,r in official.items() if r["type"] in ("brief", "idea")},
                   style_version=t["base"],
                   styles=[k for k,r in out["rows"].items() if r["type"] == "style"],
                   warnings=review(t["rows"], t["target"], official))
        if t["base"] != len(b["versions"])-1 and t["status"] in ("running", "paused"):
            out.update(status="stale", next=["cancel", "start"])
        elif t["status"] == "running":
            out.update(assistant=t["staff"][role], next=["submit", "pause", "cancel"])
            if t["attempts"] < 2:
                out["next"].append("retry")
        elif t["status"] == "paused":
            out.update(next=["resume", "cancel"])
        elif t["status"] == "pending":
            out.update(next=["draft"])
        return out

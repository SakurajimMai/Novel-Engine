"""Pure record and approval policy."""
import re


def check_secrets(value, code="SECRET"):
    if isinstance(value, dict):
        for field, item in value.items():
            name = re.sub(r"[^a-z0-9]", "", field.casefold())
            check(not name.endswith(("apikey", "password", "token", "secret", "privatekey",
                                     "authorization", "credentials", "accesskey")), code)
            check_secrets(field, code)
            check_secrets(item, code)
    elif isinstance(value, list):
        for item in value:
            check_secrets(item, code)
    elif isinstance(value, str):
        check(not re.search(r"""(?ix)sk-[\w-]{8,}|bearer\s+\S+|private\s+key|
              (?:token|password|api[ _-]?key|secret|密钥|密码)["']?\s*[:=：]""", value), code)
MEMORY = {"summary", "event", "fact", "state", "thread"}
ROLES = {
    "总编剧": set(), "策划": {"idea", "brief"},
    "世界观": {"rule", "place", "faction", "ability"},
    "人物": {"character", "relation"},
    "规划": {"volume", "outline", "scene", "plan", "beat"},
    "写作": {"chapter"}, "审稿": set(), "记忆管理": MEMORY,
}
TYPES = set.union(*ROLES.values(), {"style", "note"})
EDIT = ["写作", "审稿", "编辑", "审稿", "记忆管理"]
DUTIES = {
    "总编剧": "只报告目标、视角、禁写项和验收标准。",
    "策划": "提出创意、卖点与核心冲突，标注推测。",
    "世界观": "明确规则、地点、势力、能力边界和代价。",
    "人物": "维护人物档案、关系、动机和认知边界。",
    "规划": "安排卷章、场景、伏笔计划和悬念，计划不得作为事实。",
    "写作": "保留章节标识和顺序，提交候选正文并报告偏离章纲之处。",
    "编辑": "只润色指定片段，不增添事实或道具。",
    "审稿": "只报告问题、证据记录 ID、章节、段落和建议，无依据标待核实。",
    "记忆管理": "从当前正文提取摘要、事件、事实、状态和伏笔，逐条给出来源章和原文，排除推测和计划。",
}


class Fault(Exception):
    pass


def check(ok, code="INVALID", detail=""):
    if not ok:
        raise Fault(code, detail or code)


def string(s):
    return isinstance(s, str) and bool(s.strip())


def links(r):
    return r.get("refs", []) + ([r["source"]] if "source" in r else [])


def validate(rows, history):
    orders = set()
    for key, r in rows.items():
        kind = r["type"]
        check(not {"delete", "mode", "span"} & r.keys())
        check(isinstance(r.get("preferences", {}), dict))
        check(isinstance(r.get("title", ""), str))
        check(isinstance(r.get("contradictions", []), list)
              and all(map(string, r.get("contradictions", []))))
        if kind in ("rule", "style"):
            check(isinstance(r.get("ban", []), list) and all(map(string, r.get("ban", []))))
            check(isinstance(r.get("preferences", {}), dict))
        if kind == "style" and "source" in r:
            check(rows.get(r["source"], {}).get("type") == "chapter", "DEPENDENCY", key)
        if kind == "beat":
            for field in ("setup", "goal", "actual"):
                if field in r:
                    check(r[field] in links(r) and rows[r[field]]["type"] == "chapter", "DEPENDENCY", key)
        check(string(key) and r["id"] == key and kind in TYPES)
        check(history.get(key, kind) == kind, "TYPE")
        check(string(r["text"]) and isinstance(r.get("refs", []), list))
        for ref in links(r):
            check(ref in rows, "DEPENDENCY", key)
        if kind == "relation":
            check(len(set(r["refs"])) == 2 and len(r["refs"]) == 2 and
                  all(rows[i]["type"] == "character" for i in r["refs"]))
        if kind in ("chapter", "outline", "volume"):
            slot = (kind, r.get("volume", 1), r["order"])
            check(all(type(n) is int and n > 0 for n in slot[1:]) and slot not in orders, "ORDER")
            orders.add(slot)
        if kind in MEMORY:
            check(not any(r.get(flag) is True for flag in ("plan", "suggestion", "review")),
                  "EVIDENCE", key)
            chapter = rows[r["source"]]
            check(chapter["type"] == "chapter" and string(r["quote"])
                  and r["quote"] in chapter["text"], "EVIDENCE", key)
        for flag in ("locked", "enabled", "resolved"):
            check(type(r.get(flag, False)) is bool)
        for start, end in r.get("protected", []):
            check(0 <= start < end <= len(r["text"]))


def diff(old, new):
    return [{"id": k, "before": old.get(k), "after": new.get(k),
             "memory": (old.get(k) or new[k])["type"] in MEMORY}
            for k in sorted(old.keys() | new.keys()) if old.get(k) != new.get(k)]


def change(old, patches, history, role=None, target=None):
    rows, seen = old.copy(), set()
    allowed = {"chapter"} if role == "编辑" else ROLES.get(role, TYPES)
    for patch in patches:
        key = patch["id"]
        check(key not in seen, "DUPLICATE")
        seen.add(key)
        prev = old.get(key, {})
        r = prev | patch
        if r.get("type") in ("idea", "brief") and "text" not in r:
            fields = ("genre", "audience", "length", "pov", "ban")
            r["text"] = "\n".join(f"{f}={r[f]}" for f in fields
                                  if r.get(f) and str(r[f]).strip())
        kind = r["type"]
        check(not prev or kind == prev["type"], "TYPE")
        check(kind in allowed, "DENIED")
        if role:
            check(not {"delete", "locked", "protected"} & patch.keys(), "DENIED")
            if kind == "chapter":
                check(key == target and (not prev or prev["order"] == r["order"]
                      and prev.get("volume", 1) == r.get("volume", 1)), "DENIED")
            if kind in MEMORY:
                check(r["source"] == target, "EVIDENCE")
            if kind in ("idea", "brief"):
                r["suggestion"] = True
        if prev.get("locked"):
            check(not role and r == prev | {"locked": False}, "LOCKED")
        if "delete" in r:
            check(not prev.get("protected"), "LOCKED")
            check(r["delete"] is True)
            check(prev and prev["type"] == kind)
            del rows[key]
            continue
        mode = r.pop("mode", "replace")
        if role == "写作" and prev:
            check(patch.keys() <= {"id", "type", "text", "mode", "span", "order", "volume"}, "DENIED")
            check(prev.get("volume", 1) == r.get("volume", 1), "ORDER")
        if role == "编辑":
            check(mode == "range" and patch.keys() <= {"id", "text", "mode", "span"}, "DENIED")
        if mode != "replace":
            check(string(patch["text"]))
            text = prev["text"]
            a, b = (len(text), len(text)) if mode == "append" else r.pop("span")
            check(mode in ("append", "range") and type(a) is type(b) is int and 0 <= a <= b <= len(text))
            r["text"] = text[:a] + patch["text"] + text[b:]
        if prev.get("protected"):
            check(all(prev["text"][a:b] == r["text"][a:b] for a, b in prev["protected"]), "LOCKED")
        rows[key] = r
    removed = old.keys() - rows.keys()
    impacted = sorted(k for k, r in rows.items() if removed.intersection(links(r)))
    check(not impacted, "DEPENDENCY", ", ".join(impacted))
    validate(rows, history)
    return rows


def review(rows, target=None, official=None):
    official = rows if official is None else official
    issues, rules = [], []
    for r in rows.values():
        if r["type"] in ("style", "rule", "event", "state", "thread", "fact", "character") and r.get("enabled", True):
            rules.append(r)
    for key, chapter in rows.items():
        if chapter["type"] != "chapter" or target and key != target:
            continue
        active = [r for r in rules if r["type"] != "style" or r.get("source", key) == key]
        prefs, owners = {}, {}
        for rule in active:
            for field, value in rule.get("preferences", {}).items():
                if field in prefs and prefs[field] != value:
                    issues.append(dict(chapter=key, conflict=field, rule=rule["id"],
                                       previous=owners[field]))
                prefs[field] = value
                owners[field] = rule["id"]
            for n, line in enumerate(chapter["text"].splitlines(), 1):
                for word in rule.get("contradictions", []) + (rule.get("ban", []) if rule["type"] in ("style", "rule") else []):
                    if word in line:
                        issues.append(dict(chapter=key, paragraph=n, sentence=line,
                                           fragment=word, rule=rule["id"], advice=rule["text"]))
    for issue in issues:
        ids = [issue["rule"]]
        if "previous" in issue:
            ids.append(issue["previous"])
        issue["sources"] = [i for i in ids if official.get(i) == rows[i]]
        issue["verified"] = len(issue["sources"]) == len(ids)
        issue["assessment"] = "有正式依据" if issue["verified"] else "待核实"
    return issues

"""P0 acceptance scenarios shared by both local adapters."""
import unittest

import test_backend as base
from backend import Harness, JsonLines, SQLite, Fault, engine
from test_backend import C, M


class Acceptance(unittest.TestCase):
    adapter = Harness
    setUp = base.Contract.setUp
    ask = base.Contract.ask
    decide = base.Contract.decide
    hand = base.Contract.hand

    def publish(self, *changes, version=0):
        draft = self.ask("propose", version, changes=list(changes))
        self.assertEqual(self.decide(draft)["version"], version + 1)

    def test_f01_books(self):
        first = self.book
        self.publish(C)
        new = self.ask("create", title="雨", genre="悬疑")
        self.book = new["book"]
        self.assertEqual((new["title"], new["genre"]), ("雨", "悬疑"))
        self.assertNotEqual(first, self.book)
        self.publish(dict(C, text="雪"))
        self.assertEqual(self.ask("open")["records"]["c"]["text"], "雪")
        self.book = first
        self.assertEqual(self.ask("open")["records"]["c"], C)
        self.assertEqual({b["book"] for b in self.ask("list")["books"]}, {first, new["book"]})

    def test_f02_defaults(self):
        t = self.hand(self.ask("start", target="c"), report="目标")
        brief = dict(type="brief", id="b", genre="奇幻", audience="", pov="我", ban=["梦"])
        t = self.hand(t, report="建议", changes=[brief])
        self.assertTrue(t["rows"]["b"]["suggestion"])
        self.assertEqual(t["defaults"], {})
        for step in range(2, 8):
            t = self.hand(t, report="继续", changes=[C] if step == 5 else [])
        self.assertEqual(self.ask("start", target="c")["defaults"], {})
        self.decide(self.ask("draft", draft=t["draft"]))
        defaults = self.ask("start", 1, target="c")["defaults"]
        self.assertEqual(defaults["b"]["genre"], "奇幻")
        self.assertNotIn("length", defaults["b"])

    def test_f03_relations(self):
        a = dict(id="a", type="character", text="林", motive="寻亲")
        rel = dict(id="r", type="relation", refs=["a", "b"], text="同名")
        self.publish(a, dict(a, id="b"), rel, dict(rel, id="s"))
        result = self.ask("propose", 1, changes=[dict(id="a", delete=True)])
        self.assertEqual((result["code"], result["reason"]), ("DEPENDENCY", "r, s"))
        self.assertEqual(self.ask("propose", 1, changes=[dict(rel, refs=["a", "a"])])["code"], "INVALID")
        self.assertEqual(self.ask("open")["records"]["r"], rel)

    def test_f04_order(self):
        d = dict(C, id="d", volume=2)
        outline = dict(id="o", type="outline", order=1, text="转折", refs=["c"])
        self.publish(C, d, outline)
        self.assertEqual(self.ask("open")["order"], ["c", "o", "d"])
        self.assertEqual(self.ask("propose", 1, changes=[dict(id="d", volume=1)])["code"], "ORDER")
        self.publish(dict(id="c", volume=3), version=1)
        self.assertEqual(self.ask("open")["order"], ["o", "d", "c"])
        self.assertEqual(self.ask("open")["records"]["c"], dict(C, volume=3))

    def test_f05_range(self):
        self.publish(dict(C, text="甲乙丙", protected=[[0, 1]]))
        patch = dict(id="c", mode="range", span=[1, 2], text="春雨")
        self.publish(patch, version=1)
        self.publish(dict(id="c", mode="append", text="丁"), version=2)
        self.assertEqual(self.ask("open")["records"]["c"]["text"], "甲春雨丙丁")
        for change, code in [(dict(patch, span=[0, 1]), "LOCKED"), (dict(patch, text=" "), "INVALID")]:
            self.assertEqual(self.ask("propose", 3, changes=[change])["code"], code)

    def test_f05_boundaries(self):
        self.publish(C)
        t = self.ask("start", 1, target="c", edit=True, mode="range", span=[1, 2])
        def send(task, *changes):
            return self.hand(task, base=1, report="试写", changes=list(changes))
        patch = dict(id="c", mode="range", span=[1, 2], text="夜雨")
        self.assertEqual(send(t, dict(id="c", text="整章"))["code"], "DENIED")
        t = send(send(t, patch))
        self.assertEqual(send(t, dict(patch, span=[0, 1]))["code"], "DENIED")
        self.assertEqual(send(t, dict(patch, span=[1, 3], text="雪"))["rows"]["c"]["text"], "春雪")

    def test_f06_evidence(self):
        rule = dict(id="r", type="rule", text="禁火", contradictions=["火"])
        self.publish(rule)
        result = self.ask("review", target="c", changes=[dict(C, text="雨\n火"), dict(rule, id="s")])
        self.assertEqual(result["sources"], ["r"])
        issues = {w["rule"]: w for w in result["warnings"]}
        self.assertEqual(issues["r"]["paragraph"], 2)
        self.assertEqual(issues["r"]["sentence"], "火")
        self.assertEqual(issues["s"]["assessment"], "待核实")
        self.assertEqual(self.ask("open")["records"], {"r": rule})

    def test_f07_rewrite(self):
        d = self.ask("propose", changes=[C, M])
        revised = self.decide(d, "rewrite", changes=[C])
        self.assertEqual(revised["parent"], d["draft"])
        self.assertEqual(self.decide(d)["code"], "TERMINAL")
        self.assertEqual(self.decide(revised, "reject")["status"], "rejected")
        self.assertEqual(self.ask("open")["records"], {})

    def test_f08_memory(self):
        changes = [C, M, dict(M, id="s", type="summary"), dict(M, id="f", type="fact")]
        self.decide(self.ask("propose", changes=changes), "reject")
        self.assertEqual(self.ask("start", target="c")["rows"], {})
        self.publish(*changes)
        self.assertEqual(set(self.ask("search", source="c")["sources"]), {"s", "m", "f"})
        self.assertEqual(self.ask("search", unresolved=True)["records"], [M])
        self.assertEqual(self.ask("propose", 1, changes=[dict(id="c", text="雪")])["code"], "EVIDENCE")

    def test_f09_snapshot(self):
        self.publish(C, dict(M, type="summary"))
        self.assertEqual(self.ask("search", version=0, recent=1)["records"], [])
        self.assertEqual(self.ask("search", version=1, recent=1, budget=0)["omitted"], ["m"])
        self.assertEqual(self.ask("search", who=("r", [], "reader"))["code"], "DENIED")

    def test_f10_resume(self):
        class Timeout:
            def generate(self, context):
                raise TimeoutError

        t = self.ask("start", target="c", edit=True)
        h = self.adapter(self.app, self.author)
        for _ in range(3):
            t = h.run_step(self.book, t["task"], {"manual": Timeout()})
        self.assertEqual((t["failure"], t["status"], t["step"]), ("timeout", "paused", 0))
        self.app = engine(self.path)
        self.assertEqual(self.ask("checkpoint", task=t["task"]), t)
        t = self.hand(t, "resume")
        for changes in [[C], [], [dict(id="c", mode="range", span=[0, 1], text="秋")], []]:
            t = self.hand(t, report="继续", changes=changes)
        last = self.hand(t, report="归档", key="last")
        self.assertEqual(last["status"], "pending")
        self.assertEqual(last, self.hand(t, report="归档", key="last"))
        self.assertEqual(self.hand(t, report="归档")["code"], "TERMINAL")

    def test_f11_restore(self):
        self.publish(C, M)
        self.publish(dict(id="c", text="秋雨"), dict(id="m", text="秋天"), version=1)
        self.assertEqual(len(self.ask("compare", **{"from": 1})["changes"]), 2)
        self.decide(self.ask("rollback", 2, version=1))
        self.assertEqual(self.ask("search", keyword="秋")["sources"], [])
        self.assertEqual(set(self.ask("search", keyword="秋", version=2)["sources"]), {"c", "m"})
        backup = self.path.with_suffix(".backup")
        self.app.store.backup(backup)
        copy = SQLite.restore(backup, self.path.with_suffix(".copy"))
        backup.write_text(backup.read_text().replace("春雨", "损坏"))
        with self.assertRaises(Fault):
            SQLite.restore(backup, self.path.with_suffix(".bad"))
        self.assertEqual(self.ask("open")["records"], {"c": C, "m": M})
        self.app.store = copy
        self.assertEqual(self.ask("open")["records"], {"c": C, "m": M})

    def test_f13_exchange(self):
        def exchange():
            data = self.ask("export")
            return self.ask("import", package=data["package"], checksum=data["checksum"])

        empty = exchange()
        self.assertEqual(empty["version"], 0)
        self.assertNotEqual(self.book, empty["book"])
        d = dict(C, id="d", order=2, refs=["c"])
        self.publish(d, C, M)
        self.ask("propose", 1, changes=[dict(id="c", text="草稿雨")])
        first = self.book
        imported = exchange()
        self.book = imported["book"]
        self.assertEqual(self.ask("open")["records"], {})
        self.decide(imported)
        self.assertEqual(self.ask("open")["records"], {"d": d, "c": C, "m": M})
        self.assertEqual(self.ask("open")["order"], ["c", "d"])
        self.book = first
        self.publish(dict(id="c", extra=[dict(api_key="example")]), version=1)
        self.assertEqual(self.ask("export")["code"], "SECRET")
        self.assertEqual(self.ask("export", version=1)["status"], "ok")

    def test_f23_history(self):
        style = dict(id="s", type="style", text="换词", ban=["春"], preferences=dict(pov="我"))
        self.publish(C, style, dict(style, id="t", source="c", preferences=dict(pov="他")))
        task = self.ask("start", 1, target="c")
        self.assertEqual(task["styles"], ["s", "t"])
        self.assertTrue(any(w.get("conflict") == "pov" for w in task["warnings"]))
        self.assertEqual(self.ask("start", 1, target="d")["styles"], ["s"])
        self.publish(dict(id="s", enabled=False), dict(id="t", enabled=False), version=1)
        new = self.ask("start", 2, target="c")
        self.assertFalse(new["warnings"])
        self.assertNotIn("s", new["rows"])
        old = self.ask("checkpoint", task=task["task"])
        self.assertEqual((old["style_version"], old["styles"]), (1, ["s", "t"]))

    def test_f28_staff(self):
        roles = ["写作", "审稿", "编辑", "记忆管理"]
        cfg = {role: dict(name="甲"+role, model=role, duty="职责"+role) for role in roles}
        self.app = engine(self.path, {"books": {self.book: cfg}})
        t = self.ask("start", target="c", edit=True)
        for role, changes in zip(["写作", "审稿", "编辑", "审稿", "记忆管理"],
                                 [[C], [], [dict(id="c", mode="range", span=[0, 1], text="秋")], [], [M]]):
            self.assertEqual(t["assistant"]["name"], "甲"+role)
            self.assertEqual(t["assistant"]["model"], role)
            if role == "审稿":
                self.assertFalse(t["assistant"]["write"])
                self.assertEqual(self.hand(t, report="改", changes=[C])["code"], "DENIED")
            t = self.hand(t, report="交接", changes=changes)
        self.assertEqual(t["status"], "pending")
        self.book = self.ask("create", title="雨")["book"]
        self.assertEqual(self.ask("start", target="c", edit=True)["assistant"]["name"], "写作")

    def test_f29_skills(self):
        path = self.path.parent / "SKILL.md"
        path.write_text("方法")
        link = self.path.parent / "other"
        link.symlink_to(self.path.parent, target_is_directory=True)
        skills = [dict(file=str(link / "SKILL.md")), dict(inline="只读")]
        self.app = engine(self.path, {"books": {self.book: {"总编剧": dict(skills=skills)}}})
        self.assertEqual(self.ask("start", target="c")["code"], "SKILL_PATH")
        skills[0]["file"] = str(path)
        t = self.ask("start", target="c", skills=[dict(inline="越权")])
        self.assertEqual(t["assistant"]["skills"], ["方法", "只读"])
        skills[0]["enabled"] = False
        self.assertEqual(self.ask("start", target="c")["assistant"]["skills"], ["只读"])
        skills[1]["inline"] = "password=example"
        self.assertEqual(self.ask("start", target="c")["code"], "SKILL_SECRET")


class Lines(Acceptance):
    adapter = JsonLines

#!/usr/bin/env python3
"""Write parity goldens from the reference implementation.

Usage: dump_reference.py --reference <dir> --fixtures <dir> --out <dir>

Imports the reference modules from --reference, runs project parsing, session
matching, overlap flags and receipts over the synthetic fixtures in --fixtures, and writes
JSON shaped like the TypeScript interfaces into --out. Reads nothing outside
--reference and --fixtures. Never writes into --reference.
"""
import argparse
import base64
import inspect
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True

PROJECTS_DIR = "40_PROJECTS"  # the project folder name of the public layout, under the vault prefix
BRIEF_NOW = "2026-11-28T12:00:00+00:00"
NEUTRAL_START = "--- PROJECT BRIEF ---"
NEUTRAL_PRODUCT = "agentsview"

TOOL_OF_AGENT = {"claude": "claude_code", "codex": "codex", "antigravity": "antigravity",
                 "chatgpt": "chatgpt", "claude.ai": "claude_ai"}


def load_reference(ref):
    sys.path.insert(0, str(ref))
    import config, matching, overlap, projects, receipts  # noqa: E401
    from model import Session
    return config, matching, overlap, projects, Session, receipts


def load_brief_modules():
    """The reference brief and next-prompt modules (imported after load_reference put them on the path)."""
    import brief, workstreams  # noqa: E401
    from sources import common
    return brief, workstreams, common


def project_json(p, fm):
    state = {"table": "ok"}.get(p.ladder_state, p.ladder_state)
    updated = fm.get("updated")
    repo = fm.get("repo")
    return {
        "slug": p.slug,
        "name": p.name,
        "status": p.status,
        "repo": repo if isinstance(repo, str) and repo else None,
        "updated": updated if isinstance(updated, str) and updated else None,
        "work_paths": p.work_paths,
        "match_keywords": p.match_keywords,
        "ladder_state": state,
        "milestones": [{"id": m.id, "stage": m.stage, "title": m.name, "status": m.status,
                        "unverified": m.unverified, "date": m.date or None}
                       for m in p.milestones],
        "change_history": [{"date": r.date, "agent": r.agent, "text": r.change} for r in p.change_history],
        "current_status": p.current_status,
        "next_actions": p.next_actions,
    }


def ref_session(Session, row, slug=None):
    """Map a SessionRow-shaped dict onto the reference session model."""
    day = row.get("last_activity_at") or row.get("ended_at") or row.get("started_at") or ""
    return Session(
        tool=TOOL_OF_AGENT.get(row["agent"].lower(), row["agent"].lower()),
        id=row["id"],
        title=row.get("title") or "",
        first_prompt=row.get("title") or "",  # a session row carries no prompt text: the title stands in
        started_at=row.get("started_at") or day,
        updated_at=day,
        cwd=row.get("cwd") or "",
        paths=list(row.get("touched_paths") or []),
        written_paths=list(row.get("written_paths") or []),
        milestone_ids_seen=list(row.get("milestone_ids_seen") or []),
        project=slug,
    )


def reference_project_dir(matching):
    """Name of the folder the reference keeps project folders in, read from its matcher."""
    m = re.search(r'root \+ "/([^"/]+)/"', inspect.getsource(matching.match_project))
    if not m:
        sys.exit("cannot find the reference project folder name")
    return m.group(1)


def reference_names(matching):
    """Reference's mount name and system folder name, read from its matcher source."""
    mount = re.search(r"/mnt/([a-z0-9_]+)\(\?=", matching.COWORK_PREFIX_RE.pattern)
    system = re.search(r'_under\(cwd, root \+ "/([^"/]+)"\)', inspect.getsource(matching.match_project))
    if not mount or not system:
        sys.exit("cannot find the reference mount or system folder name")
    return mount.group(1), system.group(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reference", required=True)
    ap.add_argument("--fixtures", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    ref, fx, out = Path(a.reference).resolve(), Path(a.fixtures).resolve(), Path(a.out)
    config, matching, overlap, projects, Session, receipts = load_reference(ref)
    out.mkdir(parents=True, exist_ok=True)

    def write(name, data):
        (out / name).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    parsed = {}
    for path in sorted(fx.glob("*.md")):
        text = path.read_text(encoding="utf-8-sig")
        p = projects.parse_project(path.stem, text)
        parsed[path.stem] = p
        write(f"project-{path.stem}.json", project_json(p, projects.parse_frontmatter(text.replace("\r\n", "\n"))))
    plist = list(parsed.values())

    # Matching. The public layout keeps project folders in <root>/PROJECTS; the reference
    # keeps them under another folder name, so written paths are translated before the call.
    theirs = reference_project_dir(matching)
    their_mount, their_system = reference_names(matching)
    spec = json.loads((fx / "match-sessions.json").read_text(encoding="utf-8"))
    root = spec["lifeRoots"][0]

    def translate(x):
        mount = "/mnt/" + spec["mountNames"][0]
        x = x.replace(mount + "/" + spec["systemDirs"][0], "/mnt/" + their_mount + "/" + their_system)
        x = x.replace(mount, "/mnt/" + their_mount)
        x = x.replace(root + "/" + spec["systemDirs"][0], root + "/" + their_system)
        x = re.sub(r"/PROJECTS(?=/|$)", "/" + theirs, x)
        if x.startswith("PROJECTS/"):
            return theirs + "/" + x[len("PROJECTS/"):]
        return x

    results = []
    for row in spec["sessions"]:
        row = dict(row)
        for key in ("touched_paths", "written_paths"):
            row[key] = [translate(x) for x in row[key]]
        row["cwd"] = translate(row["cwd"]) if row.get("cwd") else row.get("cwd")
        s = matching.match_session(ref_session(Session, row), plist, Path(root))
        if s.project_confidence == "path":
            index = matching._index(plist, Path(root))
            cwd = matching.norm_path(s.cwd, Path(root)) if s.cwd else ""
            rule = "cwd" if cwd and matching._best_prefix(cwd, index) else "touched"
        elif s.project_confidence == "vault":
            rule = "written"
        elif s.project_confidence == "keyword":
            rule = "keyword"
        else:
            rule = "system" if s.project == matching.PROJECT_SYSTEM else "none"
        results.append({"id": s.id, "project": s.project, "rule": rule, "milestones_confirmed": s.milestone_ids})
    write("match.json", results)

    # Flags, with the reference's day thresholds pinned to the values in the fixture.
    fspec = json.loads((fx / "flag-sessions.json").read_text(encoding="utf-8"))
    cfg = fspec["cfg"]
    config.parallel_days = lambda: cfg["parallel_days"]
    config.repeat_days = lambda: cfg["repeat_days"]
    config.drift_days = lambda: cfg["drift_days"]
    config.repeat_jaccard = lambda: 0.5
    flags = {}
    for slug, rows in fspec["sessions"].items():
        p = parsed[slug]
        own = {m.id for m in p.milestones}
        sessions = []
        for row in rows:
            s = ref_session(Session, row, slug)
            confirmed = [i for i in s.milestone_ids_seen if i in own]
            s.milestone_ids = confirmed
            s.milestone = confirmed[0] if confirmed else None
            s.milestone_confidence = "confirmed" if confirmed else "none"
            sessions.append(s)
        flags[slug] = [{"project": f["project"], "kind": f["type"], "detail": f["message"]}
                       for f in overlap.project_flags(p, sessions)]
    write("flags.json", {"today": fspec["today"], "cfg": cfg, "flags": flags})

    # Receipts: every fixture receipt runs parse, validate, preview and apply against a fresh temp copy of
    # the fixture projects.
    write("receipts.json", dump_receipts(receipts, fx))

    # Brief and next prompt: the reference texts for each fixture project, with no sessions and no flags.
    write("brief.json", dump_brief(parsed))


def receipt_project_dir(receipts):
    """Name of the folder the reference receipts keep project folders in, read from its locator."""
    m = re.search(r'os\.path\.join\(str\(vault_root\), "([^"/]+)"\)', inspect.getsource(receipts._locate))
    if not m:
        sys.exit("cannot find the reference receipts project folder name")
    return m.group(1)


def dump_receipts(receipts, fx):
    theirs = receipt_project_dir(receipts)
    cases = json.loads((fx / "receipts.json").read_text(encoding="utf-8"))
    pristine = Path(tempfile.mkdtemp(prefix="life2-receipts-"))
    try:
        for path in sorted(fx.glob("*.md")):
            dest = pristine / theirs / path.stem
            dest.mkdir(parents=True)
            shutil.copyfile(path, dest / "PROJECT.md")

        def tr(x):
            return x.replace(theirs, PROJECTS_DIR) if isinstance(x, str) else x

        out = []
        for case in cases:
            vault = Path(tempfile.mkdtemp(prefix="life2-receipt-vault-"))
            try:
                shutil.copytree(pristine / theirs, vault / theirs)
                text, today = case["text"], case["today"]
                parsed = receipts.parse(text)
                v = receipts.validate(vault, parsed, today)
                prev = receipts.preview(vault, text, today)
                rec = dict(v["receipt"]) if v["receipt"] else None
                if rec is not None and rec["status"] is None:
                    rec["status"] = ""
                row = {
                    "name": case["name"],
                    "fields": parsed["fields"],
                    "parse_errors": parsed["errors"],
                    "errors": [tr(e) for e in v["errors"]],
                    "warnings": [tr(w) for w in v["warnings"]],
                    "receipt": rec,
                    "preview_ok": prev["ok"],
                    "base_sha256": prev["base_sha256"],
                    "already_applied": prev["already_applied"],
                }
                slug = parsed["fields"].get("project", "")
                target = vault / theirs / slug / "PROJECT.md" if re.fullmatch(r"[A-Za-z0-9_-]+", slug) else None
                row["bytes_b64"] = None
                if prev["base_sha256"]:
                    res = receipts.apply(vault, text, prev["base_sha256"], today)
                    row["apply"] = {"ok": res["ok"], "applied": res["applied"], "errors": [tr(e) for e in res["errors"]]}
                    row["bytes_b64"] = base64.b64encode(target.read_bytes()).decode("ascii")
                    row["new_sha256"] = res["new_sha256"]
                    if case.get("twice"):
                        again = receipts.apply(vault, text, row["new_sha256"], today)
                        row["again"] = {"ok": again["ok"], "applied": again["applied"], "errors": [tr(e) for e in again["errors"]]}
                        row["again_bytes_b64"] = base64.b64encode(target.read_bytes()).decode("ascii")
                else:
                    res = receipts.apply(vault, text, "0" * 64, today)
                    row["apply"] = {"ok": res["ok"], "applied": res["applied"], "errors": [tr(e) for e in res["errors"]]}
                out.append(row)
            finally:
                shutil.rmtree(vault, ignore_errors=True)
        return out
    finally:
        shutil.rmtree(pristine, ignore_errors=True)


def dump_brief(parsed):
    """build_brief with no sessions and no flags, and next_prompt for a synthetic session, per project.

    The reference names itself in its brief marker and in the next prompt; both are replaced with neutral
    words (the marker by NEUTRAL_START, the product name by NEUTRAL_PRODUCT) before anything is written.
    """
    from datetime import datetime
    brief, workstreams, common = load_brief_modules()
    from model import Session
    now = datetime.fromisoformat(BRIEF_NOW)
    out = {"now": BRIEF_NOW, "start": NEUTRAL_START, "end": common.BRIEF_END, "projects": {}}
    for slug, p in parsed.items():
        text = brief.build_brief(p, [], [], now).replace(common.BRIEF_START, NEUTRAL_START)
        s = Session(tool="codex", id="s-1", title="t", first_prompt="p", started_at="", updated_at="",
                    cwd="", paths=[], written_paths=[], milestone_ids_seen=[], project=slug)
        prompt = workstreams.next_prompt(s, p.name)
        product = re.match(r"Continue this (.+?) workstream\.", prompt)
        if not product:
            sys.exit("cannot find the reference product name in its next prompt")
        prompt = prompt.replace(product.group(1), NEUTRAL_PRODUCT)
        out["projects"][slug] = {"brief": text, "next_prompt": prompt}
    return out


if __name__ == "__main__":
    main()

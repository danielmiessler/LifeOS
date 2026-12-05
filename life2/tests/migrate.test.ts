import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { compareTrees, diffValidatorOutput, findAuthorityCopies, linkPaths, parseMoveList, parseValidators, verifyMigration } from "../lib/migrate.ts";
import type { MoveList, ValidatorSpec } from "../lib/migrate.ts";
import { parseRules } from "../lib/zones.ts";

const P = "VAULT";
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

function put(root: string, files: Record<string, string>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
}

// a synthetic validator: prints FAIL lines naming the tree root
const CHECK_PY = 'import os, sys\nprint("FAIL standing " + os.getcwd())\nprint("ok")\nsys.exit(0)\n';

function mkdir(): string {
  const d = mkdtempSync(join(tmpdir(), "migrate-"));
  made.push(d);
  return d;
}

describe("compareTrees", () => {
  test("identical trees pass", () => {
    const m = new Map([["a", "1"], ["b", "2"]]);
    expect(compareTrees(m, new Map(m)).every((r) => r.status === "ok")).toBe(true);
  });
  test("a changed byte, a missing file and an extra file", () => {
    const rows = compareTrees(new Map([["a", "1"], ["b", "2"]]), new Map([["a", "9"], ["c", "3"]]));
    expect(rows.map((r) => [r.path, r.status])).toEqual([["a", "changed"], ["b", "missing"], ["c", "extra"]]);
    expect(rows[1].sha256_dest).toBeNull();
  });
});

describe("findAuthorityCopies", () => {
  test("a second live SOUL.md is reported; archived copies are ignored", () => {
    const r = findAuthorityCopies(["VAULT/SOUL.md", "PRINCIPAL/SOUL.md", "VAULT/90_ARCHIVE/old/SOUL.md", "VAULT/AGENTS.md"]);
    expect(r["SOUL.md"]).toHaveLength(2);
    expect(r["AGENTS.md"]).toBeUndefined();
  });
  test("one live copy each gives an empty result", () => {
    expect(findAuthorityCopies(["VAULT/SOUL.md", "VAULT/00_HOME/PICK_UP_HERE.md", "VAULT/90_ARCHIVE/SOUL.md"])).toEqual({});
  });
});

describe("diffValidatorOutput", () => {
  test("new validator failures only", () => {
    expect(diffValidatorOutput("FAIL a\nFAIL b\nok", "FAIL a\nFAIL c\nok")).toEqual(["FAIL c"]);
  });
  test("ignores the root path prefix", () => {
    expect(diffValidatorOutput("FAIL x /tmp/src/n.md\nFAIL y", "FAIL x /tmp/dest/VAULT/n.md\nFAIL z", "/tmp/src", "/tmp/dest/VAULT")).toEqual(["FAIL z"]);
  });
});

describe("parseValidators", () => {
  test("rejects a malformed entry", () => {
    expect(() => parseValidators([{ cmd: [] }])).toThrow();
    expect(parseValidators([{ cmd: ["x"], cwd_rel: "d" }])).toEqual([{ cmd: ["x"], cwd_rel: "d" }]);
  });
});

// ---------------------------------------------------------------- move-list mode

const H = (t: string) => new Bun.CryptoHasher("sha256").update(t).digest("hex");
const COMMIT = "a".repeat(40);
const FAKE_KEY = ["AK", "IA"].join("") + "ABCDEFGHIJKLMNOP"; // built at run time so the scanner never sees a literal key
const listOf = (entries: unknown[]) => ({ schema: 1, vault_commit: COMMIT, entries });
const entry = (source: string, label: string, content = "x\n") => ({ source, label, sha256: H(content) });

describe("parseMoveList", () => {
  test("accepts a valid list and an empty one", () => {
    const l = parseMoveList(listOf([entry("notes/a.md", "MOVE"), entry("ext/b.md", "LINK"), entry("old/c.md", "LEAVE")]));
    expect(l.entries.map((e) => e.label)).toEqual(["MOVE", "LINK", "LEAVE"]);
    expect(parseMoveList(listOf([])).entries).toEqual([]);
    expect(parseMoveList(JSON.stringify(listOf([entry("a.md", "MOVE")]))).entries.length).toBe(1);
  });
  const bad = (entries: unknown[], needle: string) =>
    expect(() => parseMoveList(listOf(entries))).toThrow(needle);
  test("rejects absolute, parent-segment, duplicate, bad label and bad sha entries, naming the entry", () => {
    bad([entry("/etc/passwd", "MOVE")], "/etc/passwd");
    bad([entry("C:/Users/w/a.md", "MOVE")], "C:/Users/w/a.md");
    bad([entry("notes/../../x.md", "MOVE")], "notes/../../x.md");
    bad([entry("a.md", "MOVE"), entry("a.md", "LINK")], "duplicate");
    bad([entry("a.md", "COPY")], "COPY");
    bad([{ source: "a.md", label: "MOVE", sha256: "abc" }], "a.md");
    bad([{ source: "a.md", label: "MOVE" }], "a.md");
  });
  test("an empty vault_commit is allowed only when there is no MOVE entry", () => {
    expect(parseMoveList({ schema: 1, vault_commit: "", entries: [entry("a.md", "LINK")] }).entries.length).toBe(1);
    expect(() => parseMoveList({ schema: 1, vault_commit: "", entries: [entry("a.md", "MOVE")] })).toThrow("vault_commit");
  });
  test("rejects bad schema and commit", () => {
    expect(() => parseMoveList({ schema: 2, vault_commit: COMMIT, entries: [] })).toThrow("schema");
    expect(() => parseMoveList({ schema: 1, vault_commit: "xyz", entries: [] })).toThrow("vault_commit");
    expect(() => parseMoveList({ schema: 1, vault_commit: COMMIT })).toThrow("entries");
  });
});

describe("linkPaths", () => {
  test("returns only LINK sources", () => {
    const l = parseMoveList(listOf([entry("a.md", "MOVE"), entry("ext/b", "LINK"), entry("c.md", "LEAVE")]));
    expect(linkPaths(l)).toEqual(["ext/b"]);
  });
});

describe("verifyMigration with a move list", () => {
  function mv(): { src: string; user: string; list: MoveList; zones: ReturnType<typeof parseRules> } {
    const src = mkdir();
    const user = mkdir();
    put(src, { "notes/a.md": "alpha\n", "notes/b.md": "beta\n", "ext/l.md": "link\n" });
    put(user, { "VAULT/notes/a.md": "alpha\n", "VAULT/notes/b.md": "beta\n" });
    const list = parseMoveList(listOf([entry("notes/a.md", "MOVE", "alpha\n"), entry("notes/b.md", "MOVE", "beta\n"), entry("ext/l.md", "LINK", "link\n")]));
    const zones = parseRules({ home: "/Users/a", records_roots: [join(user, "VAULT", "Records")], secret_basenames: [".env"], secret_suffixes: [".pem"], allow_basenames: [], case_insensitive: false });
    return { src, user, list, zones };
  }
  const run = (m: ReturnType<typeof mv>) =>
    verifyMigration({ src: m.src, dest: m.user, prefix: P, zones: m.zones, validators: [], moveList: m.list });

  test("missing zones throw before any read", () => {
    const m = mv();
    expect(() => verifyMigration({ src: m.src, dest: m.user, prefix: P, validators: [], moveList: m.list })).toThrow("zones");
  });
  test("passes when only MOVE entries arrived intact", () => {
    const r = run(mv());
    expect(r.reasons).toEqual([]);
    expect(r.pass).toBe(true);
    expect(r.files).toBe(2);
    expect(r.ok).toBe(2);
    expect(r.unexpected).toEqual([]);
  });
  test("a file missing in dest, changed vs list, and changed vs source are each reported", () => {
    const m = mv();
    rmSync(join(m.user, "VAULT/notes/a.md"));
    expect(run(m).missing).toEqual(["notes/a.md"]);
    put(m.user, { "VAULT/notes/a.md": "alpha\n" });
    put(m.user, { "VAULT/notes/b.md": "tampered\n" });
    let r = run(m);
    expect(r.changed).toEqual(["notes/b.md"]);
    expect(r.pass).toBe(false);
    // dest matches the list but the source has since changed
    put(m.user, { "VAULT/notes/b.md": "beta\n" });
    put(m.src, { "notes/b.md": "beta edited\n" });
    r = run(m);
    expect(r.source_changed).toEqual(["notes/b.md"]);
    expect(r.pass).toBe(false);
  });
  test("a LINK or unlisted file under the prefix is unexpected", () => {
    const m = mv();
    put(m.user, { "VAULT/ext/l.md": "link\n", "VAULT/other.md": "o\n", "VAULT/.provenance.json": "{}" });
    const r = run(m);
    expect(r.unexpected).toEqual(["ext/l.md", "other.md"]);
    expect(r.pass).toBe(false);
  });
  test("a Zone 3 path under the prefix is reported and its content is not scanned", () => {
    const m = mv();
    put(m.user, { "VAULT/Records/x.txt": FAKE_KEY + "\n" });
    const r = run(m);
    expect(r.zone3_findings).toEqual(["VAULT/Records/x.txt"]);
    expect(r.secret_findings).toEqual([]);
    expect(r.pass).toBe(false);
  });
  test("a second live authority file and a secret are failures", () => {
    const m = mv();
    put(m.user, { "VAULT/a/SOUL.md": "s\n", "VAULT/b/SOUL.md": "s\n", "VAULT/notes/k.txt": FAKE_KEY + "\n" });
    const r = run(m);
    expect(Object.keys(r.authority_copies)).toEqual(["SOUL.md"]);
    expect(r.secret_findings.length).toBe(1);
  });
  test("a validator failure that exists only in the destination fails", () => {
    const m = mv();
    put(m.src, { "check.py": CHECK_PY });
    put(m.user, { "VAULT/check.py": CHECK_PY.replace("sys.exit(0)", 'print("FAIL brand new")\nsys.exit(0)') });
    m.list = parseMoveList(listOf([entry("notes/a.md", "MOVE", "alpha\n"), entry("notes/b.md", "MOVE", "beta\n"), entry("check.py", "MOVE", CHECK_PY)]));
    const r = verifyMigration({ src: m.src, dest: m.user, prefix: P, zones: m.zones, validators: [{ cmd: ["python3", "check.py"] }], moveList: m.list });
    expect(r.validators[0].new_failures).toEqual(["FAIL brand new"]);
    expect(r.pass).toBe(false);
  });
  test("without a move list there is no full-tree mode", () => {
    const m = mv();
    expect(() => verifyMigration({ src: m.src, dest: m.user, prefix: P, zones: m.zones, validators: [] } as never)).toThrow("move list");
  });
  test("a relative src into a records root is still reported as Zone 3", () => {
    const m = mv();
    m.zones.records_roots = [join(m.src, "notes")];
    const r = verifyMigration({ src: relative(process.cwd(), m.src), dest: relative(process.cwd(), m.user), prefix: P, zones: m.zones, validators: [], moveList: m.list });
    expect(r.zone3_findings.some((f) => f.startsWith("source:"))).toBe(true);
  });
  test("the CLI requires --move-list (exit 2 with usage) and never reads without it", () => {
    const m = mv();
    const zp = join(mkdir(), "zones.json");
    writeFileSync(zp, JSON.stringify(m.zones));
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../tools/VerifyMigration.ts"), "--src", m.src, "--dest", m.user, "--prefix", P, "--zones", zp], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("--move-list");
    expect(r.stdout.toString()).toBe("");
  });
  test("a MOVE source inside Zone 3 is reported and never hashed", () => {
    const m = mv();
    m.zones.records_roots = [join(m.src, "notes")];
    const r = run(m);
    expect(r.zone3_findings.length).toBeGreaterThan(0);
    expect(r.pass).toBe(false);
  });
});

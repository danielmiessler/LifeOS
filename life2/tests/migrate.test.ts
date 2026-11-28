import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compareTrees, diffValidatorOutput, findAuthorityCopies, linkPaths, parseMoveList, parseValidators, verifyMigration } from "../lib/migrate.ts";
import type { MoveList, ValidatorSpec } from "../lib/migrate.ts";
import { parseRules } from "../lib/zones.ts";

const P = "VAULT";
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: ENV, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

function put(root: string, files: Record<string, string>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
}

const VAULT_FILES: Record<string, string> = {
  "SOUL.md": "soul v2\n",
  "AGENTS.md": "agents\n",
  "00_HOME/PICK_UP_HERE.md": "pick up\n",
  "notes/a.md": "alpha\n",
  // a synthetic validator: prints FAIL lines naming the tree root
  "check.py": 'import os, sys\nprint("FAIL standing " + os.getcwd())\nprint("ok")\nsys.exit(0)\n',
};

function mkdir(): string {
  const d = mkdtempSync(join(tmpdir(), "migrate-"));
  made.push(d);
  return d;
}

/** Source repo with SOUL.md history, and a dest repo holding it under VAULT via git subtree. */
function fixture(): { src: string; dest: string; zones: string } {
  const src = mkdir();
  git(src, "init", "-q", "-b", "main");
  put(src, { ...VAULT_FILES, "SOUL.md": "soul v1\n" });
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "first");
  put(src, { "SOUL.md": "soul v2\n" });
  git(src, "commit", "-q", "-am", "second");
  const dest = mkdir();
  git(dest, "init", "-q", "-b", "main");
  put(dest, { "README.md": "user\n" });
  git(dest, "add", "-A");
  git(dest, "commit", "-q", "-m", "init");
  git(dest, "subtree", "add", "--prefix", P, src, "main");
  const zones = join(mkdir(), "zones.json");
  writeFileSync(
    zones,
    JSON.stringify({
      home: "/Users/a",
      records_roots: [join(dest, P, "Records")],
      secret_basenames: [".env"],
      secret_suffixes: [".pem"],
      allow_basenames: [],
      case_insensitive: false,
    }),
  );
  return { src, dest, zones };
}

const validators: ValidatorSpec[] = [{ cmd: ["python3", "check.py"] }];
const verify = (f: { src: string; dest: string; zones: string }, extra: Partial<Parameters<typeof verifyMigration>[0]> = {}) =>
  verifyMigration({ src: f.src, dest: f.dest, prefix: P, zones: parseRules(JSON.parse(require("node:fs").readFileSync(f.zones, "utf8"))), validators, ...extra });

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

describe("verifyMigration", () => {
  test("a subtree move of identical content passes with history", () => {
    const f = fixture();
    const r = verify(f);
    expect(r.reasons).toEqual([]);
    expect(r.pass).toBe(true);
    expect(r.history_preserved).toBe(true);
    expect(r.files).toBe(5);
    expect(r.ok).toBe(5);
    expect(r.validators[0].new_failures).toEqual([]);
  });

  test("a changed byte and a missing file fail", () => {
    const f = fixture();
    put(f.dest, { [`${P}/notes/a.md`]: "alphA\n" });
    git(f.dest, "commit", "-q", "-am", "edit");
    git(f.dest, "rm", "-q", `${P}/check.py`);
    const r = verify(f);
    expect(r.changed).toEqual(["notes/a.md"]);
    expect(r.missing).toEqual(["check.py"]);
    expect(r.pass).toBe(false);
  });

  test("a plain copy does not preserve history", () => {
    const f = fixture();
    const dest = mkdir();
    git(dest, "init", "-q", "-b", "main");
    put(dest, Object.fromEntries(Object.entries(VAULT_FILES).map(([p, c]) => [`${P}/${p}`, c])));
    git(dest, "add", "-A");
    git(dest, "commit", "-q", "-m", "copy");
    const r = verify({ ...f, dest });
    expect(r.history_preserved).toBe(false);
    expect(r.pass).toBe(false);
  });

  test("a second live SOUL.md fails", () => {
    const f = fixture();
    put(f.dest, { "PRINCIPAL/SOUL.md": "other\n" });
    git(f.dest, "add", "-A");
    git(f.dest, "commit", "-q", "-m", "dup");
    const r = verify(f);
    expect(r.authority_copies["SOUL.md"]).toHaveLength(2);
    expect(r.pass).toBe(false);
  });

  test("a secret is reported by path, never by value", () => {
    const f = fixture();
    const token = "ghp_" + "a1B2c3D4e5".repeat(4);
    put(f.dest, { [`${P}/notes/leak.md`]: `key ${token}\n` });
    git(f.dest, "add", "-A");
    git(f.dest, "commit", "-q", "-m", "leak");
    const r = verify(f);
    expect(r.secret_findings).toEqual([`${P}/notes/leak.md [gh-token]`]);
    expect(JSON.stringify(r)).not.toContain(token);
    expect(r.pass).toBe(false);
  });

  test("a tracked Zone 3 path fails; missing zones fail closed", () => {
    const f = fixture();
    put(f.dest, { [`${P}/Records/case.txt`]: "private\n" });
    git(f.dest, "add", "-A");
    git(f.dest, "commit", "-q", "-m", "records");
    expect(verify(f).zone3_findings).toEqual([`${P}/Records/case.txt`]);
    const g = fixture();
    const r = verify(g, { zones: undefined });
    expect(r.reasons).toContain("zones not provided");
    expect(r.pass).toBe(false);
  });

  test("a validator failure that exists only in the destination fails", () => {
    const f = fixture();
    put(f.dest, { [`${P}/check.py`]: VAULT_FILES["check.py"].replace("sys.exit(0)", 'print("FAIL brand new")\nsys.exit(0)') });
    git(f.dest, "commit", "-q", "-am", "validator drift");
    const r = verify(f);
    expect(r.validators[0].new_failures).toEqual(["FAIL brand new"]);
    expect(r.pass).toBe(false);
  });

  test("verification does not modify either repo", () => {
    const f = fixture();
    const before = [git(f.src, "status", "--porcelain"), git(f.dest, "status", "--porcelain"), git(f.dest, "rev-parse", "HEAD")];
    verify(f);
    expect([git(f.src, "status", "--porcelain"), git(f.dest, "status", "--porcelain"), git(f.dest, "rev-parse", "HEAD")]).toEqual(before);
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
    expect(r.history_preserved).toBeNull();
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
  test("a MOVE source inside Zone 3 is reported and never hashed", () => {
    const m = mv();
    m.zones.records_roots = [join(m.src, "notes")];
    const r = run(m);
    expect(r.zone3_findings.length).toBeGreaterThan(0);
    expect(r.pass).toBe(false);
  });
});

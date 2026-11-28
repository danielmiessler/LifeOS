import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compareTrees, diffValidatorOutput, findAuthorityCopies, parseValidators, verifyMigration } from "../lib/migrate.ts";
import type { ValidatorSpec } from "../lib/migrate.ts";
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

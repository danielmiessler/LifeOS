import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { planMigration, withProvenance, hasProvenanceConflict, bodyOf, toCsv, verifyWritten, type VaultMap } from "../lib/migrate.ts";
import { sha256 } from "../lib/render.ts";

const TOOL = join(import.meta.dir, "../tools/MigrateVault.ts");
const DATE = "2026-01-02";

const baseMap = (over: Partial<VaultMap> = {}): VaultMap => ({
  schema: 1,
  source_commit: "abc",
  source_label: "vault",
  rules: [{ from: "40_PROJECTS/**", to: "PROJECTS", mode: "verbatim" }],
  exclude: [".obsidian/**", "**/.DS_Store"],
  archive_rest_to: "ARCHIVE/vault",
  ...over,
});

describe("planMigration", () => {
  test("first matching rule wins and remainder is kept", () => {
    const map = baseMap({
      rules: [
        { from: "40_PROJECTS/**", to: "PROJECTS", mode: "verbatim" },
        { from: "40_PROJECTS/a/**", to: "OTHER", mode: "verbatim" },
      ],
    });
    const [r] = planMigration(["40_PROJECTS/a/PROJECT.md"], map);
    expect(r.dest).toBe("PROJECTS/a/PROJECT.md");
    expect(r.rule).toBe(0);
  });

  test("unmapped files go to the archive, never dropped", () => {
    const files = ["40_PROJECTS/a/x.md", "weird/thing.txt", "TOP.md", ".obsidian/app.json"];
    const rows = planMigration(files, baseMap());
    expect(rows.length).toBe(files.length);
    const weird = rows.find((r) => r.src === "weird/thing.txt")!;
    expect(weird.rule).toBe("archive");
    expect(weird.dest).toBe("ARCHIVE/vault/weird/thing.txt");
  });

  test("excluded files are listed as excluded and win over rules", () => {
    const map = baseMap({ rules: [{ from: "**", to: "ALL", mode: "verbatim" }] });
    const rows = planMigration([".obsidian/app.json", ".DS_Store", "a/.DS_Store", "a/b.md"], map);
    expect(rows.map((r) => r.action)).toEqual(["excluded", "excluded", "excluded", "create"]);
    expect(rows[0].rule).toBe("excluded");
    expect(rows[3].dest).toBe("ALL/a/b.md");
  });

  test("exact rule keeps the basename; single star keeps remainder below fixed prefix", () => {
    const map = baseMap({
      rules: [
        { from: "SOUL.md", to: "ARCHIVE/x", mode: "verbatim" },
        { from: "50_REVIEW_QUEUES/PROPOSAL_ADR-*", to: "ADR", mode: "verbatim" },
      ],
    });
    const rows = planMigration(["SOUL.md", "50_REVIEW_QUEUES/PROPOSAL_ADR-001.md", "50_REVIEW_QUEUES/sub/PROPOSAL_ADR-2.md"], map);
    expect(rows[0].dest).toBe("ARCHIVE/x/SOUL.md");
    expect(rows[1].dest).toBe("ADR/PROPOSAL_ADR-001.md");
    expect(rows[2].rule).toBe("archive");
  });

  test("two sources mapping to one destination throws naming both", () => {
    const map = baseMap({
      rules: [
        { from: "a/*.md", to: "OUT", mode: "verbatim" },
        { from: "b/*.md", to: "OUT", mode: "verbatim" },
      ],
    });
    expect(() => planMigration(["a/x.md", "b/x.md"], map)).toThrow(/a\/x\.md.*b\/x\.md/s);
  });

  test("collisions fold case; empty or dot destination dirs are rejected", () => {
    const map = baseMap({ rules: [{ from: "**", to: "OUT", mode: "verbatim" }] });
    expect(() => planMigration(["a/X.md", "a/x.md"], map)).toThrow(/a\/X\.md.*a\/x\.md/s);
    for (const to of ["", ".", "/"]) {
      expect(() => planMigration(["a.md"], baseMap({ rules: [{ from: "**", to, mode: "verbatim" }] }))).toThrow(/non-empty/);
    }
    expect(() => planMigration(["a.md"], baseMap({ archive_rest_to: "." }))).toThrow(/non-empty/);
    for (const to of ["./", "a/./b", "a//b", "a/../b"]) {
      expect(() => planMigration(["a.md"], baseMap({ rules: [{ from: "**", to, mode: "verbatim" }] }))).toThrow(/segment|non-empty/);
    }
  });

  test("destinations escaping the user dir are rejected", () => {
    expect(() => planMigration(["a.md"], baseMap({ archive_rest_to: "../out" }))).toThrow(/\.\./);
    expect(() => planMigration(["a.md"], baseMap({ archive_rest_to: "/abs" }))).toThrow();
  });
});

describe("withProvenance", () => {
  const add = (b: string) => withProvenance(b, "40_PROJECTS/a.md", "c0ffee", "vault", DATE);

  test("adds frontmatter when absent and keeps body", () => {
    const out = add("# Title\n\nbody\n");
    expect(out).toBe(
      "---\nsource_paths: [vault/40_PROJECTS/a.md]\nmigrated_from_commit: c0ffee\nmigrated: 2026-01-02\n---\n# Title\n\nbody\n",
    );
    expect(bodyOf(out)).toBe("# Title\n\nbody\n");
  });

  test("keeps every existing key in order and the body bytes (CRLF)", () => {
    const src = "---\r\ntitle: X\r\ntags: [a, b]\r\n---\r\n# H\r\n\r\ntext\r\n";
    const out = add(src);
    expect(out.startsWith("---\r\ntitle: X\r\ntags: [a, b]\r\nsource_paths:")).toBe(true);
    expect(out.endsWith("---\r\n# H\r\n\r\ntext\r\n")).toBe(true);
    expect(bodyOf(out)).toBe(bodyOf(src));
    expect(out).toContain("migrated: 2026-01-02\r\n---");
  });

  test("replaces an existing key line, appends to existing source_paths", () => {
    const src = "---\nmigrated: 1999-01-01\nsource_paths: [other/z.md]\nz: 1\n---\nbody";
    const out = add(src);
    expect(out).toBe(
      "---\nmigrated: 2026-01-02\nsource_paths: [other/z.md, vault/40_PROJECTS/a.md]\nz: 1\nmigrated_from_commit: c0ffee\n---\nbody",
    );
    expect(add(out)).toBe(out);
  });

  test("block-list source_paths gets an appended item", () => {
    const src = "---\nsource_paths:\n  - other/z.md\nk: v\n---\nb\n";
    const out = add(src);
    expect(out.startsWith("---\nsource_paths:\n  - other/z.md\n  - vault/40_PROJECTS/a.md\nk: v\n")).toBe(true);
  });

  test("unsafe source_paths shapes are left untouched and flagged", () => {
    for (const v of ["[x] # c", "[x,", "{a: 1}", '"q"', "[a, [b]]"]) {
      const src = `---\nsource_paths: ${v}\n---\nb\n`;
      expect(hasProvenanceConflict(src, "p.md", "c", "vault", DATE)).toBe(true);
      expect(add(src)).toContain(`source_paths: ${v}\n`);
      expect(add(src)).not.toContain("vault/40_PROJECTS/a.md");
    }
  });

  test("source_paths shapes other than flow or block lists are conflicts, bytes unchanged", () => {
    for (const fm of ["source_paths: x\n", "source_paths: |\n  a\n", "source_paths:\n  a: b\n", "source_paths: &a [x]\n", "source_paths:\n  - a\n  # c\n"]) {
      const src = `---\n${fm}---\nb\n`;
      expect(hasProvenanceConflict(src, "p.md", "c", "vault", DATE)).toBe(true);
      expect(add(src)).toContain(fm);
      expect(add(src)).not.toContain("vault/40_PROJECTS/a.md");
    }
  });

  test("unindented block list is extended in place; mixed indents conflict", () => {
    const out = add("---\nsource_paths:\n- a\n- b\nk: 1\n---\nz");
    expect(out.startsWith("---\nsource_paths:\n- a\n- b\n- vault/40_PROJECTS/a.md\nk: 1\n")).toBe(true);
    const mixed = "---\nsource_paths:\n- a\n  - b\nk: 1\n---\nz";
    expect(hasProvenanceConflict(mixed, "p.md", "c", "vault", DATE)).toBe(true);
    expect(add(mixed)).toContain("source_paths:\n- a\n  - b\nk: 1\n");
  });

  test("tricky frontmatter detection", () => {
    const hr = "---\n\n# Heading\n---\nrest";
    expect(bodyOf(add(hr))).toBe(hr);
    expect(add(hr).startsWith("---\nsource_paths:")).toBe(true);
    const uni = "---\ntítulo: 1\n\"a b\": 2\n- \n-\n# c\n---\nbody";
    expect(bodyOf(uni)).toBe("body");
    expect(add("---\n'a b': 1\n---\nz")).toContain("'a b': 1\nsource_paths");
  });

  test("a horizontal-rule lead is not frontmatter; ... closes frontmatter", () => {
    const hr = "---\n\nintro\n---\nrest";
    const out = add(hr);
    expect(out.startsWith("---\nsource_paths:")).toBe(true);
    expect(out.endsWith("---\n" + hr)).toBe(true);
    const dots = "---\na: 1\n...\n---\nrest";
    const o2 = add(dots);
    expect(o2.startsWith("---\na: 1\nsource_paths:")).toBe(true);
    expect(o2.endsWith("...\n---\nrest")).toBe(true);
  });

  test("BOM stays first and body is untouched", () => {
    const withFm = "\uFEFF---\na: 1\n---\nbody\n";
    expect(add(withFm).startsWith("\uFEFF---\na: 1\n")).toBe(true);
    const noFm = "\uFEFFplain\n";
    const out = add(noFm);
    expect(out.startsWith("\uFEFF---\n")).toBe(true);
    expect(bodyOf(out)).toBe(bodyOf(noFm));
  });

  test("a leading --- without a closing line is not frontmatter", () => {
    const src = "---\nnot closed\n";
    expect(bodyOf(add(src))).toBe(src);
  });
});

describe("toCsv", () => {
  test("RFC 4180 quoting and exact header", () => {
    const csv = toCsv([
      { src: 'a,"b".md', dest: "x\ny", sha256_src: "1", sha256_dest_body: "2", rule: 3, action: "create" },
    ]);
    expect(csv.startsWith("src,dest,sha256_src,sha256_dest_body,rule,action\r\n")).toBe(true);
    expect(csv).toContain('"a,""b"".md","x\ny",1,2,3,create\r\n');
  });
});

describe("MigrateVault CLI", () => {
  let root: string, vault: string, user: string, mapFile: string, manifest: string, commit: string;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x0d, 0x0a, 0x00]);
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(["git", "-C", vault, ...a]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const put = (rel: string, data: string | Buffer) => {
    const p = join(vault, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  };
  const run = (...extra: string[]) => {
    const r = Bun.spawnSync(
      ["bun", TOOL, "--vault", vault, "--map", mapFile, "--user", user, "--manifest", manifest, "--date", DATE, ...extra],
    );
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const walk = (d: string): string[] =>
    !existsSync(d) ? [] : readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "life2-mig-"));
    vault = join(root, "vault");
    user = join(root, "user");
    manifest = join(root, "manifest.csv");
    mapFile = join(root, "map.json");
    mkdirSync(vault);
    mkdirSync(user);
    git("init", "-q");
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "t");
    put("40_PROJECTS/alpha/PROJECT.md", "---\ntitle: Alpha\n---\n# Alpha\r\nline\r\n");
    put("40_PROJECTS/alpha/notes.md", "\uFEFFno frontmatter\n");
    put("40_PROJECTS/alpha/logo.png", PNG);
    put("30_AREAS/beta/readme.txt", "text\n");
    put("SOUL.md", "soul\n");
    put(".obsidian/app.json", "{}");
    git("add", "-A");
    git("commit", "-q", "-m", "fixtures");
    commit = git("rev-parse", "HEAD");
    const map: VaultMap = baseMap({
      source_commit: commit,
      rules: [
        { from: "40_PROJECTS/**", to: "PROJECTS", mode: "provenance" },
        { from: "SOUL.md", to: "ARCHIVE/x", mode: "verbatim" },
      ],
    });
    writeFileSync(mapFile, JSON.stringify(map));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("dry run writes nothing and prints a JSON summary", () => {
    const r = run();
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.dry_run).toBe(true);
    expect(j.rows).toBe(6);
    expect(walk(user)).toEqual([]);
    expect(existsSync(manifest)).toBe(false);
  });

  test("apply: verbatim is byte-identical, provenance keeps the body, manifest written", () => {
    const r = run("--apply");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).dry_run).toBe(false);
    expect(readFileSync(join(user, "PROJECTS/alpha/logo.png")).equals(PNG)).toBe(true);
    expect(readFileSync(join(user, "ARCHIVE/x/SOUL.md"), "utf8")).toBe("soul\n");
    expect(readFileSync(join(user, "ARCHIVE/vault/30_AREAS/beta/readme.txt"), "utf8")).toBe("text\n");
    const pm = readFileSync(join(user, "PROJECTS/alpha/PROJECT.md"), "utf8");
    expect(pm).toContain("title: Alpha\nsource_paths: [vault/40_PROJECTS/alpha/PROJECT.md]");
    expect(pm.endsWith("---\n# Alpha\r\nline\r\n")).toBe(true);
    const nm = readFileSync(join(user, "PROJECTS/alpha/notes.md"), "utf8");
    expect(nm.startsWith("\uFEFF---\n")).toBe(true);
    expect(nm.endsWith("---\nno frontmatter\n")).toBe(true);
    expect(existsSync(join(user, ".obsidian"))).toBe(false);
    const csv = readFileSync(manifest, "utf8").split("\r\n");
    expect(csv[0]).toBe("src,dest,sha256_src,sha256_dest_body,rule,action");
    const png = csv.find((l) => l.startsWith("40_PROJECTS/alpha/logo.png,"))!.split(",");
    expect(png[2]).toBe(png[3]);
    expect(png[4]).toBe("0");
    const ex = csv.find((l) => l.startsWith(".obsidian/app.json,"))!;
    expect(ex.endsWith(",excluded,excluded")).toBe(true);
    const pmRow = csv.find((l) => l.startsWith("40_PROJECTS/alpha/PROJECT.md,"))!.split(",");
    expect(pmRow[2]).not.toBe(pmRow[3]);
    expect(pmRow[3]).toBe(sha256("# Alpha\r\nline\r\n"));
    expect(walk(root).filter((p) => !p.startsWith(vault) && !p.startsWith(user)).sort()).toEqual([mapFile, manifest].sort());
  });

  test("apply twice is a no-op the second time, even on a later date", () => {
    run("--apply");
    const before = walk(user).map((p) => [p, statSync(p).mtimeMs]);
    const r = Bun.spawnSync(["bun", TOOL, "--vault", vault, "--map", mapFile, "--user", user, "--manifest", manifest, "--date", "2030-05-05", "--apply"]);
    expect(r.exitCode).toBe(0);
    const j = JSON.parse(r.stdout.toString());
    expect(j.counts.action).toEqual({ unchanged: 5, excluded: 1 });
    expect(walk(user).map((p) => [p, statSync(p).mtimeMs])).toEqual(before);
    const csv = readFileSync(manifest, "utf8");
    expect(csv).not.toContain("create");
  });

  test("a provenance-conflict file is copied verbatim and reported", () => {
    put("40_PROJECTS/alpha/odd.md", "---\nsource_paths: [x] # c\n---\nbody\n");
    git("add", "-A");
    git("commit", "-q", "-m", "odd");
    const m = JSON.parse(readFileSync(mapFile, "utf8"));
    m.source_commit = git("rev-parse", "HEAD");
    writeFileSync(mapFile, JSON.stringify(m));
    const r = run("--apply");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)["provenance-conflict"]).toEqual(["40_PROJECTS/alpha/odd.md"]);
    expect(readFileSync(join(user, "PROJECTS/alpha/odd.md"), "utf8")).toBe("---\nsource_paths: [x] # c\n---\nbody\n");
  });

  test("never overwrites an edited destination", () => {
    run("--apply");
    const p = join(user, "ARCHIVE/x/SOUL.md");
    writeFileSync(p, "mine\n");
    const r = run("--apply");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).counts.action["skip-edited"]).toBe(1);
    expect(readFileSync(p, "utf8")).toBe("mine\n");
  });

  test("refuses a different source commit, naming both", () => {
    const map = JSON.parse(readFileSync(mapFile, "utf8"));
    map.source_commit = "deadbeef";
    writeFileSync(mapFile, JSON.stringify(map));
    const r = run("--apply");
    expect(r.code).toBe(1);
    expect(r.err).toContain("deadbeef");
    expect(r.err).toContain(commit);
    expect(walk(user)).toEqual([]);
  });

  test("refuses a vault with uncommitted changes to tracked files", () => {
    put("SOUL.md", "changed\n");
    const r = run("--apply");
    expect(r.code).toBe(1);
    expect(walk(user)).toEqual([]);
  });

});

describe("verifyWritten", () => {
  test("lists every dest whose body hash differs or is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "life2-ver-"));
    try {
      writeFileSync(join(root, "ok.txt"), "same");
      writeFileSync(join(root, "bad.txt"), "tampered");
      const mk = (dest: string, body: string, action: any) => ({ src: dest, dest, sha256_src: "", sha256_dest_body: sha256(body), rule: 0, action });
      const rows = [mk("ok.txt", "same", "create"), mk("bad.txt", "orig", "unchanged"), mk("gone.txt", "x", "create"), mk("edited.txt", "x", "skip-edited")];
      expect(verifyWritten(root, rows)).toEqual(["bad.txt", "gone.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("example vault map", () => {
  test("holds only generic vault folders and placeholders", () => {
    const m = JSON.parse(readFileSync(join(import.meta.dir, "../profile/example.vault-map.json"), "utf8"));
    expect(m.schema).toBe(1);
    expect(m.source_label).toBe("vault");
    const generic = /^(0\d|[1-9]\d)_[A-Z_]+\/|^\*\*\/[.A-Za-z_]+$|^[.A-Za-z_]+(\/\*\*)?$|^[A-Z_]+\.md$/;
    for (const r of m.rules) expect(r.from).toMatch(generic);
    for (const e of m.exclude) expect(e).toMatch(generic);
    const text = JSON.stringify(m);
    expect(text).not.toMatch(/\/Users\/|C:\\|@|unified|[a-z]+-[a-z]+-[a-z]+/i);
    const folders = new Set<string>(m.rules.map((r: any) => r.from.split("/")[0]).filter((f: string) => /^\d\d_/.test(f)));
    for (const f of folders) expect(["00_HOME", "10_SYSTEM", "20_INBOX", "30_AREAS", "40_PROJECTS", "50_REVIEW_QUEUES", "60_REFERENCE", "70_RESOURCES", "80_TEMPLATES", "90_ARCHIVE"]).toContain(f);
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { applyMoveCopy, parseMoveList, planMoveCopy } from "../lib/migrate.ts";
import { parseRules } from "../lib/zones.ts";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const mkdir = () => {
  const d = mkdtempSync(join(tmpdir(), "copyml-"));
  made.push(d);
  return d;
};
const H = (t: string) => new Bun.CryptoHasher("sha256").update(t).digest("hex");
const put = (root: string, files: Record<string, string>) => {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
};
const COMMIT = "b".repeat(40);
const mkList = (entries: { source: string; label: string; content: string }[]) =>
  parseMoveList({ schema: 1, vault_commit: COMMIT, entries: entries.map((e) => ({ source: e.source, label: e.label, sha256: H(e.content) })) });

function setup() {
  const src = mkdir();
  const user = mkdir();
  put(src, { "notes/a.md": "alpha\n", "notes/b.md": "beta\n", "ext/l.md": "link\n", "Records/r.txt": "secret\n", "k/.env": "X=1\n" });
  const zones = parseRules({ home: "/Users/a", records_roots: [join(src, "Records")], secret_basenames: [".env"], secret_suffixes: [".pem"], allow_basenames: [], case_insensitive: false });
  return { src, user, zones };
}
const base = [
  { source: "notes/a.md", label: "MOVE", content: "alpha\n" },
  { source: "notes/b.md", label: "MOVE", content: "beta\n" },
  { source: "ext/l.md", label: "LINK", content: "link\n" },
];
const plan = (s: ReturnType<typeof setup>, list = mkList(base)) => planMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list, zones: s.zones });

describe("planMoveCopy", () => {
  test("plans create for MOVE entries only, and writes nothing", () => {
    const s = setup();
    const p = plan(s);
    expect(p.ok).toBe(true);
    expect(p.entries.map((e) => [e.source, e.action])).toEqual([["notes/a.md", "create"], ["notes/b.md", "create"]]);
    expect(p.entries[0].dest).toBe("VAULT/notes/a.md");
    expect(p.link_paths).toEqual(["ext/l.md"]);
    expect(existsSync(join(s.user, "VAULT"))).toBe(false);
  });
  test("an empty list plans nothing", () => {
    const s = setup();
    const p = plan(s, mkList([]));
    expect(p.ok).toBe(true);
    expect(p.entries).toEqual([]);
  });
  test("a source hash that differs from the list refuses the whole run", () => {
    const s = setup();
    put(s.src, { "notes/b.md": "edited\n" });
    const p = plan(s);
    expect(p.ok).toBe(false);
    expect(p.refusals.join("\n")).toContain("notes/b.md");
  });
  test("unchanged and conflict actions; conflict never overwrites", () => {
    const s = setup();
    put(s.user, { "VAULT/notes/a.md": "alpha\n", "VAULT/notes/b.md": "mine\n" });
    const p = plan(s);
    expect(p.entries.map((e) => e.action)).toEqual(["unchanged", "conflict"]);
    expect(p.ok).toBe(false);
    expect(() => applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base), zones: s.zones })).toThrow();
    expect(readFileSync(join(s.user, "VAULT/notes/b.md"), "utf8")).toBe("mine\n");
  });
  test("a MOVE source in Zone 3 or Zone 4 is refused before hashing", () => {
    const s = setup();
    const list = mkList([...base, { source: "Records/r.txt", label: "MOVE", content: "secret\n" }, { source: "k/.env", label: "MOVE", content: "X=1\n" }]);
    const p = plan(s, list);
    expect(p.ok).toBe(false);
    expect(p.refusals.length).toBe(2);
    expect(p.entries.filter((e) => e.source === "Records/r.txt" || e.source === "k/.env").every((e) => e.sha256_actual === null)).toBe(true);
  });
  test("a zone-matching source is refused even with a wrong list hash (path checked first)", () => {
    const s = setup();
    const list = parseMoveList({ schema: 1, vault_commit: COMMIT, entries: [{ source: "Records/r.txt", label: "MOVE", sha256: "0".repeat(64) }] });
    const p = plan(s, list);
    expect(p.refusals[0]).toContain("Zone 3");
  });
  test("a symlinked source or a symlinked parent is refused", () => {
    const s = setup();
    symlinkSync(join(s.src, "notes/a.md"), join(s.src, "notes/link.md"));
    symlinkSync(join(s.src, "notes"), join(s.src, "dirlink"));
    const list = mkList([
      { source: "notes/link.md", label: "MOVE", content: "alpha\n" },
      { source: "dirlink/b.md", label: "MOVE", content: "beta\n" },
    ]);
    const p = plan(s, list);
    expect(p.ok).toBe(false);
    expect(p.refusals.length).toBe(2);
  });
});

describe("fail-closed and hardening", () => {
  const noZones = (s: ReturnType<typeof setup>) => ({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base) });
  test("planMoveCopy without zones throws before reading anything (a FIFO source would hang a read)", () => {
    const s = setup();
    Bun.spawnSync(["sh", "-c", `rm '${join(s.src, "notes/a.md")}' && mkfifo '${join(s.src, "notes/a.md")}'`]);
    expect(() => planMoveCopy(noZones(s))).toThrow("zones");
  });
  test("a Zone 3 source is never opened: refusal names the zone, not a read error", () => {
    const s = setup();
    chmodSync(join(s.src, "Records/r.txt"), 0);
    Bun.spawnSync(["sh", "-c", `rm -f '${join(s.src, "Records/f")}' && mkfifo '${join(s.src, "Records/f")}'`]);
    const list = mkList([{ source: "Records/f", label: "MOVE", content: "z" }, { source: "Records/r.txt", label: "MOVE", content: "secret\n" }]);
    const p = plan(s, list);
    expect(p.refusals.every((r) => r.includes("Zone 3"))).toBe(true);
    expect(p.refusals.length).toBe(2);
    chmodSync(join(s.src, "Records/r.txt"), 0o644);
  });
  test("a mixed create plus refusal copies nothing through the library", () => {
    const s = setup();
    put(s.user, { "VAULT/notes/b.md": "mine\n" });
    expect(() => applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base), zones: s.zones })).toThrow();
    expect(existsSync(join(s.user, "VAULT/notes/a.md"))).toBe(false);
    expect(existsSync(join(s.user, "VAULT/.provenance.json"))).toBe(false);
  });
  test("a symlinked .provenance.json is refused and its target untouched", () => {
    const s = setup();
    const outside = mkdir();
    put(outside, { "t.json": "orig" });
    mkdirSync(join(s.user, "VAULT"), { recursive: true });
    symlinkSync(join(outside, "t.json"), join(s.user, "VAULT/.provenance.json"));
    expect(() => applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base), zones: s.zones })).toThrow();
    expect(readFileSync(join(outside, "t.json"), "utf8")).toBe("orig");
    expect(existsSync(join(s.user, "VAULT/notes/a.md"))).toBe(false);
  });
  test("a different existing provenance is a conflict and is not overwritten", () => {
    const s = setup();
    put(s.user, { "VAULT/.provenance.json": '{"schema":1,"vault_commit":"' + "c".repeat(40) + '","copied_at":"x","entries":2}' });
    const p = plan(s);
    expect(p.ok).toBe(false);
    expect(p.provenance).toBe("conflict");
    expect(() => applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base), zones: s.zones })).toThrow();
    expect(JSON.parse(readFileSync(join(s.user, "VAULT/.provenance.json"), "utf8")).vault_commit).toBe("c".repeat(40));
  });
  test("a copy that does not re-hash to the list is reported, kept, and no provenance is written", () => {
    const s = setup();
    const r = applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base), zones: s.zones, copy: (_f, t) => writeFileSync(t, "wrong") });
    expect(r.ok).toBe(false);
    expect(r.copy_failures.length).toBe(2);
    expect(existsSync(join(s.user, "VAULT/notes/a.md"))).toBe(true);
    expect(existsSync(join(s.user, "VAULT/.provenance.json"))).toBe(false);
  });
});

describe("protected roots and relative paths", () => {
  const withHome = (fn: (home: string) => void) => {
    const prev = process.env.HOME;
    const home = mkdir();
    process.env.HOME = home;
    try {
      fn(home);
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
    }
  };
  test("a user root inside ~/.claude or ~/.config/LIFEOS is refused, plan and apply, with nothing written", () => {
    withHome((home) => {
      const s = setup();
      for (const rel of [".claude/LIFEOS/USER", ".config/LIFEOS/USER", ".CLAUDE/x"]) {
        const user = join(home, rel);
        mkdirSync(user, { recursive: true });
        const o = { src: s.src, user, prefix: "VAULT", list: mkList(base), zones: s.zones };
        expect(() => planMoveCopy(o)).toThrow("protected");
        expect(() => applyMoveCopy(o)).toThrow("protected");
        expect(existsSync(join(user, "VAULT"))).toBe(false);
      }
    });
  });
  test("a user root that is a symlink into a protected root is refused", () => {
    withHome((home) => {
      const s = setup();
      const real = join(home, ".config/LIFEOS/USER");
      mkdirSync(real, { recursive: true });
      const link = join(mkdir(), "user");
      symlinkSync(real, link);
      expect(() => applyMoveCopy({ src: s.src, user: link, prefix: "VAULT", list: mkList(base), zones: s.zones })).toThrow("protected");
      expect(existsSync(join(real, "VAULT"))).toBe(false);
    });
  });
  test("a relative --src into a records root is still refused without reading", () => {
    const s = setup();
    const list = mkList([{ source: "Records/r.txt", label: "MOVE", content: "secret\n" }]);
    const p = planMoveCopy({ src: relative(process.cwd(), s.src), user: s.user, prefix: "VAULT", list, zones: s.zones });
    expect(p.ok).toBe(false);
    expect(p.refusals[0]).toContain("Zone 3");
    expect(p.entries[0].sha256_actual).toBeNull();
  });
  test("a relative --user works and writes under it", () => {
    const s = setup();
    const r = applyMoveCopy({ src: s.src, user: relative(process.cwd(), s.user), prefix: "VAULT", list: mkList(base), zones: s.zones });
    expect(r.ok).toBe(true);
    expect(existsSync(join(s.user, "VAULT/notes/a.md"))).toBe(true);
  });
});

describe("applyMoveCopy", () => {
  test("copies creates, writes provenance, is idempotent, never touches LINK", () => {
    const s = setup();
    const o = { src: s.src, user: s.user, prefix: "VAULT", list: mkList(base), zones: s.zones, now: new Date("2026-01-02T03:04:05Z") };
    const r = applyMoveCopy(o);
    expect(r.ok).toBe(true);
    expect(readFileSync(join(s.user, "VAULT/notes/a.md"), "utf8")).toBe("alpha\n");
    expect(existsSync(join(s.user, "VAULT/ext/l.md"))).toBe(false);
    expect(JSON.parse(readFileSync(join(s.user, "VAULT/.provenance.json"), "utf8"))).toEqual({
      schema: 1,
      vault_commit: COMMIT,
      copied_at: "2026-01-02T03:04:05.000Z",
      entries: 2,
    });
    const again = applyMoveCopy({ ...o, now: new Date("2027-01-01T00:00:00Z") });
    expect(again.entries.map((e) => e.action)).toEqual(["unchanged", "unchanged"]);
    expect(JSON.parse(readFileSync(join(s.user, "VAULT/.provenance.json"), "utf8")).copied_at).toBe("2026-01-02T03:04:05.000Z");
  });
  test("an empty list writes nothing", () => {
    const s = setup();
    applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList([]), zones: s.zones });
    expect(existsSync(join(s.user, "VAULT"))).toBe(false);
  });
  test("apply without zones is refused; a bad prefix is refused", () => {
    const s = setup();
    expect(() => applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base) })).toThrow("zones");
    expect(() => planMoveCopy({ src: s.src, user: s.user, prefix: "../x", list: mkList(base), zones: s.zones })).toThrow("prefix");
  });
  test("a symlinked destination directory is refused", () => {
    const s = setup();
    const outside = mkdir();
    mkdirSync(join(s.user, "VAULT"));
    symlinkSync(outside, join(s.user, "VAULT/notes"));
    expect(() => applyMoveCopy({ src: s.src, user: s.user, prefix: "VAULT", list: mkList(base), zones: s.zones })).toThrow();
    expect(existsSync(join(outside, "a.md"))).toBe(false);
  });
});

describe("CopyMoveList CLI", () => {
  const tool = join(import.meta.dir, "../tools/CopyMoveList.ts");
  const cli = (args: string[]) => {
    const r = Bun.spawnSync(["bun", tool, ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  function files(s: ReturnType<typeof setup>, list: unknown) {
    const dir = mkdir();
    const lp = join(dir, "list.json");
    const zp = join(dir, "zones.json");
    writeFileSync(lp, JSON.stringify(list));
    writeFileSync(zp, JSON.stringify(s.zones));
    return { lp, zp };
  }
  const raw = (l = mkList(base)) => ({ schema: 1, vault_commit: l.vault_commit, entries: l.entries });
  test("dry run prints JSON and writes nothing; --apply writes", () => {
    const s = setup();
    const { lp, zp } = files(s, raw());
    const common = ["--src", s.src, "--user", s.user, "--prefix", "VAULT", "--list", lp, "--zones", zp];
    const d = cli([...common, "--json"]);
    expect(d.code).toBe(0);
    expect(JSON.parse(d.out).entries.length).toBe(2);
    expect(JSON.parse(d.out).applied).toBe(false);
    expect(existsSync(join(s.user, "VAULT"))).toBe(false);
    const a = cli([...common, "--apply", "--json"]);
    expect(a.code).toBe(0);
    expect(existsSync(join(s.user, "VAULT/notes/a.md"))).toBe(true);
  });
  test("missing or unparseable zones exit 2 for dry run and apply, reading nothing", () => {
    const s = setup();
    const { lp } = files(s, raw());
    const bad = join(mkdir(), "z.json");
    writeFileSync(bad, "{nope");
    for (const extra of [[], ["--apply"], ["--zones", bad], ["--zones", bad, "--apply"]]) {
      const r = cli(["--src", s.src, "--user", s.user, "--prefix", "VAULT", "--list", lp, ...extra]);
      expect(r.code).toBe(2);
    }
    expect(existsSync(join(s.user, "VAULT"))).toBe(false);
  });
  test("a hash mismatch exits 1 with no writes", () => {
    const s = setup();
    const l = raw();
    l.entries[0].sha256 = "0".repeat(64);
    const { lp, zp } = files(s, l);
    const r = cli(["--src", s.src, "--user", s.user, "--prefix", "VAULT", "--list", lp, "--zones", zp, "--apply"]);
    expect(r.code).toBe(1);
    expect(existsSync(join(s.user, "VAULT"))).toBe(false);
  });
  test("a missing default list is an empty plan; a missing explicit list is an error", () => {
    const s = setup();
    const { zp } = files(s, raw());
    const r = cli(["--src", s.src, "--user", s.user, "--prefix", "VAULT", "--zones", zp]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).entries).toEqual([]);
    const e = cli(["--src", s.src, "--user", s.user, "--prefix", "VAULT", "--list", join(s.user, "nope.json")]);
    expect(e.code).toBe(2);
  });
});

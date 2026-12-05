import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseProjects } from "../../LifeOS/install/LIFEOS/PULSE/modules/projects.ts";
import { HOOK_FILES } from "../lib/plan.ts";
import { loadProfile } from "../lib/profile.ts";
import { sha256 } from "../lib/render.ts";
import { collectEvidence, main } from "../tools/SessionLedger.ts";

const FX = join(import.meta.dir, "fixtures");
const REPO = join(import.meta.dir, "..");
const exportText = readFileSync(join(FX, "export-v6.ndjson"), "utf8");
const apiFile = (name: string) => JSON.parse(readFileSync(join(FX, "api", name), "utf8"));
const fakeApi = () => ({
  async get(path: string): Promise<unknown> {
    const p = path.split("?")[0]!;
    if (p === "/api/v1/version") return { version: "0.30.0" };
    if (p === "/api/v1/settings") return apiFile("settings.json");
    if (p === "/api/v1/recent-edits") return { files: [], has_more: false };
    let m = p.match(/^\/api\/v1\/sessions\/([^/]+)\/tool-calls$/);
    if (m) return apiFile(`tool-calls-${m[1]}.json`);
    m = p.match(/^\/api\/v1\/sessions\/([^/]+)\/messages$/);
    if (m) return apiFile(`messages-${m[1]}.json`);
    m = p.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (m) return apiFile(`session-${m[1]}.json`);
    throw new Error("unexpected " + path);
  },
});

const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n| M-AA-01 | Build | Export | a | doing | |\n| M-AA-02 | Build | Import | b | todo | |\n";
const PROJECT = (work: string, status = "active") =>
  `---\nstatus: ${status}\nupdated: 2026-07-01\nwork_paths:\n  - '${work}'\n---\n# Alpha\n\n## Current Status\n**Alpha is in build.** · Updated 2026-07-01 by X\n\n## Milestones\n${LADDER}\n## Next Actions\n1. First step\n2. Second step\n\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n| 2026-07-01 | Codex | [M-AA-01] did it |\n`;

let home: string;
let user: string;
let profilePath: string;
const projDir = (slug: string) => join(user, "VAULT", "40_PROJECTS", slug);
const evDir = () => join(user, "STATE", "life2-evidence");

function writeProfile(bin: string) {
  const p = JSON.parse(readFileSync(join(REPO, "profile", "example.profile.json"), "utf8"));
  p.sessions.agentsview_bin = bin;
  p.sessions.agentsview_url = "http://127.0.0.1:9";
  p.sessions.agentsview_version = "0.30.0";
  p.machines = { mac: { os: "darwin", records_roots: [] }, pc: { os: "win32", records_roots: [] } };
  mkdirSync(join(user, "CONFIG", "LIFE2"), { recursive: true });
  writeFileSync(profilePath, JSON.stringify(p, null, 2));
}

function addProject(slug: string, text: string) {
  mkdirSync(projDir(slug), { recursive: true });
  writeFileSync(join(projDir(slug), "PROJECT.md"), text);
}

function run(argv: string[], env: Record<string, string> = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: home, ...env });
  const out: string[] = [];
  const err: string[] = [];
  return main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) })
    .then((code) => ({ code, out: out.join("\n"), err: err.join("\n") }))
    .finally(() => {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    });
}
const common = () => ["--user", user, "--profile", profilePath];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ledger-"));
  user = join(home, "cfg", "LIFEOS", "USER");
  profilePath = join(user, "CONFIG", "LIFE2", "profile.json");
  addProject("alpha", PROJECT("/Users/a/code/alpha"));
  writeProfile(join(home, "no-such-agentsview"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("collectEvidence", () => {
  test("with the fixture export the evidence is ok and holds no title or path", async () => {
    const profile = loadProfile(profilePath);
    const e = await collectEvidence({ userRoot: user, profile, machine: "mac", exportText, api: fakeApi(), configText: "", now: new Date("2026-07-04T12:00:00Z") });
    expect(e.source).toBe("agentsview");
    expect(e.per_project.map((p) => p.slug)).toEqual(["alpha"]);
    expect(e.unassigned + e.system + e.per_project[0]!.sessions).toBe(3);
    expect(e.per_project[0]!.sessions).toBe(1);
    const json = JSON.stringify(e);
    for (const leak of [user, "LEAK", "/Users/a/code", "C:/Users/w"]) expect(json).not.toContain(leak);
  });
  test("an unreachable agentsview gives not tracked with since", async () => {
    const e = await collectEvidence({ userRoot: user, profile: loadProfile(profilePath), machine: "mac", now: new Date("2026-07-04T12:00:00Z") });
    expect(e.source).toBe("not tracked");
    expect(e.since).toBeTruthy();
  });
});

describe("SessionLedger evidence", () => {
  test("a dry run prints the evidence JSON and writes nothing", async () => {
    const r = await run(["evidence", "--machine", "mac", ...common()]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.apply).toBe(false);
    expect(out.path).toBe("STATE/life2-evidence/mac.json");
    expect(out.evidence.machine).toBe("mac");
    expect(existsSync(join(user, "STATE"))).toBe(false);
  });
  test("--apply writes only this computer's evidence file", async () => {
    const r = await run(["evidence", "--machine", "pc", "--apply", ...common()]);
    expect(r.code).toBe(0);
    expect(readdirSync(evDir())).toEqual(["pc.json"]);
    const ev = JSON.parse(readFileSync(join(evDir(), "pc.json"), "utf8"));
    expect([ev.source, ev.source_reason]).toEqual(["not tracked", "binary-missing"]);
  });
  test("the raw reason goes only to the local log, on apply", async () => {
    const dry = await run(["evidence", "--machine", "pc", ...common()]);
    expect(dry.out).not.toContain("not found or not runnable");
    expect(existsSync(join(user, "STATE"))).toBe(false);
    await run(["evidence", "--machine", "pc", "--apply", ...common()]);
    expect(readFileSync(join(evDir(), "pc.json"), "utf8")).not.toContain("not runnable");
    const log = readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8");
    expect(log.trim().split("\n")).toHaveLength(1);
    expect(log).toContain("evidence pc: binary-missing: agentsview binary not found or not runnable");
  });
  test("a machine not in the profile, or not a plain name, is refused", async () => {
    for (const m of ["laptop", "../x", "a/b"]) {
      const r = await run(["evidence", "--machine", m, "--apply", ...common()]);
      expect(r.code).toBe(1);
    }
    expect(existsSync(join(user, "STATE"))).toBe(false);
    expect((await run(["evidence", ...common()])).code).toBe(2);
  });
});

function seedEvidence(machine: string, generated_at = "2026-11-28T08:00:00.000Z", sessions = 1) {
  mkdirSync(evDir(), { recursive: true });
  const e = {
    machine, generated_at, source: "agentsview",
    per_project: [{ slug: "alpha", sessions, last_activity: "2026-11-27", last_tool: "Codex", milestones_seen: [], cost_microdollars: null, cost_partial: false, recent: [] }],
    unassigned: 0, system: 0,
  };
  writeFileSync(join(evDir(), `${machine}.json`), JSON.stringify(e));
}

describe("SessionLedger build", () => {
  test("a dry run prints the ledger, the planned writes and warnings, and writes nothing", async () => {
    seedEvidence("mac");
    const r = await run(["build", ...common()]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.apply).toBe(false);
    expect(out.ledger.machines.map((m: { machine: string; reporting: boolean }) => [m.machine, m.reporting])).toEqual([["mac", true], ["pc", false]]);
    expect(out.writes).toContainEqual({ path: "PROJECTS.md", action: "create" });
    expect(out.warnings).toEqual([]);
    expect(existsSync(join(user, "PROJECTS.md"))).toBe(false);
    expect(existsSync(join(user, "STATE", "life2-ledger.json"))).toBe(false);
  });
  test("--apply writes the ledger and PROJECTS.md, which Pulse's parser reads, and records its hash", async () => {
    seedEvidence("mac");
    seedEvidence("pc", "2026-11-27T08:00:00.000Z", 2);
    const r = await run(["build", "--apply", ...common()]);
    expect(r.code).toBe(0);
    const ledger = JSON.parse(readFileSync(join(user, "STATE", "life2-ledger.json"), "utf8"));
    expect(Object.keys(ledger.projects[0].evidence_by_machine)).toEqual(["mac", "pc"]);
    const md = readFileSync(join(user, "PROJECTS.md"), "utf8");
    const rows = parseProjects(md);
    expect(rows.map((p) => [p.name, p.path])).toEqual([["Alpha", "VAULT/40_PROJECTS/alpha/"]]);
    expect(rows[0]!.stack.startsWith("Steps 0/2 · Now: M-AA-01 Export · Next: M-AA-02 Import · Last moved 2026-07-01 (Codex)")).toBe(true);
    const manifest = JSON.parse(readFileSync(join(user, "CONFIG", "LIFE2", "RENDERED.json"), "utf8"));
    expect(manifest.files["PROJECTS.md"]).toBe(sha256(md));
    expect(existsSync(join(user, "PROJECTS_RETIRED.md"))).toBe(false);
    const again = JSON.parse((await run(["build", "--apply", ...common()])).out);
    expect(again.writes).toContainEqual({ path: "PROJECTS.md", action: "unchanged" });
    expect(readdirSync(join(user, "STATE")).sort()).toEqual(["life2-evidence", "life2-ledger.json"]);
  });
  test("an upstream template registry is replaced; other manifest entries are kept", async () => {
    writeFileSync(join(user, "PROJECTS.md"), "---\nprovenance: template\n---\n# Projects\n");
    mkdirSync(join(user, "CONFIG", "LIFE2"), { recursive: true });
    writeFileSync(join(user, "CONFIG", "LIFE2", "RENDERED.json"), JSON.stringify({ files: { "CUSTOMIZATIONS/LIFE2/zones.json": "abc" }, rendered_at: "x" }));
    const r = JSON.parse((await run(["build", "--apply", ...common()])).out);
    expect(r.writes).toContainEqual({ path: "PROJECTS.md", action: "update" });
    expect(readFileSync(join(user, "PROJECTS.md"), "utf8")).toContain("GENERATED");
    const manifest = JSON.parse(readFileSync(join(user, "CONFIG", "LIFE2", "RENDERED.json"), "utf8"));
    expect(manifest.files["CUSTOMIZATIONS/LIFE2/zones.json"]).toBe("abc");
    expect(manifest.rendered_at).toBe("x");
  });
  test("a hand-edited registry is reported, not overwritten", async () => {
    await run(["build", "--apply", ...common()]);
    writeFileSync(join(user, "PROJECTS.md"), "# my own table\n");
    const r = await run(["build", "--apply", ...common()]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.writes).toContainEqual({ path: "PROJECTS.md", action: "skip-edited" });
    expect(out.warnings.some((w: string) => w.includes("PROJECTS.md") && w.includes("edited"))).toBe(true);
    expect(readFileSync(join(user, "PROJECTS.md"), "utf8")).toBe("# my own table\n");
  });
  test("a generated PROJECTS_RETIRED.md whose last project came back is emptied; a hand-edited one is reported", async () => {
    addProject("old", PROJECT("/Users/a/code/old", "archived").replace("# Alpha", "# Old"));
    await run(["build", "--apply", ...common()]);
    writeFileSync(join(projDir("old"), "PROJECT.md"), PROJECT("/Users/a/code/old").replace("# Alpha", "# Old"));
    const out = JSON.parse((await run(["build", "--apply", ...common()])).out);
    expect(out.writes).toContainEqual({ path: "PROJECTS_RETIRED.md", action: "update" });
    const retired = readFileSync(join(user, "PROJECTS_RETIRED.md"), "utf8");
    expect(retired).toContain("| Project | Path | URL | Deploy | Progress |");
    expect(parseProjects(retired)).toEqual([]);
    writeFileSync(join(user, "PROJECTS_RETIRED.md"), "# mine\n");
    const again = JSON.parse((await run(["build", "--apply", ...common()])).out);
    expect(again.writes).toContainEqual({ path: "PROJECTS_RETIRED.md", action: "skip-edited" });
    expect(readFileSync(join(user, "PROJECTS_RETIRED.md"), "utf8")).toBe("# mine\n");
  });
  test("a PROJECTS_RETIRED.md this tool never wrote is left alone when nothing is retired", async () => {
    writeFileSync(join(user, "PROJECTS_RETIRED.md"), "---\nprovenance: template\n---\n# Retired\n");
    const out = JSON.parse((await run(["build", "--apply", ...common()])).out);
    expect(out.writes.map((w: { path: string }) => w.path)).not.toContain("PROJECTS_RETIRED.md");
    expect(readFileSync(join(user, "PROJECTS_RETIRED.md"), "utf8")).toContain("provenance: template");
  });
  test("a build held by another build waits, then skips with a log line and exit 0; a stale lock is taken over", async () => {
    mkdirSync(join(user, "STATE"), { recursive: true });
    const lock = join(user, "STATE", ".life2-build.lock");
    writeFileSync(lock, "other");
    const r = await run(["build", "--apply", ...common()], { LIFE2_LOCK_WAIT_MS: "50" });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ apply: true, ok: true, skipped: "locked" });
    expect(existsSync(join(user, "PROJECTS.md"))).toBe(false);
    expect(readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8")).toContain("build skipped");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const s = await run(["build", "--apply", ...common()], { LIFE2_LOCK_WAIT_MS: "50" });
    expect(s.code).toBe(0);
    expect(existsSync(join(user, "PROJECTS.md"))).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });
  test("archived projects go to PROJECTS_RETIRED.md", async () => {
    addProject("old", PROJECT("/Users/a/code/old", "archived").replace("# Alpha", "# Old"));
    await run(["build", "--apply", ...common()]);
    expect(parseProjects(readFileSync(join(user, "PROJECTS_RETIRED.md"), "utf8")).map((p) => p.name)).toEqual(["Old"]);
    expect(parseProjects(readFileSync(join(user, "PROJECTS.md"), "utf8")).map((p) => p.name)).toEqual(["Alpha"]);
  });
  test("slug collisions and unreadable evidence files are warnings in dry run and apply output", async () => {
    addProject("a-b", PROJECT("/w/ab"));
    addProject("a_b", PROJECT("/w/a_b"));
    mkdirSync(evDir(), { recursive: true });
    writeFileSync(join(evDir(), "broken.json"), "{");
    for (const args of [common(), ["--apply", ...common()]]) {
      const out = JSON.parse((await run(["build", ...args])).out);
      expect(out.warnings.some((w: string) => w.includes("a-b") && w.includes("a_b"))).toBe(true);
      expect(out.warnings.some((w: string) => w.includes("broken.json"))).toBe(true);
    }
  });
  test("with no evidence every metric is not tracked", async () => {
    await run(["build", "--apply", ...common()]);
    const md = readFileSync(join(user, "PROJECTS.md"), "utf8");
    expect(md).toContain("Cost: not tracked");
    expect(md).not.toContain("$0.00");
  });
  test("it refuses a user root inside ~/.claude and a symlinked STATE folder", async () => {
    const protectedUser = join(home, ".claude", "LIFEOS", "USER");
    mkdirSync(join(protectedUser, "CONFIG", "LIFE2"), { recursive: true });
    const r = await run(["build", "--apply", "--user", protectedUser, "--profile", profilePath]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("protected");
    const outside = mkdtempSync(join(tmpdir(), "ledger-out-"));
    try {
      symlinkSync(outside, join(user, "STATE"), "dir");
      expect((await run(["build", "--apply", ...common()])).code).toBe(1);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
  test("defaults come from CLAUDE_CONFIG_DIR", async () => {
    const r = await run(["build", "--apply"], { CLAUDE_CONFIG_DIR: join(home, "cfg") });
    expect(r.code).toBe(0);
    expect(existsSync(join(user, "STATE", "life2-ledger.json"))).toBe(true);
  });
  test("the native layout reads PROJECTS/<slug>/PROJECT.md and ignores the vault folder", async () => {
    const prof = JSON.parse(readFileSync(profilePath, "utf8"));
    prof.layout = "native";
    writeFileSync(profilePath, JSON.stringify(prof, null, 2));
    mkdirSync(join(user, "PROJECTS", "beta"), { recursive: true });
    writeFileSync(join(user, "PROJECTS", "beta", "PROJECT.md"), PROJECT("/Users/a/code/beta"));
    seedEvidence("mac");
    const r = await run(["build", "--apply", ...common()]);
    expect(r.code).toBe(0);
    const rows = parseProjects(readFileSync(join(user, "PROJECTS.md"), "utf8"));
    expect(rows.map((p) => p.path)).toEqual(["PROJECTS/beta/"]);
    const brief = await run(["brief", "beta", ...common()]);
    expect(brief.out).toContain("state file PROJECTS/beta/PROJECT.md");
    const handoff = readFileSync(join(user, "PROJECTS", "beta", "HANDOFF.md"), "utf8");
    expect(handoff).toContain("from `PROJECTS/beta/PROJECT.md`");
    expect(handoff).toContain("state file PROJECTS/beta/PROJECT.md");
    expect(existsSync(join(user, "VAULT", "40_PROJECTS", "beta", "HANDOFF.md"))).toBe(false);
  });

  test("a missing profile is an error and writes nothing", async () => {
    rmSync(profilePath);
    const r = await run(["build", "--apply", ...common()]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("profile");
    expect(existsSync(join(user, "STATE"))).toBe(false);
  });
});

describe("SessionLedger receipt", () => {
  const receipt = (extra = "") => `RECEIPT\nproject: alpha\nmilestone: M-AA-02\nagent: Codex\ndate: 2026-07-02\ndid: Imported the ledger\n${extra}`;
  const file = () => join(home, "receipt.txt");
  const project = () => readFileSync(join(projDir("alpha"), "PROJECT.md"), "utf8");

  test("preview prints the diff and the hash and writes nothing", async () => {
    writeFileSync(file(), receipt());
    const before = project();
    const r = await run(["receipt", "--file", file(), ...common()]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out);
    expect(out.ok).toBe(true);
    expect(out.sha256_before).toMatch(/^[0-9a-f]{64}$/);
    expect(out.diff).toContain("*(receipt)*");
    expect(out.target).toBe("VAULT/40_PROJECTS/alpha/PROJECT.md");
    expect(project()).toBe(before);
  });
  test("--apply needs --sha, then applies once", async () => {
    writeFileSync(file(), receipt("status: M-AA-02 doing\n"));
    const sha = JSON.parse((await run(["receipt", "--file", file(), ...common()])).out).sha256_before;
    expect((await run(["receipt", "--file", file(), "--apply", ...common()])).code).toBe(2);
    expect(project()).not.toContain("*(receipt)*");
    const done = await run(["receipt", "--file", file(), "--apply", "--sha", sha, ...common()]);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.out).changed).toBe(true);
    expect(project()).toContain("| 2026-07-02 | Codex | [M-AA-02] Imported the ledger *(receipt)* |");
    const twice = await run(["receipt", "--file", file(), "--apply", "--sha", sha, ...common()]);
    expect(JSON.parse(twice.out).changed).toBe(false);
    expect(project().split("*(receipt)*").length - 1).toBe(1);
  });
  test("a wrong hash is refused", async () => {
    writeFileSync(file(), receipt());
    const r = await run(["receipt", "--file", file(), "--apply", "--sha", "0".repeat(64), ...common()]);
    expect(r.code).toBe(1);
    expect(project()).not.toContain("*(receipt)*");
  });
  test("an invalid receipt exits 1 with the errors", async () => {
    writeFileSync(file(), receipt().replace("Codex", "Bard"));
    const r = await run(["receipt", "--file", file(), ...common()]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).errors.join(" ")).toContain("agent must be one of");
  });
  test("it refuses to apply under ~/.claude", async () => {
    const protectedUser = join(home, ".claude", "LIFEOS", "USER");
    mkdirSync(join(protectedUser, "VAULT", "40_PROJECTS", "alpha"), { recursive: true });
    writeFileSync(join(protectedUser, "VAULT", "40_PROJECTS", "alpha", "PROJECT.md"), PROJECT("/Users/a/code/alpha"));
    writeFileSync(file(), receipt());
    const r = await run(["receipt", "--file", file(), "--apply", "--sha", "0".repeat(64), "--user", protectedUser, "--profile", profilePath]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("protected");
  });
});

describe("SessionLedger brief", () => {
  test("prints the brief and a next prompt, counts only, from the evidence on disk", async () => {
    seedEvidence("mac");
    const r = await run(["brief", "alpha", ...common()]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("PROJECT: Alpha (alpha)");
    expect(r.out).toContain("STATUS: Alpha is in build.");
    expect(r.out).toContain("M-AA-01");
    expect(r.out).toContain("1. First step");
    expect(r.out).toContain("NEXT PROMPT");
    expect(r.out).toContain("Step: M-AA-01 Export (doing)");
  });
  test("without evidence recent work is not tracked", async () => {
    const r = await run(["brief", "alpha", ...common()]);
    expect(r.out).toContain("RECENT WORK (14 days, all tools)\n  mac: not tracked\n  pc: not tracked");
    expect(r.out).toContain("state file VAULT/40_PROJECTS/alpha/PROJECT.md");
  });
  test("an unknown slug is an error", async () => {
    const r = await run(["brief", "nope", ...common()]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("unknown project");
  });
});

describe("installed layout and the SessionEnd hook", () => {
  function install(machine: string | null = "mac"): string {
    const root = join(home, "installed", "hooks", "life2");
    for (const f of HOOK_FILES) {
      mkdirSync(dirname(join(root, f.to)), { recursive: true });
      cpSync(join(REPO, f.from), join(root, f.to));
    }
    if (machine) writeFileSync(join(root, "machine.json"), JSON.stringify({ machine }));
    return root;
  }
  const env = (extra: Record<string, string> = {}) => {
    const e: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, LIFE2_USER: user, LIFE2_PROFILE: profilePath, ...extra };
    if (!("LIFE2_MACHINE" in extra)) delete e.LIFE2_MACHINE;
    return e;
  };
  const hook = (path: string, e = env()) => Bun.spawnSync(["bun", path], { env: e, stdin: new TextEncoder().encode("{}"), stdout: "pipe", stderr: "pipe" });

  test("the copied tool runs from hooks/life2/tools", () => {
    const root = install();
    const p = Bun.spawnSync(["bun", join(root, "tools", "SessionLedger.ts"), "build", "--apply", ...common()], { env: env(), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(existsSync(join(user, "PROJECTS.md"))).toBe(true);
  });
  test("the copied hook writes this computer's evidence, then the ledger and PROJECTS.md", () => {
    const root = install("mac");
    expect(hook(join(root, "SessionReceipt.hook.ts")).exitCode).toBe(0);
    expect(readdirSync(evDir())).toEqual(["mac.json"]);
    expect(existsSync(join(user, "STATE", "life2-ledger.json"))).toBe(true);
    expect(existsSync(join(user, "PROJECTS.md"))).toBe(true);
    // agentsview is absent in the test, so the only log line is the local reason for "not tracked".
    const log = readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8").trim().split("\n");
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("evidence mac: binary-missing");
  });
  test("the repo-layout hook takes the machine from LIFE2_MACHINE", () => {
    expect(hook(join(REPO, "hooks", "SessionReceipt.hook.ts"), env({ LIFE2_MACHINE: "pc" })).exitCode).toBe(0);
    expect(readdirSync(evDir())).toEqual(["pc.json"]);
  });
  test("on any error the hook logs one line, no content, and still exits 0", () => {
    const root = install();
    rmSync(profilePath);
    expect(hook(join(root, "SessionReceipt.hook.ts")).exitCode).toBe(0);
    const log = readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8");
    expect(log.trim().split("\n")).toHaveLength(1);
    expect(log).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(log).toContain("profile");
  });
  test("a hook whose tool is missing logs and exits 0", () => {
    const root = install();
    rmSync(join(root, "tools"), { recursive: true });
    expect(hook(join(root, "SessionReceipt.hook.ts")).exitCode).toBe(0);
    expect(readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8")).toContain("SessionLedger.ts not found");
  });
  test("with no config root set the hook never writes its log under ~/.claude", () => {
    const root = install(null);
    const e = env();
    delete e.LIFE2_USER;
    delete e.CLAUDE_CONFIG_DIR;
    expect(hook(join(root, "SessionReceipt.hook.ts"), e).exitCode).toBe(0);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });
  test("a hook that does not know its machine logs and exits 0", () => {
    const root = install(null);
    expect(hook(join(root, "SessionReceipt.hook.ts")).exitCode).toBe(0);
    expect(readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8")).toContain("machine");
    expect(existsSync(evDir())).toBe(false);
  });
});

describe("SessionLedger github and HANDOFF.md", () => {
  const ghTable: Record<string, string> = {
    "repos/o/app/commits": JSON.stringify({ sha: "abcdef1234", date: new Date().toISOString(), message: "Export [M-AA-01] private words" }) + "\n",
    "repos/o/app/pulls": "",
  };
  const fakeGh = (args: string[]) => (args[3]! in ghTable ? { code: 0, stdout: ghTable[args[3]!]! } : { code: 1, stdout: "" });
  const runGh = async (argv: string[], gh: (a: string[]) => { code: number; stdout: string } | null) => {
    const out: string[] = [];
    const err: string[] = [];
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) }, gh);
      return { code, out: out.join("\n"), err: err.join("\n") };
    } finally {
      process.env.HOME = saved;
    }
  };
  const withRepo = () => addProject("alpha", PROJECT("/Users/a/code/alpha").replace("updated: 2026-07-01\n", "updated: 2026-07-01\nrepos:\n  - o/app\n"));

  test("a dry run prints the GitHub evidence and writes nothing; --apply writes only github.json, with no text", async () => {
    withRepo();
    const dry = await runGh(["github", ...common()], fakeGh);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({ apply: false, repos: 1, evidence: { machine: "github", source: "github" } });
    expect(existsSync(evDir())).toBe(false);
    const r = await runGh(["github", "--apply", ...common()], fakeGh);
    expect(r.code).toBe(0);
    expect(readdirSync(evDir())).toEqual(["github.json"]);
    const text = readFileSync(join(evDir(), "github.json"), "utf8");
    expect(text).not.toContain("private words");
    expect(JSON.parse(text).per_project[0]).toMatchObject({ slug: "alpha", sessions: 1, milestones_seen: ["M-AA-01"] });
  });
  test("without gh the evidence is not tracked, and the reason goes only to the local log", async () => {
    withRepo();
    const r = await runGh(["github", "--apply", ...common()], () => null);
    expect(JSON.parse(r.out)).toMatchObject({ source: "not tracked" });
    expect(readFileSync(join(user, "STATE", "life2-sessions.log"), "utf8")).toContain("gh-missing");
  });
  test("--days is checked, and the machine name github is reserved for this command", async () => {
    expect((await runGh(["github", "--days", "0", ...common()], fakeGh)).code).toBe(2);
    expect((await runGh(["github", "--days", "x", ...common()], fakeGh)).code).toBe(2);
    const r = await run(["evidence", "--machine", "github", ...common()]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("reserved");
  });
  test("build writes a HANDOFF.md per live project, records its hash, and never overwrites a hand edit", async () => {
    withRepo();
    addProject("old", PROJECT("/Users/a/code/old", "archived"));
    await runGh(["github", "--apply", ...common()], fakeGh);
    const r = await run(["build", "--apply", ...common()]);
    expect(r.code).toBe(0);
    const rel = "VAULT/40_PROJECTS/alpha/HANDOFF.md";
    const handoff = readFileSync(join(user, rel), "utf8");
    expect(handoff).toContain("## Next prompt for Codex");
    expect(handoff).toContain("github: 1 commit, 0 pull requests");
    expect(existsSync(join(projDir("old"), "HANDOFF.md"))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(user, "CONFIG", "LIFE2", "RENDERED.json"), "utf8"));
    expect(manifest.files[rel]).toBe(sha256(handoff));
    writeFileSync(join(user, rel), "my notes\n");
    const again = JSON.parse((await run(["build", "--apply", ...common()])).out);
    expect(again.writes).toContainEqual({ path: rel, action: "skip-edited" });
    expect(readFileSync(join(user, rel), "utf8")).toBe("my notes\n");
  });
});

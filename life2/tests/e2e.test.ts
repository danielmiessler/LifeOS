// End-to-end scratch install. Runs only with LIFE2_E2E=1:
//   LIFE2_E2E=1 bun test life2/tests/e2e.test.ts
// Everything happens under a temporary HOME: the real upstream install.sh and InstallAll run through ApplyProfile,
// then the upstream update chain (place-skill again) and a second apply. Only the agentsview API is faked, by a
// local HTTP server serving the API fixtures. Pulse is started by hand (side by side, core services are deferred
// to cutover) and stopped at the end.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildPlan } from "../lib/plan.ts";
import { readOrNull } from "../tools/ApplyProfile.ts";
import { loadProfile } from "../lib/profile.ts";

const E2E = process.env.LIFE2_E2E === "1";
const REPO = resolve(import.meta.dir, "..", "..");
const FX = join(import.meta.dir, "fixtures");
const MACHINE = "example";
const RETIRE = "Coffee";
const MIN = 60_000;

let home: string;
let cfg: string;
let data: string;
let user: string;
let profilePath: string;
let api: ReturnType<typeof Bun.serve> | null = null;
let pulse: ReturnType<typeof Bun.spawn> | null = null;
let pulsePort = 0;

const REAL_HOME = homedir();

/**
 * Content snapshot of the real install's folders (path -> kind, size, mtime), taken before anything runs and
 * compared at the end. Entries that Claude Code itself writes during a session (the session running this test
 * writes its transcript there) are left out of ~/.claude. A primary install's own running Pulse also writes
 * under ~/.claude/LIFEOS; if it is running the comparison fails loudly, which is the safe direction: stop it or
 * read the listed paths.
 */
const SNAPSHOT_LIMIT = 200_000;
const HARNESS_PATHS = new Set([
  "projects", "sessions", "session-env", "shell-snapshots", "todos", "statsig", "history.jsonl", "file-history", "debug",
  "ide", "plans", "backups", "telemetry", "cache", "paste-cache", "state", "rm-guard", ".last-cleanup", ".credentials.json",
  // Claude Code's own skill sync folder (not a LifeOS skill); it is rewritten during a session.
  "skills/synced",
]);
type Snapshot = { root: string; entries: Map<string, string> | null; tooLarge: boolean };
/** `skip` holds paths relative to `root`. */
function snapshotTree(root: string, skip: Set<string>): Snapshot {
  if (!existsSync(root)) return { root, entries: new Map(), tooLarge: false };
  const entries = new Map<string, string>();
  const walk = (dir: string): boolean => {
    for (const name of readdirSync(dir)) {
      const path = `${dir}/${name}`;
      if (skip.has(path.slice(root.length + 1))) continue;
      const st = lstatSync(path);
      entries.set(path, `${st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : "f"}:${st.size}:${st.mtimeMs}`);
      if (entries.size > SNAPSHOT_LIMIT) return false;
      if (st.isDirectory() && !walk(path)) return false;
    }
    return true;
  };
  return walk(root) ? { root, entries, tooLarge: false } : { root, entries: null, tooLarge: true };
}
const snapshotReal = (): Snapshot[] => [snapshotTree(`${REAL_HOME}/.claude`, HARNESS_PATHS), snapshotTree(`${REAL_HOME}/.config/LIFEOS`, new Set())];
const realExtra = () => ["/.config/life2", "/life2-data", "/.claude-life2", "/.config/LIFE2"].map((p) => existsSync(REAL_HOME + p));
const realBefore = E2E ? snapshotReal() : [];
const realExtraBefore = E2E ? realExtra() : [];
const tooLarge = realBefore.filter((x) => x.tooLarge).map((x) => x.root);
if (tooLarge.length) console.warn(`e2e: real-HOME snapshot skipped, more than ${SNAPSHOT_LIMIT} entries under ${tooLarge.join(", ")}`);

/** Install-path variables a caller (for example a session of an existing install) may export; never inherited. */
const SCRUB = /^(LIFEOS_.*|LIFE2_.*|PULSE_.*|PROJECTS_DIR|CLAUDE_CONFIG_DIR)$/;
/** Every child process gets this: the caller's env without install paths, then the temporary install's own. */
function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !SCRUB.test(k)) out[k] = v;
  return { ...out, HOME: home, CLAUDE_CONFIG_DIR: cfg, LIFEOS_DIR: `${cfg}/LIFEOS`, LIFEOS_CONFIG_DIR: data, ...extra };
}

type Report = {
  ok: boolean;
  steps: { id: string; status: string; detail?: string }[];
  skipped_edited: string[];
  services: { core: string[]; declined: string[]; not_offered: string[]; deferred_to_cutover: string[] } | null;
};

/** Asynchronous on purpose: the fake agentsview API is served from this process, so it must not be blocked. */
async function sh(argv: string[], env: Record<string, string> = {}, cwd = REPO) {
  const p = Bun.spawn(argv, { cwd, env: childEnv(env), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { exit, out, err };
}

async function apply(): Promise<Report> {
  const r = await sh(["bun", "life2/tools/ApplyProfile.ts", "--profile", profilePath, "--machine", MACHINE, "--apply", "--json"]);
  let report: Report;
  try {
    report = JSON.parse(r.out);
  } catch {
    throw new Error(`ApplyProfile printed no JSON (exit ${r.exit}): ${r.err.slice(-2000)}`);
  }
  const failed = report.steps.filter((s) => s.status === "failed");
  if (failed.length) throw new Error(`ApplyProfile failed: ${JSON.stringify(failed, null, 2).slice(0, 4000)}`);
  return report;
}

const settings = () => JSON.parse(readFileSync(`${cfg}/settings.json`, "utf8"));
const commands = (event: string): string[] =>
  (settings().hooks[event] ?? []).flatMap((e: { hooks: { command: string }[] }) => e.hooks.map((h) => h.command));
const allCommands = (): string[] => Object.keys(settings().hooks).flatMap(commands);
const GENERATED = [
  "CUSTOMIZATIONS/LIFE2/zones.json",
  "CUSTOMIZATIONS/LIFE2/ADDENDUM.md",
  "CUSTOMIZATIONS/LIFE2/SYSTEM_PROMPT.merged.md",
  "PRINCIPAL/PRINCIPAL_IDENTITY.md",
  "CONFIG/OPERATIONAL_PREFERENCES.md",
  "CONFIG/PULSE.user.toml",
  "CUSTOMIZATIONS/SKILLS/LifeOS/Config.md",
  "CONFIG/LIFE2/RENDERED.json",
];
const snapshot = () => Object.fromEntries(GENERATED.map((f) => [f, readFileSync(`${cfg}/LIFEOS/USER/${f}`, "utf8")]));

const LADDER = (id: string) =>
  `| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n| M-${id}-01 | Build | Export | a | done | 2026-07-01 |\n| M-${id}-02 | Build | Import | b | doing | |\n| M-${id}-03 | Ship | Release | c | todo | |\n`;
const PROJECT = (name: string, id: string, work: string) =>
  `---\nstatus: active\nupdated: 2026-07-01\nwork_paths:\n  - '${work}'\n---\n# ${name}\n\n## Current Status\n**${name} is in build.** · Updated 2026-07-01 by X\n\n## Milestones\n${LADDER(id)}\n## Next Actions\n1. First step\n\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n| 2026-07-02 | Codex | [M-${id}-02] started |\n`;

function fakeAgentsview() {
  const file = (name: string) => readFileSync(join(FX, "api", name), "utf8");
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname;
      const json = (text: string) => new Response(text, { headers: { "content-type": "application/json" } });
      if (p === "/api/v1/version") return Response.json({ version: "0.30.0", commit: "fixture" });
      if (p === "/api/v1/settings") return json(file("settings.json"));
      let m = p.match(/^\/api\/v1\/sessions\/([^/]+)\/(tool-calls|messages)$/);
      if (m) return json(file(`${m[2]}-${m[1]}.json`));
      m = p.match(/^\/api\/v1\/sessions\/([^/]+)$/);
      if (m) return json(file(`session-${m[1]}.json`));
      return new Response("not found", { status: 404 });
    },
  });
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port;
  s.stop(true);
  return port;
}

async function get(path: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${pulsePort}${path}`, { signal: AbortSignal.timeout(10_000) });
}

describe.skipIf(!E2E)("end-to-end scratch install", () => {
  let first: Report;
  let second: Report;
  let afterFirst: Record<string, string>;
  const projects: Record<string, string> = {};

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "life2-e2e-"));
    api = fakeAgentsview();
    const p = JSON.parse(readFileSync(join(REPO, "life2/profile/example.profile.json"), "utf8"));
    // The example profile as shipped, except: agentsview is the local fake, and one upstream skill is retired.
    p.sessions.agentsview_url = `http://127.0.0.1:${api.port}`;
    p.skills.disable = { [RETIRE]: "end-to-end retirement check" };
    profilePath = join(home, "profile.json");
    writeFileSync(profilePath, JSON.stringify(p, null, 2));
    const prof = loadProfile(profilePath, readdirSync(`${REPO}/LifeOS/install/skills`));
    cfg = join(home, prof.install.config_root.replace(/^~\//, ""));
    data = join(home, prof.install.data_home.replace(/^~\//, ""));
    user = `${cfg}/LIFEOS/USER`;
    // Fail fast if the child env would point anywhere but the temporary install.
    const e = childEnv();
    for (const [k, v] of Object.entries(e))
      if (SCRUB.test(k) && !v.startsWith(`${home}/`)) throw new Error(`child env ${k} points outside the temporary HOME`);
    // Fixture USER tree: two projects in the data home before the install.
    for (const [slug, name, id, work] of [
      ["alpha", "Alpha", "AA", "/Users/a/code/alpha"],
      ["gamma", "Gamma", "GG", "/Users/a/code/gamma"],
    ]) {
      const dir = `${data}/USER/VAULT/40_PROJECTS/${slug}`;
      mkdirSync(dir, { recursive: true });
      projects[slug] = PROJECT(name, id, work);
      writeFileSync(`${dir}/PROJECT.md`, projects[slug]);
    }
  });

  afterAll(async () => {
    if (pulse) {
      pulse.kill("SIGTERM");
      const done = await Promise.race([pulse.exited.then(() => true), Bun.sleep(3000).then(() => false)]);
      if (!done) pulse.kill("SIGKILL");
      await pulse.exited;
    }
    api?.stop(true);
    if (home) rmSync(home, { recursive: true, force: true });
  }, 30_000);

  test("first ApplyProfile --apply runs the real upstream installer to the end", async () => {
    first = await apply();
    expect(first.ok).toBe(true);
    for (const id of ["place-skill", "install-all", "hook-files", "machine-id", "pulse-modules", `retire:${RETIRE}`, "launcher"])
      expect(first.steps.find((s) => s.id === id)?.status).toBe("ok");
    expect(first.steps.find((s) => s.id === "doctor")?.detail).toContain("agentsview pin: 0.30.0 (written)");
    afterFirst = snapshot();
  }, 10 * MIN);

  test("every hook command names only paths under the config root", () => {
    const all = allCommands();
    expect(all.length).toBeGreaterThan(10);
    for (const c of all) {
      expect(c).not.toContain(".claude");
      const paths = c.split(/[\s;]+/).filter((t) => t.startsWith("/") || t.startsWith("$HOME"));
      expect(paths.length).toBeGreaterThan(0);
      for (const t of paths) expect(t.startsWith(`${cfg}/`)).toBe(true);
      for (const t of paths.filter((x) => x.endsWith(".hook.ts"))) expect(t.startsWith(`${cfg}/hooks/`)).toBe(true);
    }
  });

  test("ZoneGuard is registered once and its installed copy denies a Read under <home>/Records", () => {
    const zg = `${cfg}/hooks/life2/ZoneGuard.hook.ts`;
    expect(commands("PreToolUse").filter((c) => c === zg)).toHaveLength(1);
    const p = Bun.spawnSync(["bun", zg], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Read", tool_input: { file_path: `${home}/Records/x` }, cwd: home })),
      env: childEnv(),
      stdout: "pipe",
    });
    expect(p.stdout.toString()).toContain('"permissionDecision":"deny"');
  });

  test("SessionReceipt is registered once on SessionEnd", () => {
    expect(commands("SessionEnd").filter((c) => c === `${cfg}/hooks/life2/SessionReceipt.hook.ts`)).toHaveLength(1);
  });

  test("offered declines and the deferred core services are recorded in services.json; no service was set up", () => {
    const s = first.services!;
    expect(s.core).toContain("com.lifeos.pulse");
    expect(s.not_offered).toEqual(["com.lifeos.people"]);
    expect(s.deferred_to_cutover).toEqual(["com.lifeos.pulse", "com.lifeos.deriver"]);
    const requested: string[] = JSON.parse(readFileSync(profilePath, "utf8")).install.decline_services;
    expect(s.declined).toEqual(requested.filter((l) => s.core.includes(l)));
    const rows = JSON.parse(readFileSync(`${user}/CONFIG/services.json`, "utf8"));
    const declined: string[] = rows.find((r: { _declined?: unknown }) => Array.isArray(r._declined))._declined;
    for (const l of [...s.declined, ...s.deferred_to_cutover]) expect(declined).toContain(l);
    const detail = first.steps.find((x) => x.id === "install-all")!.detail ?? "";
    expect(detail).toContain("deferred-to-cutover: com.lifeos.pulse, com.lifeos.deriver");
    expect(existsSync(`${home}/.config/systemd/user/com.lifeos.pulse.service`)).toBe(false);
    expect(existsSync(`${home}/Library/LaunchAgents/com.lifeos.pulse.plist`)).toBe(false);
  });

  test("the retired skill is absent and kept in a retirement folder", () => {
    expect(existsSync(`${cfg}/skills/${RETIRE}`)).toBe(false);
    const retired = readdirSync(cfg).filter((d) => d.startsWith(".retired-life2-"));
    expect(retired.some((d) => existsSync(`${cfg}/${d}/skills/${RETIRE}/SKILL.md`))).toBe(true);
  });

  test("LIFEOS/USER resolves into <data_home>/USER and the fixture projects are untouched", () => {
    expect(realpathSync(user)).toBe(realpathSync(`${data}/USER`));
    for (const [slug, text] of Object.entries(projects))
      expect(readFileSync(`${user}/VAULT/40_PROJECTS/${slug}/PROJECT.md`, "utf8")).toBe(text);
  });

  test("the skill Config.md points at this install's template tree", () => {
    const text = readFileSync(`${user}/CUSTOMIZATIONS/SKILLS/LifeOS/Config.md`, "utf8");
    expect(text).toContain(`| \`pulse_templates_dir\` | \`${cfg}/skills/LifeOS/install/USER\` |`);
  });

  test("the upstream update chain (place-skill again) and a second apply keep ZoneGuard once, the skill retired and generated files unchanged", async () => {
    const prof = loadProfile(profilePath, readdirSync(`${REPO}/LifeOS/install/skills`));
    const place = buildPlan(prof, prof.machines[MACHINE], { home, repoRoot: REPO, platform: "linux", stamp: "x" }, readOrNull).find(
      (s) => s.id === "place-skill",
    )!;
    if (place.kind !== "run") throw new Error("place-skill is a run step on linux");
    const r = await sh(place.argv, place.env);
    if (r.exit !== 0) throw new Error(`place-skill exit ${r.exit}: ${(r.out + r.err).slice(-2000)}`);
    const restoredByPlace = existsSync(`${cfg}/skills/${RETIRE}`);
    const retiredBefore = readdirSync(cfg).filter((d) => d.startsWith(".retired-life2-"));
    second = await apply();
    expect(second.ok).toBe(true);
    // The retirement step either found the skill back (from place-skill or install-all) and retired it again into a
    // new folder, or found nothing to do. Which one upstream does is recorded, and must be consistent.
    const retire = second.steps.find((s) => s.id === `retire:${RETIRE}`)?.status;
    const newRetired = readdirSync(cfg).filter((d) => d.startsWith(".retired-life2-") && !retiredBefore.includes(d));
    console.log(`e2e: after place-skill the retired skill was ${restoredByPlace ? "restored" : "absent"}; second apply retire:${RETIRE} = ${retire}`);
    if (restoredByPlace) expect(retire).toBe("ok");
    expect(["ok", "skipped"]).toContain(retire!);
    if (retire === "ok") expect(newRetired.some((d) => existsSync(`${cfg}/${d}/skills/${RETIRE}/SKILL.md`))).toBe(true);
    else expect(newRetired).toEqual([]);
    const zg = `${cfg}/hooks/life2/ZoneGuard.hook.ts`;
    expect(commands("PreToolUse").filter((c) => c === zg)).toHaveLength(1);
    expect(commands("SessionEnd").filter((c) => c === `${cfg}/hooks/life2/SessionReceipt.hook.ts`)).toHaveLength(1);
    expect(existsSync(`${cfg}/skills/${RETIRE}`)).toBe(false);
    expect(second.skipped_edited).toEqual([]);
    expect(second.steps.filter((s) => s.id.startsWith("generated:") || s.id === "rendered-manifest" || s.id === "pulse-modules")).toEqual([]);
    for (const id of ["hook-files", "machine-id", "settings:zoneguard", "settings:session-end", "launcher"])
      expect(second.steps.find((s) => s.id === id)?.status).toBe("unchanged");
    expect(snapshot()).toEqual(afterFirst);
  }, 10 * MIN);

  test("R35: the temporary HOME's .claude was never created by the install", () => {
    expect(existsSync(`${home}/.claude`)).toBe(false);
  });

  test("SessionLedger evidence (fake agentsview API) and build write the evidence file and PROJECTS.md", async () => {
    const tool = `${cfg}/hooks/life2/tools/SessionLedger.ts`;
    const ev = await sh(["bun", tool, "evidence", "--machine", MACHINE, "--input", join(FX, "export-v6.ndjson"), "--apply", "--profile", profilePath], { CLAUDE_CONFIG_DIR: cfg });
    expect(ev.exit, ev.err).toBe(0);
    const evidence = JSON.parse(readFileSync(`${user}/STATE/life2-evidence/${MACHINE}.json`, "utf8"));
    const log = existsSync(`${user}/STATE/life2-sessions.log`) ? readFileSync(`${user}/STATE/life2-sessions.log`, "utf8") : "";
    expect(evidence.source, log).toBe("agentsview");
    expect(evidence.per_project.map((p: { slug: string }) => p.slug).sort()).toEqual(["alpha", "gamma"]);
    const b = await sh(["bun", tool, "build", "--apply", "--profile", profilePath], { CLAUDE_CONFIG_DIR: cfg });
    expect(b.exit, b.err).toBe(0);
    const reg = readFileSync(`${user}/PROJECTS.md`, "utf8");
    expect(reg).toContain("| **Alpha** |");
    expect(reg).toContain("Steps 1/3");
  });

  test("Pulse, started by hand under a simulated cutover, answers /healthz, shows only pulse_modules_on and serves the projects", async () => {
    // SIMULATED CUTOVER (R33): upstream Pulse reads PULSE.user.toml and USER only from homedir()/.claude, so the
    // temporary HOME gets .claude as a symlink to the config root. Nothing like this is done to a real HOME.
    symlinkSync(cfg, `${home}/.claude`);
    expect(lstatSync(`${home}/.claude`).isSymbolicLink()).toBe(true);
    pulsePort = await freePort();
    pulse = Bun.spawn(["bun", "run", "pulse.ts"], {
      cwd: `${cfg}/LIFEOS/PULSE`,
      env: childEnv({ PULSE_PORT: String(pulsePort) }),
      stdout: "ignore",
      stderr: "ignore",
    });
    let health: Response | null = null;
    for (let i = 0; i < 60 && !health; i++) {
      try {
        const r = await get("/healthz");
        if (r.status === 200) health = r;
      } catch {
        await Bun.sleep(500);
      }
    }
    expect(health?.status).toBe(200);
    expect(((await health!.json()) as { status: string }).status).toBe("ok");

    const on: string[] = JSON.parse(readFileSync(profilePath, "utf8")).pulse_modules_on;
    const mods = ((await (await get("/api/config/modules")).json()) as { modules: Record<string, boolean> }).modules;
    expect(Object.keys(mods).length).toBeGreaterThan(10);
    expect(Object.entries(mods).filter(([, v]) => v).map(([k]) => k).sort()).toEqual([...on].sort());

    const pj = (await (await get("/api/projects")).json()) as { source: string; projects: { name: string; path: string; stack: string }[] };
    expect(pj.source).toBe("USER/PROJECTS.md");
    expect(pj.projects.map((p) => p.name).sort()).toEqual(["Alpha", "Gamma"]);
    const alpha = pj.projects.find((p) => p.name === "Alpha")!;
    expect(alpha.path).toBe("VAULT/40_PROJECTS/alpha/");
    expect(alpha.stack).toContain("Steps 1/3");
    expect(alpha.stack).toContain("Now: M-AA-02");
    unlinkSync(`${home}/.claude`);
  }, 2 * MIN);

  test.skipIf(tooLarge.length > 0)("R35: the real ~/.claude and ~/.config/LIFEOS are unchanged (content snapshot), and no Life2 roots appeared in the real HOME", () => {
    const after = snapshotReal();
    for (const [i, b] of realBefore.entries()) {
      const a = after[i]!;
      const changed: string[] = [];
      for (const [path, sig] of a.entries!) if (b.entries!.get(path) !== sig) changed.push(path);
      for (const path of b.entries!.keys()) if (!a.entries!.has(path)) changed.push(`${path} (removed)`);
      expect(changed, `changed under ${b.root}`).toEqual([]);
    }
    expect(realExtra()).toEqual(realExtraBefore);
  });
});

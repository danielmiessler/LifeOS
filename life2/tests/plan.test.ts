import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOOK_FILES, isUnder, buildPlan, buildPlanDetailed, mergeSessionEnd, mergeWeatherOff, mergeZoneGuard, type Env } from "../lib/plan.ts";
import { ProfileError, type Machine, type Profile } from "../lib/profile.ts";
import { planWrite, renderGenerated, sha256 } from "../lib/render.ts";

const HOME = "/Users/a";
const ENV: Env = { home: HOME, repoRoot: "/src/repo", platform: "darwin", stamp: "20260101-120000" };
const CFG = `${HOME}/.config/life2`;
const DATA = `${HOME}/life2-data`;
const UPSTREAM = "# Upstream prompt\n";

const profile = (over: Partial<Profile["install"]> = {}, disable: Record<string, string> = {}): Profile =>
  ({
    schema: 1,
    upstream: { repo: "x", base_commit: "y", version: "1" },
    principal: { name: "P", timezone: "UTC", currency: "USD" },
    da: { name: "D", voice: false },
    install: {
      config_root: "~/.config/life2",
      data_home: "~/life2-data",
      launcher_name: "life2",
      components: ["statusline", "agents"],
      decline_services: ["svc.a", "svc.b", "svc.c", "svc.d"],
      automode: false,
      statusline_weather: false,
      hooks: true,
      import_previous: "~/old-install",
      ...over,
    },
    user_remote: null,
    user_branch: "main",
    sessions: { agentsview_bin: "a", agentsview_url: "u", parallel_days: 1, repeat_days: 1, drift_days: 1, brief_recent_days: 1 },
    skills: { disable },
    zones: { secret_basenames: [".env"], secret_suffixes: [".pem"], allow_basenames: [] },
    machines: { mac: { os: "darwin", records_roots: ["~/Records"] } },
  }) as Profile;

const files = (map: Record<string, string>) => (p: string) => map[p] ?? null;
const installed = (extra: Record<string, string> = {}) =>
  files({
    [`${CFG}/LIFEOS/LIFEOS_SYSTEM_PROMPT.md`]: UPSTREAM,
    [`${CFG}/skills/Alpha/SKILL.md`]: "x",
    [`${CFG}/skills/Beta/SKILL.md`]: "x",
    ...extra,
  });

describe("buildPlan", () => {
  const p = profile({}, { Alpha: "r1", Beta: "r2", Gamma: "maybe absent" });
  const steps = buildPlan(p, p.machines.mac, ENV, installed());

  test("step ids in order, with import and a retirement for every disabled skill", () => {
    expect(steps.map((s) => s.id)).toEqual([
      "preflight",
      "place-skill",
      "install-all",
      "import-previous",
      "generated:CUSTOMIZATIONS/LIFE2/zones.json",
      "generated:CUSTOMIZATIONS/LIFE2/ADDENDUM.md",
      "generated:CUSTOMIZATIONS/LIFE2/SYSTEM_PROMPT.merged.md",
      "generated:PRINCIPAL/PRINCIPAL_IDENTITY.md",
      "generated:CONFIG/OPERATIONAL_PREFERENCES.md",
      "rendered-manifest",
      "hook-files",
      "settings:zoneguard",
      "settings:session-end",
      "settings:statusline-weather-off",
      "retire:Alpha",
      "retire:Beta",
      "retire:Gamma",
      "activate-imports",
      "launcher",
      "doctor",
    ]);
  });

  test("place-skill env keeps install.sh away from rc files and launching", () => {
    const s = steps.find((x) => x.id === "place-skill")!;
    if (s.kind !== "run") throw new Error("run expected");
    expect(s.argv).toEqual(["bash", "/src/repo/LifeOS/install/install.sh"]);
    expect(s.env).toEqual({
      CLAUDE_CONFIG_DIR: CFG,
      LIFEOS_CONFIG_DIR: DATA,
      LIFEOS_SRC: "/src/repo",
      LIFEOS_NO_LAUNCH: "1",
      LIFEOS_SKIP_ALIAS: "1",
    });
  });

  test("install-all argv declines the four services and never names automode", () => {
    const s = steps.find((x) => x.id === "install-all")!;
    if (s.kind !== "run") throw new Error("run expected");
    expect(s.argv).toEqual([
      "bun",
      `${CFG}/skills/LifeOS/Tools/InstallAll.ts`,
      "--yes",
      "--json",
      "--components",
      "statusline,agents",
      "--decline-services",
      "svc.a,svc.b,svc.c,svc.d",
    ]);
    expect(s.argv.join(" ")).not.toContain("automode");
    expect(s.env).toEqual({ CLAUDE_CONFIG_DIR: CFG, LIFEOS_CONFIG_DIR: DATA });
  });

  test("hooks:false adds --no-hooks", () => {
    const q = profile({ hooks: false });
    const s = buildPlan(q, q.machines.mac, ENV, installed()).find((x) => x.id === "install-all")!;
    if (s.kind !== "run") throw new Error("run expected");
    expect(s.argv.at(-1)).toBe("--no-hooks");
  });

  test("import_previous null drops the import step; weather on drops the settings step", () => {
    const q = profile({ import_previous: null, statusline_weather: true });
    const ids = buildPlan(q, q.machines.mac, ENV, installed()).map((x) => x.id);
    expect(ids).not.toContain("import-previous");
    expect(ids).not.toContain("settings:statusline-weather-off");
  });

  test("retire moves into .retired-life2-<stamp> under the config root", () => {
    const s = steps.find((x) => x.id === "retire:Alpha")!;
    expect(s).toMatchObject({
      kind: "move",
      from: `${CFG}/skills/Alpha`,
      to: `${CFG}/.retired-life2-20260101-120000/skills/Alpha`,
    });
  });

  test("hook-files copies the hooks, the libraries, the session modules and the ledger tool", () => {
    const s = steps.find((x) => x.id === "hook-files")!;
    expect(s).toMatchObject({ kind: "copy", from: "/src/repo/life2", to: `${CFG}/hooks/life2` });
    if (s.kind !== "copy") throw new Error();
    expect(s.files!.map((f) => `${f.from}>${f.to}`)).toEqual([
      "hooks/ZoneGuard.hook.ts>ZoneGuard.hook.ts",
      "hooks/SessionReceipt.hook.ts>SessionReceipt.hook.ts",
      "lib/zones.ts>lib/zones.ts",
      "lib/profile.ts>lib/profile.ts",
      "sessions/flags.ts>sessions/flags.ts",
      "sessions/match.ts>sessions/match.ts",
      "sessions/page.ts>sessions/page.ts",
      "sessions/projects.ts>sessions/projects.ts",
      "sessions/receipts.ts>sessions/receipts.ts",
      "sessions/source.ts>sessions/source.ts",
      "tools/SessionLedger.ts>tools/SessionLedger.ts",
    ]);
    for (const name of ["ZoneGuard.hook.ts", "SessionReceipt.hook.ts", "tools/SessionLedger.ts"])
      expect(s.files!.find((f) => f.to === name)!.mode).toBe(0o755);
  });

  test("every relative import of an installed module resolves inside the installed layout", () => {
    const installed = new Set(HOOK_FILES.map((f) => f.to));
    const REPO = join(import.meta.dir, "..");
    for (const f of HOOK_FILES) {
      const src = readFileSync(join(REPO, f.from), "utf8");
      for (const m of src.matchAll(/(?:from\s+|import\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
        const target = join(dirname(f.to), m[1]!).replaceAll("\\", "/");
        expect(installed.has(target)).toBe(true);
      }
    }
  });

  test("SessionReceipt.hook.ts has no static import of ./lib or ../lib", () => {
    const src = readFileSync(join(import.meta.dir, "..", "hooks", "SessionReceipt.hook.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']\.{1,2}\/lib/);
    expect(src).not.toMatch(/from\s+["']\.{1,2}\/(sessions|tools)/);
  });

  test("launcher mirrors upstream's launch path with absolute quoted paths", () => {
    const s = steps.find((x) => x.id === "launcher")!;
    if (s.kind !== "write") throw new Error();
    expect(s.relPath).toBe("bin/life2");
    expect(s.mode).toBe(0o755);
    expect(s.content).toBe(
      "#!/bin/sh\n" +
        `CLAUDE_CONFIG_DIR="${CFG}" LIFEOS_CONFIG_DIR="${DATA}" exec bun "${CFG}/LIFEOS/TOOLS/lifeos.ts" -s "${CFG}/LIFEOS/USER/CUSTOMIZATIONS/LIFE2/SYSTEM_PROMPT.merged.md" "$@"\n`,
    );
  });

  test("doctor is advisory and read-only", () => {
    const s = steps.at(-1)!;
    expect(s).toMatchObject({ id: "doctor", kind: "run", advisory: true });
  });

  test("win32 copies the skill and writes a .cmd launcher", () => {
    const q = profile({ config_root: "C:/Users/w/life2", data_home: "C:/Users/w/life2-data" });
    const w = buildPlan(q, q.machines.mac, { ...ENV, platform: "win32", home: "C:/Users/w" }, () => null);
    expect(w.find((x) => x.id === "place-skill")).toMatchObject({ kind: "copy", to: "C:/Users/w/life2/skills/LifeOS" });
    expect(w.find((x) => x.id === "launcher")).toMatchObject({ relPath: "bin/life2.cmd" });
  });
});

describe("buildPlan refusals", () => {
  test("an unfinished machine throws with the FILL-IN path", () => {
    const p = profile();
    p.machines.mac.records_roots = ["[FILL-IN]"];
    expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow(ProfileError);
    expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow("machines.mac.records_roots[0] is [FILL-IN]");
  });

  test("protected and relative roots throw", () => {
    for (const root of ["~/.claude", "~/.claude/life2", "~/.config/LIFEOS", "/Users/a/.CLAUDE/x", "relative/dir"]) {
      const p = profile({ config_root: root });
      expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow(ProfileError);
    }
    const p = profile({ data_home: "~/.config/LIFEOS/data" });
    expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow("data_home");
  });

  test("automode in components throws", () => {
    const p = profile({ components: ["automode"] });
    expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow("automode");
  });
});

describe("generated files", () => {
  const p = profile();
  const m: Machine = p.machines.mac;
  const rendered = renderGenerated(p, m, { home: HOME, upstreamPrompt: UPSTREAM });
  const USER = `${CFG}/LIFEOS/USER`;

  test("a skip-edited file is omitted from steps and listed", () => {
    const r = buildPlanDetailed(
      p,
      m,
      ENV,
      installed({
        [`${USER}/CUSTOMIZATIONS/LIFE2/ADDENDUM.md`]: "my own rules\n",
        [`${USER}/CONFIG/LIFE2/RENDERED.json`]: JSON.stringify({ files: { "CUSTOMIZATIONS/LIFE2/ADDENDUM.md": "0".repeat(64) } }),
      }),
    );
    expect(r.skipped_edited).toEqual(["CUSTOMIZATIONS/LIFE2/ADDENDUM.md"]);
    expect(r.steps.map((s) => s.id)).not.toContain("generated:CUSTOMIZATIONS/LIFE2/ADDENDUM.md");
    expect(r.steps.map((s) => s.id)).toContain("generated:CUSTOMIZATIONS/LIFE2/zones.json");
  });

  test("a file equal to the last rendered hash is updated, an up-to-date install plans nothing", () => {
    const hashes: Record<string, string> = {};
    const disk: Record<string, string> = {};
    for (const f of rendered) {
      hashes[f.relPath] = sha256(f.content);
      disk[`${USER}/${f.relPath}`] = f.content;
    }
    const upToDate = buildPlan(p, m, ENV, installed({ ...disk, [`${USER}/CONFIG/LIFE2/RENDERED.json`]: JSON.stringify({ files: hashes }) }));
    expect(upToDate.filter((s) => s.id.startsWith("generated:") || s.id === "rendered-manifest")).toEqual([]);
    expect(planWrite("old", "new", sha256("old"))).toBe("update");
  });

  test("an absent upstream prompt defers the generated steps in the same order", () => {
    const steps = buildPlan(p, m, ENV, () => null);
    const ids = steps.map((s) => s.id);
    expect(ids.slice(ids.indexOf("generated:CUSTOMIZATIONS/LIFE2/zones.json"), ids.indexOf("hook-files"))).toEqual([
      "generated:CUSTOMIZATIONS/LIFE2/zones.json",
      "generated:CUSTOMIZATIONS/LIFE2/ADDENDUM.md",
      "generated:CUSTOMIZATIONS/LIFE2/SYSTEM_PROMPT.merged.md",
      "generated:PRINCIPAL/PRINCIPAL_IDENTITY.md",
      "generated:CONFIG/OPERATIONAL_PREFERENCES.md",
      "rendered-manifest",
    ]);
    expect(steps.find((s) => s.id === "generated:CUSTOMIZATIONS/LIFE2/zones.json")).toMatchObject({ kind: "render" });
    expect(steps.find((s) => s.id === "generated:CUSTOMIZATIONS/LIFE2/zones.json")!.describe).toContain("install-all");
  });
});

describe("mergeZoneGuard", () => {
  const upstream = { matcher: "Bash", hooks: [{ type: "command", command: "/x/other.ts" }] };
  const base = { theme: "dark", hooks: { PreToolUse: [upstream], Stop: [{ hooks: [] }] } };

  test("adds one entry, keeps upstream order, does not mutate the input", () => {
    const snapshot = JSON.stringify(base);
    const r = mergeZoneGuard(base, CFG);
    expect(r.changed).toBe(true);
    expect(JSON.stringify(base)).toBe(snapshot);
    const pre = (r.settings.hooks as any).PreToolUse;
    expect(pre[0]).toEqual(upstream);
    expect(pre).toHaveLength(2);
    expect(pre[1]).toEqual({
      matcher: "Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Bash",
      hooks: [{ type: "command", command: `${CFG}/hooks/life2/ZoneGuard.hook.ts`, timeout: 5 }],
    });
    expect((r.settings.hooks as any).Stop).toEqual(base.hooks.Stop);
  });

  test("twice gives changed:false and one entry", () => {
    const once = mergeZoneGuard(base, CFG).settings;
    const twice = mergeZoneGuard(once, CFG);
    expect(twice.changed).toBe(false);
    expect((twice.settings.hooks as any).PreToolUse).toHaveLength(2);
  });

  test("works on empty settings", () => {
    const r = mergeZoneGuard({}, CFG);
    expect(r.changed).toBe(true);
    expect((r.settings.hooks as any).PreToolUse).toHaveLength(1);
  });

  test("weather off is idempotent and keeps other preferences", () => {
    const a = mergeWeatherOff({ preferences: { temperatureUnit: "celsius" } });
    expect(a).toEqual({ settings: { preferences: { temperatureUnit: "celsius", statusline: { weather: false } } }, changed: true });
    expect(mergeWeatherOff(a.settings).changed).toBe(false);
  });
});

describe("mergeSessionEnd", () => {
  const upstream = { hooks: [{ type: "command", command: "/x/a.ts" }, { type: "command", command: "/x/b.ts" }] };
  const base = { theme: "dark", hooks: { SessionEnd: [upstream], Stop: [{ hooks: [] }] } };
  const entry = { hooks: [{ type: "command", command: `${CFG}/hooks/life2/SessionReceipt.hook.ts`, timeout: 30, async: true }] };

  test("adds one async entry with a 30 second timeout and no matcher, keeping upstream order", () => {
    const snapshot = JSON.stringify(base);
    const r = mergeSessionEnd(base, CFG);
    expect(r.changed).toBe(true);
    expect(JSON.stringify(base)).toBe(snapshot);
    const end = (r.settings.hooks as any).SessionEnd;
    expect(end).toHaveLength(2);
    expect(end[0]).toEqual(upstream);
    expect(end[1]).toEqual(entry);
    expect(end[1]).not.toHaveProperty("matcher");
    expect((r.settings.hooks as any).Stop).toEqual(base.hooks.Stop);
  });

  test("twice gives changed:false and one entry", () => {
    const once = mergeSessionEnd(base, CFG).settings;
    const twice = mergeSessionEnd(once, CFG);
    expect(twice.changed).toBe(false);
    expect((twice.settings.hooks as any).SessionEnd).toHaveLength(2);
  });

  test("works on empty settings and leaves ZoneGuard's PreToolUse alone", () => {
    const withGuard = mergeZoneGuard({}, CFG).settings;
    const r = mergeSessionEnd(withGuard, CFG);
    expect(r.changed).toBe(true);
    expect((r.settings.hooks as any).SessionEnd).toEqual([entry]);
    expect((r.settings.hooks as any).PreToolUse).toEqual((withGuard.hooks as any).PreToolUse);
  });
});

describe("isUnder", () => {
  test("case-insensitive on request, exact otherwise", () => {
    expect(isUnder("/Users/A/Cfg/x", "/users/a/cfg", true)).toBe(true);
    expect(isUnder("/Users/A/Cfg/x", "/users/a/cfg", false)).toBe(false);
    expect(isUnder("/users/a/cfgx", "/users/a/cfg", true)).toBe(false);
  });
});

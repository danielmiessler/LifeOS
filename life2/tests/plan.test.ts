import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HOOK_FILES, ZONEGUARD_MATCHER, SERVICE_COMPONENTS, SCHEDULED_COMPONENTS, UPSTREAM_PATCHES, UPSTREAM_DIFFS, UPSTREAM_PROMPT_REL, PULSE_NOTE, PULSE_TOML_REL, parseTomlModuleKeys, MODULES_SRC_REL as MODULES_REL, PIN_REL, parseModuleKeys, renderPulseModules, isUnder, buildPlan, buildPlanDetailed, mergeSessionEnd, mergeDataHome, mergeWeatherOff, mergeZoneGuard, type Env } from "../lib/plan.ts";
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
      components: ["agents"],
      decline_services: ["svc.a", "svc.b", "svc.c", "svc.d", "com.lifeos.pulse-menubar"],
      automode: false,
      statusline_weather: false,
      hooks: true,
      import_previous: "~/old-install",
      ...over,
    },
    user_remote: null,
    user_branch: "main",
    pulse_modules_on: ["projects", "telos"],
    sessions: { agentsview_bin: "a", agentsview_url: "http://127.0.0.1:8080/", agentsview_version: "0.1.0", parallel_days: 1, repeat_days: 1, drift_days: 1, brief_recent_days: 1 },
    skills: { disable },
    zones: { secret_basenames: [".env"], secret_suffixes: [".pem"], allow_basenames: [] },
    machines: { mac: { os: "darwin", records_roots: ["~/Records"] } },
  }) as Profile;

const MODULES_SRC = readFileSync(join(import.meta.dir, "..", "..", "LifeOS/install/LIFEOS/PULSE/lib/modules.ts"), "utf8");
const PULSE_TOML = readFileSync(join(import.meta.dir, "..", "..", PULSE_TOML_REL), "utf8");
const files = (map: Record<string, string>) => (p: string) =>
  map[p] ?? (p === `${ENV.repoRoot}/${MODULES_REL}` ? MODULES_SRC : p === `${ENV.repoRoot}/${PULSE_TOML_REL}` ? PULSE_TOML : null);
const installed = (extra: Record<string, string> = {}) =>
  files({
    [`${CFG}/LIFEOS/CONSTITUTION.md`]: UPSTREAM,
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
      "generated:CONFIG/PREFERENCES.md",
      "rendered-manifest",
      "hook-files",
      "machine-id",
      "settings:zoneguard",
      "settings:session-end",
      "settings:data-home",
      "settings:statusline-weather-off",
      "pulse-modules",
      "retire:Alpha",
      "retire:Beta",
      "retire:Gamma",
      ...UPSTREAM_PATCHES.map((u) => `patch:${u.id}`),
      "diff:pulse-relocation",
      "diff:pulse-projects-ladder",
      "diff:pulse-jobs",
      "pulse-ui-build",
      "launcher",
      "doctor",
    ]);
  });

  test("private skills are copied from the USER tree after the retirements and before the upstream diffs", () => {
    const q = profile({}, { Alpha: "r1" });
    q.skills.private = ["_ONE", "_TWO"];
    const ids = buildPlan(q, q.machines.mac, ENV, installed()).map((s) => s.id);
    const next = ids.find((i) => i.startsWith("patch:") || i.startsWith("diff:"))!;
    expect(ids.slice(ids.indexOf("retire:Alpha"), ids.indexOf(next) + 1)).toEqual([
      "retire:Alpha",
      "private-skill:_ONE",
      "private-skill:_TWO",
      next,
    ]);
    const s = buildPlan(q, q.machines.mac, ENV, installed()).find((x) => x.id === "private-skill:_ONE")!;
    if (s.kind !== "copy") throw new Error("copy expected");
    expect(s.from).toBe(`${CFG}/LIFEOS/USER/SKILLS/_ONE`);
    expect(s.to).toBe(`${CFG}/skills/_ONE`);
    expect(s.files).toBeUndefined();
  });

  test("place-skill env keeps install.sh away from rc files and launching", () => {
    const s = steps.find((x) => x.id === "place-skill")!;
    if (s.kind !== "run") throw new Error("run expected");
    expect(s.argv).toEqual(["bash", "/src/repo/LifeOS/install/install.sh"]);
    expect(s.env).toEqual({
      CLAUDE_CONFIG_DIR: CFG,
      LIFEOS_CONFIG_DIR: DATA,
      LIFEOS_DIR: `${CFG}/LIFEOS`,
      LIFEOS_SRC: "/src/repo",
      LIFEOS_NO_LAUNCH: "1",
      LIFEOS_SKIP_ALIAS: "1",
    });
  });

  test("install-all never names automode and leaves the decline list to apply time, with every core service deferred side by side", () => {
    const s = steps.find((x) => x.id === "install-all")!;
    if (s.kind !== "run") throw new Error("run expected");
    expect(s.argv).toEqual(["bun", `${CFG}/skills/LifeOS/Tools/InstallAll.ts`, "--yes", "--json", "--components", "agents"]);
    expect(s.argv.join(" ")).not.toContain("automode");
    expect(s.env).toEqual({ CLAUDE_CONFIG_DIR: CFG, LIFEOS_CONFIG_DIR: DATA, LIFEOS_DIR: `${CFG}/LIFEOS` });
    expect(s.services).toEqual({
      decline: ["svc.a", "svc.b", "svc.c", "svc.d", "com.lifeos.pulse-menubar"],
      deferCore: true,
      probe: ["bun", `${CFG}/skills/LifeOS/install/LIFEOS/TOOLS/Services.ts`, "status", "--json"],
    });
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

  test("hook-files copies the hooks, the libraries, every session module and both session tools", () => {
    const s = steps.find((x) => x.id === "hook-files")!;
    expect(s).toMatchObject({ kind: "copy", from: "/src/repo/life2", to: `${CFG}/hooks/life2` });
    if (s.kind !== "copy") throw new Error();
    const sessionModules = readdirSync(join(import.meta.dir, "..", "sessions")).filter((f) => f.endsWith(".ts")).sort();
    expect(s.files!.map((f) => `${f.from}>${f.to}`)).toEqual([
      "hooks/ZoneGuard.hook.ts>ZoneGuard.hook.ts",
      "hooks/SessionReceipt.hook.ts>SessionReceipt.hook.ts",
      "lib/zones.ts>lib/zones.ts",
      "lib/profile.ts>lib/profile.ts",
      "lib/render.ts>lib/render.ts",
      ...sessionModules.map((f) => `sessions/${f}>sessions/${f}`),
      "tools/SessionLedger.ts>tools/SessionLedger.ts",
      "tools/ProjectRules.ts>tools/ProjectRules.ts",
    ]);
    expect(sessionModules).not.toContain("page.ts");
    for (const name of ["ZoneGuard.hook.ts", "SessionReceipt.hook.ts", "tools/SessionLedger.ts", "tools/ProjectRules.ts"])
      expect(s.files!.find((f) => f.to === name)!.mode).toBe(0o755);
  });

  test("machine-id tells the installed hook which computer it runs on", () => {
    const s = steps.find((x) => x.id === "machine-id")!;
    expect(s).toMatchObject({ kind: "write", relPath: "hooks/life2/machine.json" });
    if (s.kind !== "write") throw new Error();
    expect(JSON.parse(s.content)).toEqual({ machine: "mac" });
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

  test("pulse-modules writes every upstream key off except pulse_modules_on, after the settings steps", () => {
    const ids = steps.map((x) => x.id);
    expect(ids.indexOf("pulse-modules")).toBe(ids.indexOf("settings:statusline-weather-off") + 1);
    const s = steps.find((x) => x.id === "pulse-modules")!;
    if (s.kind !== "write") throw new Error("write expected");
    expect(s.relPath).toBe("LIFEOS/USER/CONFIG/PULSE.user.toml");
    const keys = [...new Set([...parseModuleKeys(MODULES_SRC), ...parseTomlModuleKeys(PULSE_TOML)])];
    expect(keys).toContain("ideal-state");
    expect(keys).toContain("corpus");
    expect(keys.length).toBeGreaterThan(40);
    const lines = s.content.split("\n");
    expect(lines).toContain("[modules]");
    for (const k of keys) expect(lines).toContain(`${k} = ${k === "projects" || k === "telos" ? "true" : "false"}`);
    expect(lines.filter((l) => l.endsWith("= true"))).toHaveLength(2);
    expect(lines.filter((l) => / = (true|false)$/.test(l))).toHaveLength(keys.length);
  });

  test("the pulse file is recorded in RENDERED.json and a hand edit is left alone", () => {
    const m = steps.find((x) => x.id === "rendered-manifest")!;
    if (m.kind !== "write") throw new Error("write expected");
    expect(Object.keys(JSON.parse(m.content).files)).toContain("CONFIG/PULSE.user.toml");
    const pulse = steps.find((x) => x.id === "pulse-modules")!;
    if (pulse.kind !== "write") throw new Error("write expected");
    const user = `${CFG}/LIFEOS/USER/`;
    const unchanged = buildPlanDetailed(p, p.machines.mac, ENV, installed({ [`${user}CONFIG/PULSE.user.toml`]: pulse.content }));
    expect(unchanged.steps.map((x) => x.id)).not.toContain("pulse-modules");
    const edited = buildPlanDetailed(p, p.machines.mac, ENV, installed({ [`${user}CONFIG/PULSE.user.toml`]: "[modules]\ntelos = true\n" }));
    expect(edited.steps.map((x) => x.id)).not.toContain("pulse-modules");
    expect(edited.skipped_edited).toContain("CONFIG/PULSE.user.toml");
  });

  test("upstream's untouched PULSE.user.toml template is replaced; a fresh install decides the pulse file after install-all", () => {
    const shipped = readFileSync(join(import.meta.dir, "..", "..", "LifeOS/install/USER/CONFIG/PULSE.user.toml"), "utf8");
    const user = `${CFG}/LIFEOS/USER/`;
    const tpl = buildPlanDetailed(
      p,
      p.machines.mac,
      ENV,
      installed({ [`${user}CONFIG/PULSE.user.toml`]: shipped, [`${CFG}/skills/LifeOS/install/USER/CONFIG/PULSE.user.toml`]: shipped }),
    );
    expect(tpl.skipped_edited).not.toContain("CONFIG/PULSE.user.toml");
    expect(tpl.steps.find((x) => x.id === "pulse-modules")).toMatchObject({ kind: "write" });
    // R38: once Life2 has recorded the file, an exact copy of the template is a user choice and is kept.
    const recorded = buildPlanDetailed(
      p,
      p.machines.mac,
      ENV,
      installed({
        [`${user}CONFIG/PULSE.user.toml`]: shipped,
        [`${CFG}/skills/LifeOS/install/USER/CONFIG/PULSE.user.toml`]: shipped,
        [`${user}CONFIG/LIFE2/RENDERED.json`]: JSON.stringify({ files: { "CONFIG/PULSE.user.toml": "0".repeat(64) } }),
      }),
    );
    expect(recorded.skipped_edited).toContain("CONFIG/PULSE.user.toml");
    expect(recorded.steps.map((x) => x.id)).not.toContain("pulse-modules");
    const fresh = buildPlan(p, p.machines.mac, ENV, files({}));
    expect(fresh.find((x) => x.id === "pulse-modules")).toMatchObject({ kind: "render", target: "generated", relPath: "CONFIG/PULSE.user.toml" });
    const ids = fresh.map((x) => x.id);
    expect(ids.indexOf("pulse-modules")).toBeGreaterThan(ids.indexOf("settings:statusline-weather-off"));
  });

  test("an unknown pulse module is a ProfileError naming it, before and after the prompt exists", () => {
    const q = profile();
    q.pulse_modules_on = ["telos", "nope"];
    for (const read of [installed(), files({})]) {
      expect(() => buildPlan(q, q.machines.mac, ENV, read)).toThrow(ProfileError);
      expect(() => buildPlan(q, q.machines.mac, ENV, read)).toThrow("pulse_modules_on.nope is not a Pulse module");
    }
  });

  test("an unreadable upstream module list is refused rather than guessed", () => {
    expect(() => buildPlan(p, p.machines.mac, ENV, (x) => (x.endsWith("modules.ts") ? null : installed()(x)))).toThrow("cannot read the Pulse module list");
  });

  test("workflows (a [modules] key missing from MODULE_DEFAULTS) is switched off, and is a valid name", () => {
    expect(parseTomlModuleKeys(PULSE_TOML)).toContain("workflows");
    expect(parseTomlModuleKeys("[x]\na = true\n[modules]\nb = false # c\n\"d-e\" = true\nn = 5\n[y]\nz = true\n")).toEqual(["b", "d-e"]);
    const s = steps.find((x) => x.id === "pulse-modules")!;
    if (s.kind !== "write") throw new Error("write expected");
    expect(s.content.split("\n")).toContain("workflows = false");
    const q = profile();
    q.pulse_modules_on = ["workflows"];
    const w = buildPlan(q, q.machines.mac, ENV, installed()).find((x) => x.id === "pulse-modules")!;
    if (w.kind !== "write") throw new Error("write expected");
    expect(w.content.split("\n")).toContain("workflows = true");
    expect(w.describe).toContain(PULSE_NOTE);
  });

  test("an unreadable upstream PULSE.toml is refused", () => {
    expect(() => buildPlan(p, p.machines.mac, ENV, (x) => (x.endsWith("PULSE.toml") ? null : installed()(x)))).toThrow("cannot read the Pulse module table");
  });

  test("renderPulseModules quotes keys that are not bare", () => {
    expect(renderPulseModules(["a", "b c"], ["a"])).toContain('"b c" = false');
  });

  test("doctor carries the records note and the agentsview pin target", () => {
    const d = steps.at(-1)!;
    if (d.kind !== "run") throw new Error("run expected");
    expect(d.doctor).toEqual({ notes: [PULSE_NOTE] });
    expect(PULSE_NOTE).toBe("VERIFY: Pulse reads ~/.claude/LIFEOS/USER/CONFIG/PULSE.user.toml; tab limits apply only after cutover");
    const q = profile();
    q.machines.mac.records_roots = [];
    q.sessions.agentsview_version = "detect";
    const dq = buildPlan(q, q.machines.mac, ENV, installed()).at(-1)!;
    if (dq.kind !== "run") throw new Error("run expected");
    expect(dq.doctor).toEqual({
      notes: ["records_roots: none configured on mac", PULSE_NOTE],
      pin: { url: "http://127.0.0.1:8080/api/v1/version", relPath: PIN_REL },
    });
    expect(PIN_REL).toBe("LIFEOS/USER/CUSTOMIZATIONS/LIFE2/agentsview.pin.json");
  });

  test("an empty records_roots machine plans", () => {
    const q = profile();
    q.machines.mac.records_roots = [];
    expect(() => buildPlan(q, q.machines.mac, ENV, installed())).not.toThrow();
  });

  test("win32 copies the skill and writes a .cmd launcher", () => {
    const q = profile({ config_root: "C:/Users/w/life2", data_home: "C:/Users/w/life2-data" });
    const w = buildPlan(q, q.machines.mac, { ...ENV, platform: "win32", home: "C:/Users/w" }, files({}));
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

  test("a config root with whitespace throws, because the hook commands are not quoted", () => {
    for (const root of ["~/my life", "/Users/a/Life 2", "~/tab\there"]) {
      const p = profile({ config_root: root });
      expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow("whitespace");
    }
  });

  test("automode in components throws", () => {
    const p = profile({ components: ["automode"] });
    expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow("automode");
  });

  test("a side-by-side profile that keeps a background-service component throws, naming it", () => {
    for (const c of ["pulse", "worksweep", "derivedsync", "statusline"]) {
      const p = profile({ components: ["agents", c] });
      expect(() => buildPlan(p, p.machines.mac, ENV, installed())).toThrow(`install.components.${c} installs a background service`);
    }
  });

  test("statusline is allowed side by side only when install.allow_scheduled names it", () => {
    const ok = profile({ components: ["agents", "statusline"] });
    ok.install.allow_scheduled = ["statusline"];
    const s = buildPlan(ok, ok.machines.mac, ENV, installed()).find((x) => x.id === "install-all")!;
    if (s.kind !== "run") throw new Error("run expected");
    expect(s.argv).toContain("agents,statusline");
    const worker = profile({ components: ["agents", "pulse"] });
    worker.install.allow_scheduled = ["statusline"];
    expect(() => buildPlan(worker, worker.machines.mac, ENV, installed())).toThrow("install.components.pulse installs a background service");
    const typo = profile({ components: ["agents"] });
    typo.install.allow_scheduled = ["pulse"];
    expect(() => buildPlan(typo, typo.machines.mac, ENV, installed())).toThrow("install.allow_scheduled.pulse is not a scheduled component");
  });

  test("SERVICE_COMPONENTS is upstream's documented components minus its non-launchd ones", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "LifeOS/install/skills/LifeOS/Tools/DeployComponents.ts"), "utf8");
    const list = (name: string) =>
      [...src.match(new RegExp(`export const ${name} = \\[([^\\]]*)\\]`))![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const nonLaunchd = list("NON_LAUNCHD_COMPONENTS");
    expect(nonLaunchd).toContain("statusline");
    expect([...SERVICE_COMPONENTS].sort()).toEqual(list("DOCUMENTED_OPTIONAL_COMPONENTS").filter((c) => !nonLaunchd.includes(c)).sort());
  });
});

describe("upstream diffs", () => {
  test("each diff applies to the upstream payload with no fuzz; drop it when upstream ships the fix", () => {
    for (const d of UPSTREAM_DIFFS) {
      const dir = mkdtempSync(join(tmpdir(), "life2-diff-"));
      cpSync(join(import.meta.dir, "..", "..", "LifeOS/install/LIFEOS"), join(dir, "LIFEOS"), { recursive: true });
      const patch = (...extra: string[]) =>
        Bun.spawnSync(["patch", "-p1", "-s", "-f", "-F", "0", "-d", dir, "-i", join(import.meta.dir, "..", "..", d.file), ...extra]).exitCode;
      expect(patch("-R", "--dry-run")).not.toBe(0);
      expect(patch("-N", "--dry-run")).toBe(0);
      expect(patch("-N")).toBe(0);
      expect(patch("-R", "--dry-run")).toBe(0);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("every Pulse diff only touches LIFEOS/PULSE and names no person, home folder or address", () => {
    for (const d of UPSTREAM_DIFFS) {
      const text = readFileSync(join(import.meta.dir, "..", "..", d.file), "utf8");
      const files = [...text.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((m) => m[1]!);
      expect(files.length).toBeGreaterThan(0);
      expect(files.every((f) => f.startsWith("LIFEOS/PULSE/"))).toBe(true);
      expect(text).not.toMatch(/\/Users\/[^/\s]+|\/home\/[a-z]|@[a-z0-9-]+\.[a-z]{2,}/i);
    }
  });

  test("the diffs stack in plan order, and the ladder parser reads a PROJECT.md milestone table", async () => {
    const dir = mkdtempSync(join(tmpdir(), "life2-stack-"));
    // hooks/ too: the projects module's imports reach into it.
    for (const sub of ["LIFEOS", "hooks"]) cpSync(join(import.meta.dir, "..", "..", "LifeOS/install", sub), join(dir, sub), { recursive: true });
    for (const d of UPSTREAM_DIFFS) {
      const r = Bun.spawnSync(["patch", "-p1", "-s", "-f", "-F", "0", "-N", "-d", dir, "-i", join(import.meta.dir, "..", "..", d.file)]);
      expect(r.exitCode).toBe(0);
    }
    const mod = await import(join(dir, "LIFEOS/PULSE/modules/projects.ts"));
    const md = [
      "# X", "", "## Milestones",
      "| ID | Stage | Milestone | Done when | Status | Date |",
      "|---|---|---|---|---|---|",
      "| M-X-01 | Build | **First** | `a` works | done | 2026-10-17 |",
      "| M-X-02 | Build | Second | b works | Doing | |",
      "| M-X-03 | Ship | Third | c works | dropped | 2026-12-02 |",
      "", "## Scope", "| not | a | milestone |",
    ].join("\n");
    expect(mod.parseMilestones(md)).toEqual([
      { id: "M-X-01", stage: "Build", title: "First", doneWhen: "a works", status: "done", date: "2026-10-17" },
      { id: "M-X-02", stage: "Build", title: "Second", doneWhen: "b works", status: "doing", date: "" },
      { id: "M-X-03", stage: "Ship", title: "Third", doneWhen: "c works", status: "dropped", date: "2026-12-02" },
    ]);
    expect(mod.parseMilestones("# X\n\n## Scope\ntext")).toBeNull();
    expect(mod.parseMilestones("## Milestones\n| ID | Title |\n|---|---|\n| a | b |")).toBeNull();
    const board = readFileSync(join(dir, "LIFEOS/PULSE/Observability/src/components/ProjectsBoard.tsx"), "utf8");
    expect(board).toContain("<MilestoneLadder steps={p.milestones} />");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("upstream patches", () => {
  test("each fix's line is still in the upstream payload exactly once; drop the patch when upstream fixes it", () => {
    for (const u of UPSTREAM_PATCHES) {
      const src = readFileSync(join(import.meta.dir, "..", "..", "LifeOS/install", u.relPath), "utf8");
      expect(src.split(u.find).length - 1).toBe(1);
      expect(src).not.toContain(u.replace);
    }
  });

  test("each fix leaves its file parseable, and the bridge still reads its install root", () => {
    const tr = new Bun.Transpiler({ loader: "tsx" });
    const byFile = new Map<string, string>();
    for (const u of UPSTREAM_PATCHES) {
      const src = byFile.get(u.relPath) ?? readFileSync(join(import.meta.dir, "..", "..", "LifeOS/install", u.relPath), "utf8");
      byFile.set(u.relPath, src.replace(u.find, u.replace));
    }
    for (const [rel, text] of byFile) expect(() => tr.transformSync(text), rel).not.toThrow();
    expect(byFile.get("LIFEOS/CODEX/Bridge.ts")).toContain("env.LIFEOS_CODEX_INSTALL_ROOT = INSTALL_ROOT;");
  });

  test("the upstream prompt is the constitution, not the pre-rename system prompt the overlay leaves behind", () => {
    expect(UPSTREAM_PROMPT_REL).toBe("LIFEOS/CONSTITUTION.md");
    expect(existsSync(join(import.meta.dir, "..", "..", "LifeOS/install", UPSTREAM_PROMPT_REL))).toBe(true);
  });
});

describe("scheduled components", () => {
  test("upstream's statusline deploy still schedules the Workflows dispatcher, so SCHEDULED_COMPONENTS must list it", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "LifeOS/install/skills/LifeOS/Tools/DeployComponents.ts"), "utf8");
    expect(src).toContain('STATUSLINE_REFRESH_LABEL = "com.lifeos.workflows-dispatcher"');
    expect(src).toContain("const refresh = installStatuslineRefresh(ctx);");
    expect([...SCHEDULED_COMPONENTS]).toEqual(["statusline"]);
  });
});

describe("generated files", () => {
  const p = profile();
  const m: Machine = p.machines.mac;
  const rendered = [
    ...renderGenerated(p, m, { home: HOME, upstreamPrompt: UPSTREAM }),
    { relPath: "CONFIG/PULSE.user.toml", content: renderPulseModules([...new Set([...parseModuleKeys(MODULES_SRC), ...parseTomlModuleKeys(PULSE_TOML)])], p.pulse_modules_on) },
  ];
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
    expect(upToDate.filter((s) => s.id.startsWith("generated:") || s.id === "rendered-manifest" || s.id === "pulse-modules")).toEqual([]);
    expect(planWrite("old", "new", sha256("old"))).toBe("update");
  });

  test("manifest entries another tool recorded (the session registry) are kept", () => {
    const hashes: Record<string, string> = {};
    const disk: Record<string, string> = {};
    for (const f of rendered) {
      hashes[f.relPath] = sha256(f.content);
      disk[`${USER}/${f.relPath}`] = f.content;
    }
    const manifest = { files: { ...hashes, "PROJECTS.md": "1".repeat(64) } };
    const upToDate = buildPlan(p, m, ENV, installed({ ...disk, [`${USER}/CONFIG/LIFE2/RENDERED.json`]: JSON.stringify(manifest) }));
    expect(upToDate.find((s) => s.id === "rendered-manifest")).toBeUndefined();
    const { [`${USER}/CUSTOMIZATIONS/LIFE2/ADDENDUM.md`]: _gone, ...without } = disk;
    const stale = { files: { ...manifest.files, "CUSTOMIZATIONS/LIFE2/ADDENDUM.md": "0".repeat(64) } };
    const changed = buildPlan(p, m, ENV, installed({ ...without, [`${USER}/CONFIG/LIFE2/RENDERED.json`]: JSON.stringify(stale) }));
    const step = changed.find((s) => s.id === "rendered-manifest")!;
    if (step.kind !== "write") throw new Error("write expected");
    expect(JSON.parse(step.content).files["PROJECTS.md"]).toBe("1".repeat(64));
  });

  test("an absent upstream prompt defers the generated steps in the same order", () => {
    const steps = buildPlan(p, m, ENV, files({}));
    const ids = steps.map((s) => s.id);
    expect(ids.slice(ids.indexOf("generated:CUSTOMIZATIONS/LIFE2/zones.json"), ids.indexOf("hook-files"))).toEqual([
      "generated:CUSTOMIZATIONS/LIFE2/zones.json",
      "generated:CUSTOMIZATIONS/LIFE2/ADDENDUM.md",
      "generated:CUSTOMIZATIONS/LIFE2/SYSTEM_PROMPT.merged.md",
      "generated:PRINCIPAL/PRINCIPAL_IDENTITY.md",
      "generated:CONFIG/PREFERENCES.md",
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
      matcher: "Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Bash|mcp__.*",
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

  test("the registered matcher covers MCP tools, so ZoneGuard sees them", () => {
    const re = new RegExp("^(" + ZONEGUARD_MATCHER + ")$");
    for (const t of ["Read", "Grep", "Bash", "mcp__fs__read_file", "mcp__x__y"]) expect(re.test(t)).toBe(true);
    expect(re.test("Glob")).toBe(false);
  });

  test("a drifted matcher on an existing entry is corrected, and the entry is otherwise untouched", () => {
    const command = `${CFG}/hooks/life2/ZoneGuard.hook.ts`;
    const old = { matcher: "Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Bash", hooks: [{ type: "command", command, timeout: 5 }] };
    const r = mergeZoneGuard({ hooks: { PreToolUse: [upstream, old] } }, CFG);
    expect(r.changed).toBe(true);
    const pre = (r.settings.hooks as any).PreToolUse;
    expect(pre).toHaveLength(2);
    expect(pre[0]).toEqual(upstream);
    expect(pre[1].matcher).toBe(ZONEGUARD_MATCHER);
    expect(pre[1].hooks).toEqual(old.hooks);
    expect(mergeZoneGuard(r.settings, CFG).changed).toBe(false);
  });

  test("works on empty settings", () => {
    const r = mergeZoneGuard({}, CFG);
    expect(r.changed).toBe(true);
    expect((r.settings.hooks as any).PreToolUse).toHaveLength(1);
  });

  test("mergeDataHome points env.LIFEOS_CONFIG_DIR at the data home and LIFEOS_DIR at the install, idempotently", () => {
    const a = mergeDataHome({ env: { LIFEOS_CONFIG_DIR: "$HOME/.config/LIFEOS", LIFEOS_DIR: "$HOME/.claude/LIFEOS", OTHER: "1" } }, "/h/.config/life2", "/h/.claude-life2");
    expect(a.changed).toBe(true);
    expect(a.settings.env).toEqual({ LIFEOS_CONFIG_DIR: "/h/.config/life2", LIFEOS_DIR: "/h/.claude-life2/LIFEOS", OTHER: "1" });
    expect(mergeDataHome(a.settings, "/h/.config/life2", "/h/.claude-life2").changed).toBe(false);
    // ADR-044: a right data home with the upstream install path still changes.
    const b = mergeDataHome({ env: { LIFEOS_CONFIG_DIR: "/h/.config/life2", LIFEOS_DIR: "$HOME/.claude/LIFEOS" } }, "/h/.config/life2", "/h/.claude-life2");
    expect(b.changed).toBe(true);
    expect((b.settings.env as Record<string, string>).LIFEOS_DIR).toBe("/h/.claude-life2/LIFEOS");
    expect(() => mergeDataHome({ env: [] }, "/x", "/y")).toThrow("settings.env must be an object");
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

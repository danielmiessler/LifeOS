import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyProfile, childEnv, type Runner } from "../tools/ApplyProfile.ts";
import { pinFileFor, resolvePin } from "../sessions/source.ts";
import { UPSTREAM_PATCHES, type Env } from "../lib/plan.ts";
import type { Profile } from "../lib/profile.ts";

const REPO = resolve(import.meta.dir, "..", "..");
let home: string;
let cfg: string;
let calls: string[][];
let envs: Record<string, string>[];

const profile = (): Profile =>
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
      decline_services: ["svc.a", "com.lifeos.pulse-menubar"],
      automode: false,
      statusline_weather: false,
      hooks: true,
      import_previous: null,
    },
    user_remote: null,
    user_branch: "main",
    pulse_modules_on: ["projects", "telos"],
    sessions: { agentsview_bin: "a", agentsview_url: "http://127.0.0.1:8080", agentsview_version: "0.30.0", parallel_days: 1, repeat_days: 1, drift_days: 1, brief_recent_days: 1 },
    skills: { disable: { Alpha: "r", Beta: "r" } },
    zones: { secret_basenames: [".env"], secret_suffixes: [".pem"], allow_basenames: [] },
    machines: { mac: { os: "darwin", records_roots: ["~/Records"] } },
  }) as Profile;

const env = (stamp: string): Env => ({ home, repoRoot: REPO, platform: "darwin", stamp });

function put(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** Stands in for the upstream installer: creates just enough of an install for the later steps. */
/** Upstream's core services as `Services.ts status --json` lists them in a public install (no contacts adapter). */
const CORE_ROWS = [
  { label: "com.lifeos.pulse", optIn: false },
  { label: "com.lifeos.pulse-menubar", optIn: false },
  { label: "com.lifeos.deriver", optIn: false },
  { label: "com.lifeos.conduit", optIn: false },
  { label: "com.lifeos.atlas", optIn: true },
];
/** InstallAll's --json report when every core service was declined. */
const INSTALL_ALL_OK = JSON.stringify({
  ok: true,
  steps: [{ name: "CoreServices", status: "skipped", reason: "every core service was declined" }],
  services: { targets: [] },
});
const CONFIG_MD_REL = "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/LifeOS/Config.md";
const REFUSE_REL = "LIFEOS/STATVS/lib/refuse.ts";
const CONFIG_MD = "---\nprovenance: template\n---\n\n| Key | Value | Meaning |\n|-----|-------|---------|\n| `pulse_templates_dir` | `~/.claude/skills/LifeOS/install/USER` | where templates live |\n";

function fakeRunner(
  opts: {
    restoreSkills?: boolean;
    failInstallAll?: boolean;
    agentsview?: "up" | "down";
    services?: "ok" | "fail";
    configMd?: boolean;
    serviceTargets?: boolean;
  } = {},
): Runner {
  return (argv, stepEnv) => {
    calls.push(argv);
    envs.push(stepEnv);
    const text = argv.join(" ");
    if (text.includes("Services.ts status --json")) {
      if (opts.services === "fail") return { exit: 1, stdout: "", stderr: "no registry" };
      return { exit: 0, stdout: JSON.stringify(CORE_ROWS), stderr: "" };
    }
    if (argv[0] === "curl") {
      if (opts.agentsview === "down") return { exit: 7, stdout: "", stderr: "refused" };
      return { exit: 0, stdout: JSON.stringify({ version: "0.31.2", commit: "abc" }), stderr: "" };
    }
    if (text.includes("install.sh")) {
      if (!existsSync(`${cfg}/LIFEOS`) || opts.restoreSkills) {
        for (const s of ["Alpha", "Beta", "Gamma"]) put(`${cfg}/skills/${s}/SKILL.md`, "x");
      }
      if (!existsSync(`${cfg}/settings.json`))
        put(`${cfg}/settings.json`, JSON.stringify({ theme: "dark", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/u/up.ts" }] }] } }, null, 2) + "\n");
    } else if (text.includes("InstallAll.ts")) {
      if (opts.failInstallAll) return { exit: 3, stdout: "", stderr: "boom" };
      if (opts.serviceTargets)
        return { exit: 0, stdout: JSON.stringify({ ok: true, steps: [{ name: "CoreServices", status: "ok" }], services: { targets: ["com.lifeos.people"] } }), stderr: "" };
      mkdirSync(`${cfg}/LIFEOS/USER`, { recursive: true });
      if (!existsSync(`${cfg}/LIFEOS/LIFEOS_SYSTEM_PROMPT.md`)) put(`${cfg}/LIFEOS/LIFEOS_SYSTEM_PROMPT.md`, "# Upstream\n");
      if (!existsSync(`${cfg}/${REFUSE_REL}`)) put(`${cfg}/${REFUSE_REL}`, `// upstream\n${UPSTREAM_PATCHES[0].find}\n`);
      // Like ScaffoldUser: copies the template only when it is missing.
      if (opts.configMd && !existsSync(`${cfg}/${CONFIG_MD_REL}`)) put(`${cfg}/${CONFIG_MD_REL}`, CONFIG_MD);
      return { exit: 0, stdout: INSTALL_ALL_OK, stderr: "" };
    }
    return { exit: 0, stdout: "ok", stderr: "" };
  };
}

function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      out.push(p.slice(dir.length) + (e.isDirectory() ? "/" : ` ${statSync(p).size}`));
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

const run = (stamp: string, apply: boolean, runner = fakeRunner(), tweak: (p: Profile) => void = () => {}) => {
  const p = profile();
  tweak(p);
  return applyProfile({ profile: p, machine: p.machines.mac, env: env(stamp), apply, runner, now: () => new Date("2026-01-02T03:04:05.000Z") });
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "apply-"));
  cfg = `${home}/.config/life2`;
  writeFileSync(join(home, "marker.txt"), "keep");
  calls = [];
  envs = [];
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("dry run", () => {
  test("changes nothing under the fake home and reports dry_run true", () => {
    const before = listing(home);
    const r = run("20260101-120000", false);
    expect(listing(home)).toEqual(before);
    expect(calls).toEqual([]);
    expect(JSON.stringify(r, null, 2)).toContain('"dry_run": true');
    expect(r.steps[0]).toEqual({ id: "preflight", status: "planned" });
    expect(r.alias_hint).toContain(`${cfg}/bin`);
  });
});

describe("apply", () => {
  test("creates backup, one ZoneGuard entry, retired skills, executable launcher, and no protected roots", () => {
    const r = run("20260101-120000", true);
    expect(r.steps.filter((s) => s.status === "failed")).toEqual([]);
    expect(r.ok).toBe(true);

    expect(existsSync(`${cfg}/settings.json.life2-backup-20260101-120000`)).toBe(true);
    const backup = JSON.parse(readFileSync(`${cfg}/settings.json.life2-backup-20260101-120000`, "utf8"));
    expect(backup.hooks.PreToolUse).toHaveLength(1);
    const settings = JSON.parse(readFileSync(`${cfg}/settings.json`, "utf8"));
    const pre = settings.hooks.PreToolUse;
    expect(pre).toHaveLength(2);
    expect(pre[0].hooks[0].command).toBe("/u/up.ts");
    expect(pre.filter((e: any) => e.hooks[0].command === `${cfg}/hooks/life2/ZoneGuard.hook.ts`)).toHaveLength(1);
    expect(settings.preferences.statusline.weather).toBe(false);
    expect(settings.env.LIFEOS_CONFIG_DIR).toBe(`${home}/life2-data`);
    // Mirrored into the USER overlay, which upstream re-merges into settings.json at session start.
    const overlay = JSON.parse(readFileSync(`${cfg}/LIFEOS/USER/CONFIG/settings.user.json`, "utf8"));
    expect(overlay).toEqual({ env: { LIFEOS_CONFIG_DIR: `${home}/life2-data` }, preferences: { statusline: { weather: false } } });
    const end = settings.hooks.SessionEnd;
    expect(end.filter((e: any) => e.hooks[0].command === `${cfg}/hooks/life2/SessionReceipt.hook.ts`)).toHaveLength(1);
    expect(readFileSync(`${cfg}/${REFUSE_REL}`, "utf8")).toBe(`// upstream\n${UPSTREAM_PATCHES[0].replace}\n`);
    expect(r.steps.find((s) => s.id === "patch:statvs-leading-dash-slug")?.status).toBe("ok");
    expect(end.at(-1).hooks[0]).toEqual({ type: "command", command: `${cfg}/hooks/life2/SessionReceipt.hook.ts`, timeout: 30, async: true });

    const retired = `${cfg}/.retired-life2-20260101-120000/skills`;
    expect(existsSync(`${retired}/Alpha/SKILL.md`)).toBe(true);
    expect(existsSync(`${retired}/Beta/SKILL.md`)).toBe(true);
    expect(existsSync(`${cfg}/skills/Alpha`)).toBe(false);
    expect(existsSync(`${cfg}/skills/Gamma/SKILL.md`)).toBe(true);

    const launcher = `${cfg}/bin/life2`;
    expect(statSync(launcher).mode & 0o111).toBeGreaterThan(0);
    expect(readFileSync(launcher, "utf8").startsWith("#!/bin/sh\n")).toBe(true);

    for (const f of [
      "hooks/life2/ZoneGuard.hook.ts",
      "hooks/life2/SessionReceipt.hook.ts",
      "hooks/life2/lib/zones.ts",
      "hooks/life2/lib/profile.ts",
      "hooks/life2/sessions/receipts.ts",
      "hooks/life2/sessions/ledger.ts",
      "hooks/life2/sessions/registry.ts",
      "hooks/life2/sessions/brief.ts",
      "hooks/life2/tools/ProjectRules.ts",
      "hooks/life2/machine.json",
      "hooks/life2/tools/SessionLedger.ts",
    ])
      expect(existsSync(`${cfg}/${f}`)).toBe(true);
    expect(statSync(`${cfg}/hooks/life2/ZoneGuard.hook.ts`).mode & 0o111).toBeGreaterThan(0);

    for (const f of ["zones.json", "ADDENDUM.md", "SYSTEM_PROMPT.merged.md"])
      expect(existsSync(`${cfg}/LIFEOS/USER/CUSTOMIZATIONS/LIFE2/${f}`)).toBe(true);
    const manifest = JSON.parse(readFileSync(`${cfg}/LIFEOS/USER/CONFIG/LIFE2/RENDERED.json`, "utf8"));
    expect(Object.keys(manifest.files)).toHaveLength(6);

    expect(existsSync(`${home}/.claude`)).toBe(false);
    expect(existsSync(`${home}/.config/LIFEOS`)).toBe(false);
    expect(r.steps.find((s) => s.id === "doctor")?.status).toBe("ok");
  });

  test("the copied hook runs from the config root and denies a Zone 3 read", () => {
    run("20260101-120000", true);
    const p = Bun.spawnSync(["bun", `${cfg}/hooks/life2/ZoneGuard.hook.ts`], {
      stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "Read", tool_input: { file_path: `${home}/Records/a.txt` }, cwd: home })),
      env: { ...process.env, CLAUDE_CONFIG_DIR: cfg },
      stdout: "pipe",
    });
    expect(p.stdout.toString()).toContain('"permissionDecision":"deny"');
  });

  test("a second apply adds nothing", () => {
    run("20260101-120000", true);
    const before = listing(home);
    const bytes = readFileSync(`${cfg}/settings.json`, "utf8");
    const r = run("20260101-130000", true);
    expect(r.ok).toBe(true);
    expect(listing(home)).toEqual(before);
    expect(readFileSync(`${cfg}/settings.json`, "utf8")).toBe(bytes);
    expect(r.steps.find((s) => s.id === "settings:zoneguard")?.status).toBe("unchanged");
    expect(r.steps.find((s) => s.id === "settings:session-end")?.status).toBe("unchanged");
    expect(r.steps.find((s) => s.id === "patch:statvs-leading-dash-slug")?.status).toBe("unchanged");
    const end = JSON.parse(readFileSync(`${cfg}/settings.json`, "utf8")).hooks.SessionEnd;
    expect(end.filter((e: any) => e.hooks.some((h: any) => h.command.endsWith("SessionReceipt.hook.ts")))).toHaveLength(1);
    expect(r.steps.find((s) => s.id === "retire:Alpha")?.status).toBe("skipped");
  });

  test("a re-run that restores a retired skill retires it again without touching the earlier retirement", () => {
    run("20260101-120000", true);
    const r = run("20260101-130000", true, fakeRunner({ restoreSkills: true }));
    expect(r.ok).toBe(true);
    expect(existsSync(`${cfg}/skills/Alpha`)).toBe(false);
    expect(existsSync(`${cfg}/.retired-life2-20260101-130000/skills/Alpha/SKILL.md`)).toBe(true);
    expect(existsSync(`${cfg}/.retired-life2-20260101-120000/skills/Alpha/SKILL.md`)).toBe(true);
  });

  test("a private skill in the USER tree is installed into skills/, and a missing one fails its step", () => {
    put(`${cfg}/LIFEOS/USER/SKILLS/_ONE/SKILL.md`, "---\nname: _ONE\n---\nbody v1\n");
    put(`${cfg}/LIFEOS/USER/SKILLS/_ONE/References/Notes.md`, "notes");
    const r = run("20260101-120000", true, fakeRunner(), (p) => (p.skills.private = ["_ONE"]));
    expect(r.steps.find((s) => s.id === "private-skill:_ONE")?.status).toBe("ok");
    expect(readFileSync(`${cfg}/skills/_ONE/SKILL.md`, "utf8")).toContain("body v1");
    expect(readFileSync(`${cfg}/skills/_ONE/References/Notes.md`, "utf8")).toBe("notes");
    // The USER tree is the source: an edit there reaches the installed copy on the next apply.
    put(`${cfg}/LIFEOS/USER/SKILLS/_ONE/SKILL.md`, "---\nname: _ONE\n---\nbody v2\n");
    run("20260101-130000", true, fakeRunner(), (p) => (p.skills.private = ["_ONE"]));
    expect(readFileSync(`${cfg}/skills/_ONE/SKILL.md`, "utf8")).toContain("body v2");

    const missing = run("20260101-140000", true, fakeRunner(), (p) => (p.skills.private = ["_NONE"]));
    expect(missing.steps.find((s) => s.id === "private-skill:_NONE")).toMatchObject({ status: "failed" });
    expect(existsSync(`${cfg}/skills/_NONE`)).toBe(false);
  });

  test("a hand-edited ADDENDUM.md is reported skip-edited and its bytes are kept", () => {
    run("20260101-120000", true);
    const addendum = `${cfg}/LIFEOS/USER/CUSTOMIZATIONS/LIFE2/ADDENDUM.md`;
    writeFileSync(addendum, "my own rules\n");
    const r = run("20260101-130000", true);
    expect(r.ok).toBe(true);
    expect(r.skipped_edited).toEqual(["CUSTOMIZATIONS/LIFE2/ADDENDUM.md"]);
    expect(readFileSync(addendum, "utf8")).toBe("my own rules\n");
    expect(r.steps.map((s) => s.id)).not.toContain("generated:CUSTOMIZATIONS/LIFE2/ADDENDUM.md");
  });

  test("stops at the first failing run step and reports which steps ran", () => {
    const r = run("20260101-120000", true, fakeRunner({ failInstallAll: true }));
    expect(r.ok).toBe(false);
    const byId = Object.fromEntries(r.steps.map((s) => [s.id, s.status]));
    expect(byId["place-skill"]).toBe("ok");
    expect(byId["install-all"]).toBe("failed");
    expect(byId["hook-files"]).toBe("not-run");
    expect(byId["launcher"]).toBe("not-run");
    expect(r.steps.find((s) => s.id === "install-all")?.detail).toContain("boom");
    expect(existsSync(`${cfg}/bin`)).toBe(false);
  });

  test("an install-all that leaves no upstream prompt fails the generated step instead of writing a bare prompt", () => {
    const noPrompt: Runner = (argv) => {
      calls.push(argv);
      if (argv.join(" ").includes("Services.ts status --json")) return { exit: 0, stdout: JSON.stringify(CORE_ROWS), stderr: "" };
      if (argv.join(" ").includes("InstallAll.ts")) return { exit: 0, stdout: INSTALL_ALL_OK, stderr: "" };
      return { exit: 0, stdout: "", stderr: "" };
    };
    const r = run("20260101-120000", true, noPrompt);
    expect(r.steps.find((s) => s.id === "generated:CUSTOMIZATIONS/LIFE2/zones.json")?.status).toBe("failed");
    expect(existsSync(`${cfg}/LIFEOS/USER/CUSTOMIZATIONS/LIFE2/SYSTEM_PROMPT.merged.md`)).toBe(false);
  });

  test("every run step gets the side-by-side roots, and only place-skill gets the installer opt-outs", () => {
    run("20260101-120000", true);
    // patch(1) calls belong to the diff steps, which run with no extra environment.
    const steps = calls.map((c, i) => ({ c, e: envs[i]! })).filter(({ c }) => c[0] !== "patch");
    expect(steps.map(({ c }) => c[1]!.split("/").pop())).toEqual(["install.sh", "Services.ts", "InstallAll.ts", "ActivateImports.ts", "Doctor.ts"]);
    for (const { e } of steps) {
      expect(e.CLAUDE_CONFIG_DIR).toBe(cfg);
      expect(e.LIFEOS_CONFIG_DIR).toBe(`${home}/life2-data`);
      expect(e.LIFEOS_DIR).toBe(`${cfg}/LIFEOS`);
    }
    expect(steps[0]!.e).toMatchObject({ LIFEOS_SKIP_ALIAS: "1", LIFEOS_NO_LAUNCH: "1", LIFEOS_SRC: REPO });
    expect(steps[1]!.e.LIFEOS_SKIP_ALIAS).toBeUndefined();
  });

  test("USER symlinked into data_home is allowed", () => {
    mkdirSync(`${cfg}/LIFEOS`, { recursive: true });
    mkdirSync(`${home}/life2-data/user`, { recursive: true });
    symlinkSync(`${home}/life2-data/user`, `${cfg}/LIFEOS/USER`);
    const r = run("20260101-120000", true);
    expect(r.ok).toBe(true);
    expect(existsSync(`${home}/life2-data/user/CUSTOMIZATIONS/LIFE2/zones.json`)).toBe(true);
  });

  test("USER symlinked into a protected root is refused and nothing is written there", () => {
    mkdirSync(`${cfg}/LIFEOS`, { recursive: true });
    mkdirSync(`${home}/.config/LIFEOS`, { recursive: true });
    symlinkSync(`${home}/.config/LIFEOS`, `${cfg}/LIFEOS/USER`);
    const r = run("20260101-120000", true);
    expect(r.ok).toBe(false);
    const gen = r.steps.find((s) => s.id === "generated:CUSTOMIZATIONS/LIFE2/zones.json")!;
    expect(gen.status).toBe("failed");
    expect(gen.detail).toContain("protected root");
    expect(readdirSync(`${home}/.config/LIFEOS`)).toEqual([]);
    expect(r.steps.find((s) => s.id === "launcher")?.status).toBe("not-run");
  });

  test("a failing Doctor is advisory-failed and the run still succeeds", () => {
    const base = fakeRunner();
    const exit1: Runner = (argv, e) => (argv.join(" ").includes("Doctor.ts") ? { exit: 1, stdout: "warn", stderr: "" } : base(argv, e));
    const r = run("20260101-120000", true, exit1);
    expect(r.ok).toBe(true);
    expect(r.steps.at(-1)).toMatchObject({ id: "doctor", status: "advisory-failed" });
    const thrower: Runner = (argv, e) => {
      if (argv.join(" ").includes("Doctor.ts")) throw new Error("spawn failed");
      return base(argv, e);
    };
    const r2 = run("20260101-130000", true, thrower);
    expect(r2.ok).toBe(true);
    expect(r2.steps.at(-1)).toMatchObject({ id: "doctor", status: "advisory-failed", detail: expect.stringContaining("spawn failed") });
  });
});

describe("core services and the skill template tree", () => {
  test("only offered labels reach InstallAll; the rest are not-offered; every other core service is deferred to cutover", () => {
    const r = run("20260101-120000", true);
    expect(r.ok).toBe(true);
    const ia = calls.find((c) => c[1].endsWith("InstallAll.ts"))!;
    const i = ia.indexOf("--decline-services");
    expect(i).toBeGreaterThan(0);
    expect(ia[i + 1].split(",")).toEqual(["com.lifeos.pulse-menubar", "com.lifeos.pulse", "com.lifeos.deriver", "com.lifeos.conduit"]);
    expect(calls.findIndex((c) => c[1].endsWith("Services.ts"))).toBeLessThan(calls.indexOf(ia));
    expect(r.services).toEqual({
      core: ["com.lifeos.pulse", "com.lifeos.pulse-menubar", "com.lifeos.deriver", "com.lifeos.conduit"],
      declined: ["com.lifeos.pulse-menubar"],
      not_offered: ["svc.a"],
      deferred_to_cutover: ["com.lifeos.pulse", "com.lifeos.deriver", "com.lifeos.conduit"],
    });
    const detail = r.steps.find((s) => s.id === "install-all")?.detail ?? "";
    expect(detail).toContain("not-offered: svc.a");
    expect(detail).toContain("deferred-to-cutover: com.lifeos.pulse, com.lifeos.deriver, com.lifeos.conduit");
  });

  test("side by side, an InstallAll report that set up a service fails install-all", () => {
    const r = run("20260101-120000", true, fakeRunner({ serviceTargets: true }));
    expect(r.ok).toBe(false);
    const ia = r.steps.find((s) => s.id === "install-all")!;
    expect(ia.status).toBe("failed");
    expect(ia.detail).toContain("set up core services side by side: com.lifeos.people");
    expect(r.steps.find((s) => s.id === "hook-files")?.status).toBe("not-run");
  });

  test("side by side, an InstallAll report that cannot be read fails install-all", () => {
    const base = fakeRunner();
    const r = run("20260101-120000", true, (argv, e) => (argv.join(" ").includes("InstallAll.ts") ? (base(argv, e), { exit: 0, stdout: "not json", stderr: "" }) : base(argv, e)));
    expect(r.steps.find((s) => s.id === "install-all")).toMatchObject({ status: "failed", detail: expect.stringContaining("cannot confirm") });
  });

  test("the runner's child env drops inherited LifeOS paths, then applies the step's own", () => {
    const env = childEnv(
      { PATH: "/bin", HOME: "/real", LIFEOS_DIR: "/real/.claude/LIFEOS", LIFEOS_CONFIG_DIR: "/real/.config/LIFEOS", PROJECTS_DIR: "/real/p", LIFEOS_X: "1", OTHER: "kept" },
      { CLAUDE_CONFIG_DIR: "/t/cfg", LIFEOS_DIR: "/t/cfg/LIFEOS" },
      "/t",
    );
    expect(env).toEqual({ PATH: "/bin", OTHER: "kept", HOME: "/t", CLAUDE_CONFIG_DIR: "/t/cfg", LIFEOS_DIR: "/t/cfg/LIFEOS" });
  });

  test("a short name in the profile matches its core label", () => {
    const r = run("20260101-120000", true, fakeRunner(), (p) => (p.install.decline_services = ["deriver"]));
    expect(r.services?.declined).toEqual(["com.lifeos.deriver"]);
    expect(r.services?.not_offered).toEqual([]);
  });

  test("an unreadable core service list fails install-all before InstallAll runs", () => {
    const r = run("20260101-120000", true, fakeRunner({ services: "fail" }));
    expect(r.ok).toBe(false);
    const ia = r.steps.find((s) => s.id === "install-all")!;
    expect(ia.status).toBe("failed");
    expect(ia.detail).toContain("cannot read upstream's core services");
    expect(calls.some((c) => c[1].endsWith("InstallAll.ts"))).toBe(false);
    expect(r.steps.find((s) => s.id === "hook-files")?.status).toBe("not-run");
  });

  test("the dry run says the services are decided on apply and runs nothing", () => {
    const r = run("20260101-120000", false);
    expect(calls).toEqual([]);
    expect(r.services).toBeNull();
    expect(r.notes.some((n) => n.includes("deferred to cutover"))).toBe(true);
  });

  test("the scaffolded skill Config.md points at this install's templates, a rerun keeps it, a hand-owned copy is kept", () => {
    const r = run("20260101-120000", true, fakeRunner({ configMd: true }));
    expect(r.steps.find((s) => s.id === "generated:CUSTOMIZATIONS/SKILLS/LifeOS/Config.md")?.status).toBe("ok");
    const text = readFileSync(`${cfg}/${CONFIG_MD_REL}`, "utf8");
    expect(text).toContain(`| \`pulse_templates_dir\` | \`${cfg}/skills/LifeOS/install/USER\` |`);
    expect(text).not.toContain("~/.claude");
    const r2 = run("20260101-130000", true, fakeRunner({ configMd: true }));
    expect(r2.steps.map((s) => s.id)).not.toContain("generated:CUSTOMIZATIONS/SKILLS/LifeOS/Config.md");
    expect(readFileSync(`${cfg}/${CONFIG_MD_REL}`, "utf8")).toBe(text);
    const owned = text.replace("provenance: template", "provenance: user").replace(`${cfg}/skills`, "/elsewhere");
    writeFileSync(`${cfg}/${CONFIG_MD_REL}`, owned);
    const r3 = run("20260101-140000", true, fakeRunner({ configMd: true }));
    expect(r3.skipped_edited).toContain("CUSTOMIZATIONS/SKILLS/LifeOS/Config.md");
    expect(readFileSync(`${cfg}/${CONFIG_MD_REL}`, "utf8")).toBe(owned);
  });
});

describe("pulse modules, agentsview pin and empty records roots", () => {
  const detect = (p: Profile) => void (p.sessions.agentsview_version = "detect");
  const PIN = () => `${cfg}/LIFEOS/USER/CUSTOMIZATIONS/LIFE2/agentsview.pin.json`;

  test("the dry run lists the Pulse note, the pin to come and the empty records roots; apply repeats the note in doctor output", () => {
    const p = profile();
    p.machines.mac.records_roots = [];
    detect(p);
    const dry = applyProfile({ profile: p, machine: p.machines.mac, env: env("20260101-120000"), apply: false });
    expect(dry.notes).toEqual([
      "records_roots: none configured on mac",
      "VERIFY: Pulse reads ~/.claude/LIFEOS/USER/CONFIG/PULSE.user.toml; tab limits apply only after cutover",
      "agentsview pin: the version will be read from http://127.0.0.1:8080/api/v1/version on apply",
      "core services: decline labels are matched against upstream's service list on apply; side by side, every core service is deferred to cutover",
    ]);
    expect(JSON.stringify(dry)).toContain('"notes"');
    const r = run("20260101-120000", true);
    expect(r.steps.at(-1)?.detail).toContain("VERIFY: Pulse reads ~/.claude/LIFEOS/USER/CONFIG/PULSE.user.toml");
    expect(existsSync(`${home}/.claude`)).toBe(false);
    expect(readFileSync(`${cfg}/LIFEOS/USER/CONFIG/PULSE.user.toml`, "utf8")).toContain("workflows = false");
  });

  test("writes PULSE.user.toml with every other module off, and a second apply changes nothing", () => {
    const r = run("20260101-120000", true);
    expect(r.steps.find((s) => s.id === "pulse-modules")?.status).toBe("ok");
    const toml = readFileSync(`${cfg}/LIFEOS/USER/CONFIG/PULSE.user.toml`, "utf8");
    expect(toml).toContain("[modules]");
    expect(toml).toContain("projects = true");
    expect(toml).toContain("telos = true");
    expect(toml).toContain("gear = false");
    expect(toml.split("\n").filter((l) => l.endsWith("= true"))).toHaveLength(2);
    const before = listing(home);
    const r2 = run("20260101-130000", true);
    expect(r2.steps.map((s) => s.id)).not.toContain("pulse-modules");
    expect(listing(home).filter((l) => !l.includes(".life2-backup-"))).toEqual(before.filter((l) => !l.includes(".life2-backup-")));
  });

  test("a fresh install replaces the PULSE.user.toml template install-all scaffolds, and a rerun changes no generated file", () => {
    const shipped = readFileSync(`${REPO}/LifeOS/install/USER/CONFIG/PULSE.user.toml`, "utf8");
    const base = fakeRunner();
    const scaffold: Runner = (argv, e) => {
      const out = base(argv, e);
      if (argv.join(" ").includes("InstallAll.ts") && !existsSync(`${cfg}/LIFEOS/USER/CONFIG/PULSE.user.toml`))
        put(`${cfg}/LIFEOS/USER/CONFIG/PULSE.user.toml`, shipped);
      return out;
    };
    const r = run("20260101-120000", true, scaffold);
    expect(r.skipped_edited).toEqual([]);
    expect(r.steps.find((s) => s.id === "pulse-modules")?.status).toBe("ok");
    expect(readFileSync(`${cfg}/LIFEOS/USER/CONFIG/PULSE.user.toml`, "utf8")).toContain("projects = true");
    const r2 = run("20260101-130000", true, scaffold);
    expect(r2.skipped_edited).toEqual([]);
    expect(r2.steps.filter((s) => s.id.startsWith("generated:") || s.id === "rendered-manifest" || s.id === "pulse-modules")).toEqual([]);
  });

  test("a hand-edited PULSE.user.toml is reported skip-edited and kept", () => {
    run("20260101-120000", true);
    writeFileSync(`${cfg}/LIFEOS/USER/CONFIG/PULSE.user.toml`, "[modules]\ngear = true\n");
    const r = run("20260101-130000", true);
    expect(r.skipped_edited).toContain("CONFIG/PULSE.user.toml");
    expect(readFileSync(`${cfg}/LIFEOS/USER/CONFIG/PULSE.user.toml`, "utf8")).toBe("[modules]\ngear = true\n");
  });

  test("an unknown module fails the plan before anything runs", () => {
    expect(() => run("20260101-120000", true, fakeRunner(), (p) => (p.pulse_modules_on = ["nope"]))).toThrow("pulse_modules_on.nope");
    expect(calls).toEqual([]);
  });

  test("the pin ApplyProfile writes is the one the session reader resolves, from the same tree", () => {
    run("20260101-120000", true, fakeRunner(), detect);
    expect(resolvePin("detect", pinFileFor(`${cfg}/LIFEOS/USER`))).toBe("0.31.2");
  });

  test("detect reads the version from agentsview and writes the pin; a rerun keeps detected_at", () => {
    const r = run("20260101-120000", true, fakeRunner(), detect);
    expect(calls.some((c) => c.join(" ") === "curl -fsS -m 5 http://127.0.0.1:8080/api/v1/version")).toBe(true);
    expect(JSON.parse(readFileSync(PIN(), "utf8"))).toEqual({ version: "0.31.2", detected_at: "2026-01-02T03:04:05.000Z", url: "http://127.0.0.1:8080" });
    expect(r.steps.at(-1)?.detail).toContain("agentsview pin: 0.31.2 (written)");
    const dp = profile();
    detect(dp);
    const r2 = applyProfile({ profile: dp, machine: dp.machines.mac, env: env("20260101-130000"), apply: true, runner: fakeRunner(), now: () => new Date("2027-01-01T00:00:00Z") });
    expect(JSON.parse(readFileSync(PIN(), "utf8")).detected_at).toBe("2026-01-02T03:04:05.000Z");
    expect(r2.steps.at(-1)?.detail).toContain("(unchanged)");
  });

  test("unreachable agentsview is an advisory note and no pin is written", () => {
    const r = run("20260101-120000", true, fakeRunner({ agentsview: "down" }), detect);
    expect(r.ok).toBe(true);
    expect(existsSync(PIN())).toBe(false);
    expect(r.steps.at(-1)?.detail).toContain("agentsview pin: not written");
  });

  test("a fixed version does not call agentsview", () => {
    run("20260101-120000", true, fakeRunner(), () => {});
    expect(calls.some((c) => c[0] === "curl")).toBe(false);
    expect(existsSync(PIN())).toBe(false);
  });

  test("an empty records_roots machine prints the note and still guards <home>/Records", () => {
    const p = profile();
    p.machines.mac.records_roots = [];
    const r = applyProfile({ profile: p, machine: p.machines.mac, env: env("20260101-120000"), apply: true, runner: fakeRunner() });
    expect(r.ok).toBe(true);
    expect(r.steps.at(-1)?.detail).toContain("records_roots: none configured on mac");
    const zones = JSON.parse(readFileSync(`${cfg}/LIFEOS/USER/CUSTOMIZATIONS/LIFE2/zones.json`, "utf8"));
    expect(zones.records_roots).toEqual([`${home}/Records`]);
  });

  test("the pin write is guarded: a USER symlink into a protected root is refused", () => {
    mkdirSync(`${home}/.config/LIFEOS`, { recursive: true });
    const base = fakeRunner();
    const r = run("20260101-120000", true, (argv, e) => {
      const out = base(argv, e);
      if (argv.join(" ").includes("InstallAll.ts")) {
        rmSync(`${cfg}/LIFEOS/USER`, { recursive: true, force: true });
        symlinkSync(`${home}/.config/LIFEOS`, `${cfg}/LIFEOS/USER`);
      }
      return out;
    });
    expect(r.ok).toBe(false);
    expect(readdirSync(`${home}/.config/LIFEOS`)).toEqual([]);
    expect(existsSync(`${home}/.config/LIFEOS/CUSTOMIZATIONS`)).toBe(false);
  });
});


describe("upstream diffs", () => {
  /** The fake runner for everything except patch(1), which really runs, so the diff step is tested end to end. */
  const withRealPatch = (): Runner => {
    const fake = fakeRunner();
    return (argv, stepEnv) => {
      if (argv[0] !== "patch") return fake(argv, stepEnv);
      calls.push(argv);
      envs.push(stepEnv);
      const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      return { exit: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
  };
  const pulse = () => cpSync(`${REPO}/LifeOS/install/LIFEOS/PULSE`, `${cfg}/LIFEOS/PULSE`, { recursive: true });
  const diffStep = (r: ReturnType<typeof run>) => r.steps.find((s) => s.id === "diff:pulse-relocation");

  test("the Pulse relocation fix is applied once, then reported unchanged", () => {
    pulse();
    const first = run("20260101-120000", true, withRealPatch());
    expect(diffStep(first)?.status).toBe("ok");
    const backend = readFileSync(`${cfg}/LIFEOS/PULSE/Dashboard/backend.ts`, "utf8");
    expect(backend).toContain('import { getClaudeDir } from "../../TOOLS/Paths"');
    const second = run("20260101-130000", true, withRealPatch());
    expect(diffStep(second)?.status).toBe("unchanged");
    expect(readFileSync(`${cfg}/LIFEOS/PULSE/Dashboard/backend.ts`, "utf8")).toBe(backend);
  });
  test("a diff that no longer applies is skipped with a note and changes nothing", () => {
    pulse();
    const file = `${cfg}/LIFEOS/PULSE/Dashboard/backend.ts`;
    writeFileSync(file, "// upstream rewrote this file\n");
    const r = run("20260101-120000", true, withRealPatch());
    expect(diffStep(r)).toMatchObject({ status: "skipped" });
    expect(diffStep(r)?.detail).toContain("no longer applies cleanly");
    expect(readFileSync(file, "utf8")).toBe("// upstream rewrote this file\n");
    expect(readdirSync(`${cfg}/LIFEOS/PULSE/Dashboard`).some((n) => n.endsWith(".rej") || n.endsWith(".orig"))).toBe(false);
  });
  test("a dry run plans the step and runs no patch", () => {
    pulse();
    const r = run("20260101-120000", false, withRealPatch());
    expect(r.steps.some((s) => s.id === "diff:pulse-relocation")).toBe(true);
    expect(calls.some((c) => c[0] === "patch")).toBe(false);
  });
});

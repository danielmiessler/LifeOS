import { FILL_IN, ProfileError, expandHome, isProtectedPath, isUnder, normPath } from "./profile.ts";
import type { Machine, Profile } from "./profile.ts";
import { RENDERED_REL, planWrite, renderGenerated, sha256, type RenderedFile, type WriteAction } from "./render.ts";

export { RENDERED_REL };

/**
 * Pure planning for ApplyProfile: turns a Profile into an ordered list of steps for a side-by-side
 * install at a custom config root. Nothing here writes; the only input from the machine is the
 * `read` callback (absolute path to file text, or null when the file is absent or unreadable).
 */

export interface Env {
  home: string;
  repoRoot: string;
  platform: "darwin" | "win32" | "linux";
  /** YYYYMMDD-HHMMSS, used for retirement folders and settings backups. */
  stamp: string;
}

export interface CopyFile {
  /** Relative to the step's `from`. */
  from: string;
  /** Relative to the step's `to`. */
  to: string;
  mode?: number;
}

export type Step = { id: string; describe: string } & (
  | { kind: "marker" }
  | { kind: "run"; argv: string[]; env: Record<string, string>; advisory?: boolean; doctor?: DoctorExtras; services?: ServicePlan }
  /** `relPath` is relative to the config root. */
  | { kind: "write"; relPath: string; content: string; mode?: number }
  /** Without `files`, copies one file (or, for a directory, the whole tree). With `files`, copies each listed pair. */
  | { kind: "copy"; from: string; to: string; files?: CopyFile[] }
  | { kind: "move"; from: string; to: string; optional?: boolean }
  | { kind: "settings"; patch: "zoneguard" | "session-end" | "data-home" | "statusline-weather-off" }
  /**
   * Replaces one exact string in an installed upstream file (relPath is relative to the config root). The repo's
   * LifeOS/ payload is never edited. Already patched is "unchanged"; neither string present is "skipped" with a note.
   */
  | { kind: "patch"; relPath: string; find: string; replace: string }
  /** A unified diff (paths relative to the config root, `a/`/`b/` prefixed) applied with `patch -p1`, no fuzz. */
  | { kind: "diff"; patchFile: string }
  /** Resolved during execution, once the upstream prompt exists. `target` is a generated file or the manifest. */
  | { kind: "render"; target: "generated" | "manifest"; relPath: string }
);

/**
 * The decline list for InstallAll, settled at apply time. `probe` lists upstream's services (`Services.ts status
 * --json`); its core rows (`optIn: false`) are what this install offers. Only offered labels from `decline` are
 * passed on, so a label upstream does not offer here (the contacts sync without its adapter) cannot make InstallAll
 * throw. With `deferCore`, every other core service is declined too: upstream's service setup writes under
 * `$HOME/.claude` and reuses the primary install's service labels, so a side-by-side install keeps them all off
 * until cutover.
 */
export interface ServicePlan {
  decline: string[];
  deferCore: boolean;
  probe: string[];
}

/** Extra advisory work attached to the Doctor step. Neither part can fail the run. */
export interface DoctorExtras {
  /** Printed with the Doctor output, e.g. when the machine has no records roots yet. */
  notes: string[];
  /** When set, read the agentsview version from `url` and record it at `relPath` (relative to the config root). */
  pin?: { url: string; relPath: string };
}

export interface PlanResult {
  steps: Step[];
  /** Generated files (relative to LIFEOS/USER) the user edited, so they are left alone. */
  skipped_edited: string[];
  configRoot: string;
  dataHome: string;
}

/** Every module under life2/sessions/ (a test keeps this list equal to the folder). */
export const SESSION_MODULES = ["brief.ts", "flags.ts", "github.ts", "ledger.ts", "match.ts", "projects.ts", "receipts.ts", "registry.ts", "rules.ts", "source.ts"];

/**
 * Files the hook layer needs on disk, as `<repo>/life2/<from>` to `<configRoot>/hooks/life2/<to>`: both hooks,
 * the libraries they and the tools import, all of sessions/, and the two session tools. Modules under sessions/
 * and tools/ import ../lib and ../sessions, and the hooks locate tools/ at run time, so the same relative imports
 * resolve in the repository and in the installed layout.
 */
export const HOOK_FILES: CopyFile[] = [
  { from: "hooks/ZoneGuard.hook.ts", to: "ZoneGuard.hook.ts", mode: 0o755 },
  { from: "hooks/SessionReceipt.hook.ts", to: "SessionReceipt.hook.ts", mode: 0o755 },
  { from: "lib/zones.ts", to: "lib/zones.ts" },
  { from: "lib/profile.ts", to: "lib/profile.ts" },
  { from: "lib/render.ts", to: "lib/render.ts" },
  ...SESSION_MODULES.map((f) => ({ from: `sessions/${f}`, to: `sessions/${f}` })),
  { from: "tools/SessionLedger.ts", to: "tools/SessionLedger.ts", mode: 0o755 },
  { from: "tools/ProjectRules.ts", to: "tools/ProjectRules.ts", mode: 0o755 },
];

/**
 * Upstream components that install a background service through Services.ts: DOCUMENTED_OPTIONAL_COMPONENTS minus
 * NON_LAUNCHD_COMPONENTS in LifeOS/install/skills/LifeOS/Tools/DeployComponents.ts (a test keeps them equal).
 * A side-by-side profile may not select them, for the reason given on ServicePlan.
 */
export const SERVICE_COMPONENTS = ["pulse", "worksweep", "derivedsync"] as const;

/**
 * Post-install fixes to upstream code, applied to the installed copy only. Each one is removed once upstream ships its
 * own fix (a test reads the payload and fails when `find` is no longer there). A fix that only removes code replaces it
 * with a marker comment, because a patch whose replacement is already in the file counts as applied.
 *
 * codex-*: the Codex bridge runs hooks for a relocated install. Its hooks get the install's own LIFEOS_DIR, even when
 * settings name ~/.claude/LIFEOS, and Paths.ts resolves the install root the bridge names when CLAUDE_CONFIG_DIR is
 * unset (a Codex session carries none).
 * memory-drift-untracked: a memory file with no ledger head is checked for drift once the ledger has any head, instead
 * of being treated as pre-genesis forever.
 * footer-*: no 🗣️ closer line and no 🧠 memory line are required or forced on answers (the principal's request,
 * 2026-12-12). Security checks and the other format checks are unchanged.
 * today-no-blockers: Pulse's Today page has no Blockers band (the principal's request, 2026-12-12).
 *
 * statvs-leading-dash-slug was dropped with upstream 10.0, which no longer ships STATVS.
 */
const DROPPED = (why: string) => `  // Life2 patch: ${why}\n`;
export const UPSTREAM_PATCHES: readonly { id: string; relPath: string; find: string; replace: string }[] = [
  {
    id: "codex-bridge-lifeos-dir",
    relPath: "LIFEOS/CODEX/Bridge.ts",
    find: "  env.LIFEOS_DIR ??= LIFEOS_DIR;\n  // every Claude hook",
    replace: '  env.LIFEOS_DIR ??= LIFEOS_DIR;\n  if (env.LIFEOS_DIR === join(homedir(), ".claude", "LIFEOS")) env.LIFEOS_DIR = LIFEOS_DIR; // Life2 patch\n  // every Claude hook',
  },
  {
    id: "codex-bridge-install-root",
    relPath: "LIFEOS/CODEX/Bridge.ts",
    find: '  env.LIFEOS_HARNESS = "codex";\n  env.LIFEOS_SESSION_PROVIDER = "Codex";',
    replace: '  env.LIFEOS_HARNESS = "codex";\n  env.LIFEOS_CODEX_INSTALL_ROOT = INSTALL_ROOT; // Life2 patch\n  env.LIFEOS_SESSION_PROVIDER = "Codex";',
  },
  {
    id: "codex-paths-install-root",
    relPath: "LIFEOS/TOOLS/Paths.ts",
    find: "  if (configDir) {\n    return expandPathFrom(configDir, home);\n  }\n\n  // install.sh derives",
    replace:
      "  if (configDir) {\n    return expandPathFrom(configDir, home);\n  }\n\n" +
      "  // Life2 patch: Codex's bridge knows its installation independently of a data relocation.\n" +
      "  if (env.LIFEOS_HARNESS === 'codex' && env.LIFEOS_CODEX_INSTALL_ROOT) {\n    return expandPathFrom(env.LIFEOS_CODEX_INSTALL_ROOT, home);\n  }\n\n" +
      "  // install.sh derives",
  },
  {
    id: "memory-drift-untracked",
    relPath: "LIFEOS/TOOLS/MemoryWriter.ts",
    find:
      "  if (head === undefined) return null; // pre-genesis: nothing to drift from\n" +
      "  // Same render as CortexLedger verify: redact tombstones filter the head's entries.\n" +
      "  const folded = parseMemoryContent(head).entries.filter((e) => !ledger.redacted.has(sha256(e)));",
    replace:
      "  if (head === undefined && ledger.files.size === 0) return null; // pre-genesis (Life2 patch: an untracked file still drifts)\n" +
      "  // Same render as CortexLedger verify: redact tombstones filter the head's entries.\n" +
      "  const folded = head === undefined ? [] : parseMemoryContent(head).entries.filter((e) => !ledger.redacted.has(sha256(e)));",
  },
  {
    id: "footer-formatgate-closer",
    relPath: "hooks/FormatGate.hook.ts",
    find: '  if (!CLOSER.test(lines[lines.length - 1])) {\n    return { code: "no-closer", detail: "last visible line is not the 🗣️ closer" };\n  }\n',
    replace: DROPPED("the 🗣️ closer is optional (2026-12-12)."),
  },
  {
    id: "footer-formatgate-closer-length",
    relPath: "hooks/FormatGate.hook.ts",
    find: "  if (spoken.length > CLOSER_MAX_CHARS) {",
    replace: "  if (CLOSER.test(lines[lines.length - 1]) && spoken.length > CLOSER_MAX_CHARS) { // Life2 patch: only a present closer",
  },
  {
    id: "footer-formatgate-memory-line",
    relPath: "hooks/FormatGate.hook.ts",
    find:
      "  if (opts.memoryDelta && !MEMORY_LINE.test(message)) {\n" +
      '    return { code: "missing-memory-line", detail: "a memory-delta arrived this turn but no 🧠 MEMORY: line was rendered" };\n  }\n',
    replace: DROPPED("no 🧠 MEMORY: line is required (2026-12-12)."),
  },
  {
    id: "footer-drift-closer-flag",
    relPath: "hooks/DriftReminder.hook.ts",
    find: '  if (!m.closer) out.push("no closer");\n',
    replace: DROPPED("a missing closer is not flagged (2026-12-12)."),
  },
  {
    id: "footer-drift-closer-nudge-logged",
    relPath: "hooks/DriftReminder.hook.ts",
    find: "never type them; 🗣️ closer last (≤${CLOSER_MAX_CHARS} chars — it is spoken aloud), max",
    replace: "never type them; max",
  },
  {
    id: "footer-drift-closer-nudge",
    relPath: "hooks/DriftReminder.hook.ts",
    find: "    : `${opening}; 🗣️ closer last (≤${CLOSER_MAX_CHARS} chars — it is spoken aloud), max",
    replace: "    : `${opening}; max",
  },
  {
    id: "footer-memory-delta",
    relPath: "hooks/MemoryDeltaSurface.hook.ts",
    find: "    out += memoryDeltaBlock(line);\n",
    replace: "    // Life2 patch: no memory footer is forced (2026-12-12).\n",
  },
  {
    id: "footer-codex-closer",
    relPath: "LIFEOS/CODEX/Bridge.ts",
    find: "  if (!new RegExp(`(?:^|\\\\n)🗣️ ${name}: [^\\\\n]+$`).test(msg)) problems.push(`end with a one-line 🗣️ ${name}: closer`);\n",
    replace: DROPPED("the Codex frame check does not require a closer (2026-12-12)."),
  },
  {
    id: "today-no-blockers",
    relPath: "LIFEOS/PULSE/Observability/src/app/today/page.tsx",
    find: "          blockers: <Blockers data={data.blockers} error={[errs.work, errs.achilles, errs.vigil].filter(Boolean).join(\" · \") || undefined} unavailable={gone} sample={blockSample} />,\n",
    replace: "          blockers: null, // Life2 patch: no Blockers band on Today (2026-12-12)\n",
  },
];

/**
 * The upstream system prompt the Life2 addendum is merged into, relative to the config root. Upstream renamed
 * LIFEOS_SYSTEM_PROMPT.md to CONSTITUTION.md (2026-11-05) and its overlay never deletes the old file, so reading the
 * old name after an upgrade would merge stale doctrine.
 */
export const UPSTREAM_PROMPT_REL = "LIFEOS/CONSTITUTION.md";

/**
 * Post-install fixes too large for one find/replace pair: unified diffs under life2/patches, applied to the installed
 * copy with `patch -p1` and no fuzz. Applying is idempotent (an already-applied diff is "unchanged"); a diff that no
 * longer applies is skipped with a note, never forced. A test applies each one to the upstream payload, so it fails
 * when upstream changes the patched lines.
 *
 * pulse-relocation: Pulse hard-codes ~/.claude in its backend, modules, jobs and launch template, so Pulse from a
 * side-by-side install reads the primary install. The fix resolves the config root through LIFEOS/TOOLS/Paths.ts
 * (getClaudeDir) and $LIFEOS_DIR, so a relocated install runs its own Pulse.
 *
 * pulse-projects-ladder (ADR-034): the Projects card shows only the PROJECTS.md progress cell, clamped to three lines.
 * The fix reads each project's PROJECT.md § Milestones table in the projects module and draws the ladder on the card.
 * It touches no line the relocation diff touches, so the two apply in either order. Upstream ships Pulse's front end
 * prebuilt, so `pulse-ui-build` rebuilds it after the diffs.
 *
 * pulse-jobs (ADR-041): a generic /jobs page with move/pass over a tracker CSV named in USER/PULSE/jobs.json (or
 * JOBS_TRACKER). New files under modules/jobs/, a loader and a route in pulse.ts, and a JOBS tab in nav-manifest.ts (the
 * pulse-ui-build step after the diffs rebuilds the front end); empty by default.
 */
export const UPSTREAM_DIFFS = [
  { id: "pulse-relocation", file: "life2/patches/pulse-relocation.diff" },
  { id: "pulse-projects-ladder", file: "life2/patches/pulse-projects-ladder.diff" },
  { id: "pulse-jobs", file: "life2/patches/pulse-jobs.diff" },
] as const;

/** Pulse's front end, relative to the config root; upstream ships it as a prebuilt static export in `out/`. */
export const PULSE_UI_REL = "LIFEOS/PULSE/Observability";

/**
 * Upstream components listed as non-launchd that still schedule a background job. On macOS, deploying "statusline"
 * also installs the statusline refresher (DeployComponents.ts installStatuslineRefresh): the Workflows dispatcher
 * LaunchAgent, which runs every minute and reads the Claude Code credential from the Keychain to fetch usage.
 * A side-by-side profile may select one only when install.allow_scheduled also names it, as the operator's explicit
 * acceptance of that job.
 */
export const SCHEDULED_COMPONENTS = ["statusline"] as const;

/** Beside the installed hooks: which computer this install is, for SessionReceipt (relative to the config root). */
export const MACHINE_FILE_REL = "hooks/life2/machine.json";

/** Includes every MCP tool: Claude Code only calls a PreToolUse hook for tools the matcher names. */
export const ZONEGUARD_MATCHER = "Read|Write|Edit|MultiEdit|NotebookEdit|Grep|Bash|mcp__.*";
export const GENERATED_PREFIX = "LIFEOS/USER/";

export { isProtectedPath, isUnder, normPath };

function isAbsolute(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

function resolveRoot(raw: string, key: string, home: string, issues: string[]): string {
  const abs = normPath(expandHome(raw.trim().replace(/\\/g, "/"), home.replace(/\\/g, "/")));
  if (!isAbsolute(abs)) issues.push(`install.${key} must be an absolute path or start with ~ (got ${raw})`);
  else if (isProtectedPath(abs, home)) issues.push(`install.${key} must not be inside ~/.claude or ~/.config/LIFEOS`);
  // The hook commands written into settings.json are unquoted absolute paths; a space would split them.
  if (key === "config_root" && /\s/.test(abs)) issues.push(`install.${key} must not contain whitespace (got ${raw})`);
  return abs;
}

function machineId(p: Profile, m: Machine): string {
  const entries = Object.entries(p.machines);
  return (
    entries.find(([, v]) => v === m)?.[0] ??
    entries.find(([, v]) => JSON.stringify(v) === JSON.stringify(m))?.[0] ??
    "machine"
  );
}

function parseManifest(text: string | null): Record<string, string> | null {
  if (text === null) return null;
  try {
    const files = (JSON.parse(text) as { files?: unknown }).files;
    if (typeof files !== "object" || files === null || Array.isArray(files)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(files)) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return null;
  }
}


export const PULSE_MODULES_REL = "CONFIG/PULSE.user.toml";
export const MODULES_SRC_REL = "LifeOS/install/LIFEOS/PULSE/lib/modules.ts";
export const PIN_REL = `${GENERATED_PREFIX}CUSTOMIZATIONS/LIFE2/agentsview.pin.json`;
export const PULSE_TOML_REL = "LifeOS/install/LIFEOS/PULSE/PULSE.toml";
export const PULSE_NOTE = "VERIFY: Pulse reads ~/.claude/LIFEOS/USER/CONFIG/PULSE.user.toml; tab limits apply only after cutover";
export const AGENTSVIEW_VERSION_PATH = "/api/v1/version";

/**
 * Keys of `MODULE_DEFAULTS` in upstream `LIFEOS/PULSE/lib/modules.ts` (the export the Pulse daemon layers
 * under PULSE.user.toml). Parsed from the source text so this stays in step with whatever upstream ships.
 */
export function parseModuleKeys(src: string): string[] {
  const start = src.search(/export const MODULE_DEFAULTS\b[^=]*=\s*\{/);
  if (start < 0) return [];
  const body = src.slice(src.indexOf("{", src.indexOf("=", start)) + 1);
  const end = body.indexOf("\n}");
  const text = body
    .slice(0, end < 0 ? undefined : end)
    .split("\n")
    .map((l) => l.replace(/\/\/.*$/, ""))
    .join("\n");
  const keys: string[] = [];
  for (const m of text.matchAll(/(?:"([^"]+)"|([A-Za-z_]\w*))\s*:\s*(?:true|false)/g)) keys.push(m[1] ?? m[2]);
  return keys;
}

/**
 * Boolean keys in the `[modules]` table of upstream PULSE.toml that MODULE_DEFAULTS does not list (today
 * `workflows`, which pulse.ts forces on before resolveModules layers the user tier over it, so a user-tier
 * `workflows = false` wins).
 */
export function parseTomlModuleKeys(toml: string): string[] {
  const keys: string[] = [];
  let inModules = false;
  for (const raw of toml.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (/^\[.*\]$/.test(line)) {
      inModules = line === "[modules]";
      continue;
    }
    const m = inModules ? line.match(/^(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=\s*(?:true|false)$/) : null;
    if (m) keys.push(m[1] ?? m[2]);
  }
  return keys;
}

/** The module keys, read from the repository copy first and the installed copy second. Throws when neither is readable. */
function moduleKeys(env: Env, configRoot: string, read: (absPath: string) => string | null): string[] {
  const src = read(`${env.repoRoot}/${MODULES_SRC_REL}`) ?? read(`${configRoot}/${MODULES_SRC_REL.replace("LifeOS/install/", "")}`);
  const keys = src === null ? [] : parseModuleKeys(src);
  if (!keys.length) throw new ProfileError([`cannot read the Pulse module list from ${MODULES_SRC_REL}`]);
  const toml = read(`${env.repoRoot}/${PULSE_TOML_REL}`) ?? read(`${configRoot}/${PULSE_TOML_REL.replace("LifeOS/install/", "")}`);
  if (toml === null) throw new ProfileError([`cannot read the Pulse module table from ${PULSE_TOML_REL}`]);
  for (const k of parseTomlModuleKeys(toml)) if (!keys.includes(k)) keys.push(k);
  return keys;
}

/** Every upstream module off except those named in `on`. Throws ProfileError naming an unknown module. */
export function renderPulseModules(keys: string[], on: string[]): string {
  const bad = on.filter((k) => !keys.includes(k));
  if (bad.length) throw new ProfileError(bad.map((k) => `pulse_modules_on.${k} is not a Pulse module`));
  const bare = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
  return (
    "# GENERATED by life2 ApplyProfile from pulse_modules_on; edit the profile, not this file\n" +
    "[modules]\n" +
    keys.map((k) => `${bare(k)} = ${on.includes(k) ? "true" : "false"}`).join("\n") +
    "\n"
  );
}


/** The pulse-modules file, what planWrite says about it, and the step (null when unchanged or hand-edited). */
function planPulse(
  p: Profile,
  env: Env,
  configRoot: string,
  read: (absPath: string) => string | null,
  prior: Record<string, string> | null,
): { file: RenderedFile; action: WriteAction; step: Step | null } {
  const file = { relPath: PULSE_MODULES_REL, content: renderPulseModules(moduleKeys(env, configRoot, read), p.pulse_modules_on) };
  const userRoot = `${configRoot}/${GENERATED_PREFIX}`.replace(/\/$/, "");
  const existing = read(`${userRoot}/${file.relPath}`);
  // ScaffoldUser copies upstream's PULSE.user.toml template, which carries no provenance line. A byte-identical
  // copy of the shipped template that Life2 never recorded is not a user edit, so it is replaced like a template.
  const shipped =
    read(`${configRoot}/skills/LifeOS/install/USER/${file.relPath}`) ?? read(`${env.repoRoot}/LifeOS/install/USER/${file.relPath}`);
  // R38: only while Life2 has never recorded the file, which is exactly the fresh-scaffold case.
  const action =
    existing !== null && existing !== file.content && shipped !== null && existing === shipped && prior?.[file.relPath] === undefined
      ? "update"
      : planWrite(existing, file.content, prior?.[file.relPath] ?? null);
  const step: Step | null =
    action === "skip-edited" || action === "unchanged"
      ? null
      : {
          id: "pulse-modules",
          describe: `${action} ${file.relPath} under LIFEOS/USER: every Pulse module off except ${p.pulse_modules_on.join(", ") || "none"}. ${PULSE_NOTE}`,
          kind: "write",
          relPath: GENERATED_PREFIX + file.relPath,
          content: file.content,
        };
  return { file, action, step };
}

/**
 * Concrete generated-file steps given the upstream prompt. Used by buildPlan when the prompt is already on
 * disk, and by execution after install-all has put it there.
 */
export function generatedSteps(
  p: Profile,
  m: Machine,
  env: Env,
  read: (absPath: string) => string | null,
  upstreamPrompt: string,
): { steps: Step[]; skipped_edited: string[]; pulse: Step | null } {
  const { configRoot } = roots(p, env);
  const userRoot = `${configRoot}/${GENERATED_PREFIX}`.replace(/\/$/, "");
  const prior = parseManifest(read(`${userRoot}/${RENDERED_REL}`));
  const pulsePlan = planPulse(p, env, configRoot, read, prior);
  const pulseFile = pulsePlan.file;
  const files = [...renderGenerated(p, m, { home: env.home, upstreamPrompt }), pulseFile];
  const steps: Step[] = [];
  const skipped: string[] = [];
  const recorded: Record<string, string> = {};
  for (const f of files) {
    const action = f === pulseFile ? pulsePlan.action : planWrite(read(`${userRoot}/${f.relPath}`), f.content, prior?.[f.relPath] ?? null);
    if (action === "skip-edited") {
      skipped.push(f.relPath);
      if (prior?.[f.relPath]) recorded[f.relPath] = prior[f.relPath];
      continue;
    }
    recorded[f.relPath] = sha256(f.content);
    if (action === "unchanged") continue;
    if (f === pulseFile) continue;
    steps.push({
      id: `generated:${f.relPath}`,
      describe: `${action} ${f.relPath} under LIFEOS/USER`,
      kind: "write",
      relPath: GENERATED_PREFIX + f.relPath,
      content: f.content,
    });
  }
  // Entries other tools recorded (SessionLedger's PROJECTS.md) are kept, after this tool's own.
  for (const [k, v] of Object.entries(prior ?? {})) if (!files.some((f) => f.relPath === k) && !(k in recorded)) recorded[k] = v;
  if (JSON.stringify(prior) !== JSON.stringify(recorded)) {
    steps.push({
      id: "rendered-manifest",
      describe: `record the hashes of the generated files in ${RENDERED_REL}`,
      kind: "write",
      relPath: GENERATED_PREFIX + RENDERED_REL,
      content: JSON.stringify({ files: recorded, rendered_at: env.stamp }, null, 2) + "\n",
    });
  }
  return { steps, skipped_edited: skipped, pulse: pulsePlan.step };
}

function roots(p: Profile, env: Env): { configRoot: string; dataHome: string } {
  const issues: string[] = [];
  const configRoot = resolveRoot(p.install.config_root, "config_root", env.home, issues);
  const dataHome = resolveRoot(p.install.data_home, "data_home", env.home, issues);
  if (issues.length) throw new ProfileError(issues);
  return { configRoot, dataHome };
}

const q = (s: string) => s.replace(/(["\\$`])/g, "\\$1");

export function launcherFile(p: Profile, env: Env, configRoot: string, dataHome: string): { relPath: string; content: string; mode?: number } {
  const prompt = `${configRoot}/LIFEOS/USER/CUSTOMIZATIONS/LIFE2/SYSTEM_PROMPT.merged.md`;
  const launcher = `${configRoot}/LIFEOS/TOOLS/lifeos.ts`;
  if (env.platform === "win32") {
    const w = (s: string) => s.replace(/\//g, "\\");
    return {
      relPath: `bin/${p.install.launcher_name}.cmd`,
      content:
        "@echo off\r\n" +
        `set "CLAUDE_CONFIG_DIR=${w(configRoot)}"\r\n` +
        `set "LIFEOS_CONFIG_DIR=${w(dataHome)}"\r\n` +
        `bun "${w(launcher)}" -s "${w(prompt)}" %*\r\n`,
    };
  }
  return {
    relPath: `bin/${p.install.launcher_name}`,
    // Mirrors upstream's own launch path. lifeos.ts turns -s into --append-system-prompt-file and -s replaces
    // the default prompt file, so the merged prompt (upstream prompt plus addendum) is appended once.
    content:
      "#!/bin/sh\n" +
      `CLAUDE_CONFIG_DIR="${q(configRoot)}" LIFEOS_CONFIG_DIR="${q(dataHome)}" ` +
      `exec bun "${q(launcher)}" -s "${q(prompt)}" "$@"\n`,
    mode: 0o755,
  };
}

export function aliasHint(p: Profile, env: Env, configRoot: string): string {
  if (env.platform === "win32")
    return `Add ${configRoot.replace(/\//g, "\\")}\\bin to your PATH to run ${p.install.launcher_name}. Your profile was not edited.`;
  return `export PATH="${q(configRoot)}/bin:$PATH"  # add to your shell profile to run ${p.install.launcher_name}; not edited for you`;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Adds the ZoneGuard PreToolUse entry once. Existing entries are kept in order; the input is not modified. */
export function mergeZoneGuard(
  settings: Record<string, unknown>,
  configRoot: string,
): { settings: Record<string, unknown>; changed: boolean } {
  const out = structuredClone(settings);
  const command = `${configRoot}/hooks/life2/ZoneGuard.hook.ts`;
  if (out.hooks === undefined) out.hooks = {};
  if (!isObj(out.hooks)) throw new Error("settings.hooks must be an object");
  if (out.hooks.PreToolUse === undefined) out.hooks.PreToolUse = [];
  if (!Array.isArray(out.hooks.PreToolUse)) throw new Error("settings.hooks.PreToolUse must be an array");
  const pre = out.hooks.PreToolUse as unknown[];
  const mine = pre.filter(
    (e) => isObj(e) && Array.isArray(e.hooks) && e.hooks.some((h) => isObj(h) && h.command === command),
  ) as Record<string, unknown>[];
  if (mine.length > 0) {
    // Already registered: bring a drifted matcher up to date so a matcher change reaches an existing install.
    let changed = false;
    for (const e of mine) {
      if (e.matcher !== ZONEGUARD_MATCHER) {
        e.matcher = ZONEGUARD_MATCHER;
        changed = true;
      }
    }
    return { settings: out, changed };
  }
  pre.push({ matcher: ZONEGUARD_MATCHER, hooks: [{ type: "command", command, timeout: 5 }] });
  return { settings: out, changed: true };
}

/**
 * Adds the SessionReceipt SessionEnd entry once. Upstream registers its own SessionEnd hooks as entries without a
 * matcher, and marks background hooks `"async": true`; this entry has the same shape. Existing entries are kept in
 * order; the input is not modified.
 */
export function mergeSessionEnd(
  settings: Record<string, unknown>,
  configRoot: string,
): { settings: Record<string, unknown>; changed: boolean } {
  const out = structuredClone(settings);
  const command = `${configRoot}/hooks/life2/SessionReceipt.hook.ts`;
  if (out.hooks === undefined) out.hooks = {};
  if (!isObj(out.hooks)) throw new Error("settings.hooks must be an object");
  if (out.hooks.SessionEnd === undefined) out.hooks.SessionEnd = [];
  if (!Array.isArray(out.hooks.SessionEnd)) throw new Error("settings.hooks.SessionEnd must be an array");
  const end = out.hooks.SessionEnd as unknown[];
  const present = end.some(
    (e) => isObj(e) && Array.isArray(e.hooks) && e.hooks.some((h) => isObj(h) && h.command === command),
  );
  if (present) return { settings: out, changed: false };
  end.push({ hooks: [{ type: "command", command, timeout: 30, async: true }] });
  return { settings: out, changed: true };
}

/**
 * Sets env.LIFEOS_CONFIG_DIR to the profile's data home and env.LIFEOS_DIR to the install's own LIFEOS folder.
 * Upstream's settings template hard-codes "$HOME/.config/LIFEOS" and "$HOME/.claude/LIFEOS", which would point every
 * session of a side-by-side install at the other install's data and tools (ADR-044). Idempotent; the input is not modified.
 */
export function mergeDataHome(
  settings: Record<string, unknown>,
  dataHome: string,
  configRoot: string,
): { settings: Record<string, unknown>; changed: boolean } {
  const out = structuredClone(settings);
  if (out.env === undefined) out.env = {};
  if (!isObj(out.env)) throw new Error("settings.env must be an object");
  const lifeosDir = `${configRoot}/LIFEOS`;
  if (out.env.LIFEOS_CONFIG_DIR === dataHome && out.env.LIFEOS_DIR === lifeosDir) return { settings: out, changed: false };
  out.env.LIFEOS_CONFIG_DIR = dataHome;
  out.env.LIFEOS_DIR = lifeosDir;
  return { settings: out, changed: true };
}

/** Sets preferences.statusline.weather = false. Idempotent; the input is not modified. */
export function mergeWeatherOff(settings: Record<string, unknown>): { settings: Record<string, unknown>; changed: boolean } {
  const out = structuredClone(settings);
  if (out.preferences === undefined) out.preferences = {};
  if (!isObj(out.preferences)) throw new Error("settings.preferences must be an object");
  if (out.preferences.statusline === undefined) out.preferences.statusline = {};
  if (!isObj(out.preferences.statusline)) throw new Error("settings.preferences.statusline must be an object");
  const sl = out.preferences.statusline;
  if (sl.weather === false) return { settings: out, changed: false };
  sl.weather = false;
  return { settings: out, changed: true };
}

export function buildPlanDetailed(
  p: Profile,
  m: Machine,
  env: Env,
  read: (absPath: string) => string | null,
): PlanResult {
  const id = machineId(p, m);
  const issues: string[] = [];
  if (m.os === (FILL_IN as string)) issues.push(`machines.${id}.os is ${FILL_IN}`);
  m.records_roots.forEach((r, i) => {
    if (r === FILL_IN) issues.push(`machines.${id}.records_roots[${i}] is ${FILL_IN}`);
  });
  if (p.install.components.includes("automode")) issues.push("install.components must not include automode");
  if (issues.length) throw new ProfileError(issues);
  const { configRoot, dataHome } = roots(p, env);
  // Always true today (roots() refuses a config root inside ~/.claude), kept explicit for a future cutover mode.
  const sideBySide = !isUnder(configRoot, expandHome("~/.claude", env.home), true);
  if (sideBySide) {
    const allowed = p.install.allow_scheduled ?? [];
    const unknown = allowed.filter((c) => !(SCHEDULED_COMPONENTS as readonly string[]).includes(c));
    const bad = p.install.components.filter(
      (c) =>
        (SERVICE_COMPONENTS as readonly string[]).includes(c) ||
        ((SCHEDULED_COMPONENTS as readonly string[]).includes(c) && !allowed.includes(c)),
    );
    if (bad.length || unknown.length)
      throw new ProfileError([
        ...bad.map((c) =>
          (SCHEDULED_COMPONENTS as readonly string[]).includes(c)
            ? `install.components.${c} installs a background service; a side-by-side install keeps services off until cutover unless install.allow_scheduled names it`
            : `install.components.${c} installs a background service; a side-by-side install keeps services off until cutover`,
        ),
        ...unknown.map((c) => `install.allow_scheduled.${c} is not a scheduled component (${SCHEDULED_COMPONENTS.join(", ")})`),
      ]);
  }

  // LIFEOS_DIR too: a session of an existing install exports its own absolute LIFEOS_DIR, which upstream tools
  // prefer over $HOME. The runner also drops every inherited LIFEOS_* and PROJECTS_DIR (ApplyProfile childEnv).
  const runEnv: Record<string, string> = { CLAUDE_CONFIG_DIR: configRoot, LIFEOS_CONFIG_DIR: dataHome, LIFEOS_DIR: `${configRoot}/LIFEOS` };
  const tool = (name: string) => `${configRoot}/skills/LifeOS/Tools/${name}`;
  const steps: Step[] = [];

  steps.push({
    id: "preflight",
    describe: `machine and install roots are finished and outside ~/.claude and ~/.config/LIFEOS (config ${configRoot}, data ${dataHome})`,
    kind: "marker",
  });

  if (env.platform === "win32") {
    steps.push({
      id: "place-skill",
      describe: "copy the LifeOS skill into the config root (Windows has no install.sh)",
      kind: "copy",
      from: `${env.repoRoot}/LifeOS`,
      to: `${configRoot}/skills/LifeOS`,
    });
  } else {
    steps.push({
      id: "place-skill",
      describe: "run the upstream install.sh into the side-by-side config root, with launch and shell alias edits off",
      kind: "run",
      argv: ["bash", `${env.repoRoot}/LifeOS/install/install.sh`],
      // install.sh resolves the skill at $LIFEOS_SRC/LifeOS, so LIFEOS_SRC is the repository root.
      // LIFEOS_SKIP_ALIAS=1 is the only thing that keeps install.sh away from shell rc files.
      env: {
        ...runEnv,
        LIFEOS_SRC: env.repoRoot,
        LIFEOS_NO_LAUNCH: "1",
        LIFEOS_SKIP_ALIAS: "1",
      },
    });
  }

  const installArgv = ["bun", tool("InstallAll.ts"), "--yes", "--json"];
  if (p.install.components.length) installArgv.push("--components", p.install.components.join(","));
  if (!p.install.hooks) installArgv.push("--no-hooks");
  steps.push({
    id: "install-all",
    describe:
      "run the upstream InstallAll chain (never enables automode); decline labels upstream does not offer are reported not-offered" +
      (sideBySide ? ", and every other core service is deferred to cutover" : ""),
    kind: "run",
    argv: installArgv,
    env: runEnv,
    services: {
      decline: [...p.install.decline_services],
      deferCore: sideBySide,
      probe: ["bun", `${configRoot}/skills/LifeOS/install/LIFEOS/TOOLS/Services.ts`, "status", "--json"],
    },
  });

  if (p.install.import_previous) {
    steps.push({
      id: "import-previous",
      describe: "copy missing files from the previous install; conflicts are reported, not resolved",
      kind: "run",
      argv: ["bun", tool("ImportPrevious.ts"), "--from", expandHome(p.install.import_previous, env.home), "--apply", "--json"],
      env: runEnv,
    });
  }

  const upstreamPrompt = read(`${configRoot}/${UPSTREAM_PROMPT_REL}`);
  let skipped: string[] = [];
  let pulseStep: Step | null = null;
  if (upstreamPrompt !== null) {
    const g = generatedSteps(p, m, env, read, upstreamPrompt);
    steps.push(...g.steps);
    skipped = g.skipped_edited;
    pulseStep = g.pulse;
  } else {
    // The module list does not depend on the prompt, so an unknown module is refused now. The write itself is
    // decided after install-all, which scaffolds upstream's own copy of the file.
    const pp = planPulse(p, env, configRoot, read, null);
    if (pp.action === "skip-edited") skipped.push(pp.file.relPath);
    const why = "decided after install-all, because the upstream system prompt does not exist yet";
    pulseStep = {
      id: "pulse-modules",
      describe: `${PULSE_MODULES_REL} under LIFEOS/USER, ${why}: every Pulse module off except ${p.pulse_modules_on.join(", ") || "none"}. ${PULSE_NOTE}`,
      kind: "render",
      target: "generated",
      relPath: PULSE_MODULES_REL,
    };
    for (const f of renderGenerated(p, m, { home: env.home, upstreamPrompt: "" })) {
      steps.push({
        id: `generated:${f.relPath}`,
        describe: `${f.relPath} under LIFEOS/USER, ${why}`,
        kind: "render",
        target: "generated",
        relPath: f.relPath,
      });
    }
    steps.push({
      id: "rendered-manifest",
      describe: `${RENDERED_REL}, ${why}`,
      kind: "render",
      target: "manifest",
      relPath: RENDERED_REL,
    });
  }

  steps.push({
    id: "hook-files",
    describe: "copy ZoneGuard, the session receipt hook, the libraries, the session modules and the session tools into hooks/life2 of the config root",
    kind: "copy",
    from: `${env.repoRoot}/life2`,
    to: `${configRoot}/hooks/life2`,
    files: HOOK_FILES,
  });

  steps.push({
    id: "machine-id",
    describe: `record that this install is machine ${id}, so the SessionEnd hook files its evidence under that name`,
    kind: "write",
    relPath: MACHINE_FILE_REL,
    content: JSON.stringify({ machine: id }, null, 2) + "\n",
  });

  steps.push({ id: "settings:zoneguard", describe: "register the ZoneGuard PreToolUse hook in settings.json", kind: "settings", patch: "zoneguard" });
  steps.push({
    id: "settings:session-end",
    describe: "register the SessionReceipt SessionEnd hook (async, 30 second timeout) in settings.json",
    kind: "settings",
    patch: "session-end",
  });
  steps.push({
    id: "settings:data-home",
    describe: "point env.LIFEOS_CONFIG_DIR at the data home and env.LIFEOS_DIR at the install in settings.json",
    kind: "settings",
    patch: "data-home",
  });
  if (!p.install.statusline_weather) {
    steps.push({
      id: "settings:statusline-weather-off",
      describe: "turn the statusline weather off in settings.json",
      kind: "settings",
      patch: "statusline-weather-off",
    });
  }

  if (pulseStep) steps.push(pulseStep);

  for (const skill of Object.keys(p.skills.disable)) {
    // Always planned, and skipped at execution when the skill is absent: a re-run of the installer can put a
    // retired skill back, and the move after it must catch that.
    steps.push({
      id: `retire:${skill}`,
      describe: `move skills/${skill} to .retired-life2-${env.stamp}/skills/${skill} (${p.skills.disable[skill]}); skipped when it is not installed`,
      kind: "move",
      from: `${configRoot}/skills/${skill}`,
      to: `${configRoot}/.retired-life2-${env.stamp}/skills/${skill}`,
      optional: true,
    });
  }

  // After the upstream install and the retirements, so neither can remove what this puts in place.
  for (const name of p.skills.private ?? []) {
    steps.push({
      id: `private-skill:${name}`,
      describe: `copy the private skill ${name} from the USER tree (SKILLS/${name}) into skills/${name}; the USER tree is the source`,
      kind: "copy",
      from: `${configRoot}/${GENERATED_PREFIX}SKILLS/${name}`,
      to: `${configRoot}/skills/${name}`,
    });
  }

  for (const u of UPSTREAM_PATCHES) {
    steps.push({ id: `patch:${u.id}`, describe: `apply the ${u.id} fix to the installed ${u.relPath}`, kind: "patch", relPath: u.relPath, find: u.find, replace: u.replace });
  }
  for (const d of UPSTREAM_DIFFS) {
    steps.push({ id: `diff:${d.id}`, describe: `apply the ${d.id} fix (${d.file}) to the installed copy`, kind: "diff", patchFile: `${env.repoRoot}/${d.file}` });
  }
  // A diff to Pulse's front-end source shows only after a rebuild of its static export. Advisory: a failed build
  // leaves the previous export in place and is reported, never fatal.
  steps.push({
    id: "pulse-ui-build",
    describe: `rebuild Pulse's front end (${PULSE_UI_REL}) so the diffs above show`,
    kind: "run",
    argv: ["bun", "run", "--cwd", `${configRoot}/${PULSE_UI_REL}`, "build"],
    env: runEnv,
    advisory: true,
  });

  const launcher = launcherFile(p, env, configRoot, dataHome);
  steps.push({
    id: "launcher",
    describe: `write ${launcher.relPath} so the new install starts without touching the existing one`,
    kind: "write",
    ...launcher,
  });

  steps.push({
    id: "doctor",
    describe: "run the upstream Doctor (read-only) and report its output",
    kind: "run",
    argv: ["bun", `${configRoot}/LIFEOS/TOOLS/Doctor.ts`],
    env: runEnv,
    advisory: true,
    doctor: {
      notes: [...(m.records_roots.length === 0 ? [`records_roots: none configured on ${id}`] : []), PULSE_NOTE],
      ...(p.sessions.agentsview_version === "detect"
        ? { pin: { url: `${p.sessions.agentsview_url.replace(/\/+$/, "")}${AGENTSVIEW_VERSION_PATH}`, relPath: PIN_REL } }
        : {}),
    },
  });

  return { steps, skipped_edited: skipped, configRoot, dataHome };
}

export function buildPlan(
  p: Profile,
  m: Machine,
  env: Env,
  read: (absPath: string) => string | null,
): Step[] {
  return buildPlanDetailed(p, m, env, read).steps;
}

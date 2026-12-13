#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, unlinkSync, writeSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { ackMatches, consentSha, renderConsent } from "./ConsentSync";
import { NON_LAUNCHD_COMPONENTS } from "./DeployComponents";
import { componentSelection, coreLabels, parseServiceRows, servicesTool, shortName, toLabel } from "./InstallAll";
import { findDevWriteViolation, realPathLoose } from "./InstallEngine";
import { atomicWriteJSON, atomicWriteText } from "./lib/atomic-write";
import { expandPathFrom } from "./lib/claude-dir";
import { assertInstallerPath, installerStat, unsafeConfigRootReason } from "./lib/env-expand";

const SKILL_ROOT = resolve(import.meta.dir, "..");
const TEMPLATE = "CONFIG/LIFEOS_CONFIG.toml";
const ANSWERS = "first-run-answers.json";
const REPORT = "first-run-report.json";
const NOTE = "first-run-note.md";
const IMPORT_LATER = "To bring an earlier install over later, ask your assistant to import it: the LifeOS skill's Setup intent runs Tools/ImportPrevious.ts.";
const FIRST_RUN_NOTE = "This is the first LifeOS session. If the user provided an opening request, do that work in your first reply. End with one line saying that voice, keys, projects, the work repo and TELOS were left for later and that /interview setup opens the full setup.\n";
const NAME_RULE = "Use 1–40 characters: letters, digits, spaces, hyphens or periods.";
const BOOTSTRAP_DECLINES = ["shell-alias", "nerd-font", "statusline-weather", "statusline-refresh"];
const canonicalDecline = (name: string) => name === "lifeos" ? "shell-alias" : name;
const USAGE = "bun Tools/FirstRun.ts --config-root <dir> [--yes] [--answers <file>] [--import-from <dir>] [--no-launch] [--json]";

type Env = Record<string, string | undefined>;
type JsonObject = Record<string, unknown>;
type Answers = { principalName: string; daName: string; firstTask: string };
type Status = "ok" | "failed" | "skipped" | "pending" | "not-run";
type Step = { name: string; status: Status; detail?: string; exit?: number; report?: unknown };
type Report = {
  ok: boolean;
  configRoot: string;
  steps: Step[];
  deferred: string[];
  /** A staged import waiting on the principal's review: its summary lines and the one step left (rc review cut fourteen). */
  importStaged: { staging: string; summary: string[]; nextStep: string } | null;
  declines: { requested: string[]; honoured: string[] };
  launch: "blocked" | "manual" | "ready" | "already-set-up";
  command?: string;
  error?: string;
};
type ChildOptions = { cwd: string; env: Env; timeoutMs: number };
type ChildResult = { exit: number; stdout: string; stderr: string };
type RunChild = (argv: string[], options: ChildOptions) => Promise<ChildResult>;
export type Dependencies = {
  env: Env;
  home: string;
  skillRoot: string;
  platform: NodeJS.Platform;
  account: () => Pick<ReturnType<typeof userInfo>, "username" | "uid" | "shell">;
  isDevPath: (path: string, configRoot: string) => boolean;
  which: (name: string, env: Env) => string | null;
  run: RunChild;
  ask: (question: string) => Promise<string>;
  closeQuestions?: () => void;
  output: (line: string) => void;
  progress: (line: string) => void;
  launch: (argv: string[], env: Env) => void;
  /** Opens Claude Code's own sign-in on the terminal and resolves its exit code; absent where no terminal can take it. */
  signIn?: (claude: string, env: Env) => Promise<number>;
  background: (argv: string[], env: Env, cwd: string) => void;
};

const object = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const displayLine = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim();
const shellQuote = (word: string) => /^[\w@%+=:,./-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
const command = (argv: string[]) => argv.map(shellQuote).join(" ");
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const script = (skill: string, name: string) => join(skill, "Tools", name + ".ts");

function parseArgs(args: string[], env: Env, home: string) {
  const flags = new Set(["--yes", "--no-launch", "--json"]);
  const valued = new Set(["--config-root", "--answers", "--import-from"]);
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (values.has(flag)) throw new Error(`Repeated flag ${flag}`);
    if (flags.has(flag)) values.set(flag, "true");
    else if (valued.has(flag) && args[i + 1] && !args[i + 1].startsWith("--")) values.set(flag, args[++i]);
    else throw new Error(valued.has(flag) ? `${flag} needs a value` : `Unknown argument ${flag}`);
  }
  const root = values.get("--config-root");
  if (!root) throw new Error("--config-root is required");
  const absolute = (path: string) => resolve(expandPathFrom(path, home));
  const answers = values.get("--answers");
  const source = values.get("--import-from") ?? env.LIFEOS_IMPORT_FROM;
  return {
    root: absolute(root),
    answers: answers ? absolute(answers) : undefined,
    source: source ? absolute(source) : undefined,
    yes: values.has("--yes"),
    noLaunch: values.has("--no-launch"),
    json: values.has("--json"),
  };
}

function targetEnv(env: Env, root: string): Env {
  const target: Env = { ...env, CLAUDE_CONFIG_DIR: root, LIFEOS_DETECT_CONFIG_ROOT: root, LIFEOS_HARNESS: "claude-code" };
  delete target.CLAUDE_PLUGIN_ROOT;
  return target;
}

function paths(root: string, deps: Dependencies) {
  const lifeos = join(root, "LIFEOS");
  const memory = join(lifeos, "MEMORY");
  const user = join(lifeos, "USER");
  const defaultData = join(deps.home, ".config", "LIFEOS");
  const dataParent = resolve(expandPathFrom(deps.env.LIFEOS_CONFIG_DIR || defaultData, deps.home));
  const dataUser = join(dataParent, "USER");
  function checkDataHome() {
    const parent = realPathLoose(dataParent);
    const rel = relative(parent, realPathLoose(dataUser));
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
      throw new Error(`LifeOS data home ${dataUser} resolves outside the expected parent ${parent}.`);
    }
  }
  // The installer can replace each real directory with its configured USER-data link.
  function child(base: string, expected: string, relative: string): string {
    checkDataHome();
    assertInstallerPath(lifeos, root);
    const anchor = installerStat(base)?.isSymbolicLink() ? realPathLoose(base) : base;
    if (anchor !== base && anchor !== realPathLoose(expected)) throw new Error(`Unexpected link at ${base}`);
    const path = join(anchor, relative);
    assertInstallerPath(path, anchor);
    if (deps.isDevPath(path, root)) throw new Error(`${path} resolves into a LifeOS development tree`);
    return path;
  }
  return {
    lifeos,
    memory,
    checkDataHome,
    state: (name: string) => child(memory, join(dataUser, "MEMORY"), join("STATE", name)),
    user: (name: string) => child(user, dataUser, name),
    report: join(memory, "STATE", REPORT),
  };
}

function readSetupFile(path: string): string {
  const actual = realpathSync(path);
  for (const candidate of [path, actual]) {
    if (/(?:^|\/)(?:\.env(?:[./]|$)|\.credentials\.json$|credentials(?:\/|$))/i.test(candidate)) {
      throw new Error(`FirstRun cannot use an environment or credential file as setup input: ${path}`);
    }
  }
  if (!installerStat(actual)?.isFile()) throw new Error(`Expected a regular setup file at ${path}`);
  return readFileSync(actual, "utf8");
}

function readAnswers(path: string): Partial<Answers> {
  const parsed: unknown = JSON.parse(readSetupFile(path));
  const fields = object(parsed);
  if (parsed !== fields) throw new Error("The answers file must contain a JSON object.");
  const answer: Partial<Answers> = {};
  for (const key of ["principalName", "daName", "firstTask"] as const) {
    const value = fields[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new Error(`The answers file must give ${key} as a string.`);
    answer[key] = value;
  }
  return answer;
}

function validName(name: string): boolean {
  return [...name].length <= 40 && /^(?:\p{L}\p{M}*|\p{Nd}|[ .-])+$/u.test(name);
}

function fallbackName(name: string): string {
  const clean = [...name.replace(/[^\p{L}\p{M}\p{Nd} .-]+/gu, " ").replace(/(?<![\p{L}\p{M}])\p{M}+/gu, "")
    .replace(/ +/g, " ").trim()].slice(0, 40).join("").trim();
  return validName(clean) && /[\p{L}\p{Nd}]/u.test(clean) ? clean : "User";
}

async function collectAnswers(defaults: Pick<Answers, "principalName" | "daName">, saved: Partial<Answers>, yes: boolean, deps: Dependencies): Promise<Answers> {
  async function name(key: "principalName" | "daName", question: string): Promise<string> {
    const fallback = defaults[key];
    let answer = saved[key];
    while (true) {
      if (answer === undefined) answer = yes ? "" : await deps.ask(`${question} [${displayLine(fallback)}]`);
      const value = answer || fallback;
      if (validName(value) && value.trim()) return value.trim();
      if (yes) throw new Error(`Invalid ${key}. ${NAME_RULE} Supply a valid name with --answers.`);
      deps.progress(NAME_RULE);
      answer = undefined;
    }
  }
  const principalName = await name("principalName", "What should I call you?");
  const daName = await name("daName", `I'm called ${defaults.daName}. Keep that, or give me another name?`);
  const firstTask = saved.firstTask ?? (yes ? "" : await deps.ask("What do you want done first? [Just open LifeOS]"));
  return { principalName, daName, firstTask };
}

async function accountName(deps: Dependencies, account: ReturnType<Dependencies["account"]>, options: ChildOptions): Promise<string> {
  try {
    if (deps.platform === "darwin") {
      const result = await deps.run(["id", "-F"], options);
      if (result.exit === 0 && result.stdout.trim()) return result.stdout.trim();
    } else if (deps.platform === "linux") {
      const result = await deps.run(["getent", "passwd", String(account.uid)], options);
      if (result.exit === 0) {
        const fullName = result.stdout.split(":")[4]?.split(",")[0].trim();
        if (fullName) return fullName;
      }
    }
  } catch { /* A local name lookup is optional. */ }
  return account.username;
}

/** Edit the scalar identity keys in place and verify that every other TOML value survived. */
function setIdentity(path: string, answers: Answers, shippedName: string, timezone: string): string[] {
  const original = readSetupFile(path);
  const expected = object(Bun.TOML.parse(original));
  const da = object(expected.da);
  const changes: Record<string, Record<string, string | boolean>> = {
    principal: { name: answers.principalName, full_name: answers.principalName, timezone },
    da: { name: answers.daName, full_name: answers.daName },
  };
  if (answers.daName === shippedName || "confirmed" in da) changes.da.confirmed = answers.daName === shippedName;
  const removals = new Map<string, string[]>();
  const remove = (table: JsonObject, section: string, key: string) => {
    delete table[key];
    removals.set(section, [...(removals.get(section) ?? []), key]);
  };
  if ("fullName" in da) remove(da, "da", "fullName");
  const dropped: string[] = [];
  const checkVoiceIds = (table: JsonObject, section: string) => {
    for (const [key, value] of Object.entries(table)) {
      if (/^(?:voice_id|voiceId)$/.test(key)) {
        if (typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value)) continue;
        remove(table, section, key);
        dropped.push(`${section}.${key}`);
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        checkVoiceIds(object(value), `${section}.${key}`);
      }
    }
  };
  checkVoiceIds(da, "da");
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  let text = original;
  if (removals.size) {
    let section = "";
    text = text.split(/(?<=\n)/).filter((line) => {
      const header = /^[ \t]*\[([^\]]+)\][ \t]*(?:#.*)?\r?\n?$/.exec(line);
      if (header) section = header[1].split(".").map((part) => part.trim().replace(/^["']|["']$/g, "")).join(".");
      const key = /^[ \t]*["']?(\w+)["']?[ \t]*=/.exec(line)?.[1];
      return !key || !removals.get(section)?.includes(key);
    }).join("");
  }
  for (const [section, fields] of Object.entries(changes)) {
    const previous = expected[section];
    expected[section] = { ...object(previous), ...fields };
    const header = new RegExp(`^[ \\t]*\\[[ \\t]*(?:${section}|"${section}"|'${section}')[ \\t]*\\][ \\t]*(?:#[^\\r\\n]*)?\\r?$`, "m").exec(text);
    if (!header) {
      if (previous !== undefined) continue;
      text += newline + "[" + section + "]" + newline;
      text += Object.entries(fields).map(([key, value]) => `${key} = ${JSON.stringify(value)}${newline}`).join("");
      continue;
    }
    const end = header.index + header[0].length;
    if (end === text.length) text += newline;
    const start = text.indexOf("\n", end) + 1;
    const tail = text.slice(start);
    const next = /^[ \t]*\[\[?[^\r\n]+\]/m.exec(tail);
    let body = tail.slice(0, next?.index ?? tail.length);
    for (const [key, value] of Object.entries(fields)) {
      const setting = new RegExp(`^([ \\t]*(?:${key}|"${key}"|'${key}')[ \\t]*=[ \\t]*)(?:"(?:\\\\.|[^"\\\\\\r\\n])*"|'[^'\\r\\n]*'|true|false)([ \\t]*(?:#[^\\r\\n]*)?\\r?)$`, "m");
      if (setting.test(body)) body = body.replace(setting, (_match, lead, end) => lead + JSON.stringify(value) + end);
      else body = `${key} = ${JSON.stringify(value)}${newline}${body}`;
    }
    text = text.slice(0, start) + body + tail.slice(next?.index ?? tail.length);
  }
  try {
    if (!isDeepStrictEqual(Bun.TOML.parse(text), expected)) text = Bun.TOML.stringify(expected);
  } catch {
    text = Bun.TOML.stringify(expected);
  }
  if (!isDeepStrictEqual(Bun.TOML.parse(text), expected)) throw new Error(`Could not preserve the other TOML values in ${path}`);
  if (text !== original) atomicWriteText(path, text);
  return dropped;
}

function aliasLine(name: string, argv: string[]): string {
  const quote = (path: string) => '"' + path.replace(/["\\$`]/g, "\\$&") + '"';
  const body = `bun ${quote(argv[1])} -s ${quote(argv[3])}`;
  return `alias ${name}='${body.replaceAll("'", "'\\''")}'`;
}

function wireShell(argv: string[], root: string, deps: Dependencies, shell: string | null): { status: Status; detail: string } {
  const name = basename(deps.env.SHELL || shell || "");
  function read(path: string): string {
    return installerStat(path) ? readSetupFile(path) : "";
  }
  function backup(path: string, content: string): void {
    if (deps.isDevPath(path, root)) throw new Error(`Shell startup path resolves into a LifeOS development tree: ${path}`);
    if (existsSync(path)) atomicWriteText(`${realpathSync(path)}.lifeos-backup-${randomUUID()}`, content, 0o600);
  }

  const pointsAtLauncher = (line: string) => line.includes("LIFEOS/TOOLS/lifeos.ts") && !line.includes("WORKFLOWS/Actions/lifeos.ts");
  if (name === "fish") {
    const directory = join(deps.env.XDG_CONFIG_HOME || join(deps.home, ".config"), "fish");
    const rc = join(directory, "config.fish");
    const file = join(directory, "functions", "lifeos.fish");
    const before = read(file);
    if (before.split("\n").some(pointsAtLauncher) || read(rc).split("\n").some((line) => /^\s*alias\s+lifeos(?:\s|=)/.test(line) && pointsAtLauncher(line))) {
      return { status: "skipped", detail: "The lifeos command already points at the launcher." };
    }
    // This is the function that fish's alias plus funcsave installs.
    const fishQuote = (path: string) => "'" + path.replace(/[\\']/g, "\\$&") + "'";
    const line = `bun ${fishQuote(argv[1])} -s ${fishQuote(argv[3])}`;
    backup(rc, read(rc));
    backup(file, before);
    atomicWriteText(existsSync(file) ? realpathSync(file) : file, `function lifeos\n    ${line} $argv\nend\n`);
    return { status: "ok", detail: `${file} uses ${line}` };
  }
  if (name !== "zsh" && name !== "bash") {
    return { status: "skipped", detail: `Open LifeOS with ${command(argv)}` };
  }
  const rc = name === "zsh" ? join(deps.env.ZDOTDIR || deps.home, ".zshrc") : join(deps.home, ".bashrc");
  const before = read(rc);
  const lines = before.split("\n");
  const current = lines.findLast((line) => /^\s*alias\s+lifeos=/.test(line));
  const aliases = new Set<string>();
  if (!current || !pointsAtLauncher(current) && !current.includes("WORKFLOWS/Actions/lifeos.ts") && !current.includes("CONSTITUTION")) {
    aliases.add("lifeos");
  }
  const updated = lines.map((line) => {
    if (/^\s*alias\s+pai=/.test(line) && /\/PAI\/|&&\s*claude/.test(line) && !/CONSTITUTION|WORKFLOWS\/Actions\/lifeos\.ts/.test(line)) {
      aliases.add("pai");
      return `# Repointed by LifeOS setup: ${line}`;
    }
    return line;
  });
  if (aliases.size === 0) return { status: "skipped", detail: "The existing lifeos alias was kept." };
  const additions = [...aliases].map((alias) => aliasLine(alias, argv));
  backup(rc, before);
  const body = updated.join("\n");
  atomicWriteText(existsSync(rc) ? realpathSync(rc) : rc, body + (body && !body.endsWith("\n") ? "\n" : "") + additions.join("\n") + "\n");
  return { status: "ok", detail: additions.join(", ") };
}

class StepFailure extends Error {}

async function recordStep(report: Report, name: string, deps: Dependencies, run: () => Promise<Omit<Step, "name">> | Omit<Step, "name">, optional = false): Promise<Step> {
  let result: Omit<Step, "name">;
  try { result = await run(); }
  catch (error) { result = { status: "failed", detail: errorMessage(error) }; }
  const step = { name, ...result };
  const previous = report.steps.findIndex((s) => s.name === name && s.status === "pending");
  if (previous < 0) report.steps.push(step);
  else report.steps[previous] = step;
  const mark = step.status === "failed" ? "✗" : "✓";
  deps.progress(`${name}${step.detail ? " — " + displayLine(step.detail) : ""} ${mark}`);
  if (step.status === "failed" && !optional) throw new StepFailure(step.detail || `${name} failed`);
  return step;
}

function childStep(deps: Dependencies, argv: string[], options: ChildOptions, json = true): Promise<Omit<Step, "name">> {
  return deps.run(argv, options).then(({ exit, stdout, stderr }) => {
    let report: unknown;
    if (json) {
      try { report = JSON.parse(stdout); }
      catch {
        if (exit === 0) return { status: "failed", exit, detail: "Expected a JSON report from the tool." };
      }
    } else if (stdout.trim()) {
      report = stdout.trim().slice(0, 500);
    }
    if (exit === 0 && object(report).ok !== false) return { status: "ok", exit, report };
    const error = object(report).error;
    const detail = typeof error === "string" ? error : stderr.trim().slice(-500);
    return { status: "failed", exit, report, detail: detail || `Tool exited ${exit}` };
  });
}

function runBun(path: string, ...args: string[]): string[] {
  return ["bun", "--no-env-file", path, ...args];
}

// DeployComponents names its launchd components after the shipped registry rows, so a decline may name any runnable
// row's short name; status --json supplies which of them are core (moved-to-Workflow rows included, marked `workflow`).
const SERVICE_COMPONENTS = `
const { SERVICES } = await import(process.argv[1]);
const runnable = SERVICES.filter(({ install }) => typeof install === "string" && !install.trimStart().startsWith("#"));
console.log(JSON.stringify(runnable.map(({ label }) => label)));
`;

function reportMarkdown(report: Report): string {
  const lines = [`# LifeOS first run — ${report.ok ? "setup complete" : "setup failed"}`, ""];
  for (const step of report.steps) {
    lines.push(`- ${step.name} — ${step.status}${step.detail ? " · " + displayLine(step.detail) : ""}`);
  }
  if (report.error) lines.push("", displayLine(report.error));
  if (report.deferred.length) lines.push("", `Deferred · ${report.deferred.map(displayLine).join(", ")}`);
  if (report.declines.requested.length) {
    lines.push("", `Declines honoured · ${report.declines.honoured.map(displayLine).join(", ") || "none confirmed"}`);
  }
  if (report.importStaged) {
    lines.push("", "Import staged — one step left", ...report.importStaged.summary.map((line) => "- " + displayLine(line)), "", displayLine(report.importStaged.nextStep));
  }
  return lines.join("\n") + "\n";
}

function writeReport(target: ReturnType<typeof paths>, report: Report): void {
  atomicWriteJSON(target.state(REPORT), report, 0o600);
  atomicWriteText(target.state("first-run-report.md"), reportMarkdown(report), 0o600);
}

async function runHealth(report: Report, target: ReturnType<typeof paths>, options: ChildOptions, deps: Dependencies): Promise<void> {
  const check = async (name: string, argv: string[], timeoutMs: number) => {
    await recordStep(report, name, deps, () => childStep(deps, argv, { ...options, timeoutMs }), true);
  };
  await Promise.all([
    check("Doctor", runBun(join(target.lifeos, "TOOLS", "Doctor.ts"), "--json", "--config-root", report.configRoot), 60_000),
    check("PulseHealth", runBun(script(deps.skillRoot, "PulseHealth"), "audit", "--json", "--config-root", report.configRoot), 30_000),
  ]);
  writeReport(target, report);
}

function removeAnswerBackup(target: ReturnType<typeof paths>, raw: unknown, saved: Answers): void {
  const link = object(raw);
  if (!Array.isArray(link.steps)) return;
  const step = link.steps.map(object).find(({ name }) => name === "LinkUser");
  const backup = object(object(step?.report).memory).backup;
  if (typeof backup !== "string" || !backup.startsWith(target.memory + ".pre-link-backup-")) return;
  if (!/^\d+$/.test(backup.slice(target.memory.length + ".pre-link-backup-".length))) return;
  const file = join(backup, "STATE", ANSWERS);
  assertInstallerPath(file, target.lifeos);
  if (existsSync(file) && isDeepStrictEqual(readAnswers(file), saved)) unlinkSync(file);
}

export async function firstRun(argv: string[], deps: Dependencies): Promise<number> {
  const preflight = (message: string) => {
    deps.progress(displayLine(message));
    return 2;
  };
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    deps.output(USAGE);
    return 0;
  }
  let consent: string;
  try {
    consent = renderConsent();
    if (!ackMatches(deps.env.LIFEOS_CONSENT_ACK, consent)) return preflight("LifeOS setup requires a matching LIFEOS_CONSENT_ACK. Run the installer to review and accept the consent.");
  } catch (error) {
    return preflight(`Could not verify the LifeOS consent. ${errorMessage(error)}`);
  }
  let args: ReturnType<typeof parseArgs>;
  try { args = parseArgs(argv, deps.env, deps.home); }
  catch (error) { return preflight(`${errorMessage(error)}. Usage · ${USAGE}`); }

  const { root } = args;
  const target = paths(root, deps);
  const env = targetEnv(deps.env, root);
  const childOptions = { cwd: deps.skillRoot, env, timeoutMs: 15_000 };
  const tools = (name: string, ...flags: string[]) => runBun(script(deps.skillRoot, name), ...flags, "--config-root", root);
  const launcher = ["bun", join(target.lifeos, "TOOLS", "lifeos.ts"), "-s", join(target.lifeos, "CONSTITUTION.md")];
  const open = (argv: string[]) => `CLAUDE_CONFIG_DIR=${shellQuote(root)} ${command(argv)}`;
  const rerun = [
    `LIFEOS_CONSENT_ACK=sha256:${consentSha(consent)}`,
    ...(env.LIFEOS_DECLINE ? [`LIFEOS_DECLINE=${shellQuote(env.LIFEOS_DECLINE)}`] : []),
    command([...runBun(script(deps.skillRoot, "FirstRun"), "--config-root", root),
      ...(args.yes ? ["--yes"] : []), ...(args.answers ? ["--answers", args.answers] : []),
      ...(args.source ? ["--import-from", args.source] : []), ...(args.noLaunch ? ["--no-launch"] : []),
      ...(args.json ? ["--json"] : [])]),
  ].join(" ");
  const report: Report = {
    ok: false, configRoot: root, steps: [], deferred: [], importStaged: null,
    declines: { requested: [], honoured: [] }, launch: "blocked",
  };

  let timezone: string;
  let names: string[] = [];
  let core: string[] = [];
  let declineStatuslineFeature = false;
  try {
    const unsafe = unsafeConfigRootReason(deps.home, root);
    if (unsafe) return preflight(unsafe);
    target.checkDataHome();
    const detection = await childStep(deps, tools("DetectEnv", "--json"), childOptions);
    if (detection.status === "failed") return preflight(`DetectEnv failed. ${detection.detail}`);
    const detected = object(detection.report);
    if (detected.isDevTree === true || deps.isDevPath(root, root)) return preflight(`LifeOS setup refuses a development tree at ${root}.`);
    if (typeof detected.timezone !== "string" || !detected.timezone) return preflight("DetectEnv did not report the OS timezone.");
    timezone = detected.timezone;

    if (existsSync(target.user("CONFIG/onboarding.json"))) {
      report.ok = true;
      report.launch = "already-set-up";
      report.command = open(launcher);
      deps.output(args.json ? JSON.stringify(report, null, 2) : `LifeOS is already set up. Open it with lifeos or run ${report.command}`);
      return 0;
    }
    report.steps.push({ name: "DetectEnv", ...detection });
    deps.progress("DetectEnv ✓");

    const requested = [...new Set((env.LIFEOS_DECLINE ?? "").split(",").map((name) => name.trim()).filter(Boolean))];
    names = [...new Set(requested.map(canonicalDecline))];
    let serviceReport: unknown;
    if (names.length) {
      const serviceScript = servicesTool(root, deps.skillRoot);
      if (!serviceScript) return preflight("The LifeOS payload is missing Services.ts. Run the installer again to fetch the full release.");
      const [status, components] = await Promise.all([
        childStep(deps, runBun(serviceScript, "status", "--json", "--config-root", root), childOptions),
        childStep(deps, ["bun", "--no-env-file", "--eval", SERVICE_COMPONENTS, serviceScript, "--config-root", root], childOptions),
      ]);
      if (status.status === "failed" || components.status === "failed") return preflight("The service registry could not be read before validating LIFEOS_DECLINE.");
      const services = parseServiceRows(JSON.stringify(status.report));
      core = coreLabels(services);
      const known = new Set([...core, ...core.map(shortName), ...strings(components.report).map(shortName),
        ...NON_LAUNCHD_COMPONENTS, ...componentSelection(undefined, []), ...BOOTSTRAP_DECLINES, "hooks", "lifeos"]);
      const unknown = names.filter((name) => !known.has(name));
      if (unknown.length) return preflight(`Unknown LIFEOS_DECLINE ${unknown.join(", ")}. Known names · ${[...known].sort().join(", ")}`);
      serviceReport = { status: status.report, components: components.report, known: [...known].sort() };
    }
    report.declines.requested = requested;
    declineStatuslineFeature = names.some((name) => name === "statusline-weather" || name === "statusline-refresh");
    report.steps.push({
      name: "Validate declines", status: "ok", report: serviceReport,
      ...(declineStatuslineFeature ? { detail: "The statusline component is skipped to honour the weather or refresher decline." } : {}),
    });
    deps.progress("Validate declines ✓");

    let inference = await childStep(deps, tools("DetectInference"), childOptions);
    const claudeBin = deps.which("claude", env);
    if (!claudeBin) {
      return preflight(`Claude Code is missing from PATH. Run curl -fsSL https://claude.ai/install.sh | bash, then export PATH="$HOME/.local/bin:$PATH". Re-run ${rerun}`);
    }
    if (inference.status === "failed") return preflight(`DetectInference failed. ${inference.detail}. Re-run ${rerun}`);
    let claude = object(object(object(inference.report).detected).claude);
    // A first run on a terminal signs in here rather than stopping; the questions wait until the login is there.
    if (claude.loggedIn !== true && !args.yes && deps.signIn) {
      deps.progress("Claude Code is not signed in on this machine. Opening its sign-in; setup continues after it.");
      if (await deps.signIn(claudeBin, env) === 0) {
        inference = await childStep(deps, tools("DetectInference"), childOptions);
        if (inference.status === "failed") return preflight(`DetectInference failed. ${inference.detail}. Re-run ${rerun}`);
        claude = object(object(object(inference.report).detected).claude);
      }
    }
    if (claude.loggedIn !== true) return preflight(`Claude Code is signed out. Run CLAUDE_CONFIG_DIR=${shellQuote(root)} claude auth login. Re-run ${rerun}`);
    report.steps.push({ name: "DetectInference (dry run)", ...inference });
    deps.progress("DetectInference (dry run) ✓");
  } catch (error) {
    return preflight(errorMessage(error));
  }

  let answers: Answers | undefined;
  let savedAnswers = false;
  let temp: string | undefined;
  let setupStarted = false;
  let wroteNote = false;
  try {
    const account = deps.account();
    const old = target.state(ANSWERS);
    const saved = existsSync(old) ? readAnswers(old) : args.answers ? readAnswers(args.answers) : {};
    const template = join(deps.skillRoot, "install", "USER", TEMPLATE);
    assertInstallerPath(template, deps.skillRoot);
    const shippedName = object(object(Bun.TOML.parse(readSetupFile(template))).da).name;
    if (typeof shippedName !== "string" || !validName(shippedName)) throw new Error(`The shipped DA name in ${template} is invalid. ${NAME_RULE}`);
    const savedPrincipal = saved.principalName;
    const principalName = savedPrincipal && validName(savedPrincipal)
      ? savedPrincipal
      : fallbackName(await accountName(deps, account, { ...childOptions, timeoutMs: 5000 }));
    answers = await collectAnswers({ principalName, daName: shippedName }, saved, args.yes, deps);
    deps.closeQuestions?.();

    const response = answers;
    await recordStep(report, "Save answers", deps, () => {
      atomicWriteJSON(target.state(ANSWERS), response, 0o600);
      savedAnswers = true;
      return { status: "ok" };
    });

    const serviceDeclines = [...new Set(names.map((name) => toLabel(name, core)).filter((label) => core.includes(label)))];
    const componentDeclines = names.filter((name) => !["shell-alias", "hooks"].includes(name) && !serviceDeclines.includes(toLabel(name, core)));
    // DeployComponents installs the statusline and its refresher together.
    const components = componentSelection(undefined, core.map(shortName)).filter((component) =>
      !names.includes(component) && !(declineStatuslineFeature && component === "statusline"));
    const installFlags = [
      "--yes", "--json",
      ...(serviceDeclines.length ? ["--decline-services", serviceDeclines.join(",")] : []),
      ...(componentDeclines.length ? ["--components", components.join(",")] : []),
      ...(names.includes("hooks") ? ["--no-hooks"] : []),
    ];
    setupStarted = true;
    await recordStep(report, "InstallAll", deps, async () => {
      const result = await childStep(deps, tools("InstallAll", ...installFlags), { ...childOptions, timeoutMs: 3_600_000 });
      // LinkUser can move MEMORY and leave a backup. Keep one private retry copy at the new path.
      if (!existsSync(target.state(ANSWERS))) atomicWriteJSON(target.state(ANSWERS), response, 0o600);
      removeAnswerBackup(target, result.report, response);
      const installed = object(result.report);
      const declined = strings(object(installed.services).declined);
      const installedComponents = strings(installed.components);
      const steps = Array.isArray(installed.steps) ? installed.steps.map(object) : [];
      report.declines.honoured = report.declines.requested.filter((requested) => {
        const name = canonicalDecline(requested);
        if (name === "shell-alias") return false;
        if (name === "hooks") return steps.some((step) => step.name === "InstallHooks" && step.status === "skipped");
        if (name === "statusline-weather" || name === "statusline-refresh") return result.status === "ok" && !installedComponents.includes("statusline");
        const label = toLabel(name, core);
        return core.includes(label) ? declined.includes(label) : result.status === "ok" && !installedComponents.includes(name);
      });
      return result;
    });

    await recordStep(report, "DetectInference (apply)", deps, () => childStep(deps, tools("DetectInference", "--apply"), childOptions));

    let fromVersion: unknown;
    await recordStep(report, "ImportPrevious", deps, async () => {
      if (!args.source) return { status: "skipped", detail: IMPORT_LATER };
      const result = await childStep(deps, tools("ImportPrevious", "--from", args.source, "--apply", "--json"), { ...childOptions, timeoutMs: 600_000 });
      const imported = object(result.report);
      fromVersion = object(imported.from).version;
      // ImportPrevious quarantines: --apply stages the backup and nothing is live until the principal's yes runs
      // --activate --all-reviewed. Migrating now would migrate nothing, so Migrate waits for that activation.
      const staging = object(imported.staging);
      const counts = object(imported.counts);
      const staged = typeof staging.id === "string" && (Number(counts.files) > 0 || object(imported.env).staged === true);
      if (staged) {
        const id = staging.id as string;
        const self = (name: string) => command(runBun(script(deps.skillRoot, name)));
        const migrate = typeof fromVersion === "string" && fromVersion ? `${self("Migrate")} --from ${fromVersion} --apply --config-root ${shellQuote(root)}` : `${self("Migrate")} --from 0.0.0 --config-root ${shellQuote(root)} (a preview; the import reported no version)`;
        report.importStaged = {
          staging: id,
          summary: strings(imported.summary),
          nextStep: `Review the summary (to see the names in a category, run ${self("ImportPrevious")} --show <category> --config-root ${shellQuote(root)} in your own terminal), then one yes runs ${self("ImportPrevious")} --activate --all-reviewed --config-root ${shellQuote(root)}, then ${migrate}.`,
        };
      }
      return result;
    });
    if (report.importStaged) deps.progress(`Import staged for review — ${report.importStaged.summary.map(displayLine).join("; ")}. One step left: ${displayLine(report.importStaged.nextStep)}`);
    await recordStep(report, "Migrate", deps, () => report.importStaged
      ? { status: "skipped", detail: "The import is staged for review; Migrate runs after --activate --all-reviewed." }
      : typeof fromVersion === "string" && fromVersion
        ? childStep(deps, tools("Migrate", "--from", fromVersion, "--apply"), { ...childOptions, timeoutMs: 300_000 })
        : { status: "skipped", detail: args.source ? "The import reported no version." : "No previous install was imported." });

    await recordStep(report, "Write identity", deps, () => {
      const dropped = setIdentity(target.user(TEMPLATE), response, shippedName, timezone);
      return { status: "ok", ...(dropped.length ? { detail: `Dropped invalid voice IDs at ${dropped.join(", ")}` } : {}) };
    });
    await recordStep(report, "RenderIdentity", deps, () => childStep(deps, tools("RenderIdentity", "--apply", "--strict", "--json"), { ...childOptions, timeoutMs: 300_000 }));

    const defer = await recordStep(report, "InterviewScan", deps, () => childStep(deps,
      runBun(join(target.lifeos, "TOOLS", "InterviewScan.ts"), "--config-root", root, "--defer", "phase0"), { ...childOptions, cwd: root }));
    report.deferred = strings(object(defer.report).deferred);

    await recordStep(report, "Shell command", deps, () => {
      if (!names.includes("shell-alias")) return wireShell(launcher, root, deps, account.shell);
      report.declines.honoured = report.declines.requested.filter((name) => canonicalDecline(name) === "shell-alias" || report.declines.honoured.includes(name));
      return { status: "skipped", detail: `Declined. Open LifeOS with ${open(launcher)}` };
    });

    await recordStep(report, "StartupContext", deps, () => childStep(deps,
      runBun(join(target.lifeos, "TOOLS", "StartupContext.ts"), "write", "--config-root", root), { ...childOptions, cwd: root }, false));

    if (response.firstTask !== "") {
      const filename = `first-prompt-${randomUUID()}.txt`;
      temp = target.state(filename);
      atomicWriteText(temp, response.firstTask, 0o600);
      launcher.push("--first-prompt-file", join(target.memory, "STATE", filename));
    }
    atomicWriteText(target.state(NOTE), FIRST_RUN_NOTE, 0o600);
    wroteNote = true;
    report.launch = args.noLaunch ? "manual" : "ready";
    report.command = open(launcher);
    report.ok = true;
    for (const name of ["Doctor", "PulseHealth"]) report.steps.push({ name, status: "pending" });
    writeReport(target, report);

    if (args.noLaunch) {
      try { await runHealth(report, target, { ...childOptions, cwd: root }, deps); }
      catch (error) { deps.progress(`Health report — ${displayLine(errorMessage(error))} ✗`); }
    } else {
      try {
        deps.background(runBun(script(deps.skillRoot, "FirstRun"), "--audit-report", root), env, deps.skillRoot);
      } catch (error) {
        for (const pending of report.steps.filter(({ status }) => status === "pending")) {
          pending.status = "not-run";
          pending.detail = errorMessage(error);
        }
        try { writeReport(target, report); } catch { /* A health report write must not gate launch. */ }
      }
    }
    unlinkSync(target.state(ANSWERS));
    if (args.json) deps.output(JSON.stringify(report, null, 2));
    else if (args.noLaunch) deps.output(report.command);
    else deps.progress(`Setup complete. Report · ${target.report}`);
    if (!args.noLaunch) deps.launch(launcher, env);
    return 0;
  } catch (error) {
    report.ok = false;
    report.launch = "blocked";
    delete report.command;
    report.error = errorMessage(error);
    try {
      if (temp && existsSync(temp)) unlinkSync(temp);
      if (savedAnswers) {
        const savedPath = target.state(ANSWERS);
        if (!existsSync(savedPath)) atomicWriteJSON(savedPath, answers, 0o600);
      }
      if (setupStarted) {
        // InterviewScan or ImportPrevious can create this marker. An incomplete setup must remain retryable.
        const onboarding = target.user("CONFIG/onboarding.json");
        if (existsSync(onboarding)) unlinkSync(onboarding);
        if (wroteNote) unlinkSync(target.state(NOTE));
      }
    } catch (cleanupError) { deps.progress(`Retry state — ${displayLine(errorMessage(cleanupError))} ✗`); }
    if (!(error instanceof StepFailure)) deps.progress(`First run — ${displayLine(report.error)} ✗`);
    if (savedAnswers) {
      for (const name of ["InstallAll", "DetectInference (apply)", "ImportPrevious", "Migrate", "Write identity", "RenderIdentity", "InterviewScan", "Shell command", "StartupContext", "Doctor", "PulseHealth"]) {
        if (!report.steps.some((step) => step.name === name)) report.steps.push({ name, status: "not-run" });
      }
      try { writeReport(target, report); }
      catch (reportError) { deps.progress(`Could not write ${target.report} — ${displayLine(errorMessage(reportError))}`); }
      deps.progress(`Report · ${target.report}`);
    }
    deps.progress(`Re-run ${rerun}`);
    if (args.json) deps.output(JSON.stringify(report, null, 2));
    return 1;
  }
}

async function spawnChild(argv: string[], options: ChildOptions): Promise<ChildResult> {
  const { cwd, env, timeoutMs } = options;
  const child = Bun.spawn(argv, { cwd, env, timeout: timeoutMs, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { exit, stdout, stderr };
}

function cliDependencies() {
  let terminal: ReturnType<typeof createInterface> | undefined;
  let lines: AsyncIterator<string> | undefined;
  const deps: Dependencies = {
    env: process.env,
    home: homedir(),
    skillRoot: SKILL_ROOT,
    platform: process.platform,
    account: userInfo,
    isDevPath: (path, root) => findDevWriteViolation([path], [root]) !== null,
    which: (name, env) => Bun.which(name, { PATH: env.PATH }),
    run: spawnChild,
    async ask(question) {
      if (!process.stdin.isTTY) throw new Error("A terminal is required to answer setup questions. Use --yes or provide every answer with --answers.");
      terminal ??= createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      lines ??= terminal[Symbol.asyncIterator]();
      process.stderr.write(question + " ");
      const result = await lines.next();
      if (result.done) throw new Error("The terminal closed before setup received an answer.");
      return result.value;
    },
    closeQuestions: () => terminal?.close(),
    output: (line) => { writeSync(process.stdout.fd, line + "\n"); },
    progress: (line) => console.error(line),
    launch(argv, env) {
      terminal?.close();
      process.execve(process.execPath, argv, env);
    },
    ...(process.stdin.isTTY ? {
      async signIn(claude: string, env: Env) {
        const child = Bun.spawn([claude, "auth", "login"], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit", timeout: 900_000 });
        return await child.exited;
      },
    } : {}),
    background(argv, env, cwd) {
      Bun.spawn(argv, { env, cwd, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
    },
  };
  return { deps, close: () => terminal?.close() };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const { deps, close } = cliDependencies();
  try {
    // This helper finishes the reports independently once the foreground process hands off the terminal.
    if (args.length === 2 && args[0] === "--audit-report" && ackMatches(deps.env.LIFEOS_CONSENT_ACK)) {
      const root = resolve(args[1]);
      const target = paths(root, deps);
      const report = JSON.parse(readFileSync(target.state(REPORT), "utf8")) as Report;
      if (report.configRoot === root && report.ok && report.launch === "ready") {
        await runHealth(report, target, { cwd: root, env: targetEnv(deps.env, root), timeoutMs: 60_000 }, deps);
      }
    } else process.exitCode = await firstRun(args, deps);
  } finally {
    close();
  }
}

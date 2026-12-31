import { createHash } from "node:crypto";
import { isAbsolute, posix } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import type { Runner } from "./act";
import type { Unit } from "./ledger";

type Requirement = "fail-before" | "local-app" | "hosted-walk";
type DeployConfig = {
  production?: "default-branch";
  check: string;
  timeoutMs: number;
  files?: string[];
  matrix?: string;
  requiredPaths?: string[];
  /** Production hosts. A deployment walk counts only on one of them. */
  hosts?: string[];
};
/** `appWrites`: addresses the app posts to by itself, such as a session renewal. One ending in a slash covers everything under it. */
type WalkWrites = { stagingHosts: string[]; forbidden: string[]; appWrites?: string[] };
/** The machine running `fleet orchestrate`. */
export const PRINCIPAL_MACHINE = "principal-machine";
type HostedWalk = { command?: string[]; tool?: string; signIn?: "none" | "principal-session"; timeoutMs?: number; minIdleSec?: number };
export type ProofConfig = {
  walkWrites?: WalkWrites;
  uiPaths?: string[];
  uiIssue?: string;
  classes: Record<string, Requirement>;
  rules: { class: string; paths?: string[]; issue?: string; signals?: string; allPaths?: boolean; walkOnly?: boolean }[];
  defaultClass?: string;
  deploy?: DeployConfig;
  localApp?: { paths: string[]; command: string[] };
  /** Where each requirement's proof runs: `auto` or a roster machine for box kinds, the principal machine for a hosted walk. */
  lanes?: Partial<Record<Requirement, string>>;
  hostedWalk?: HostedWalk;
  /** What a walk that cannot run does: ask the principal once, or leave closure manual. */
  unavailable?: "park" | "manual";
  /** What proves a fix no read-only walk can show: `test` takes the merged PR's fail-before test, `walk` (the default) keeps waiting. */
  notVisible?: "test" | "walk";
};

/** A walk holds the shared browser slot this long, so no walk command may run longer. */
export const WALK_SLOT_MS = 30 * 60_000;
export const WALK_TIMEOUT_MS = 10 * 60_000;
/** A walk command is stopped this long before its slot lapses, so its outcome is recorded while the walk still holds the slot. */
export const WALK_MARGIN_MS = 5 * 60_000;
export const walkTimeout = (cfg?: HostedWalk) => Math.min(cfg?.timeoutMs ?? WALK_TIMEOUT_MS, WALK_SLOT_MS - WALK_MARGIN_MS);
export const walkTool = (cfg?: ProofConfig) => cfg?.hostedWalk?.tool ?? "browser";

/** Box kinds run on `auto` unless a lane names a machine. A hosted walk has no default. */
export function proofHost(cfg: ProofConfig, need: Requirement): string | undefined {
  return cfg.lanes?.[need] ?? (need === "hosted-walk" ? undefined : "auto");
}

const relativePath = (p: string) => p.split("/").every(part => /^[\w@.-]+$/.test(part) && ![".", "..", ".git"].includes(part));
const globs = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(p =>
  typeof p === "string" && p.trim() && !p.startsWith("/") && !p.split("/").includes("..") && new Bun.Glob(p));
const matches = (patterns: string[], path: string) => patterns.some(p => new Bun.Glob(p).match(path));
/** Whether `file` is a `macTests` test the change leaves alone. One the change adds or edits still has to prove itself like any other. */
export const leftForMac = (macTests: string[] | undefined, file: string, changed: string[]) =>
  !!macTests && matches(macTests, file) && !changed.includes(file);

export function checkedProof(value: unknown): ProofConfig {
  const cfg = value as ProofConfig;
  const map = (v: unknown, keys?: string[]) => v && typeof v === "object" && !Array.isArray(v) &&
    (!keys || Object.keys(v).every(k => keys.includes(k)));
  invariant(!(map(cfg) && Object.hasOwn(cfg, "hostedLane")), 'proof.hostedLane is replaced by proof.lanes["hosted-walk"]');
  invariant(map(cfg, ["classes", "rules", "defaultClass", "deploy", "localApp", "lanes", "hostedWalk", "unavailable", "notVisible", "walkWrites", "uiPaths", "uiIssue"]) && map(cfg.classes) &&
    Object.entries(cfg.classes).every(([k, v]) => /^[\w-]+$/.test(k) && ["fail-before", "local-app", "hosted-walk"].includes(v)) &&
    Array.isArray(cfg.rules), "Invalid proof classes or rules");
  const known = (name: string) => typeof name === "string" && Object.hasOwn(cfg.classes, name);
  invariant(cfg.defaultClass === undefined || known(cfg.defaultClass), "Unknown proof defaultClass");
  for (const r of cfg.rules) {
    invariant(map(r, ["class", "paths", "issue", "signals", "allPaths", "walkOnly"]) && known(r.class) &&
      (r.paths || r.issue || r.signals) && (r.paths === undefined || globs(r.paths)) &&
      (r.allPaths === undefined || (typeof r.allPaths === "boolean" && r.paths)) &&
      (r.walkOnly === undefined || (typeof r.walkOnly === "boolean" && cfg.classes[r.class] === "hosted-walk")), "Invalid proof rule");
    for (const re of [r.issue, r.signals]) if (re !== undefined)
      invariant(typeof re === "string" && re.trim() && new RegExp(re, "i"), "Invalid proof pattern");
  }
  invariant(cfg.uiPaths === undefined || globs(cfg.uiPaths), "Invalid UI paths");
  invariant(cfg.uiIssue === undefined || (typeof cfg.uiIssue === "string" && cfg.uiIssue.trim() && new RegExp(cfg.uiIssue, "i")), "Invalid UI pattern");
  const host = (v: unknown) => typeof v === "string" && /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(v);
  const writes = cfg.walkWrites;
  if (writes !== undefined) {
    invariant(map(writes, ["stagingHosts", "forbidden", "appWrites"]) && Array.isArray(writes.stagingHosts) &&
      writes.stagingHosts.length && writes.stagingHosts.every(host) && Array.isArray(writes.forbidden) &&
      writes.forbidden.every(v => host(v) || (typeof v === "string" && /^\/[\w./-]*$/.test(v) &&
        !v.includes("//") && !v.split("/").some(p => p === "." || p === ".."))) &&
      (writes.appWrites === undefined || (Array.isArray(writes.appWrites) && writes.appWrites.every(v => typeof v === "string" &&
        /^https:\/\/[a-z0-9.-]+\/[\w./-]+$/.test(v) && new URL(v).href === v && !new URL(v).pathname.includes("//")))), "Invalid walk write settings");
  }
  const d = cfg.deploy;
  if (d !== undefined) {
    invariant(map(d, ["production", "check", "timeoutMs", "files", "matrix", "requiredPaths", "hosts"]) &&
      (d.production === undefined || d.production === "default-branch") &&
      typeof d.check === "string" && d.check.trim() && !/[{}\r\n]/.test(d.check.replaceAll("{worker}", "")) &&
      Number.isSafeInteger(d.timeoutMs) && d.timeoutMs > 0 &&
      (d.files === undefined || (Array.isArray(d.files) && d.files.every(p => typeof p === "string" && /^[\w.-]+\.(jsonc?|toml)$/.test(p)))) &&
      (d.matrix === undefined || (typeof d.matrix === "string" && relativePath(d.matrix))) &&
      (d.requiredPaths === undefined || globs(d.requiredPaths)) &&
      (d.hosts === undefined || (Array.isArray(d.hosts) && d.hosts.length > 0 && d.hosts.every(host))), "Invalid proof deploy settings");
    invariant(cfg.lanes?.["hosted-walk"] === undefined || d.hosts !== undefined,
      `proof.deploy.hosts is required with lanes["hosted-walk"]: list the production hosts a deployment walk may confirm. ` +
      "Without them no walk can confirm a deployment, and every unconfirmed deployment would ask the principal");
  }
  const app = cfg.localApp;
  if (app !== undefined) invariant(map(app, ["paths", "command"]) && globs(app.paths) && Array.isArray(app.command) &&
    app.command.length && app.command.every(arg => typeof arg === "string" && /^[\w@./=-]+$/.test(arg)) &&
    relativePath(app.command[0]!), "Invalid localApp wrapper command");
  const walk = cfg.hostedWalk;
  if (walk !== undefined) invariant(map(walk, ["command", "tool", "signIn", "timeoutMs", "minIdleSec"]) &&
    (walk.command === undefined || (Array.isArray(walk.command) && walk.command.length > 0 &&
      walk.command.every(arg => typeof arg === "string" && !arg.includes("\0")) && isAbsolute(walk.command[0]!))) &&
    (walk.tool === undefined || (typeof walk.tool === "string" && /^[\w][\w .-]{0,39}$/.test(walk.tool))) &&
    (walk.signIn === undefined || walk.signIn === "none" || walk.signIn === "principal-session") &&
    (walk.timeoutMs === undefined || (Number.isSafeInteger(walk.timeoutMs) && walk.timeoutMs > 0 && walk.timeoutMs <= WALK_SLOT_MS)) &&
    (walk.minIdleSec === undefined || (Number.isSafeInteger(walk.minIdleSec) && walk.minIdleSec >= 0)),
  "Invalid hostedWalk settings: an absolute command argv, a tool label, signIn none or principal-session, timeoutMs up to 30 minutes, minIdleSec");
  const lanes = cfg.lanes;
  invariant(walk?.signIn !== "principal-session" || lanes?.["hosted-walk"] === PRINCIPAL_MACHINE,
    `hostedWalk.signIn principal-session needs lanes["hosted-walk"] set to ${PRINCIPAL_MACHINE}`);
  if (lanes !== undefined) invariant(map(lanes, ["fail-before", "local-app", "hosted-walk"]) && Object.entries(lanes).every(([kind, host]) =>
    kind === "hosted-walk" ? host === PRINCIPAL_MACHINE : typeof host === "string" && host !== PRINCIPAL_MACHINE && /^[a-z0-9-]+$/.test(host)),
  `Invalid proof lanes: fail-before and local-app take auto or a roster machine name, hosted-walk takes ${PRINCIPAL_MACHINE}`);
  invariant(cfg.unavailable === undefined || cfg.unavailable === "park" || cfg.unavailable === "manual", "Invalid proof unavailable: park or manual");
  invariant(cfg.notVisible === undefined || cfg.notVisible === "test" || cfg.notVisible === "walk", "Invalid proof notVisible: test or walk");
  return cfg;
}

export const policyId = (config: ProofConfig) => createHash("sha256").update(JSON.stringify(config)).digest("hex");

export const PROOF_VERSION = 3;
export type ClosePlan = {
  proofVersion?: 2 | typeof PROOF_VERSION;
  walkWrites?: WalkWrites;
  proofClass: string;
  classFrom?: ClassFrom;
  /** A matching rule is `walkOnly`, or a label or the principal also asked for the walk, so only the principal's ruling lets a test stand in. */
  walkOnly?: true;
  /** The walker's reason the fix could not be shown read-only, kept when the plan fell back to a test proof. */
  notVisible?: string;
  /** The principal's words accepting that test as the proof. */
  acceptedBy?: string;
  /** The principal also accepted that the merge deployed, so no check run or walk confirms the deployment. */
  deployAccepted?: true;
  need: Requirement | "manual";
  policyId?: string;
  deploy?: DeployConfig;
  proofHost?: string;
  tool?: string;
  /** Recorded before lanes replaced it. Such a plan replays as a legacy plan and never closes; triage replaces it. */
  hostedLane?: string;
  fix: string;
  /** Set when main changed the fix's paths after an earlier proof: the main commit the walk proves instead. */
  pin?: string;
  paths: string[];
  workers: string[];
  /** The merged change touches no deployed app, so there is no deployment to confirm. */
  noDeploy?: true;
  /** No deployment target maps to the merged change, so a principal-machine walk on a production host confirms the deployment. */
  untargeted?: true;
  /** The changed areas holding a deploy config that no deployment target maps to. */
  unhostedAreas?: string[];
  hold?: string;
  locations: Record<string, { line: number; mocks: number[] }>;
};

export const QUALITY_HEADING = "## Pre-PR quality gates";

/** A PR body without Fleet's own report, whose fixed headings and review rows describe the checks, not the change. */
export function withoutQualityReport(body: string): string {
  const lines = body.split("\n"), start = lines.findIndex(l => l.trim() === QUALITY_HEADING);
  if (start < 0) return body;
  const length = lines.slice(start + 1).findIndex(l => /^##? /.test(l));
  return [...lines.slice(0, start), ...(length < 0 ? [] : lines.slice(start + 1 + length))].join("\n");
}

/** Shared by triage and the worker, which reads the full, unrenamed merge diff. */
export function testAsset(path: string): boolean {
  return /(?:^|\/)(?:__(?:tests|snapshots|fixtures|mocks|helpers|test[-_]?utils)__|tests?|e2e|testing|mocks?|fixtures?|test[-_.]?(?:utils?|helpers?|support|fixtures?|mocks?|setup|data))\//i.test(path)
    || /[._-](?:test|spec)\.(?:[cm]?[jt]sx?|(?:ba)?sh)$|\.snap$/i.test(path)
    || /(?:^|\/)(?:(?:vitest|jest|playwright|vite|cypress|bun)[.-](?:config|setup|teardown|workspace|projects|global[-_.]?(?:setup|teardown))|(?:global[-_.]?)?(?:setup|teardown)(?:[-_.]?tests?)?|test[-_.]?(?:utils?|helpers?|support|fixtures?|mocks?|setup|config)|mocks?|fixtures?)(?:[.-]|$)/i.test(path)
    || /(?:^|\/)(?:tsconfig[.-](?:tests?|spec)|setupFiles(?:AfterEnv)?|(?:jest|vitest|playwright)[.-].+[.-]config)\./i.test(path)
    || /[.-](?:mocks?|fixtures?|test-utils|test-helpers|setup)\.[cm]?[jt]sx?$/i.test(path);
}

export const hygieneOnly = (paths: string[]) => paths.length > 0 && paths.every(p =>
  testAsset(p) || /(?:^|\/)(?:docs?|research|notes)\//i.test(p) || /\.(?:mdx?|rst|txt)$/i.test(p));

const uiPaths = ["**/*.{tsx,jsx,vue,svelte,html,css,scss,less}", "**/{components,pages,ui,views,screens,hooks,frontend}/**"];
const uiBehaviour = /\b(ui|screens?|dialog|buttons?|modal|sidebar|dropdown|render(?:s|ed|ing)?|show(?:s|n|ing|ed)?|visual|layout|click(?:s|ed|ing)?|browser|forms?|menus?|navigation|toolbar|checkbox|viewport|page|display(?:s|ed|ing)?|print(?:s|ed|ing|preview)?|pdf|sign in|log ?in)\b/i;

/**
 * Why a class was chosen: a configured rule, a label naming a hosted class, the principal's choice, a change with only
 * tests, a UI wording or UI path guess, or the repo's default.
 */
export type ClassFrom = "rule" | "label" | "owner" | "tests" | "ui" | "default";

/** Hosted rules can name application-specific behavior. Test-file mentions alone cannot. */
export function proofClass(paths: string[], issue: string, cfg?: ProofConfig, labels: string[] = [], ownerClass?: string): string | undefined {
  return classify(paths, issue, cfg, labels, ownerClass)?.name;
}

export function classify(paths: string[], issue: string, cfg?: ProofConfig, labels: string[] = [], ownerClass?: string): { name: string | undefined; from: ClassFrom; walkOnly?: true } | undefined {
  if (!cfg || !paths.length) return;
  const production = paths.filter(p => !testAsset(p));
  const normalize = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_./]+/g, " ");
  const signals = normalize([...production, issue].join("\n"));
  const names = Object.keys(cfg.classes);
  const find = (need: Requirement) => cfg.defaultClass && cfg.classes[cfg.defaultClass] === need
    ? cfg.defaultClass : names.find(k => cfg.classes[k] === need);
  const hosted = find("hosted-walk");
  const covers = (patterns: string[]) => production.length > 0 && production.every(p => matches(patterns, p));
  const mandatory = production.length ? cfg.rules.filter(r => cfg.classes[r.class] === "hosted-walk" && (
    (r.paths && (r.allPaths ? covers(r.paths) : production.some(p => matches(r.paths!, p)))) ||
    (r.issue && new RegExp(r.issue, "i").test(issue)) || (r.signals && new RegExp(r.signals, "i").test(signals)))) : [];
  const requested = names.find(k => cfg.classes[k] === "hosted-walk" && labels.some(l => l.trim().toLowerCase() === k.toLowerCase()));
  const walkOnly = !!requested || (!!ownerClass && cfg.classes[ownerClass] === "hosted-walk") || mandatory.some(r => r.walkOnly);
  if (mandatory.length) return { name: mandatory[0]!.class, from: "rule", ...(walkOnly && { walkOnly: true as const }) };
  if (requested) return { name: requested, from: "label" };
  if (ownerClass && names.includes(ownerClass)) return { name: ownerClass, from: "owner" };
  if (!production.length) return { name: find("fail-before"), from: "tests" };
  const prose = normalize(issue.replace(/[\w./@-]+[._-](?:spec|test)\.[cm]?[jt]sx?\b/gi, ""));
  const browser = production.some(p => matches(uiPaths, p) || (cfg.uiPaths && matches(cfg.uiPaths, p))) ||
    uiBehaviour.test(prose) || (cfg.uiIssue && new RegExp(cfg.uiIssue, "i").test(issue));
  if (browser) return { name: hosted, from: "ui" };
  // A regex match on an allPaths rule is not evidence of path coverage.
  const covered = cfg.rules.find(r => r.allPaths && r.paths && covers(r.paths))?.class;
  if (covered) return { name: covered, from: "rule" };
  return { name: cfg.defaultClass && names.includes(cfg.defaultClass) ? cfg.defaultClass : hosted, from: "default" };
}

export function localCommandFor(file: string, app?: ProofConfig["localApp"]) {
  return app && matches(app.paths, file) ? app.command : undefined;
}

const workerName = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const workerHeader = /^(?:staging )?worker(?: name)?$/i;
const watchHeader = /\b(?:watch(?:ed|es)?|paths?|triggers?)\b/i;

/** The matrix table as worker and watched-path rows, or null when its header or any row cannot be read. */
function matrixRows(text: string): { worker: string; watch: string[] }[] | null {
  const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(c => c.replaceAll("`", "").trim());
  const lines = text.split("\n");
  const start = lines.findIndex(line => line.includes("|") && cells(line).some(c => workerHeader.test(c)));
  if (start < 0) return null;
  const header = cells(lines[start]!);
  const worker = header.findIndex(c => workerHeader.test(c));
  const watch = header.findIndex((c, i) => i !== worker && watchHeader.test(c));
  if (watch < 0) return null;
  const end = lines.findIndex((line, i) => i > start && !line.includes("|"));
  const entries: { worker: string; watch: string[] }[] = [];
  for (const row of lines.slice(start + 1, end < 0 ? undefined : end).map(cells)) {
    if (row.every(c => /^:?-+:?$/.test(c))) continue;
    const name = row[worker] ?? "";
    const paths = (row[watch] ?? "").split(/[\s,]+/).filter(Boolean);
    if (!workerName.test(name) || !paths.length || !globs(paths)) return null;
    entries.push({ worker: name, watch: paths });
  }
  return entries.length ? entries : null;
}

/** A watched path names a root file, a directory or a glob: `package.json`, `apps/api`, `web/**`. */
const watches = (pattern: string, path: string) => {
  const dir = pattern.replace(/\/\*\*$/, "").replace(/\/$/, "");
  return new Bun.Glob(pattern).match(path) || (!/[*?[{]/.test(dir) && (path === dir || path.startsWith(dir + "/")));
};

/** Read the nearest tracked deploy config for each changed app at the merge, never an untracked local file.
 * Null when a changed app cannot be resolved or a configured matrix cannot be read; empty when no changed path belongs to a deployed app. */
export async function workersFor(paths: string[], tree: Set<string>, read: (path: string) => Promise<string>, deploy: DeployConfig): Promise<string[] | null> {
  const configs = new Set<string>();
  const workers = new Set<string>();
  const matrix = deploy.matrix;
  let rows: { worker: string; watch: string[] }[] | null | undefined;
  for (const path of paths) {
    if (path.startsWith("/") || path.split("/").includes("..")) continue;
    for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
      const candidates = (deploy.files ?? []).map(name => posix.join(dir, name)).filter(name => tree.has(name));
      if (candidates.length) {
        configs.add(candidates[0]!);
        break;
      }
      if (dir === ".") {
        let matched = false;
        if (matrix) {
          if (rows === undefined) rows = tree.has(matrix) ? matrixRows(await read(matrix)) : null;
          if (!rows) return null;
          for (const row of rows) {
            if (!row.watch.some(pattern => watches(pattern, path))) continue;
            workers.add(row.worker);
            matched = true;
          }
        }
        if (matches(deploy.requiredPaths ?? [], path) && !matched) return null;
        break;
      }
    }
  }
  for (const config of configs) {
    const source = await read(config);
    const data = (config.endsWith(".toml") ? Bun.TOML.parse(source) : Bun.JSONC.parse(source)) as
      { name?: string; env?: { staging?: { name?: string } } };
    const name = data.env?.staging ? data.env.staging.name : data.name;
    if (typeof name !== "string" || !workerName.test(name)) return null;
    workers.add(name);
  }
  return [...workers].sort();
}

/**
 * `byWalk`: no check run confirmed the deployment, so a walk with this tool on the principal machine must.
 * `accepted`: nothing confirmed it; the principal accepted that the merge deployed.
 */
export type Deployment = { fix: string; checks: string[]; builds?: string[]; byWalk?: string; accepted?: true };
export const DEPLOY_HOLD_LIMIT = 3;
export const NO_DEPLOY_TARGET = "No deployment target for the linked PR";
/** No deployment target maps to the merged change, so there is no deployment to confirm or to ask about. */
export const noDeployTarget = (plan?: ClosePlan) => plan?.hold === NO_DEPLOY_TARGET;
export const deploymentSubject = (unit: Unit) =>
  `Fleet could not confirm production deployment for ${unit.key} via ${unit.triage.verifyPr}.`;
export const deployQuestion = (unit: Unit) => unit.deployPrompt?.reason ??
  `${deploymentSubject(unit)} Reply “retry” for three more checks or “manual” to handle closure yourself. Other replies leave closure manual.`;
const commit = /^[a-f0-9]{40}$/;

/** The commit a deployment must contain: the re-pin when there is one, otherwise the merge. */
export const proofPin = (plan: ClosePlan) => plan.pin ?? plan.fix;
export const pinLabel = (plan: ClosePlan) => plan.pin ? `main ${plan.pin}` : `merge ${plan.fix}`;

const current = (plan: ClosePlan) => plan.proofVersion === PROOF_VERSION && !plan.hold && commit.test(plan.fix) &&
  (plan.pin === undefined || commit.test(plan.pin));

function expectedChecks(plan: ClosePlan) {
  const template = plan.deploy?.check;
  if (!current(plan) || plan.noDeploy || plan.deploy?.production !== "default-branch" || !template) return [];
  if (!template.includes("{worker}")) return [template];
  return plan.workers.every(w => workerName.test(w)) ? plan.workers.map(w => template.replaceAll("{worker}", w)) : [];
}

const nothingDeployed = (plan: ClosePlan): Deployment => ({ fix: plan.fix, checks: [], builds: [] });

export function matchesDeploy(plan: ClosePlan, deploy?: Deployment) {
  if (deploy?.byWalk !== undefined || deploy?.accepted) return false;
  if (plan.noDeploy) return current(plan) && deploy?.fix === plan.fix && !deploy.checks.length && deploy.builds?.length === 0;
  const checks = expectedChecks(plan);
  return checks.length > 0 && deploy?.fix === plan.fix && deploy.checks.length === checks.length &&
    Array.isArray(deploy.builds) && deploy.builds.length === checks.length && deploy.builds.every(s => commit.test(s)) &&
    checks.every((name, i) => deploy.checks[i] === name);
}

/** A walk-confirmed deployment pins the fix alone. The walk record, not a check run, is its evidence. */
export function walkDeploy(plan: ClosePlan, deploy?: Deployment) {
  return current(plan) && plan.need !== "manual" && !!deploy?.byWalk && deploy.fix === plan.fix && !deploy.checks.length;
}

/** A deployment the principal accepted pins the merge alone, with no check run or walk behind it. */
export function acceptedDeploy(plan: ClosePlan, deploy?: Deployment) {
  return current(plan) && plan.need === "fail-before" && !!plan.deployAccepted && !plan.noDeploy && !!deploy?.accepted &&
    deploy.byWalk === undefined && deploy.fix === plan.fix && !deploy.checks.length;
}

/** The repo has a principal-machine hosted-walk lane and production hosts, so a walk can confirm a deployment no check run maps to. */
export const walksConfirmDeploy = (cfg?: ProofConfig) => !!cfg?.deploy?.hosts?.length && proofHost(cfg, "hosted-walk") === PRINCIPAL_MACHINE;

/** The lane a deployment walk would run on, or nothing when Fleet must ask the principal instead. Without production hosts no walk can confirm a deployment. */
export function deployWalkLane(plan: ClosePlan | undefined, cfg?: ProofConfig) {
  return plan && cfg && current(plan) && plan.need !== "manual" && plan.policyId === policyId(cfg) && !!plan.deploy?.hosts?.length &&
    proofHost(cfg, "hosted-walk") === PRINCIPAL_MACHINE ? PRINCIPAL_MACHINE : undefined;
}

type CheckRun = {
  name: string; head_sha: string; status: string; conclusion: string;
  check_suite?: { head_branch?: string };
};

async function buildChecks(repo: string, sha: string, branch: string, runner: Runner) {
  const endpoint = `repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100`;
  type Page = { total_count: number; check_runs: CheckRun[] };
  const pages: Page[] = JSON.parse(await runner("gh", ["api", endpoint, "--paginate", "--slurp"]));
  const runs = pages.flatMap(page => page.check_runs);
  if (!pages.length || pages.some(page => page.total_count !== runs.length)) throw new Error("Incomplete deployment check list");
  return runs.filter(c => c.head_sha === sha && (!c.check_suite?.head_branch || c.check_suite.head_branch === branch)
    && c.status === "completed" && c.conclusion === "success");
}

type History = { clone: string; main: string };

/** The supervisor may have no clone, or a clone that predates the remote tip. A net diff
 * misses restored files, so inspect each intervening commit when paths matter. */
async function remoteInterval(repo: string, base: string, head: string, runner: Runner, paths?: string[]) {
  const diff: { status: string; ahead_by: number; commits: { sha: string }[] } = JSON.parse(await runner("gh",
    ["api", `repos/${repo}/compare/${base}...${head}`, "--jq", "{status, ahead_by, commits: [.commits[] | {sha}]}"]));
  if (diff.status === "behind" || diff.status === "diverged") return false;
  if (diff.status !== "ahead") throw new Error("Unconfirmed remote ancestry");
  if (!paths) return true;
  if (diff.ahead_by !== diff.commits.length || diff.commits.at(-1)?.sha !== head)
    throw new Error("Incomplete remote history for walk");
  const watched = new Set(paths);
  for (const { sha } of diff.commits) {
    if (!commit.test(sha)) throw new Error("Invalid remote commit");
    type Page = { sha: string; files: { filename: string; previous_filename?: string }[] };
    const output = await runner("gh", ["api", `repos/${repo}/commits/${sha}`, "--paginate",
      "--jq", "{sha, files: [.files[] | {filename, previous_filename}]} | @json"]);
    const pages: Page[] = output.split("\n").filter(Boolean).map(line => JSON.parse(line));
    const files = pages.flatMap(p => p.files);
    if (!pages.length || pages.some(p => p.sha !== sha) || files.length >= 3000 || files.some(f => typeof f.filename !== "string"))
      throw new Error("Incomplete remote file list for walk");
    if (files.some(f => watched.has(f.filename) || (f.previous_filename && watched.has(f.previous_filename)))) return false;
  }
  return true;
}

async function coversInterval(repo: string, clone: string, base: string, head: string, runner: Runner, paths?: string[]) {
  if (!commit.test(base) || !commit.test(head)) return false;
  if (base === head) return true;
  try {
    await runner("git", ["-C", clone, "merge-base", "--is-ancestor", base, head]);
    if (!paths) return true;
    const touched = await runner("git", ["-C", clone, "--literal-pathspecs", "log", "--full-history", "-1", "--format=%H",
      base + ".." + head, "--", ...paths]);
    return !touched.trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return false;
    return remoteInterval(repo, base, head, runner, paths);
  }
}

/** Freeze the successful SHA per worker. A later claim or approval re-reads those same checks. */
export async function readDeploy(repo: string, plan: ClosePlan, runner: Runner, history: History, recorded?: Deployment): Promise<Deployment | string> {
  if (recorded?.byWalk !== undefined) return walkDeploy(plan, recorded) ? recorded : "Invalid deployment pin";
  if (plan.noDeploy) {
    const none = nothingDeployed(plan);
    return matchesDeploy(plan, none) && (!recorded || matchesDeploy(plan, recorded)) ? none : plan.hold ?? "Invalid deployment pin";
  }
  if (plan.deployAccepted) {
    const accepted: Deployment = { fix: plan.fix, checks: [], accepted: true };
    if (!acceptedDeploy(plan, accepted) || (recorded && !acceptedDeploy(plan, recorded))) return "Invalid deployment pin";
    return await fixGone(plan, history, runner, repo) ?? accepted;
  }
  const checks = expectedChecks(plan);
  if (!checks.length) return plan.hold ?? "No configured deployment check";
  if (recorded && !matchesDeploy(plan, recorded)) return "Invalid deployment pin";
  const branch = (await runner("gh", ["api", `repos/${repo}`, "--jq", ".default_branch"])).trim();
  if (!branch || branch === "null") return "Missing default branch";
  const tip = branch === "main" ? history.main : (await runner("gh", ["api",
    `repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "--jq", ".object.sha"])).trim();
  if (!await coversInterval(repo, history.clone, plan.fix, tip, runner)) return "Merge is not on the default branch";
  const pin = proofPin(plan);
  if (pin !== plan.fix && !await coversInterval(repo, history.clone, pin, tip, runner)) return `Main ${pin} is not on the default branch`;
  const builds: string[] = [];
  // A build counts only when it contains the pin. After a re-pin, the merge's own build no longer does.
  const candidates = new Set(recorded?.builds ?? [pin]);
  for (const sha of candidates) {
    if (!commit.test(sha)) return "Invalid build commit";
    if (sha !== pin && (!await coversInterval(repo, history.clone, pin, sha, runner) ||
        !await coversInterval(repo, history.clone, sha, tip, runner))) continue;
    const runs = await buildChecks(repo, sha, branch, runner);
    for (const [i, name] of checks.entries()) {
      if (builds[i] || (recorded?.builds && recorded.builds[i] !== sha)) continue;
      if (runs.some(c => c.name === name)) builds[i] = sha;
    }
    if (checks.every((_, i) => builds[i])) return { fix: plan.fix, checks, builds };
    if (sha === pin && !recorded && tip !== pin) {
      // Bound requests per poll. Only first-parent builds descended from the pin are candidates.
      const later = await runner("git", ["-C", history.clone, "rev-list", "--first-parent", "--ancestry-path", "--max-count=20", pin + ".." + tip]);
      for (const hash of later.trim().split("\n")) if (hash) candidates.add(hash);
    }
  }
  return `${checks.find((_, i) => !builds[i])} has no confirmed production deployment covering ${pin}`;
}

/** The paths a later main commit must leave untouched for a walk to stand. */
function walkPaths(plan: ClosePlan) {
  const shared = /^(?:package\.json|(?:package-lock|npm-shrinkwrap)\.json|bun\.lockb?|yarn\.lock|pnpm-(?:lock|workspace)\.yaml|(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json|(?:eslint|prettier|stylelint)\.config\.[\w.]+|biome\.jsonc?|\.editorconfig)$/i;
  const runtime = plan.paths.filter(p => !hygieneOnly([p]));
  const paths = runtime.filter(p => !shared.test(posix.basename(p)));
  // When the fix itself is configuration, still exclude test and documentation churn.
  return paths.length ? paths : runtime;
}

/** Check the entire interval from the proof's pin, including a path changed and then restored. The merge must stay on main. */
export async function walkCurrent(plan: ClosePlan, { clone, main }: History, runner: Runner, repo: string) {
  const paths = walkPaths(plan), pin = proofPin(plan);
  if (!paths.length) return false;
  if (pin === plan.fix) return coversInterval(repo, clone, plan.fix, main, runner, paths);
  return await coversInterval(repo, clone, plan.fix, main, runner) && coversInterval(repo, clone, pin, main, runner, paths);
}

/**
 * The commit a deployment must contain once main has changed the fix's paths: the last one on main to touch them. A later
 * commit may build nothing for the app, so pinning to main itself could wait forever. Main stands in only with no clone to ask; a clone that cannot say throws.
 */
export async function lastTouch(plan: ClosePlan, { clone, main }: History, runner: Runner) {
  const log = async () => {
    const sha = (await runner("git", ["-C", clone, "--literal-pathspecs", "log", "--first-parent", "--diff-merges=first-parent", "-1", "--format=%H",
      plan.fix + ".." + main, "--", ...walkPaths(plan)])).trim();
    return commit.test(sha) && await coversInterval("", clone, sha, main, runner, walkPaths(plan)) ? sha : main;
  };
  try { return await log(); } catch { /* the clone may not have main's newest commits yet */ }
  try { await runner("git", ["-C", clone, "rev-parse", "--git-dir"]); } catch { return main; }
  try {
    await runner("git", ["-C", clone, "fetch", "--quiet", "origin", "main"]);
    return await log();
  } catch (error) { throw new Error(`Cannot tell which commit last changed the fix's files: ${error instanceof Error ? error.message : String(error)}`); }
}

/** Whether any watched path differs between the merge's first parent and main, read from GitHub. */
async function remoteChanged(repo: string, fix: string, main: string, paths: string[], runner: Runner) {
  const parent = (await runner("gh", ["api", `repos/${repo}/commits/${fix}`, "--jq", ".parents[0].sha"])).trim();
  if (!commit.test(parent)) throw new Error("Unconfirmed parent of the merge");
  const diff: { status: string; files: { filename: string; previous_filename?: string }[] } = JSON.parse(await runner("gh",
    ["api", `repos/${repo}/compare/${parent}...${main}`, "--jq", "{status, files: [.files[] | {filename, previous_filename}]}"]));
  if (diff.status !== "ahead" && diff.status !== "identical") throw new Error("Unconfirmed remote ancestry for the revert check");
  // GitHub lists at most 300 files for a comparison.
  if (!Array.isArray(diff.files) || diff.files.length >= 300 || diff.files.some(f => typeof f?.filename !== "string"))
    throw new Error("Incomplete remote file list for the revert check");
  const watched = new Set(paths);
  return diff.files.some(f => watched.has(f.filename) || (f.previous_filename !== undefined && watched.has(f.previous_filename)));
}

/**
 * Why a proof cannot be pinned to `main`: the merge left main, or main restored its production paths to before it.
 * Throws when neither the clone nor GitHub can tell, so the caller holds instead of pinning.
 */
export async function fixGone(plan: ClosePlan, { clone, main }: History, runner: Runner, repo: string): Promise<string | undefined> {
  if (!await coversInterval(repo, clone, plan.fix, main, runner)) return `Merge ${plan.fix} is not an ancestor of main ${main}`;
  const paths = walkPaths(plan);
  let changed: boolean;
  try {
    await runner("git", ["-C", clone, "--literal-pathspecs", "diff", "--quiet", plan.fix + "^1", main, "--", ...paths]);
    changed = false;
  } catch (error) {
    // Exit 1 is a difference. Anything else, such as a missing commit or clone, says nothing about the paths.
    changed = error instanceof Error && "code" in error && error.code === 1 ? true : await remoteChanged(repo, plan.fix, main, paths, runner);
  }
  return changed ? undefined : `Merge ${plan.fix} was reverted: main ${main} restores its production paths to the commit before it`;
}

/** `deployed`: on a deployment walk, the production host walked and the merge commit it was seen serving. */
export type Walk = {
  url: string; status: number; rendered: string; cfRay?: string; screenshot?: string;
  nonGetWrites: number; writeUrls?: string[]; passed: boolean; deployed?: { host: string; commit: string };
};
function allowedWrite(value: string, policy: WalkWrites) {
  // A query string is normal on an API write; the host and path decide, so only fragments and escapes are refused.
  if (typeof value !== "string" || !/^https:\/\/[^\\\s#%]+$/i.test(value)) return false;
  const u = new URL(value);
  const host = u.hostname.toLowerCase();
  const path = u.pathname.toLowerCase().replace(/\/+/g, "/");
  if (u.username || u.password || u.port ||
      !(policy.appWrites?.some(a => a.endsWith("/") ? (u.origin + u.pathname).startsWith(a) : a === value) || policy.stagingHosts.some(h => h.toLowerCase() === host))) return false;
  return !policy.forbidden.some(entry => {
    const rule = entry.toLowerCase();
    return rule.startsWith("/") ? path.startsWith(rule.replace(/\/$/, "")) : host === rule || host.endsWith("." + rule);
  });
}

/** Even a malformed record can disclose a forbidden write. Check every destination before accepting evidence. */
export function writeViolation(w: Walk, policy?: WalkWrites) {
  if (!w) return false;
  const urls = w.writeUrls;
  if (urls !== undefined && !Array.isArray(urls)) return true;
  if (!urls?.length) return w.nonGetWrites > 0;
  if (!policy || urls.length !== w.nonGetWrites) return true;
  try {
    return Array.from(urls).some(url => !allowedWrite(url, policy) || url.length > 1024);
  } catch { return true; }
}

export function validWalkRecord(w: Walk, policy?: WalkWrites) {
  const text = (s: unknown) => typeof s === "string" && !!s.trim() && s.length <= 1024 && !/[\r\n]/.test(s);
  if (!w || (w.cfRay !== undefined && !text(w.cfRay)) || (w.screenshot !== undefined && !text(w.screenshot)) ||
      !text(w.url) || !text(w.rendered) || !(text(w.cfRay) || text(w.screenshot)) ||
      !Number.isInteger(w.status) || w.status < 200 || w.status >= (w.passed ? 300 : 600) ||
      typeof w.passed !== "boolean" || !Number.isSafeInteger(w.nonGetWrites) || w.nonGetWrites < 0 ||
      (w.deployed !== undefined && (typeof w.deployed !== "object" || !text(w.deployed?.host) || !commit.test(String(w.deployed?.commit)))) ||
      writeViolation(w, policy)) return false;
  try {
    const u = new URL(w.url);
    return u.protocol === "https:" && !u.username && !u.password && u.hostname.includes(".") &&
      !/(^|\.)(localhost|local)\.?$|^[\d.]+$/.test(u.hostname);
  } catch { return false; }
}

export function validWalk(w: Walk, policy?: WalkWrites) {
  return validWalkRecord(w, policy) && w.passed;
}

/**
 * A passing walk confirms production only when it walked a configured production host and names the pinned commit it saw served.
 * A host listed as a staging host as well is still production: in a single-environment repo the deployed app holds the test data.
 */
export function confirmsDeploy(plan: ClosePlan, w: Walk) {
  const host = w?.deployed?.host?.toLowerCase();
  if (!host || w.deployed!.commit !== proofPin(plan) || !plan.deploy?.hosts?.some(h => h.toLowerCase() === host)) return false;
  try { return new URL(w.url).hostname.toLowerCase() === host; } catch { return false; }
}

export function closeRun(unit: Unit) {
  return unit.walk?.slotId ?? unit.attempts.at(-1)?.runId;
}

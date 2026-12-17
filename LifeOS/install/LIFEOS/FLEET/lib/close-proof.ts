import { createHash } from "node:crypto";
import { posix } from "node:path";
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
};
type WalkWrites = { stagingHosts: string[]; forbidden: string[] };
export type ProofConfig = {
  walkWrites?: WalkWrites;
  uiPaths?: string[];
  uiIssue?: string;
  classes: Record<string, Requirement>;
  rules: { class: string; paths?: string[]; issue?: string; signals?: string; allPaths?: boolean }[];
  defaultClass?: string;
  deploy?: DeployConfig;
  localApp?: { paths: string[]; command: string[] };
  hostedLane?: string;
};

const relativePath = (p: string) => p.split("/").every(part => /^[\w@.-]+$/.test(part) && ![".", "..", ".git"].includes(part));
const globs = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(p =>
  typeof p === "string" && p.trim() && !p.startsWith("/") && !p.split("/").includes("..") && new Bun.Glob(p));
const matches = (patterns: string[], path: string) => patterns.some(p => new Bun.Glob(p).match(path));

export function checkedProof(value: unknown): ProofConfig {
  const cfg = value as ProofConfig;
  const map = (v: unknown, keys?: string[]) => v && typeof v === "object" && !Array.isArray(v) &&
    (!keys || Object.keys(v).every(k => keys.includes(k)));
  invariant(map(cfg, ["classes", "rules", "defaultClass", "deploy", "localApp", "hostedLane", "walkWrites", "uiPaths", "uiIssue"]) && map(cfg.classes) &&
    Object.entries(cfg.classes).every(([k, v]) => /^[\w-]+$/.test(k) && ["fail-before", "local-app", "hosted-walk"].includes(v)) &&
    Array.isArray(cfg.rules), "Invalid proof classes or rules");
  const known = (name: string) => typeof name === "string" && Object.hasOwn(cfg.classes, name);
  invariant(cfg.defaultClass === undefined || known(cfg.defaultClass), "Unknown proof defaultClass");
  for (const r of cfg.rules) {
    invariant(map(r, ["class", "paths", "issue", "signals", "allPaths"]) && known(r.class) &&
      (r.paths || r.issue || r.signals) && (r.paths === undefined || globs(r.paths)) &&
      (r.allPaths === undefined || (typeof r.allPaths === "boolean" && r.paths)), "Invalid proof rule");
    for (const re of [r.issue, r.signals]) if (re !== undefined)
      invariant(typeof re === "string" && re.trim() && new RegExp(re, "i"), "Invalid proof pattern");
  }
  invariant(cfg.uiPaths === undefined || globs(cfg.uiPaths), "Invalid UI paths");
  invariant(cfg.uiIssue === undefined || (typeof cfg.uiIssue === "string" && cfg.uiIssue.trim() && new RegExp(cfg.uiIssue, "i")), "Invalid UI pattern");
  const writes = cfg.walkWrites;
  if (writes !== undefined) {
    const host = (v: unknown) => typeof v === "string" && /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i.test(v);
    invariant(map(writes, ["stagingHosts", "forbidden"]) && Array.isArray(writes.stagingHosts) &&
      writes.stagingHosts.length && writes.stagingHosts.every(host) && Array.isArray(writes.forbidden) &&
      writes.forbidden.every(v => host(v) || (typeof v === "string" && /^\/[\w./-]*$/.test(v) &&
        !v.includes("//") && !v.split("/").some(p => p === "." || p === ".."))), "Invalid walk write settings");
  }
  const d = cfg.deploy;
  if (d !== undefined) {
    invariant(map(d, ["production", "check", "timeoutMs", "files", "matrix", "requiredPaths"]) &&
      (d.production === undefined || d.production === "default-branch") &&
      typeof d.check === "string" && d.check.trim() && !/[{}\r\n]/.test(d.check.replaceAll("{worker}", "")) &&
      Number.isSafeInteger(d.timeoutMs) && d.timeoutMs > 0 &&
      (d.files === undefined || (Array.isArray(d.files) && d.files.every(p => typeof p === "string" && /^[\w.-]+\.(jsonc?|toml)$/.test(p)))) &&
      (d.matrix === undefined || (typeof d.matrix === "string" && relativePath(d.matrix))) &&
      (d.requiredPaths === undefined || globs(d.requiredPaths)), "Invalid proof deploy settings");
  }
  const app = cfg.localApp;
  if (app !== undefined) invariant(map(app, ["paths", "command"]) && globs(app.paths) && Array.isArray(app.command) &&
    app.command.length && app.command.every(arg => typeof arg === "string" && /^[\w@./=-]+$/.test(arg)) &&
    relativePath(app.command[0]!), "Invalid localApp wrapper command");
  invariant(cfg.hostedLane === undefined || (typeof cfg.hostedLane === "string" && /^[a-z][\w-]*$/.test(cfg.hostedLane)), "Invalid hostedLane");
  return cfg;
}

export const policyId = (config: ProofConfig) => createHash("sha256").update(JSON.stringify(config)).digest("hex");

export const PROOF_VERSION = 3;
export type ClosePlan = {
  proofVersion?: 2 | typeof PROOF_VERSION;
  walkWrites?: WalkWrites;
  proofClass: string;
  need: Requirement | "manual";
  policyId?: string;
  deploy?: DeployConfig;
  hostedLane?: string;
  fix: string;
  paths: string[];
  workers: string[];
  hold?: string;
  locations: Record<string, { line: number; mocks: number[] }>;
};

/** Shared by triage and the worker, which reads the full, unrenamed merge diff. */
export function testAsset(path: string): boolean {
  return /(?:^|\/)(?:__(?:tests|snapshots|fixtures|mocks|helpers|test[-_]?utils)__|tests?|e2e|testing|mocks?|fixtures?|test[-_.]?(?:utils?|helpers?|support|fixtures?|mocks?|setup|data))\//i.test(path)
    || /[._-](?:test|spec)\.[cm]?[jt]sx?$|\.snap$/i.test(path)
    || /(?:^|\/)(?:(?:vitest|jest|playwright|vite|cypress|bun)[.-](?:config|setup|teardown|workspace|projects|global[-_.]?(?:setup|teardown))|(?:global[-_.]?)?(?:setup|teardown)(?:[-_.]?tests?)?|test[-_.]?(?:utils?|helpers?|support|fixtures?|mocks?|setup|config)|mocks?|fixtures?)(?:[.-]|$)/i.test(path)
    || /(?:^|\/)(?:tsconfig[.-](?:tests?|spec)|setupFiles(?:AfterEnv)?|(?:jest|vitest|playwright)[.-].+[.-]config)\./i.test(path)
    || /[.-](?:mocks?|fixtures?|test-utils|test-helpers|setup)\.[cm]?[jt]sx?$/i.test(path);
}

export const hygieneOnly = (paths: string[]) => paths.length > 0 && paths.every(p =>
  testAsset(p) || /(?:^|\/)(?:docs?|research|notes)\//i.test(p) || /\.(?:mdx?|rst|txt)$/i.test(p));

const uiPaths = ["**/*.{tsx,jsx,vue,svelte,html,css,scss,less}", "**/{components,pages,ui,views,screens,hooks,frontend}/**"];
const uiBehaviour = /\b(ui|screens?|dialog|buttons?|modal|sidebar|dropdown|render(?:s|ed|ing)?|show(?:s|n|ing|ed)?|visual|layout|click(?:s|ed|ing)?|browser|forms?|menus?|navigation|toolbar|checkbox|viewport|page|display(?:s|ed|ing)?|print(?:s|ed|ing|preview)?|pdf|sign in|log ?in)\b/i;

/** Hosted rules can name application-specific behavior. Test-file mentions alone cannot. */
export function proofClass(paths: string[], issue: string, cfg?: ProofConfig, labels: string[] = [], ownerClass?: string): string | undefined {
  if (!cfg || !paths.length) return;
  const production = paths.filter(p => !testAsset(p));
  const normalize = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_./]+/g, " ");
  const signals = normalize([...production, issue].join("\n"));
  const names = Object.keys(cfg.classes);
  const find = (need: Requirement) => cfg.defaultClass && cfg.classes[cfg.defaultClass] === need
    ? cfg.defaultClass : names.find(k => cfg.classes[k] === need);
  const hosted = find("hosted-walk");
  const covers = (patterns: string[]) => production.length > 0 && production.every(p => matches(patterns, p));
  const mandatory = cfg.rules.find(r => cfg.classes[r.class] === "hosted-walk" && (
    (r.paths && (r.allPaths ? covers(r.paths) : production.some(p => matches(r.paths!, p)))) ||
    (r.issue && new RegExp(r.issue, "i").test(issue)) || (r.signals && new RegExp(r.signals, "i").test(signals))));
  if (mandatory) return mandatory.class;
  const requested = names.find(k => cfg.classes[k] === "hosted-walk" && labels.some(l => l.trim().toLowerCase() === k.toLowerCase()));
  if (requested) return requested;
  if (ownerClass && names.includes(ownerClass)) return ownerClass;
  if (!production.length) return find("fail-before");
  const prose = normalize(issue.replace(/[\w./@-]+[._-](?:spec|test)\.[cm]?[jt]sx?\b/gi, ""));
  const browser = production.some(p => matches(uiPaths, p) || (cfg.uiPaths && matches(cfg.uiPaths, p))) ||
    uiBehaviour.test(prose) || (cfg.uiIssue && new RegExp(cfg.uiIssue, "i").test(issue));
  if (browser) return hosted;
  // A regex match on an allPaths rule is not evidence of path coverage.
  return cfg.rules.find(r => r.allPaths && r.paths && covers(r.paths))?.class ?? hosted;
}

export function localCommandFor(file: string, app?: ProofConfig["localApp"]) {
  return app && matches(app.paths, file) ? app.command : undefined;
}

const workerName = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Read the nearest tracked deploy config for each changed app at the merge, never an untracked local file. */
export async function workersFor(paths: string[], tree: Set<string>, read: (path: string) => Promise<string>, deploy: DeployConfig): Promise<string[]> {
  const configs = new Set<string>();
  const workers = new Set<string>();
  const matrix = deploy.matrix;
  let rows: string[][] | undefined;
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
        if (matrix && tree.has(matrix)) {
          rows ??= (await read(matrix)).split("\n").filter(row => row.includes("|"))
            .map(row => row.split("|").map(c => c.replaceAll("`", "").trim()));
          const header = rows.find(row => row.some(c => /^(?:staging )?worker(?: name)?$/i.test(c)));
          const column = header?.findIndex(c => /^(?:staging )?worker(?: name)?$/i.test(c));
          if (column !== undefined) for (const cells of rows) {
            const watch = cells.flatMap(c => c.split(/[ ,]+/)).map(p => p.replace(/\/?\*+.*$/, "").replace(/\/$/, ""));
            if (!watch.some(p => p.includes("/") && (path === p || path.startsWith(p + "/")))) continue;
            const name = cells[column];
            if (!name || !workerName.test(name)) return [];
            workers.add(name);
            matched = true;
          }
        }
        if (matches(deploy.requiredPaths ?? [], path) && !matched) return [];
        break;
      }
    }
  }
  for (const config of configs) {
    const source = await read(config);
    const data = (config.endsWith(".toml") ? Bun.TOML.parse(source) : Bun.JSONC.parse(source)) as
      { name?: string; env?: { staging?: { name?: string } } };
    const name = data.env?.staging ? data.env.staging.name : data.name;
    if (typeof name !== "string" || !workerName.test(name)) return [];
    workers.add(name);
  }
  return [...workers].sort();
}

export type Deployment = { fix: string; checks: string[]; builds?: string[] };
export const DEPLOY_HOLD_LIMIT = 3;
export const deploymentSubject = (unit: Unit) =>
  `Fleet could not confirm production deployment for ${unit.key} via ${unit.triage.verifyPr}.`;
export const deployQuestion = (unit: Unit) => unit.deployPrompt?.reason ??
  `${deploymentSubject(unit)} Reply “retry” for three more checks or “manual” to handle closure yourself. Other replies leave closure manual.`;
const commit = /^[a-f0-9]{40}$/;

function expectedChecks(plan: ClosePlan) {
  const template = plan.deploy?.check;
  if (plan.proofVersion !== PROOF_VERSION || plan.deploy?.production !== "default-branch" || !template || plan.hold || !commit.test(plan.fix)) return [];
  if (!template.includes("{worker}")) return [template];
  return plan.workers.every(w => workerName.test(w)) ? plan.workers.map(w => template.replaceAll("{worker}", w)) : [];
}

export function matchesDeploy(plan: ClosePlan, deploy?: Deployment) {
  const checks = expectedChecks(plan);
  return checks.length > 0 && deploy?.fix === plan.fix && deploy.checks.length === checks.length &&
    Array.isArray(deploy.builds) && deploy.builds.length === checks.length && deploy.builds.every(s => commit.test(s)) &&
    checks.every((name, i) => deploy.checks[i] === name);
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
  const checks = expectedChecks(plan);
  if (!checks.length) return plan.hold ?? "No configured deployment check";
  if (recorded && !matchesDeploy(plan, recorded)) return "Invalid deployment pin";
  const branch = (await runner("gh", ["api", `repos/${repo}`, "--jq", ".default_branch"])).trim();
  if (!branch || branch === "null") return "Missing default branch";
  const tip = branch === "main" ? history.main : (await runner("gh", ["api",
    `repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "--jq", ".object.sha"])).trim();
  if (!await coversInterval(repo, history.clone, plan.fix, tip, runner)) return "Merge is not on the default branch";
  const builds: string[] = [];
  const candidates = new Set(recorded?.builds ?? [plan.fix]);
  for (const sha of candidates) {
    if (!commit.test(sha)) return "Invalid build commit";
    if (sha !== plan.fix && (!await coversInterval(repo, history.clone, plan.fix, sha, runner) ||
        !await coversInterval(repo, history.clone, sha, tip, runner))) continue;
    const runs = await buildChecks(repo, sha, branch, runner);
    for (const [i, name] of checks.entries()) {
      if (builds[i] || (recorded?.builds && recorded.builds[i] !== sha)) continue;
      if (runs.some(c => c.name === name)) builds[i] = sha;
    }
    if (checks.every((_, i) => builds[i])) return { fix: plan.fix, checks, builds };
    if (sha === plan.fix && !recorded && tip !== plan.fix) {
      // Bound requests per poll. Only first-parent builds descended from the fix are candidates.
      const later = await runner("git", ["-C", history.clone, "rev-list", "--first-parent", "--ancestry-path", "--max-count=20", plan.fix + ".." + tip]);
      for (const hash of later.trim().split("\n")) if (hash) candidates.add(hash);
    }
  }
  return `${checks.find((_, i) => !builds[i])} has no confirmed production deployment covering ${plan.fix}`;
}

/** Check the entire interval, including a path changed and then restored. */
export async function walkCurrent(plan: ClosePlan, { clone, main }: History, runner: Runner, repo: string) {
  const shared = /^(?:package\.json|(?:package-lock|npm-shrinkwrap)\.json|bun\.lockb?|yarn\.lock|pnpm-(?:lock|workspace)\.yaml|(?:tsconfig|jsconfig)(?:\.[\w.-]+)?\.json|(?:eslint|prettier|stylelint)\.config\.[\w.]+|biome\.jsonc?|\.editorconfig)$/i;
  const runtime = plan.paths.filter(p => !hygieneOnly([p]));
  const paths = runtime.filter(p => !shared.test(posix.basename(p)));
  // When the fix itself is configuration, still exclude test and documentation churn.
  return runtime.length > 0 && coversInterval(repo, clone, plan.fix, main, runner, paths.length ? paths : runtime);
}

export type Walk = {
  url: string; status: number; rendered: string; cfRay?: string; screenshot?: string;
  nonGetWrites: number; writeUrls?: string[]; passed: boolean;
};
function allowedWrite(value: string, policy: WalkWrites) {
  if (typeof value !== "string" || !/^https:\/\/[^\\\s?#%]+$/i.test(value)) return false;
  const u = new URL(value);
  const host = u.hostname.toLowerCase();
  const path = u.pathname.toLowerCase().replace(/\/+/g, "/");
  if (u.username || u.password || u.port || !policy.stagingHosts.some(h => h.toLowerCase() === host)) return false;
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

export function closeRun(unit: Unit) {
  return unit.walk?.slotId ?? unit.attempts.at(-1)?.runId;
}

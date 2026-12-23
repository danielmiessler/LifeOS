import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import { BROWSER_DIR, CFT_LINUX, CFT_LINUX_ARM, CFT_VERSION, channelPath, CHANNELS, PLAYWRIGHT_CACHE, playwrightConfigAt, readPlaywrightConfig,
  type Channel, type Missing, type PlaywrightConfig } from "../jobs/playwright";
import { workspaceGlobs } from "../jobs/check-scope";
import { packageChecks, scriptName, type CheckSpec, type TestData } from "../jobs/check-recipe";
import taskRunner from "../jobs/task-runner.json";
import { taskDrift, workflowReader } from "./ci-drift";
import { aptPiece, CI_PACKAGES, MANIFEST, NEED_ROOT, type Piece } from "./manifest";
import { BROWSERS, repoPrerequisites, type Browser, type Prerequisites } from "./repo";
import { loadState, runOn, stateFile, transportFor } from "./roster";
import { shQuote } from "./skiff";
import { playwrightVersion, withLock } from "./toolchain";
import type { Machine, MachineState, Transport } from "./types";

/** Shipped as source to the box. Inspect only run steps, never evaluate the shell or Actions expressions. */
export function workflowDrift(source: string, spec: Prerequisites, defaults: readonly Browser[]): string[] {
  type Job = { steps?: { run?: string }[] };
  const workflow = Bun.YAML.parse(source) as { jobs?: Record<string, Job> };
  const missing = new Set<string>();
  const apt = new Set([...spec.packages, ...spec.fonts]);
  for (const job of Object.values(workflow?.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (typeof step?.run !== "string") continue;
      // Keep a marker so a dynamic browser argument doesn't turn into a bare install (all browsers).
      const script = step.run.replace(/\$\{\{[\s\S]*?\}\}/g, "\0").replace(/\\\r?\n/g, " ").replace(/(^|\s)#.*$/gm, "");
      for (const cmd of script.split(/[;&|\n]/)) {
        const words = cmd.trim().split(/\s+/).map(w => w.replace(/^['"]|['"]$/g, ""));
        if (/^(echo|printf|#)$/.test(words[0]!)) continue;
        const isApt = (w: string) => /(^|\/)apt(-get)?$/.test(w);
        const tool = words.findIndex(w => isApt(w) || /(^|\/)(playwright|@playwright\/test)(@.+)?$/.test(w));
        if (tool < 0) continue;
        const args = words.slice(tool + 1);
        if (args.includes("--dry-run")) continue;
        const install = args.findIndex(w => w === "install" || w === "install-deps");
        if (install < 0) continue;
        const verb = args[install]!;
        const names = args.slice(install + 1).filter((w, i) => !w.startsWith("-") && !/^\d*[<>]/.test(w) &&
          !["-o", "--option", "-t", "--target-release"].includes(args[install + i]!));
        if (isApt(words[tool]!)) {
          if (verb !== "install") continue;
          for (const name of names) {
            if (name.includes("\0")) continue;
            const pkg = name.split(/[=:]/)[0]!;
            if (!apt.has(pkg)) missing.add("apt-get install " + (/^[a-z0-9+.-]+$/.test(pkg) ? pkg : "(dynamic package)"));
          }
        } else {
          for (const name of names.length ? names : defaults) {
            if (name.includes("\0")) continue;
            const browser = defaults.find(b => b === name);
            const label = browser ?? (/^[\w-]+$/.test(name) ? name : "(dynamic browser)");
            if (verb === "install" && (!browser || !spec.playwright.browsers.includes(browser)))
              missing.add("playwright install " + label);
            if ((verb === "install-deps" || args.includes("--with-deps")) && (!browser || !spec.playwright.deps.includes(browser)))
              missing.add("playwright install-deps " + label);
          }
        }
      }
    }
  }
  return [...missing];
}

type Repo = Prerequisites & { key: string; checks?: CheckSpec[] };
type Inspection = { version?: string; warnings: string[]; configs?: ({ path: string } & PlaywrightConfig)[] };

/** Resolve the ref once per repo. Only the pin, the Playwright configs' declarations and uncovered requirements cross the transport. */
function inspect(repos: Repo[], browsers: readonly Browser[], pin: typeof playwrightVersion, drift: typeof workflowDrift,
  configAt: typeof playwrightConfigAt, parse: typeof readPlaywrightConfig,
  compare?: typeof taskDrift, workflows?: (checks: CheckSpec[]) => ReturnType<typeof workflowReader>, globs?: typeof workspaceGlobs, defaults?: typeof packageChecks) {
  return repos.map(({ key, checks, ...spec }): Inspection => {
    const bare = process.env.HOME + "/fleet-repos/" + key + ".git";
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "--no-replace-objects", "-C", bare, ...args], { stderr: "ignore", timeout: 10_000 });
      return r.exitCode === 0 ? r.stdout.toString() : undefined;
    };
    const base = (git("rev-parse", "--verify", "refs/fleet/synced^{commit}") ??
      git("rev-parse", "--verify", "FETCH_HEAD^{commit}"))?.trim();
    const warnings: string[] = [];
    if (!base) return { warnings };
    const tree = git("ls-tree", "-rz", "--name-only", base);
    const configs = (tree?.split("\0") ?? [])
      .filter(path => /(^|\/)playwright\.config\.[cm]?[jt]s$/.test(path) && !/(^|\/)node_modules\//.test(path))
      .flatMap(path => {
        const config = configAt(file => git("cat-file", "blob", base + ":" + file), path, parse);
        return config ? [{ path, ...config }] : [];
      });
    let version;
    if (spec.playwright.browsers.length || spec.playwright.deps.length || configs.length) {
      try { version = pin(git("cat-file", "blob", base + ":package-lock.json") ?? ""); }
      catch { /* A missing or malformed lock is reported by the piece itself. */ }
    }
    const sources: string[] = [];
    const files = git("ls-tree", "-rz", "--name-only", base, "--", ".github/workflows");
    if (files === undefined) warnings.push(key + " could not list synced workflows");
    for (const path of files?.split("\0") ?? []) {
      if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) continue;
      const label = key + "@" + base.slice(0, 10) + " " + path.replace(/[^\w./ -]/g, "_");
      try {
        const source = git("cat-file", "blob", base + ":" + path);
        if (source === undefined) throw new Error("missing workflow");
        if (checks) sources.push(source);
        for (const item of drift(source, spec, browsers)) warnings.push(label + " uncovered " + item);
      } catch { warnings.push(label + " could not read workflow"); }
    }
    if (checks && compare && workflows && globs && defaults) {
      const label = key + "@" + base.slice(0, 10);
      try {
        const branch = git("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")?.trim().replace(/^refs\/remotes\/origin\//, "");
        const manifest = (dir: string) => {
          const path = dir === "." ? "package.json" : dir + "/package.json";
          return JSON.parse(git("cat-file", "blob", base + ":" + path) ?? "{}");
        };
        for (const item of compare(workflows(checks)(sources, branch), checks, tree?.split("\0") ?? [], manifest, globs, defaults))
          warnings.push(label + " " + item.replace(/[\x00-\x1f\x7f]/g, "_"));
      } catch { warnings.push(label + " could not compare synced checks"); }
    }
    return { version, warnings, ...(configs.length ? { configs } : {}) };
  });
}

function browserPiece(key: string, version: string | undefined, browser: Browser, deps: boolean): Piece {
  const action = deps ? "install-deps" : "install";
  const name = `playwright ${action} ${browser}`;
  const common: Piece = {
    id: `repo.playwright.${version ?? key}.${deps ? "deps." : ""}${browser}`, name, purpose: "repo browser tests",
    os: ["linux"], tier: "prereq", policy: "pinned", pin: { present: true },
    check: { sh: ":" }, install: { kind: "manual", how: "sync a commit with one exact Playwright version in package-lock.json" },
  };
  if (!version) return common;
  const cache = `d="$HOME/${PLAYWRIGHT_CACHE}/${version}"`;
  const command = `bunx --ignore-scripts playwright@${version} ${action} ${browser}`;
  // A failed installation can leave an executable behind. Publish only after the CLI succeeds.
  const bins = {
    chromium: "chromium-*/chrome-linux*/chrome", firefox: "firefox-*/firefox/firefox", webkit: "webkit-*/pw_run.sh",
  };
  const receipt = `"$d/.${deps ? "deps" : "ready"}-${browser}"`;
  const present = `[ -f ${receipt} ]` + (deps ? "" : ` && test -x "$d"/${bins[browser]}`);
  const step = deps ? `${command} (needs passwordless sudo)` : `fleet install for Playwright ${version}`;
  // Recheck the receipt after waiting. Keep the lock through publication and propagate need_root's exit 3.
  const install = [
    `${present} && exit 0`,
    ...(deps ? [NEED_ROOT, `need_root "${step}"`] : [`rm -f ${receipt}`]),
    'cd "$T"', 'export PLAYWRIGHT_BROWSERS_PATH="$d" PLAYWRIGHT_SKIP_BROWSER_GC=1',
    `${command} </dev/null >"$T/pw" 2>&1 || { tail -1 "$T/pw"; exit 1; }`,
    ...(deps ? [] : [`test -x "$d"/${bins[browser]}`]),
    `touch ${receipt}`,
  ].join("\n");
  const locked = `await (${withLock})(process.argv[1], true, () => {
    const child = Bun.spawnSync(["/bin/sh", "-ec", process.argv[2]], { stdout: "inherit", stderr: "inherit" });
    process.exitCode = child.exitCode ?? 1;
  })`;
  return {
    ...common, pin: { exact: version }, step, after: ["bun", "node"],
    check: { sh: `${cache}; ${present} && echo ${version}` },
    install: { kind: "sh", timeoutS: 1200, sh: [
      cache, 'export d T',
      `bun --no-env-file -e ${shQuote(locked)} -- "$d/.fleet-lock" ${shQuote(install)}`,
    ].join("\n") },
  };
}

export async function machineManifest(m: Machine, transport: Transport = transportFor(m), mode: "check" | "install" = "install") {
  const warnings: string[] = [];
  const repos = m.self || m.os !== "linux" ? [] : repoPrerequisites(undefined, mode === "check" ? warnings : undefined);
  if (!repos.length) return { pieces: MANIFEST, warnings };
  // The box already supplies these packages, even when a workflow asks for them explicitly.
  const standard = new Set(CI_PACKAGES.map(p => p.name));
  const covered = repos.map(({ testData: _folders, ...repo }) => ({ ...repo, packages: [...repo.packages, ...standard] }));
  const tasks = mode === "check" ? `, (${taskDrift}), checks => (${workflowReader})(${JSON.stringify(taskRunner)}, ${scriptName}, require("node:path").posix, checks), (${workspaceGlobs}), (${packageChecks})` : "";
  const script = `console.log(JSON.stringify((${inspect})(${JSON.stringify(covered)}, ${JSON.stringify(BROWSERS)}, (${playwrightVersion}), (${workflowDrift}), (${playwrightConfigAt}), (${readPlaywrightConfig})${tasks})))`;
  let readings: Inspection[] = [];
  try {
    const r = await runOn(transport, m, `PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH" bun --no-env-file -e ${shQuote(script)}`, 30_000);
    if (r.code !== 0) throw new Error("reader failed");
    const result = JSON.parse(r.out);
    if (!Array.isArray(result) || result.length !== repos.length) throw new Error("invalid readings");
    readings = result.map((row, i) =>
      Array.isArray(row?.warnings) && row.warnings.every((item: unknown) => typeof item === "string")
        ? row : { warnings: [repos[i]!.key + " invalid prerequisite reading"] });
  } catch { warnings.push("could not inspect synced workflows and Playwright pins"); }
  const extra = new Map<string, Piece>();
  for (const [i, repo] of repos.entries()) {
    const reading = readings[i];
    warnings.push(...(reading?.warnings ?? []));
    // A box response must never interpolate arbitrary text into the install shell.
    const pin = reading?.version;
    const version = typeof pin === "string" && /^\d+\.\d+\.\d+$/.test(pin) ? pin : undefined;
    for (const pkg of repo.packages) if (!standard.has(pkg)) extra.set("apt." + pkg, aptPiece(pkg, "repo system package", "repo.apt." + pkg));
    for (const font of repo.fonts) extra.set("apt." + font, aptPiece(font, "repo font", "repo.font." + font));
    for (const deps of [true, false]) for (const browser of deps ? repo.playwright.deps : repo.playwright.browsers) {
      const piece = browserPiece(repo.key, version, browser, deps);
      extra.set(piece.id, piece);
    }
    for (const piece of configPieces(repo.key, version, reading?.configs, m.name)) if (!extra.has(piece.id)) extra.set(piece.id, piece);
    for (const data of repo.testData ?? []) {
      const piece = dataPiece(repo.key, data, m.name);
      extra.set(piece.id, piece);
    }
  }
  return { pieces: extra.size ? [...MANIFEST, ...extra.values()] : MANIFEST, warnings };
}

/** Manual, so a box without the folder is reported and still takes every other run. */
function dataPiece(key: string, d: TestData, host: string): Piece {
  const path = d.source.startsWith("~/") ? `"$HOME"/${shQuote(d.source.slice(2))}` : shQuote(d.source);
  return {
    id: `repo.${key}.data.${d.name}`, name: `test data ${d.name}`, purpose: `test data ${d.name} for ${d.when.join(", ")}`,
    os: ["linux"], tier: "prereq", policy: "rolling", pin: { present: true }, check: { sh: `[ -d ${path} ] && echo present` },
    // Reports and questions quote these, so only the check itself holds the folder.
    install: { kind: "manual", how: `copy the folder that testData ${d.name} names to ${host}` },
  };
}

const LOCAL_URL =/^(https?):\/\/(localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?(?:[/?#]|$)/;

/** What the repo's Playwright configs need on a box: Playwright's own browsers for the pinned version, Fleet's test browser
 *  behind each named channel, and the app a local baseURL points at when no webServer starts it. */
export function configPieces(key: string, version: string | undefined, configs: unknown, host: string): Piece[] {
  const pieces: Piece[] = [];
  for (const raw of Array.isArray(configs) ? configs : []) {
    if (typeof raw?.path !== "string" || !Array.isArray(raw.channels) || !Array.isArray(raw.browsers)) continue;
    const config = raw.path.replace(/[^\w./ -]/g, "_");
    for (const browser of raw.browsers) if (BROWSERS.includes(browser)) pieces.push(browserPiece(key, version, browser, false));
    for (const channel of raw.channels as Channel[]) {
      if (!Object.hasOwn(CHANNELS, channel)) continue;
      const pinned = BROWSER_DIR + "/" + CFT_VERSION + "/";
      pieces.push({
        id: `repo.${key}.channel.${channel}`, name: `browser channel '${channel}' at ${channelPath(channel, "linux")}`,
        purpose: `${config} launches channel '${channel}'; the sandbox binds Fleet's test browser at that path`,
        os: ["linux"], tier: "prereq", policy: "pinned", pin: { present: true },
        check: { sh: `{ [ -x "${pinned}${CFT_LINUX}" ] || [ -x "${pinned}${CFT_LINUX_ARM}" ]; } && echo present` },
        install: { kind: "manual", how: `fleet install ${host} brings Fleet's test browser (Chrome for Testing ${CFT_VERSION})` },
      });
    }
    // Checks run without the host network: no box can serve a local baseURL that no webServer starts, so it never reads present.
    const url = typeof raw.baseURL === "string" && !raw.webServer ? LOCAL_URL.exec(raw.baseURL) : null;
    const port = url && (url[3] ?? (url[1] === "https" ? "443" : "80"));
    if (url) pieces.push({
      id: `repo.${key}.app.${port}`, name: `the app at ${url[2]}:${port}`, purpose: `baseURL in ${config}, which starts no webServer`,
      os: ["linux"], tier: "prereq", policy: "rolling", pin: { present: true }, check: { sh: ":" },
      install: { kind: "manual", how: `give ${config} a webServer that starts the app; checks run without the host network` },
    });
  }
  return pieces;
}

/** A box that lacked what a repo's browser tests need, as one run found it. */
export type Gap = Missing & { host: string };
export const PREREQUISITE = "prerequisite missing on ";
const EVERY_BOX = "every box";
/** The verdict travels as text, so a gap only the repo can close is told by the host it names. */
export const repoGap = (line: string) => line.startsWith(`${PREREQUISITE}${EVERY_BOX}:`);
export const everyBox = (m: Missing): Gap => ({ ...m, host: EVERY_BOX });
export const prerequisiteLine = (g: Gap) =>
  `${PREREQUISITE}${g.host}: ${g.what} (${g.where}) — install: ${g.byFleet ? `fleet install ${g.host} (${g.how})` : g.how}`;

export const gapsFile = (env: NodeJS.ProcessEnv = process.env) => join(dirname(stateFile(env)), "prerequisite-gaps.json");
type GapRecord = { repo: string; at: string; gap: Gap };

function readGaps(file: string): GapRecord[] {
  if (!existsSync(file)) return [];
  try {
    const rows = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(rows) ? rows.filter(r => typeof r?.repo === "string" && typeof r.at === "string" && typeof r.gap?.host === "string") : [];
  } catch { return []; }
}

export function recordGap(repo: string, gap: Gap, nowMs = Date.now(), file = gapsFile()) {
  const rows = readGaps(file).filter(r => !(r.repo === repo && r.gap.host === gap.host && r.gap.data === gap.data));
  writeFileNoFollow(file, JSON.stringify([...rows, { repo, at: new Date(nowMs).toISOString(), gap }]) + "\n", { mode: 0o600, durable: true });
}

/** A repo's records that no later `fleet check` of their box has superseded. */
function standingGaps(repo: string, machines: MachineState[], file: string): Gap[] {
  const checked = new Map(machines.map(m => [m.name, Date.parse(m.at)]));
  return readGaps(file).filter(r => r.repo === repo && !((checked.get(r.gap.host) ?? -Infinity) > Date.parse(r.at))).map(r => r.gap);
}

/** The boxes a run found lacking what the repo's browser tests need, by name. Missing test data is kept apart. */
export function knownGaps(repo: string, state = loadState(), file = gapsFile()): Map<string, Gap> {
  return new Map(standingGaps(repo, state?.machines ?? [], file).filter(g => !g.data).map(g => [g.host, g]));
}

/** The boxes known to lack one of a repo's test data sets, each with that set's name: from their last `fleet check`,
 *  or found by a run since. */
export function dataLacking(repo: string, machines: MachineState[], file = gapsFile()): Map<string, string> {
  const prefix = `repo.${repo}.data.`;
  const lacking = new Map<string, string>();
  for (const m of machines) for (const p of m.install?.pieces ?? []) {
    if (p.status === "missing" && p.id.startsWith(prefix)) lacking.set(m.name, p.id.slice(prefix.length));
  }
  for (const g of standingGaps(repo, machines, file)) if (g.data) lacking.set(g.host, g.data);
  return lacking;
}

/** A gap line that says no box holds a data set; only a person can change that. */
export const dataOnNoBox = (line: string) => line.startsWith(`${PREREQUISITE}${EVERY_BOX}: test data `);
/** A run that stopped only because its box lacked test data: nothing it built is at fault. */
export const stoppedForData = (reason = "") => /^prerequisite missing on [^:]+: test data /.test(reason);

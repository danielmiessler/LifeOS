/**
 * `fleet checks`: a worktree's declared checks on a box, with no agent and no model. The change travels as one throwaway
 * commit on the merge base, so the box stages and judges it as it does a build's change (jobs/check-scope.ts).
 * Exit 0 all passed · 1 a check failed · 2 bad arguments · 3 not judged.
 */
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { executionBudgetMs, workerWaitMs } from "../jobs/check-recipe";
import type { ScopeFacts } from "../jobs/check-scope";
import type { CheckResult, CheckPart } from "../jobs/claude-play";
import { holdPrime, releaseLease, reserveHost } from "./leases";
import { bareDir, checkLimits, gitSource, repoChecks, repoTestData } from "./repo";
import { runOn, sshTransport } from "./roster";
import { runCaps } from "./run-caps";
import type { Transport } from "./types";
import { followUnit, stopUnitCommand, unitArgv, unitRuntimeSeconds, unitStateCommand } from "./unit";
import { cleanup, stage, stayReason, textHoldsSecret } from "./worker";
import { writeRunSpec } from "./worktree";

const USAGE = "usage: fleet checks --cwd <worktree> [--base origin/main] [--host <name|auto>] [--json]";
const TAIL_LINES = 40;

class Usage extends Error {}

type Row = { kind: string; check: string; package: string; status: "pass" | "fail" | "skipped" | "not-judged"; outcome: string; seconds: number; note?: string; output?: string };
type Report = { status: "pass" | "fail" | "not-judged"; reason?: string; head?: string; base?: string; uncommitted?: boolean; host?: string; runId?: string; leftover?: string[]; checks: Row[] };

/** The worktree as it stands, as one commit on its merge base. Only a scratch index is written, never the checkout's. */
function snapshot(cwd: string, baseRef: string) {
  let top = cwd;
  const run = (args: string[], env: Record<string, string> = {}) =>
    Bun.spawnSync(["git", "-C", top, ...args], { env: { ...process.env, ...env }, timeout: 120_000, maxBuffer: 1024 ** 3 });
  const git = (args: string[], env?: Record<string, string>) => {
    const r = run(args, env);
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim().slice(-300)}`);
    return r.stdout.toString().trim();
  };
  const checkout = run(["rev-parse", "--show-toplevel"]);
  if (checkout.exitCode !== 0) throw new Usage(`${cwd} is not in a git checkout`);
  top = checkout.stdout.toString().trim();
  const merged = run(["merge-base", "--end-of-options", baseRef, "HEAD"]);
  if (merged.exitCode !== 0) throw new Usage(`no merge base between ${baseRef} and HEAD`);
  const base = merged.stdout.toString().trim(), head = git(["rev-parse", "HEAD"]);
  const scratch = mkdtempSync(join(tmpdir(), "fleet-checks-"));
  try {
    const index = resolve(top, git(["rev-parse", "--git-path", "index"])), env = { GIT_INDEX_FILE: join(scratch, "index") };
    if (existsSync(index)) {
      copyFileSync(index, env.GIT_INDEX_FILE);
      // git trusts a stat match only for files older than the index, so the copy keeps the original's time.
      const { atime, mtime } = statSync(index);
      utimesSync(env.GIT_INDEX_FILE, atime, mtime);
    }
    git(["add", "-A"], env);
    const tree = git(["write-tree"], env);
    // Uncommitted work has never been anywhere else, so it gets the screen a copied task folder gets.
    const changed = git(["diff-tree", "-r", "-z", "--no-renames", "--diff-filter=d", "--ignore-submodules=all", "HEAD", tree]).split("\0");
    for (let i = 0; i + 1 < changed.length; i += 2) {
      const path = changed[i + 1]!, read = run(["cat-file", "blob", changed[i]!.split(" ")[3]!]);
      const why = stayReason(path) ?? (/(^|\/)\.npmrc$/i.test(path) ? "npm settings can hold a registry token" : null)
        ?? (read.exitCode !== 0 ? "it could not be read back to be screened" : textHoldsSecret(read.stdout) ? "credential-shaped contents" : null);
      if (why) throw new Error(`${path} is uncommitted and stays here (${why}); it never goes to a fleet machine`);
    }
    // Fixed identity and dates: the same work is the same commit, so reruns add nothing to the box's repo.
    const who = Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap(r => [[`GIT_${r}_NAME`, "fleet"], [`GIT_${r}_EMAIL`, "fleet@localhost"], [`GIT_${r}_DATE`, "1000000000 +0000"]]));
    const commit = git(["commit-tree", tree, "-p", base, "-m", "fleet checks"], who);
    const files = git(["diff-tree", "-r", "-z", "--no-renames", "--name-only", base, tree]).split("\0").filter(Boolean);
    return { top, head, base, commit, files,
      uncommitted: tree !== git(["rev-parse", "HEAD^{tree}"]), empty: tree === git(["rev-parse", base + "^{tree}"]) };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

/** One row per check and package, from the box's one line of output. Anything unreadable throws, so it is never a pass. */
function readResults(output: string): { got: Row[]; scope?: ScopeFacts } {
  let data: { checks?: CheckResult[]; parts?: CheckPart[]; scope?: ScopeFacts };
  try { data = JSON.parse(output.trim().split("\n").at(-1)!); }
  catch { throw new Error("the run's output was lost or cut off"); }
  const { checks, parts, scope } = data ?? {};
  if (!Array.isArray(checks) || !checks.length || !Array.isArray(parts)
    || !checks.every(c => typeof c?.script === "string" && typeof c.outcome === "string" && typeof c.ms === "number" && typeof c.tail === "string"))
    throw new Error("the box reported no readable check results");
  const whole = scope && [scope.changed, scope.uncovered, scope.partial].every(Array.isArray);
  return { scope: whole ? scope : undefined, got: checks.flatMap(c => {
    const held = [...(c.preexisting ?? []), ...(c.flaky ?? [])];
    const packages = c.packages?.length ? c.packages : [{ dir: c.dir ?? ".", outcome: c.outcome, exit: c.exit, ms: c.ms }];
    return packages.map((p): Row => {
      const under = held.filter(f => inside(f, p.dir));
      const status = p.outcome === "fail" || p.outcome === "timeout" ? "fail" : p.outcome === "skipped" ? "skipped"
        : p.outcome === "pass" && p.exit === 0 && !under.length ? "pass" : "not-judged";
      const note = under.length ? `fails on the base too or only under load, so later steps never ran: ${under.join(", ")}`
        : status === "pass" ? (c.partial ? "partial coverage" : undefined) : p.outcome === "pass" ? `reported pass with exit ${p.exit}` : p.outcome;
      const tail = parts.find(x => x.script === c.script && x.dir === p.dir)?.tail || c.tail;
      return { kind: c.kind, check: c.script, package: p.dir, status, outcome: p.outcome, seconds: Number((p.ms / 1000).toFixed(1)), ...(note && { note }),
        ...(status !== "pass" && tail && { output: tail.trimEnd().split("\n").slice(-TAIL_LINES).join("\n") }) };
    });
  }) };
}

const inside = (file: string, dir: string) => dir === "." || file.startsWith(dir + "/");

const list = (names: string[]) => names.slice(0, 10).join(", ") + (names.length > 10 ? ` and ${names.length - 10} more` : "");

/** Why what the box says it judged keeps a run from passing, given the changed files sent to it. */
function unjudged(files: string[], scope?: ScopeFacts) {
  if (!scope) return "the box did not report what it judged";
  const sent = new Set(files), seen = new Set(scope.changed), reasons: string[] = [];
  const differs = [...files.filter(f => !seen.has(f)), ...scope.changed.filter(f => !sent.has(f))];
  if (differs.length) reasons.push(`the box saw different changed files: ${list(differs)}`);
  else if (scope.rewritten !== false) reasons.push("the run itself changed a file that was sent");
  // Prose outside every package has no check to miss.
  const lost = scope.uncovered.filter(f => !/\.md$/i.test(f));
  const gaps = [...(lost.length ? [`nothing covered ${list(lost)}`] : []), ...scope.partial];
  if (gaps.length) reasons.push(`coverage is incomplete: ${gaps.join(", ")}`);
  // Scripts, workspaces and the install come from the merge base. Which edits to them matter is CI's to find out.
  const stale = files.filter(f => /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(lock|workspace)\.yaml|bun\.lockb?|turbo\.jsonc?|\.nvmrc)$|^\.fleet\//.test(f));
  if (stale.length) reasons.push(`the run takes these from the merge base, so the edit was not judged: ${list(stale)}`);
  return reasons.join("; ");
}

/** Stages, runs and reads back one box run. Whatever happens, the unit, the run folder and the lease are given back. */
async function onBox(cwd: string, want: string, snap: ReturnType<typeof snapshot>, report: Report, transport: Transport) {
  const source = gitSource(cwd, undefined, snap.base);
  if (!source.ok) throw new Error(source.why);
  const { url, key, root } = source.src;
  const checks = repoChecks(url);
  if (!checks.length) throw new Error(`no check applies: fleet-repos.json declares none for ${url}`);
  if (snap.empty) throw new Error("no check applies: nothing differs from the merge base");
  const git = { ...source.src, base: snap.commit, checkBase: snap.base, ephemeral: true as const };
  const id = "checks-" + randomUUID();

  let stopped: Error | undefined, interrupt!: (e: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  interrupted.catch(() => {});
  const onSignal = (signal: NodeJS.Signals) => { stopped ??= new Error(`interrupted by ${signal}`); interrupt(stopped); };
  // A step already running on the box finishes; no later one starts, so nothing is created after the teardown.
  const gated: Transport = (m, command) => stopped ? { argv: ["/bin/sh", "-c", "exit 44"] } : transport(m, command);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, onSignal);
  try {
    const reserved = await reserveHost(want, { item: id, pid: process.pid, runner: "claude", linuxOnly: true, worktree: true, repoKey: key,
      size: source.packageSize, packageCaps: source.packageCap?.caps, transport });
    if (!reserved.ok) throw new Error(reserved.reason);
    const { host, lease } = reserved;
    let launched = false, finished = false, staging = false;
    try {
      if (stopped) throw stopped;
      report.host = host.name;
      report.runId = id;
      invariant(host.linux, "checks need an enrolled Linux box");
      const caps = runCaps(source.packageCap?.caps ?? host.linux.caps, host.linux.machine);
      staging = true;
      await stage({ host, id, cwd: root, git, runner: "claude", prompt: "Run the repo's checks", transport: gated, onToolchain: note => console.error(note) });
      const testData = repoTestData(url);
      const spec = { checksOnly: true, runId: id, git: { key, base: git.base, checkBase: git.checkBase }, checks,
        limits: checkLimits(url, host.name), ...(testData.length && { testData }), unit: true, caps };
      await writeRunSpec(host, id, Buffer.from(JSON.stringify(spec)), gated);
      const launch = unitArgv(id, { agentMs: workerWaitMs }, executionBudgetMs(checks), caps);
      const output: Buffer[] = [];
      launched = true;
      const end = await Promise.race([followUnit(host, id, 0, lines => output.push(lines), { poll: launch }, gated), interrupted]);
      finished = !end.neverLaunched;
      if (end.code || end.fault) throw new Error(`the run was lost on ${host.name}: ${end.fault ?? "exit " + end.code} ${end.stderrTail}`.trim());
      const { got, scope } = readResults(Buffer.concat(output).toString());
      report.checks = got;
      const reason = unjudged(snap.files, scope);
      if (reason) report.reason = reason;
    } catch (error) {
      throw stopped ?? error;
    } finally {
      const left = (what: string) => {
        (report.leftover ??= []).push(what);
        console.error(`${id}: could not ${what} on ${host.name}. Run fleet clean when it is back.`);
      };
      const remote = (command: string) => runOn(transport, host, command).catch(() => undefined);
      let running = false;
      if (launched && !finished && (await remote(stopUnitCommand(id)))?.code !== 0) {
        // A unit that already ended cannot be stopped either.
        const state = await remote(unitStateCommand(id));
        running = state?.code !== 0 || state.out.trim() === "running";
        if (running) left("stop the unit");
      }
      if (staging) {
        await cleanup({ host, id, transport }).catch(() => left("remove the run folder"));
        const b = bareDir(key);
        if ((await remote(`[ ! -d ${b} ] || git -C ${b} update-ref -d refs/fleet/${git.base}`))?.code !== 0) left("drop the run's ref");
      }
      try {
        // A unit that may still run stays charged to its box until its systemd deadline, as a detached prime's does.
        // The lease ledger takes a deadline only under a prime's unit name.
        if (running) holdPrime(lease!.id, "prime-" + id.slice("checks-".length), unitRuntimeSeconds(workerWaitMs, executionBudgetMs(checks)));
        else releaseLease(lease!.id);
      } catch (error) { console.error(`${id}: could not give back or hold the placement lease: ${error}`); }
    }
  } finally {
    for (const s of signals) process.off(s, onSignal);
  }
}

function print(r: Report) {
  const label = { pass: "PASS", fail: "FAIL", skipped: "SKIP", "not-judged": "NOT JUDGED" };
  for (const c of r.checks) {
    console.log(`${label[c.status].padEnd(12)}${c.check} @ ${c.package}  ${c.seconds}s${c.note ? `  (${c.note})` : ""}`);
    if (c.output && c.status !== "skipped") console.log(c.output.replace(/^/gm, "    "));
  }
  const count = (s: Row["status"]) => r.checks.filter(c => c.status === s).length;
  const what = r.head ? ` · ${r.head.slice(0, 12)} ${r.uncommitted ? "with uncommitted work" : "committed work only"} against ${r.base!.slice(0, 12)}` : "";
  console.log(`checks ${label[r.status]}: ${count("pass")} passed, ${count("fail")} failed, ${count("not-judged")} not judged${r.reason ? `; ${r.reason}` : ""}${what}${r.host ? ` on ${r.host}` : ""}`);
}

export async function checksCli(args: string[], transport: Transport = sshTransport): Promise<number> {
  const values: Record<string, string> = { "--base": "origin/main", "--host": "auto" };
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!, value = args[i + 1];
    if (a === "--json") json = true;
    else if (["--cwd", "--base", "--host"].includes(a) && value && !value.startsWith("-")) values[a] = args[++i]!;
    else { console.error(USAGE); return 2; }
  }
  const cwd = values["--cwd"];
  if (!cwd || !existsSync(cwd)) { console.error(cwd ? `no worktree at ${cwd}` : USAGE); return 2; }
  const report: Report = { status: "not-judged", checks: [] };
  try {
    const snap = snapshot(resolve(cwd), values["--base"]!);
    Object.assign(report, { head: snap.head, base: snap.base, uncommitted: snap.uncommitted });
    await onBox(resolve(cwd), values["--host"]!, snap, report, transport);
    const any = (s: Row["status"]) => report.checks.some(c => c.status === s);
    report.status = any("fail") ? "fail" : report.reason || any("not-judged") || !any("pass") ? "not-judged" : "pass";
    if (!any("fail") && !any("not-judged") && !any("pass")) report.reason ??= "no declared check applies to what changed";
  } catch (error) {
    if (error instanceof Usage) { console.error(error.message); return 2; }
    report.reason = error instanceof Error ? error.message : String(error);
  }
  if (json) console.log(JSON.stringify(report));
  else print(report);
  return { pass: 0, fail: 1, "not-judged": 3 }[report.status];
}

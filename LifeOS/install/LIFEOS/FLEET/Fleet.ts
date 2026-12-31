#!/usr/bin/env bun
/**
 * fleet — the principal's own machines, enrolled once, serving local inference and batch jobs.
 *
 *   fleet enroll <name> --ssh <alias> --owned    prove key-only SSH, read the hardware, add to the roster
 *   fleet enroll <name> --self --owned           add this machine itself, reached locally; jobs only while you are away
 *   fleet remove <name>                          leave the fleet and clean its files
 *   fleet list [--json]                          the roster with each machine's capabilities and why
 *   fleet prime <box> <owner/repo>               run cached checks at the synced base
 *   fleet check [<name>] [--deep] [--json]       re-read every machine; --deep asks each model server for an answer
 *   fleet alias [<short> [<tag>]]                list, set or remove a model alias the local lane resolves
 *   fleet prefer [<name> prefer|normal|less|manual]   how auto placement treats a machine; bare lists them
 *   fleet patch [<name>] [--json]                update every machine with the access its login has, then bring it to the
 *                                                official install where patch may; never restarts
 *   fleet install <name…> [--plan] [--json]      bring enrolled machines to the whole official install;
 *                                                --plan reads each machine and prints what a run would do, changing nothing
 *   fleet manifest [--json]                      the official install: its version and every piece per OS
 *   fleet clean                                  remove every Fleet file from every machine
 *   fleet run <adapter.ts> [--local N] [args]    play a job here and on every jobs-capable machine
 *   fleet report --run <log.jsonl>               cells per minute by machine
 *   fleet skiff base <name>                      make the stopped skiff-base VM on a machine, once
 *   fleet skiff run <name> [--in <file>] [--label <job>] -- <command…>   launch a throwaway VM, run one command, strike it
 *   fleet skiff list|strike <name> [--all]       show or strike the skiffs on a machine
 *   fleet signin <name…>                         start each machine's own Claude sign-in and print its link
 *   fleet signin <name> --code <code>            finish it there: token written on the machine, one test job
 *   fleet signin <name> --code <code> --account <slug>  the same, as one more pool account on that machine
 *   fleet signin <name> --code <code> [--account <slug>] --box  the same for an account the Mac holds; refused without --box
 *   fleet accounts [<name>|mac] [--json]        read Claude and Codex usage and the Mac's Morph daily allowance into the pool
 *                                                Each row says where its sign-in is held, mac or box, never a value
 *   fleet accounts --held [--json]              list the accounts and where each is held, reading nothing
 *   fleet account add claude <slug>             mint a setup-token here and print its link; held on the Mac
 *   fleet account add claude <slug> --code <code>   finish it: the token goes into the key store, one test call
 *   fleet account add codex <slug>              a dedicated codex login in its own private home here, never ~/.codex
 *   fleet account import claude <slug> --from <name> [--remove]   move a box's token into the key store over ssh;
 *                                                --remove deletes the box copy once the key store holds it
 *   fleet reattach <runId>                    follow and collect an existing Linux worker run
 *   fleet resume [--dry-run]                    re-dispatch parked runs whose accounts have reset
 *   fleet checks --cwd <worktree> [--base origin/main] [--host <name|auto>] [--json]   run the repo's declared checks
 *                                                on a box for the packages the worktree changed, uncommitted work
 *                                                included, with no agent; exit 0 passed, 1 failed, 2 usage, 3 not judged
 *   fleet quality <run-dir> [--checkout <dir> --base <branch>] [--rereview] [--no-run-tests] [--json]  pre-PR gates on a
 *                                                finished run's patch and worktree: cross-lineage review, simplify and weakened
 *                                                tests, fail-before proof, timeout raises, marker tests; the result goes
 *                                                beside the run's report, and with --checkout it is recorded for that checkout's
 *                                                HEAD, which `fleet policy open-pr` requires
 *   fleet orchestrate poll --dry [--repo <owner/name>]   triage open issues and reconcile the ledger (ORCHESTRATOR.md)
 *   fleet orchestrate sweep [--repo <owner/name>] [--dry-run]   release checkouts for merged or closed PRs
 *   fleet orchestrate retriage --repo <owner/name> [--older-than 3d] [--max N] [--dry-run]   triage blocked units
 *                                                again once their verdict is older than the cutoff, oldest first, 20
 *                                                at most; prints old and new verdict with the reason. The live loop does
 *                                                a few each pass (`retriage` in fleet-repos.json, default 5 and 3d)
 *   fleet orchestrate run --repo <owner/name> [--once] [--max-units N]   the live loop: poll, place builds through
 *                                                Worker.ts, gate and publish their patches through fleet policy (lib/live.ts)
 *   fleet orchestrate supervise --repo <owner/name> [--interval S] [--max-units N]   live passes with no cap, one supervisor per repo,
 *                                                the top-rung model judging errors and escalations (lib/supervise.ts)
 *   fleet orchestrate mac-work [--repo <owner/name>] [--json] [--wait [--timeout-sec N]]   work only the principal's
 *                                                machine can do; --wait blocks until there is some
 *   fleet orchestrate mac-claim <owner/name#N>   lease one of those items (4 h) and print its brief as JSON
 *   fleet orchestrate mac-finish <owner/name#N> <lease> --pr <url> | --release <reason>   end the lease
 *   fleet orchestrate questions                  what waits for the principal: questions and refused actions, and questions Fleet closed itself
 *   fleet orchestrate answer <id> <words>        the principal's answer or yes, verified verbatim on GitHub or in Claude Code
 *                                                add --option <letter> before the words when they mean a listed option
 *   fleet orchestrate digest [--force]          write the day's run digest from the ledger
 *   fleet orchestrate triage <owner/name#N> <verdict> --reason <why>   override the judge's verdict
 *   fleet orchestrate adopt <owner/name#N | PR URL> [--issue <owner/name#M>]   tend an open PR someone else opened
 *   fleet orchestrate accept-test <owner/name#N|all-not-visible> --by <words>   the principal's ruling that a walk-queued
 *                                                unit closes on its merged PR's test instead of the walk
 *
 * Exit codes: 0 ok · 1 refused or failed · 2 usage · 3 `mac-work --wait` timed out, or `checks` could not judge.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkAll } from "./lib/check";
import { enroll, remove } from "./lib/enroll";
import { machineSizing, packageSize } from "./lib/run-caps";
import { machineLine as line } from "./lib/line";
import { describeInstall, type InstallOutcome, installMachine, installPlan } from "./lib/install";
import { carried, FLEET_INSTALL_VERSION, installStatus, MANIFEST, pinWords } from "./lib/manifest";
import { describePatch, patchAll } from "./lib/patch";
import { loadRoster, loadState, runOn, saveRoster, setPreference, transportFor } from "./lib/roster";
import { idleSeconds } from "./lib/probe";
import { readyJobHeads, localPlan, troubleReader } from "./jobs/heads";
import type { Adapter, MachineState } from "./lib/types";
import { commandFromArgv, skiffBase, skiffList, skiffRun, skiffStrike } from "./lib/skiff";
import { signinStart } from "./lib/signin";
import { dueRuns, loadAccounts, resumePark, parkedRuns, SLUG_RE } from "./lib/accounts";

export function signinSummary({ ok, code }: { ok: boolean; code: number }): string {
  return ok ? "Saved and verified" : `Sign-in check failed (exit ${code})`;
}

const [cmd, ...rest] = process.argv.slice(2);
const flag = (f: string) => rest.includes(f);
const opt = (f: string) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
const positional = () => rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--ssh", "--local", "--run", "--code", "--account"].includes(rest[i - 1]!)));

function sizingLine({ runSize, runCaps }: ReturnType<typeof machineSizing>, os: string) {
  const burst = os === "macos" ? "no cgroup cap on macOS" : runCaps
    ? `${runCaps.cpuQuota} CPU, ${Number(packageSize(runCaps).ramGb.toFixed(3))} GiB` : "unknown";
  return `\n${"".padEnd(18)}reservation ${runSize.cores} core${runSize.cores === 1 ? "" : "s"}, ${runSize.ramGb} GiB · burst ${burst}`;
}

async function main(): Promise<number> {
  if (cmd === "reattach") {
    if (rest.length !== 1) { console.error("usage: fleet reattach <runId>"); return 2; }
    try { return await (await import("../TOOLS/CodexProgress")).reattach(rest[0]!); }
    catch (error) { console.error(String(error)); return 1; }
  }
  if (cmd === "quality") return (await import("./lib/quality")).qualityCli(rest);
  if (cmd === "checks") return (await import("./lib/checks")).checksCli(rest);
  if (cmd === "resume") {
    const due = dueRuns(undefined, undefined, loadAccounts());
    let failures = 0;
    for (const p of due) {
      console.log(`${flag("--dry-run") ? "would resume" : "resuming"} ${p.id}: parked ${p.at} (${p.reason})`);
      if (flag("--dry-run")) continue;
      try {
        const pid = resumePark(p);
        console.log(pid === null ? `  ${p.id} skipped, already claimed or changed` : `  pid ${pid}`);
      } catch (error) {
        failures++;
        console.error(`  ${p.id} remains pending: ${String(error)}`);
      }
    }
    if (!due.length) console.log(`no parked run is due (${parkedRuns().length} still waiting)`);
    return failures ? 1 : 0;
  }
  if (cmd === "prime") {
    const [box, slug] = rest;
    if (!box || !slug || rest.length !== 2) { console.error("usage: fleet prime <box> <owner/repo>"); return 2; }
    const machine = loadRoster().machines.find(m => m.name === box);
    if (!machine || machine.os !== "linux" || machine.self) { console.error("prime needs an enrolled Linux worker"); return 1; }
    try {
      const { primeChecks } = await import("./lib/worktree");
      const result = await primeChecks(machine, slug);
      console.log(`${slug} on ${box} at ${result.base} in ${result.ms} ms`);
      for (const c of result.checks) {
        const dirs = c.packages?.map(p => p.dir).join(", ") ?? c.dir ?? ".";
        console.log(`bun run ${c.script} @ ${dirs}  ${c.outcome}  ${c.ms} ms`);
        if (c.outcome !== "pass" && c.tail) console.error(c.tail);
        console.log(`Log on ${box} at ${c.log}`);
      }
      return result.checks.every(c => c.outcome === "pass") ? 0 : 1;
    } catch (error) { console.error(String(error)); return 1; }
  }
  const { batchCleanCommand, CLEAN_COMMAND, newBatchId, run } = await import("./jobs/run");
  const { chargeLoad } = await import("./lib/leases");
  const { ReplaySink } = await import("./lib/sink");
  if (cmd === "skiff") {
    const [sub, name] = rest;
    const m = loadRoster().machines.find((x) => x.name === name);
    if (!sub || !name) { console.error("usage: fleet skiff base|run|list|strike <machine> [--in <file>] [-- <command…>]"); return 2; }
    if (!m) { console.error(`${name} is not enrolled`); return 1; }
    if (sub === "base") { const r = await skiffBase(m); process.stdout.write(r.out); process.stderr.write(r.err); return r.code === 0 ? 0 : 1; }
    if (sub === "list") { const r = await skiffList(m); process.stdout.write(r.out || "no skiffs\n"); return r.code === 0 ? 0 : 1; }
    if (sub === "strike") { const r = await skiffStrike(m, flag("--all")); process.stdout.write(r.out || "nothing to strike\n"); return r.code === 0 ? 0 : 1; }
    if (sub === "run") {
      const dd = rest.indexOf("--");
      const command = dd >= 0 ? commandFromArgv(rest.slice(dd + 1)) : "";
      const pre = dd >= 0 ? rest.slice(0, dd) : rest;
      const inPath = pre.includes("--in") ? pre[pre.indexOf("--in") + 1] : undefined;
      const label = pre.includes("--label") ? pre[pre.indexOf("--label") + 1] : undefined;
      if (inPath && !(await Bun.file(inPath).exists())) { console.error(`no file at ${inPath}`); return 2; }
      if (!command.trim()) { console.error("usage: fleet skiff run <machine> [--in <file>] -- <command…>"); return 2; }
      const r = await skiffRun(m, command, { sink: new ReplaySink(), input: inPath ? Bun.file(inPath) : undefined, label });
      process.stdout.write(r.out); process.stderr.write(r.err);
      if ("refused" in r) return 1;
      console.error(`skiff ${r.name} (${r.label}) on ${m.name}: exit ${r.code}, ${r.seconds} s, struck`);
      return r.code;
    }
    console.error(`unknown skiff command ${sub}`); return 2;
  }
  if (cmd === "enroll") {
    const [name] = positional();
    const self = flag("--self");
    const ssh = self ? "local" : (opt("--ssh") ?? name);
    if (!name || !ssh) { console.error("usage: fleet enroll <name> (--ssh <alias> | --self) --owned"); return 2; }
    const sink = new ReplaySink();
    // Enrollment installs the whole official install; a piece it could not install is named.
    const r = await enroll({ name, ssh, owned: flag("--owned"), self }, { sink, install: (m) => installMachine(m, { mode: "enroll", sink }) });
    if (flag("--json")) console.log(JSON.stringify(r, null, 2));
    else if (r.refused) console.log(`refused ${name}:\n${r.refused.map((x) => `  - ${x}`).join("\n")}`);
    else console.log(`enrolled${r.install ? `\n${describeInstall(r.install)}` : ""}\n${line(r.state!)}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === "remove") {
    const [name] = positional();
    if (!name) { console.error("usage: fleet remove <name>"); return 2; }
    const m = remove(name, { sink: new ReplaySink() });
    if (!m) { console.error(`${name} is not enrolled`); return 1; }
    if (m.self) { console.log(`removed ${name}`); return 0; }
    const c = await runOn(transportFor(m), m, CLEAN_COMMAND, 60_000).catch((e) => ({ code: 255, out: "", err: String(e) }));
    console.log(`removed ${name}${c.code === 0 ? ", files cleaned" : `; cleaning its files failed (exit ${c.code}), run fleet clean when it is back`}`);
    return 0;
  }
  if (cmd === "check") {
    const [only] = positional();
    const roster = loadRoster();
    if (only && !roster.machines.some((m) => m.name === only)) { console.error(`${only} is not enrolled (fleet enroll ${only} --ssh <alias> --owned)`); return 1; }
    const s = await checkAll({ deep: flag("--deep"), sink: new ReplaySink(), only });
    const machines = s.machines.map(m => {
      const row = roster.machines.find(r => r.name === m.name)!;
      return { ...m, ...machineSizing(roster, row, m) };
    });
    if (flag("--json")) console.log(JSON.stringify({ ...s, machines }, null, 2));
    else for (const m of machines.filter(x => !only || x.name === only)) console.log(line(m) + sizingLine(m, m.facts?.os ?? "unknown"));
    return 0;
  }
  if (cmd === "list") {
    const roster = loadRoster(), state = loadState();
    const by = new Map((state?.machines ?? []).map((m) => [m.name, m]));
    if (flag("--json")) { console.log(JSON.stringify({ at: state?.at ?? null, machines: roster.machines.map((m) => ({ ...m, ...machineSizing(roster, m, by.get(m.name)), state: by.get(m.name) ?? null })) }, null, 2)); return 0; }
    if (!roster.machines.length) { console.log("no machines enrolled (fleet enroll <name> --ssh <alias> --owned)"); return 0; }
    console.log(`checked ${state?.at ?? "never"}`);
    // The install status is re-read against the manifest as it stands now, so a version bumped since the check shows.
    const now = (s: MachineState): MachineState => { const install = installStatus(s.facts, { self: s.self, previous: s.install }); const { install: _was, ...rest } = s; return install ? { ...rest, install } : rest; };
    for (const m of roster.machines) console.log((by.has(m.name) ? line(now(by.get(m.name)!)) : `${m.name.padEnd(8)} unchecked`)
      + sizingLine(machineSizing(roster, m, by.get(m.name)), m.os) + (m.prefer ? `\n${"".padEnd(18)}placement: ${m.prefer}` : ""));
    return 0;
  }
  if (cmd === "prefer") {
    const [name, level] = positional();
    const r = loadRoster();
    if (!name) { for (const m of r.machines) console.log(`${m.name.padEnd(8)} ${m.self ? "this machine (never placed by auto)" : (m.prefer ?? "normal")}`); return 0; }
    const set = setPreference(r, name, level);
    if (!set.ok) { console.error(set.why); return set.code; }
    saveRoster(set.roster);
    new ReplaySink().write({ what: "placement-preference", severity: "info", title: `Fleet: ${name} placement set to ${level}`, summary: `auto placement now treats ${name} as ${level}`,
      dedupKey: `fleet:prefer:${name}:${level}:${new Date().toISOString().slice(0, 16)}`, meta: { machine: name, prefer: level } });
    console.log(`${name} → ${level}`);
    return 0;
  }
  if (cmd === "alias") {
    const [name, tag] = positional();
    const r = loadRoster();
    if (!name) { console.log(JSON.stringify(r.aliases ?? {}, null, 2)); return 0; }
    if (!/^[a-z0-9-]+$/.test(name) || (tag !== undefined && !/^[\w.:/-]+$/.test(tag))) { console.error("usage: fleet alias [<short-name> [<ollama-tag>]]"); return 2; }
    const aliases = { ...(r.aliases ?? {}) };
    if (tag) aliases[name] = tag; else delete aliases[name];
    saveRoster({ ...r, aliases });
    console.log(tag ? `${name} → ${tag}` : `removed ${name}`);
    return 0;
  }
  if (cmd === "signin") {
    const names = positional();
    const code = opt("--code");
    const roster = loadRoster().machines;
    const picked = names.map((n) => roster.find((m) => m.name === n));
    if (!names.length || picked.some((m) => !m) || (code && names.length !== 1)) { console.error("usage: fleet signin <name…> | fleet signin <name> --code <code> [--account <slug>] [--box]"); return 2; }
    if (picked.some((m) => m!.self)) { console.error("the coordinator signs in through SubRouter, never fleet signin"); return 1; }
    const sink = new ReplaySink();
    if (!code) {
      const rs = await Promise.all(picked.map((m) => signinStart(m!)));
      let bad = 0;
      rs.forEach((r, i) => { if (r.url) console.log(`${names[i]!.padEnd(8)} ${r.url}`); else { bad++; console.log(`${names[i]!.padEnd(8)} no sign-in link appeared (exit ${r.code})`); } });
      return bad ? 1 : 0;
    }
    const m = picked[0]!;
    const account = opt("--account") ?? "default";
    if (!SLUG_RE.test(account)) { console.error("--account must be a short lowercase name (a-z, 0-9, -)"); return 2; }
    const r = await (await import("./lib/credentials")).signinBox(m, code, account, flag("--box"));
    if ("refused" in r) { console.error(`${m.name}: ${r.refused}`); return 1; }
    const summary = signinSummary(r);
    sink.write({ what: "signin", severity: r.ok ? "info" : "medium", title: `${m.name}: Claude sign-in ${r.ok ? "saved and tested" : "failed"}`,
      summary, dedupKey: `fleet-signin-${m.name}-${Date.now()}`, meta: { machine: m.name, ok: r.ok, account } });
    console.log(`${m.name.padEnd(8)} ${summary}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === "policy") {
    // lib/act.ts is the one credentialed executor for push, PR, review reply and merge; it derives repo and
    // subject from the operation itself and gates itself. Exit 0 allowed, 3 off, 4 waiting on the principal, 2 bad use.
    // policyCli parses its own --unit flag; positional() would strip the flag and leave its value as a stray argument.
    return (await import("./lib/act")).policyCli(rest);
  }
  if (cmd === "orchestrate" && rest[0] === "supervise") return (await import("./lib/supervise")).superviseCli(rest.slice(1));
  if (cmd === "orchestrate") return (await import("./lib/orchestrator")).orchestrateCli(rest);
  if (cmd === "accounts") return (await import("./lib/credentials")).accountsCli(rest);
  if (cmd === "account") return (await import("./lib/credentials")).accountCli(rest);
  if (cmd === "patch") {
    const [only] = positional();
    // Always exits 0 once it ran: each machine's failure is a medium Replay row, and the deep check after it must still run.
    const selfName = loadRoster().machines.find((m) => m.self)?.name;
    if (only && only === selfName) { console.log(`${only.padEnd(8)} skipped: this machine is not patched until you rule on it`); return 0; }
    const sink = new ReplaySink();
    const r = await patchAll({ sink, only, install: (m) => installMachine(m, { mode: "patch", sink }) });
    if (flag("--json")) console.log(JSON.stringify(r, null, 2));
    else for (const m of r.machines) console.log(describePatch(m));
    return 0;
  }
  if (cmd === "install") {
    const names = positional();
    const roster = loadRoster().machines;
    const picked = names.map((n) => roster.find((m) => m.name === n));
    if (!names.length || picked.some((m) => !m)) { console.error("usage: fleet install <name…> [--plan] [--json] (enrolled machines)"); return 2; }
    if (picked.some((m) => m!.self)) { console.error("this machine is the coordinator: the source of the install, never its target"); return 1; }
    if (flag("--plan")) {
      const plans = await Promise.all(picked.map((m) => installPlan(m!, { mode: "enroll" })));
      if (flag("--json")) { console.log(JSON.stringify(plans, null, 2)); return 0; }
      for (const p of plans) {
        if (!p.reachable || p.error) { console.log(`${p.name.padEnd(8)} ${p.error ?? "unreachable"}`); continue; }
        console.log(`${p.name.padEnd(8)} ${p.steps.length ? `${p.steps.length} not current` : "current: nothing to do"}`);
        for (const s of p.steps) console.log(`  ${s.action === "install" ? "install" : "report "} ${s.id.padEnd(20)} ${s.tier.padEnd(7)} ${s.status.padEnd(10)} have ${s.have ?? "none"}, wants ${s.want}${s.why ? ` (${s.why})` : ""}`);
      }
      return 0;
    }
    const sink = new ReplaySink();
    // One machine at a time, in the order given, so a first machine can be watched before the rest.
    const outs: InstallOutcome[] = [];
    for (const m of picked) {
      const out = await installMachine(m!, { mode: "enroll", sink });
      sink.write({ what: "install", severity: out.complete ? "info" : out.pieces.some((p) => p.outcome === "failed") || !out.reachable ? "medium" : "low",
        title: `Fleet install: ${m!.name}`, summary: describeInstall(out), dedupKey: `fleet-install:${m!.name}:${Date.now()}`,
        meta: { machine: m!.name, version: out.version, complete: out.complete } });
      outs.push(out);
      if (!flag("--json")) {
        console.log(describeInstall(out));
        for (const p of out.pieces) for (const n of p.notes ?? []) console.log(`  ${p.id}: ${n}`);
      }
    }
    if (flag("--json")) console.log(JSON.stringify(outs, null, 2));
    return outs.every((o) => o.complete) ? 0 : 1;
  }
  if (cmd === "manifest") {
    if (flag("--json")) { console.log(JSON.stringify({ version: FLEET_INSTALL_VERSION, pieces: MANIFEST }, null, 2)); return 0; }
    console.log(`official Fleet install ${FLEET_INSTALL_VERSION}`);
    for (const os of ["macos", "linux"] as const) {
      console.log(`\n${os === "macos" ? "macOS" : "Linux"}`);
      // A piece carried only while this machine runs something (the Rex server) is listed only then.
      for (const p of MANIFEST.filter((x) => x.os.includes(os) && carried(x))) {
        const how = p.install.kind === "sh" ? (p.tier === "prereq" ? "installed by Fleet where sudo is passwordless" : "installed by Fleet") : p.install.kind === "ulvim" || p.install.kind === "rex" ? "shipped by Fleet" : p.install.how;
        console.log(`  ${p.id.padEnd(20)} ${p.tier.padEnd(7)} ${p.policy.padEnd(8)} ${pinWords(p.pin).padEnd(42)} ${p.name}${p.where ? ` (${p.where})` : ""}: ${how}`);
      }
    }
    return 0;
  }
  if (cmd === "clean") {
    let bad = 0;
    for (const m of loadRoster().machines) {
      if (m.self) { console.log(`${m.name.padEnd(8)} this machine, nothing to clean`); continue; }
      const r = await runOn(transportFor(m), m, CLEAN_COMMAND, 60_000).catch(() => ({ code: 255 }));
      console.log(`${m.name.padEnd(8)} ${r.code === 0 ? "clean" : `failed (exit ${r.code})`}`);
      if (r.code !== 0) bad++;
    }
    return bad ? 1 : 0;
  }
  if (cmd === "run") {
    const [path, ...args] = rest;
    if (!path) { console.error("usage: fleet run <adapter.ts> [--local N] [adapter args]"); return 2; }
    const li = args.indexOf("--local");
    const given = li >= 0 ? Number(args.splice(li, 2)[1]) : null;
    if (given !== null && (!Number.isInteger(given) || given < 0)) { console.error("--local takes a whole number"); return 2; }
    const mod = await import(resolve(path));
    const make = mod.default as (a: string[]) => Promise<Adapter>;
    if (typeof make !== "function") { console.error(`${path} has no default export that builds an adapter`); return 2; }
    const adapter = await make(args);
    const sink = new ReplaySink();
    const state = await checkAll({ deep: false, sink });
    const roster = loadRoster();
    const { cfg, statuses } = await readyJobHeads(roster, state);
    // With a self machine enrolled and no --local given, this machine plays only while you are away from it:
    // its earned slots when it serves jobs, none otherwise, and each local slot re-reads the idle time before a unit.
    const selfM = roster.machines.find((m) => m.self);
    const selfSt = selfM ? state.machines.find((m) => m.name === selfM.name) : undefined;
    const { local, localGate } = localPlan({ given, self: selfM, selfState: selfSt, idle: idleSeconds });
    const batch = newBatchId();
    process.on("SIGINT", () => {
      for (const h of cfg.heads) Bun.spawnSync(transportFor(h)(h, batchCleanCommand(batch)).argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      process.exit(130);
    });
    const log = join(import.meta.dir, "runs", `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
    // Each slot re-reads trouble before a unit, from the state the five-minute check keeps, at most every 30 s.
    const troubled = troubleReader(() => loadState());
    const charge = (machine: string | undefined) => chargeLoad(machine, { item: `batch ${batch}` });
    const s = await run(adapter, cfg, { batch, local, self: selfM?.name, localGate, sink, log, statuses, troubled, charge });
    console.log(JSON.stringify({ ...s, log }, null, 2));
    return s.unrecorded.length ? 1 : 0;
  }
  if (cmd === "report") {
    const file = opt("--run");
    if (!file || !existsSync(file)) { console.error("usage: fleet report --run <log.jsonl>"); return 2; }
    const rows = readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { at: string; head: string; fallback: boolean });
    const by = new Map<string, number>();
    for (const r of rows) by.set(r.head, (by.get(r.head) ?? 0) + 1);
    const span = rows.length > 1 ? (Date.parse(rows.at(-1)!.at) - Date.parse(rows[0]!.at)) / 60_000 : 0;
    console.log(`${rows.length} cells over ${span.toFixed(1)} min (${span ? (rows.length / span).toFixed(2) : "-"} per min), ${rows.filter((r) => r.fallback).length} fell back`);
    for (const [h, n] of by) console.log(`  ${h.padEnd(8)} ${n}`);
    return 0;
  }
  console.error("usage: fleet reattach <runId> | enroll <name> --ssh <alias> --owned | remove <name> | list [--json] | prefer [<name> prefer|normal|less|manual] | prime <box> <owner/repo> | check [<name>] [--deep] [--json] | patch [<name>] [--json] | install <name…> [--json] | manifest [--json] | signin <name…> [--code <code> [--box]] | accounts [--held] | account add|import … | quality <run-dir> | checks --cwd <worktree> [--base origin/main] [--host <name|auto>] [--json] | clean | run <adapter.ts> [--local N] | report --run <log> | orchestrate poll --dry|sweep [--repo owner/name] [--dry-run]|retriage --repo owner/name [--older-than 3d] [--max N] [--dry-run]|run|mac-work|mac-claim|mac-finish|questions|answer|digest|triage|adopt|accept-test|supervise");
  return 2;
}

if (import.meta.main) process.exit(await main());

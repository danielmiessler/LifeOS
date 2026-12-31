import "./offline";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import type { FleetEvent } from "../lib/sink";
import type { Ask, Escalation, PassResult, SuperviseOptions } from "../lib/supervise";

// Loaded after ./offline, so its stand-ins for the files this snapshot omits are in place first.
const { Ledger } = await import("../lib/ledger");
const { escalationPath, fleetFingerprint, fleetPass, ledgerEscalations, ledgerStalls, operatorEscalate, operatorRetry,
  supervise, superviseCli, supervisorPaths, topRungAsk } = await import("../lib/supervise");

const REPO = "acme/shop";
const HOUR = 60 * 60_000;
const clean = (stdout = `2026-12-17T00:00:00.000Z ${REPO}: 1 open, 0 triaged, 0 reconciled, 0 placed`): PassResult => ({ rc: 0, stdout, stderr: "" });
const errorPass = (key: string, what = "gh api failed (exit 1)"): PassResult => ({ rc: 1, stdout: "", stderr: `  error     ${key}: ${what}\n` });
const signal = (name: NodeJS.Signals) => (process.emit as (event: string, ...args: unknown[]) => boolean)(name, name);
const verdicts = (...v: { unit: string; verdict: string; reason?: string }[]) => JSON.stringify({ verdicts: v });

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(import.meta.dir, ".supervise-test-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

type Run = {
  rc: number; logs: string[]; sleeps: number[]; asks: { system: string; prompt: string }[];
  retries: [string, string][]; escalations: [string, string][]; passes: number; options: SuperviseOptions;
  /** The health file as another tool would read it during each sleep. */
  healthSeen: Record<string, unknown>[];
};

/** A supervisor over fake passes: pass n returns passes[n-1] (or throws it), and SIGTERM arrives in the sleep after the last. */
async function run(passes: (PassResult | Error)[], over: Partial<SuperviseOptions> & { reply?: string | Error; start?: number } = {}): Promise<Run> {
  let t = over.start ?? 0, n = 0;
  const out: Omit<Run, "rc" | "options"> = { logs: [], sleeps: [], asks: [], retries: [], escalations: [], passes: 0, healthSeen: [] };
  const ask: Ask = async (system, prompt) => {
    out.asks.push({ system, prompt });
    if (over.reply instanceof Error) throw over.reply;
    return over.reply ?? verdicts();
  };
  const options: SuperviseOptions = {
    repo: REPO, intervalSec: 90, paths: supervisorPaths(REPO, join(dir, "ledger.jsonl")),
    fingerprint: () => "stable",
    restart: () => { throw new Error("unexpected restart"); },
    runPass: async () => {
      const result = passes[n++]!;
      out.passes = n;
      t += 2000;
      if (result instanceof Error) throw result;
      return result;
    },
    ask,
    retry: async (key, reason) => { out.retries.push([key, reason]); return 0; },
    escalate: (key, reason) => { out.escalations.push([key, reason]); },
    ledgerRows: keys => Object.fromEntries(keys.map(key => [key, { key, state: "escalated", note: { reason: `row for ${key}` } }])),
    ledgerEscalated: () => ({}),
    ledgerStalled: () => [],
    now: () => t,
    sleep: async ms => {
      out.sleeps.push(ms);
      out.healthSeen.push(JSON.parse(readFileSync(options.paths.health, "utf8")));
      if (n === passes.length) signal("SIGTERM");
      else t += ms;
    },
    log: line => out.logs.push(line),
    ...over,
  };
  const rc = await supervise(options);
  return { rc, options, ...out };
}

const health = (r: Run) => JSON.parse(readFileSync(r.options.paths.health, "utf8"));

test("passes run with no cap at the interval, each logged with its rc and duration, and a failing pass does not stop the loop", async () => {
  const r = await run([new Error("spawn failed"), { rc: 1, stdout: "", stderr: "boom" }, clean(), clean(), clean(), clean()]);
  expect(r.rc).toBe(0);
  expect(r.passes).toBe(6);
  expect(r.sleeps).toEqual([90_000, 90_000, 90_000, 90_000, 90_000, 90_000]);
  expect(r.logs.some(l => l.endsWith("pass 1 rc 1 in 2.0s, 0 stalled"))).toBe(true);
  expect(r.logs.some(l => l.endsWith("pass 2 rc 1 in 2.0s, 0 stalled"))).toBe(true);
  expect(r.logs.some(l => l.endsWith("pass 6 rc 0 in 2.0s, 0 stalled"))).toBe(true);
});

test("a change during the interval restarts once when the next pass is due", async () => {
  let version = "first", restarts = 0;
  const waits: number[] = [];
  const r = await run([clean(), clean()], {
    fingerprint: () => version,
    restart: () => { restarts++; },
    sleep: async ms => {
      waits.push(ms);
      version = "second";
      if (waits.length > 1) signal("SIGTERM");
    },
  });
  expect(restarts).toBe(1);
  expect(waits).toEqual([90_000]);
  expect(r.passes).toBe(1);
  expect(r.rc).toBe(0);
  expect(r.logs.some(l => l.includes("restarting") && l.includes("code changed"))).toBe(true);
});

test("unchanged code is checked at startup and before each later pass without restarting", async () => {
  let reads = 0, restarts = 0;
  const r = await run([clean(), clean(), clean()], {
    fingerprint: () => { reads++; return "same"; },
    restart: () => { restarts++; },
  });
  expect(reads).toBe(3);
  expect(restarts).toBe(0);
  expect(r.passes).toBe(3);
});

test("a change during a pass waits for exit, judgment and the interval before restarting", async () => {
  let version = "first", waits = 0;
  const events: string[] = [];
  await run([], {
    fingerprint: () => { events.push("check"); return version; },
    runPass: async () => {
      events.push("running");
      version = "second";
      await Bun.sleep(1);
      events.push("exited");
      return errorPass(`${REPO}#1`);
    },
    ask: async () => { events.push("judged"); return verdicts(); },
    sleep: async () => { events.push("interval"); if (++waits > 1) signal("SIGTERM"); },
    restart: () => { events.push("restart"); },
  });
  expect(events).toEqual(["check", "running", "exited", "judged", "interval", "check", "restart"]);
});

test("even a broken output stream cannot finish the pass before the child exits", async () => {
  const events: string[] = [];
  const child = {
    stdout: new ReadableStream({ start(controller) { controller.error(new Error("stream failed")); } }),
    stderr: new ReadableStream({ start(controller) { controller.close(); } }),
    exited: Bun.sleep(1).then(() => { events.push("exited"); return 0; }),
  };
  const spawn = spyOn(Bun, "spawn").mockReturnValue(child as Bun.Subprocess);
  try {
    await fleetPass(REPO)(new AbortController().signal).catch(error => events.push(error.message));
    await child.exited;
    expect(events).toEqual(["exited", "stream failed"]);
  } finally { spawn.mockRestore(); }
});

test("failed restart logs the error, runs the due pass and tries again next interval", async () => {
  let reads = 0, attempts = 0;
  const r = await run([clean(), clean(), clean()], {
    fingerprint: () => reads++ ? "second" : "first",
    restart: () => { if (++attempts === 1) throw new Error("exec failed"); },
  });
  expect(attempts).toBe(2);
  expect(r.logs.some(l => l.includes("restart failed") && l.includes("exec failed"))).toBe(true);
  expect(r.passes).toBe(2);
  expect(r.sleeps).toEqual([90_000, 90_000]);
});

test("an unreadable startup fingerprint keeps polling and refreshes once readable", async () => {
  let reads = 0, restarts = 0;
  const r = await run([clean(), clean()], {
    fingerprint: () => { if (!reads++) throw new Error("scan failed"); return "current"; },
    restart: () => { restarts++; },
  });
  expect(r.logs.some(l => l.includes("scan failed"))).toBe(true);
  expect(r.passes).toBe(1);
  expect(restarts).toBe(1);
});

test("Fleet fingerprints the entry point and nested TypeScript in lib and jobs only", () => {
  mkdirSync(join(dir, "lib"));
  mkdirSync(join(dir, "jobs", "nested"), { recursive: true });
  const files = ["Fleet.ts", "lib/ledger.ts", "jobs/nested/task.ts"];
  for (const path of files) writeFileSync(join(dir, path), "export const n = 1;");
  const original = fleetFingerprint(dir);
  writeFileSync(join(dir, "jobs", "notes.md"), "notes");
  writeFileSync(join(dir, "other.ts"), "export const n = 2;");
  expect(fleetFingerprint(dir)).toBe(original);
  for (const path of files) {
    writeFileSync(join(dir, path), "export const n = 2;");
    expect(fleetFingerprint(dir)).not.toBe(original);
    writeFileSync(join(dir, path), "export const n = 1;");
  }
  expect(fleetFingerprint(dir)).toBe(original);
  rmSync(join(dir, "lib/ledger.ts"));
  expect(fleetFingerprint(dir)).not.toBe(original);
});

test("real re-exec keeps the pid, arguments, environment and output and allows the new process to lock", () => {
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, `
    import "../offline";
    import { tryKernelLock } from "../../../TOOLS/lib/KernelLockHandle";
    import { existsSync } from "node:fs";
    const { restartSupervisor } = await import("../../lib/supervise");
    const path = import.meta.dir + "/repo.lock";
    const first = !existsSync(path);
    console.log(JSON.stringify([process.pid, ...process.argv.slice(2), process.env.SAMPLE, tryKernelLock(path).status]));
    console.error(first ? "before" : "after");
    if (first) restartSupervisor();
  `);
  const args = ["orchestrate", "supervise", "--repo", REPO];
  const result = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", entry, ...args], {
    env: { SAMPLE: "kept", HOME: dir }, timeout: 5000,
  });
  expect(result.exitCode).toBe(0);
  const row = JSON.stringify([result.pid, ...args, "kept", "held"]);
  expect(result.stdout.toString().trim().split("\n")).toEqual([row, row]);
  expect(result.stderr.toString()).toContain("before\nafter");
});

test("unit ceiling and box readings appear in the supervisor pass log", async () => {
  const ceiling = "unit ceiling 3 (computed 6, --max-units 3), reservation 2 cores, 4 GiB | box-0 load5 0, 16 cores, 28.5 GiB free, 0 running + 6 more";
  const r = await run([clean(`${clean().stdout}\n  ${ceiling}\n`)]);
  expect(r.logs.some(l => l.endsWith(`pass 1 rc 0 in 2.0s, 0 stalled, ${ceiling}`))).toBe(true);
});

test("the health file beside the ledger holds the last pass time and rc", async () => {
  const r = await run([clean(), errorPass(`${REPO}#2`)]);
  expect(r.options.paths.health).toBe(join(dir, "supervise-acme-shop.health.json"));
  expect(r.healthSeen[0]).toEqual({ repo: REPO, pid: process.pid, startedAt: new Date(0).toISOString(), intervalSec: 90, passes: 1,
    lastPassAt: new Date(2000).toISOString(), lastReportAt: new Date(2000).toISOString(), lastRc: 0, lastDurationMs: 2000, lastStalled: 0 });
  expect(health(r)).toMatchObject({
    repo: REPO, pid: process.pid, intervalSec: 90, passes: 2, lastRc: 1, lastDurationMs: 2000,
    lastPassAt: new Date(2000 + 90_000 + 2000).toISOString(), stoppedAt: new Date(2000 + 90_000 + 2000).toISOString(),
  });
});

test("a pass that ends without its report does not count as a finished one, and one with a failed unit does", async () => {
  const report = clean().stdout;
  const r = await run([{ rc: 1, stdout: report, stderr: `  error     ${REPO}#2: gh failed` }, { rc: 1, stdout: "", stderr: "fleet orchestrate run cannot start: no login" }, new Error("spawn failed"), errorPass(REPO, "pass failed: 401")]);
  expect(r.healthSeen.map(h => h.lastReportAt)).toEqual(Array(4).fill(new Date(2000).toISOString()));
  expect(health(r)).toMatchObject({ passes: 4, lastPassAt: expect.not.stringMatching(r.healthSeen[0]!.lastPassAt as string) });
});

test("each pass reports how many of the repo's units the ledger holds stalled, without judging them", async () => {
  const stalls = [[`${REPO}#3`, `${REPO}#4`], [`${REPO}#4`], new Error("ledger locked")];
  let n = 0;
  const r = await run([clean(), clean(), clean()], { ledgerStalled: () => {
    const next = stalls[n++]!;
    if (next instanceof Error) throw next;
    return next;
  } });
  expect(r.logs.filter(l => / pass \d/.test(l)).map(l => l.split(": ")[1])).toEqual([
    "pass 1 rc 0 in 2.0s, 2 stalled", "pass 2 rc 0 in 2.0s, 1 stalled", "pass 3 rc 0 in 2.0s, unknown stalled"]);
  expect(r.logs.some(l => l.endsWith("cannot read the ledger's stalled units: ledger locked"))).toBe(true);
  expect(r.healthSeen.map(h => h.lastStalled)).toEqual([2, 1, undefined]);
  expect(r.asks).toEqual([]);
});

test("SIGTERM stops after the running pass, a second signal stops that pass, and the lock and handlers are released", async () => {
  const listeners = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  let passes = 0;
  const r = await run([], {
    runPass: async stop => {
      passes++;
      signal("SIGTERM");
      expect(stop.aborted).toBe(false);
      const now = JSON.parse(readFileSync(supervisorPaths(REPO, join(dir, "ledger.jsonl")).health, "utf8"));
      expect(now).toMatchObject({ stopRequestedAt: expect.any(String) });
      expect(now.stoppedAt).toBeUndefined();
      signal("SIGINT");
      expect(stop.aborted).toBe(true);
      return { rc: 143, stdout: "", stderr: "" };
    },
  });
  expect(r.rc).toBe(0);
  expect(passes).toBe(1);
  expect(r.sleeps).toEqual([]);
  expect(r.asks).toEqual([]);
  expect(health(r)).toMatchObject({ passes: 1, lastRc: 143, stoppedAt: expect.any(String) });
  expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(listeners);
  const lock = tryKernelLock(r.options.paths.lock);
  expect(lock.status).toBe("held");
  if (lock.status === "held") lock.release();
});

test("only one supervisor runs per repo: a held lock refuses a second one before any pass", async () => {
  const paths = supervisorPaths(REPO, join(dir, "ledger.jsonl"));
  expect(supervisorPaths("acme/other", join(dir, "ledger.jsonl")).lock).not.toBe(paths.lock);
  const held = tryKernelLock(paths.lock);
  expect(held.status).toBe("held");
  try {
    const r = await run([clean()]);
    expect(r.rc).toBe(1);
    expect(r.passes).toBe(0);
    expect(r.logs.at(-1)).toContain("another supervisor holds");
  } finally {
    if (held.status === "held") held.release();
  }
});

test("an error row puts the pass output and the unit's ledger row in front of the model once; a clean pass asks nothing", async () => {
  const r = await run([clean(), errorPass(`${REPO}#2`), clean()]);
  expect(r.asks).toHaveLength(1);
  const { system, prompt } = r.asks[0]!;
  expect(system).toContain('"retry"|"escalate"|"wait"');
  expect(prompt).toContain(`- ${REPO}#2: error: gh api failed (exit 1)`);
  expect(prompt).toContain(`"note":{"reason":"row for ${REPO}#2"}`);
  expect(prompt).toContain(`  error     ${REPO}#2: gh api failed (exit 1)`);
});

test("a new escalation asks the model; the same escalation on the next pass does not", async () => {
  const escalated = (key: string) => clean(`  escalated ${key}: stalled for 5 passes`);
  const reply = verdicts({ unit: `${REPO}#3`, verdict: "wait" }, { unit: `${REPO}#4`, verdict: "wait" });
  const r = await run([escalated(`${REPO}#3`), escalated(`${REPO}#3`), clean(`  ${REPO}#4 escalated after 2 failed builds: tests failed`)], { reply });
  expect(r.asks).toHaveLength(2);
  expect(r.asks[0]!.prompt).toContain(`- ${REPO}#3: newly escalated: stalled for 5 passes`);
  expect(r.asks[1]!.prompt).toContain(`- ${REPO}#4: newly escalated`);
});

test("a new escalation is put to the model in the ledger's words, not the pass report's shorter ones", async () => {
  const key = `${REPO}#5`;
  const r = await run([clean(`  ${key} escalated after 2 failed builds: 1 review finding not answered (R1)`)],
    { reply: verdicts({ unit: key, verdict: "wait" }), ledgerEscalated: () => ({ [key]: { reason: "2 builds failed. Open review findings: R1: the total is NaN", id: "escalated@1" } }) });
  expect(r.asks[0]!.prompt).toContain(`- ${key}: newly escalated: 2 builds failed. Open review findings: R1: the total is NaN`);
});

test("a unit failing on 3 passes in a row asks the model on the third", async () => {
  const failed = clean(`  ${REPO}#4 failed: tests failed; it is placed again`);
  const r = await run([failed, failed, clean(), failed, failed, failed]);
  expect(r.asks).toHaveLength(1);
  expect(r.asks[0]!.prompt).toContain(`- ${REPO}#4: failing on 3 passes in a row`);
  expect(r.passes).toBe(6);
});

test("retry runs the retry command at most once per unit per hour, across a restart, and never for a non-unit key", async () => {
  const key = `${REPO}#5`;
  const both = (n: number) => ({ rc: 1, stdout: "", stderr: `  error     ${key}: 529 overloaded (${n})\n  error     ${REPO}: dispatch: socket hang up (${n})\n` });
  const reply = verdicts({ unit: key, verdict: "retry", reason: "capacity" }, { unit: REPO, verdict: "retry", reason: "network" });
  const first = await run([both(1), both(2)], { reply, intervalSec: 1800 });
  expect(first.asks).toHaveLength(2);
  expect(first.retries).toEqual([[key, "supervisor judged transient: capacity"]]);
  expect(first.logs.filter(l => l.includes(`retry ${key} skipped: already retried`))).toHaveLength(1);
  expect(first.logs.some(l => l.includes(`retry ${REPO} skipped: not a unit`))).toBe(true);
  expect(first.logs.some(l => l.endsWith(`retry ${key} rc 0`))).toBe(true);
  const restarted = await run([both(3)], { reply, start: 1800_000 + 10 * 60_000 });
  expect(restarted.asks).toHaveLength(1);
  expect(restarted.retries).toEqual([]);
  const later = await run([both(4)], { reply, start: HOUR + 10_000 });
  expect(later.retries).toEqual([[key, "supervisor judged transient: capacity"]]);
});

test("escalate needs a reason and is written once a day; wait and unasked units do nothing", async () => {
  const pass = { rc: 1, stdout: "", stderr: [`${REPO}#6`, `${REPO}#7`, `${REPO}#8`].map(k => `  error     ${k}: refused`).join("\n") };
  const reply = verdicts(
    { unit: `${REPO}#6`, verdict: "escalate", reason: "the deploy key\nwas revoked" },
    { unit: `${REPO}#7`, verdict: "escalate" },
    { unit: `${REPO}#8`, verdict: "wait" },
    { unit: `${REPO}#9`, verdict: "retry", reason: "not asked" },
  );
  const r = await run([pass, { ...pass, stderr: pass.stderr.replaceAll("refused", "refused again") }], { reply });
  expect(r.asks).toHaveLength(2);
  expect(r.escalations).toEqual([[`${REPO}#6`, "the deploy key was revoked"]]);
  expect(r.retries).toEqual([]);
  expect(r.logs.some(l => l.includes(`escalate ${REPO}#6 skipped: already escalated today`))).toBe(true);
  expect(r.logs.some(l => l.endsWith(`verdict ${REPO}#7 wait`))).toBe(true);
});

test("a retry verdict never lifts an escalation or hold that waits for the owner or principal", async () => {
  const held: Record<string, Record<string, unknown>> = {
    [`${REPO}#11`]: { state: "escalated", note: { reason: "Walk write restrictions violated or unverifiable. Owner review required before a new walk.", needsOwner: true } },
    [`${REPO}#12`]: { state: "escalated", note: { reason: "push" }, parked: [{ kind: "refusal", ref: "f".repeat(64), reason: "permission: denied", at: 1 }] },
    [`${REPO}#13`]: { state: "parked", note: { reason: "the run asked a question", question: "Which locale?" } },
    [`${REPO}#14`]: { state: "escalated", note: { reason: "close" }, parked: [{ kind: "question", ref: "approval", reason: "Close issue?", at: 1, policy: "close" }] },
  };
  const free = `${REPO}#15`;
  const keys = [...Object.keys(held), free];
  const pass = { rc: 1, stdout: "", stderr: keys.map(k => `  error     ${k}: Owner review required before a new walk.`).join("\n") };
  const reply = verdicts(...keys.map(unit => ({ unit, verdict: "retry", reason: "looks transient" })));
  const r = await run([pass], { reply, ledgerRows: ks => Object.fromEntries(ks.map(k => [k, { key: k, ...(held[k] ?? { state: "escalated", note: { reason: "staging failed" } }) }])) });
  expect(r.retries).toEqual([[free, "supervisor judged transient: looks transient"]]);
  expect(r.logs.filter(l => / retry \S+ skipped: /.test(l)).map(l => l.split(" skipped: ")[1])).toEqual([
    "the escalation needs the owner", "a refused action waits for the principal's permit",
    "the run is parked on a question for the principal", "a question waits for the principal",
  ]);
});

test("a supervisor retry verdict cannot reset an open PR's stall budget", async () => {
  const key = `${REPO}#5`;
  const result = await run([errorPass(key)], {
    reply: verdicts({ unit: key, verdict: "retry", reason: "capacity" }),
    ledgerRows: () => ({ [key]: { key, state: "pr-open", prStall: { head: "a".repeat(40), passes: 3, waiting: true } } }),
  });
  expect(result.retries).toEqual([]);
  expect(result.logs.some(line => line.includes("the PR loop is monitoring the hold"))).toBe(true);
});

test("an unchanged persistent error is judged once, and again only when its text or the unit's ledger state changes", async () => {
  const key = `${REPO}#2`;
  let row = { key, state: "escalated", changedAt: 1 }, n = 0;
  const r = await run([], {
    reply: verdicts({ unit: key, verdict: "wait" }),
    runPass: async () => {
      if (++n === 128) row = { ...row, changedAt: 2 };
      return errorPass(key, n <= 125 ? undefined : "gh api failed (exit 2)");
    },
    ledgerRows: ks => Object.fromEntries(ks.map(k => [k, row])),
    sleep: async () => { if (n === 128) signal("SIGTERM"); },
  });
  expect(n).toBe(128);
  expect(r.asks).toHaveLength(3);
  expect(r.asks[1]!.prompt).toContain(`- ${key}: error: gh api failed (exit 2)`);
});

test("a unit gets 2 supervisor retries; the third retry verdict escalates once to the digest, and progress resets the count", async () => {
  const key = `${REPO}#5`;
  let changedAt = 0, state = "escalated";
  const reply = verdicts({ unit: key, verdict: "retry", reason: "capacity" });
  const r = await run([...Array(5)].map(() => errorPass(key, "529 overloaded")), {
    reply, intervalSec: 3700,
    ledgerRows: ks => Object.fromEntries(ks.map(k => [k, { key: k, state, changedAt: ++changedAt }])),
  });
  expect(r.asks).toHaveLength(5);
  expect(r.retries).toHaveLength(2);
  expect(r.escalations).toEqual([[key, "2 supervisor retries did not clear it; judged transient again: capacity"]]);
  expect(r.logs.filter(l => l.includes(`retry ${key} skipped: 2 retries did not clear it, already sent to the digest`))).toHaveLength(2);
  state = "verified";
  await run([clean()], { reply, start: 6 * 3700_000, ledgerRows: ks => Object.fromEntries(ks.map(k => [k, { key: k, state, changedAt: ++changedAt }])) });
  state = "escalated";
  const after = await run([errorPass(key, "529 overloaded")], { reply, start: 7 * 3700_000,
    ledgerRows: ks => Object.fromEntries(ks.map(k => [k, { key: k, state, changedAt: ++changedAt }])) });
  expect(after.retries).toEqual([[key, "supervisor judged transient: capacity"]]);
});

test("a unit the ledger newly holds escalated asks the model even when the pass prints no escalation row", async () => {
  const signIn = { reason: "browser walk could not run: sign-in needed. Close manually.", id: "escalated@1" };
  const ledger: Record<string, Escalation>[] = [{}, { [`${REPO}#21`]: signIn }, { [`${REPO}#21`]: signIn },
    { [`${REPO}#21`]: signIn, [`${REPO}#22`]: { reason: "Deployment still unconfirmed after the owner's retry. Close manually.", id: "escalated@2" } }];
  let n = 0;
  const reply = verdicts({ unit: `${REPO}#21`, verdict: "wait" }, { unit: `${REPO}#22`, verdict: "wait" });
  const r = await run([clean(), clean(`  ${REPO}#21 browser walk could not run: sign-in needed. Close manually.`), clean(), clean()],
    { reply, ledgerEscalated: () => ledger[n++]! });
  expect(r.asks).toHaveLength(2);
  expect(r.asks[0]!.prompt).toContain(`- ${REPO}#21: newly escalated: browser walk could not run: sign-in needed. Close manually.`);
  expect(r.asks[1]!.prompt).toContain(`- ${REPO}#22: newly escalated: Deployment still unconfirmed`);
  expect(r.asks[1]!.prompt).not.toContain(`- ${REPO}#21:`);
});

test("the ledger's escalations for a repo are its escalated units and PRs escalated for stalling", async () => {
  const ledger = new Ledger(join(dir, "ledger.jsonl"));
  await ledger.triage(`${REPO}#1`, "take");
  await ledger.escalate(`${REPO}#1`, "no builder lane left");
  await ledger.triage(`${REPO}#2`, "take");
  await ledger.triage("acme/other#1", "take");
  await ledger.escalate("acme/other#1", "no builder lane left");
  expect(ledgerEscalations(ledger.peek(), "ACME/shop")).toEqual({ [`${REPO}#1`]: { reason: "no builder lane left", id: expect.stringMatching(/^escalated@\d+$/) } });
});

test("the ledger's stalled units for a repo are its open PRs whose hold outlasted the limit", async () => {
  const ledger = new Ledger(join(dir, "ledger.jsonl"));
  const head = "a".repeat(40);
  const open = async (key: string) => {
    const prUrl = `https://github.com/${key.replace("#", "/pull/")}`;
    await ledger.triage(key, "take", { evidence: { prSearch: { command: "gh pr list", output: "none" }, mainRead: { command: "git grep", output: "hit" },
      files: [`${key.split("#")[1]}.ts`], doneCheck: "tests pass" } });
    await ledger.dispatch(key, { runId: `run-${key.split("#")[1]}`, host: "box", files: [`${key.split("#")[1]}.ts`], leaseMs: HOUR });
    await ledger.finish(key, `run-${key.split("#")[1]}`, { type: "pr-open", prUrl, prHead: head });
    return { prUrl, head, key: "CI green but changed tests not seen in logs", reason: "CI green but changed tests not seen in logs", since: 0 };
  };
  await ledger.stallPr(`${REPO}#1`, await open(`${REPO}#1`));
  await open(`${REPO}#2`);
  await ledger.stallPr(`${REPO}#3`, await open(`${REPO}#3`));
  await ledger.stallPr(`${REPO}#3`);
  await ledger.stallPr("acme/other#4", await open("acme/other#4"));
  expect(ledgerStalls(ledger.peek(), "ACME/shop")).toEqual([`${REPO}#1`]);
});

test("a second escalation after a retry is a new event and is judged", async () => {
  const key = `${REPO}#5`;
  const ledger = [{ [key]: { reason: "no builder lane left", id: "escalated@1" } }, { [key]: { reason: "no builder lane left", id: "escalated@2" } },
    { [key]: { reason: "no builder lane left", id: "escalated@2" } }];
  let n = 0;
  const r = await run([clean(), clean(), clean()], { reply: verdicts({ unit: key, verdict: "retry", reason: "capacity" }), ledgerEscalated: () => ledger[n++]! });
  expect(r.asks).toHaveLength(2);
  expect(r.asks[1]!.prompt).toContain(`- ${key}: newly escalated: no builder lane left`);
  expect(r.retries).toHaveLength(1);
});

test("an escalation or error stays unjudged until the model returns a verdict for that unit", async () => {
  const key = `${REPO}#21`;
  let calls = 0;
  const outage = await run([clean(), clean(), clean()], {
    ask: async () => { if (++calls === 1) throw new Error("inference failed: timeout"); return verdicts({ unit: key, verdict: "wait" }); },
    ledgerEscalated: () => ({ [key]: { reason: "browser walk could not run: sign-in needed. Close manually.", id: "escalated@1" } }),
  });
  expect(calls).toBe(2);
  expect(outage.logs.some(l => l.includes("judgment failed, every unit waits"))).toBe(true);
  rmSync(outage.options.paths.state, { force: true });
  const pass = { rc: 1, stdout: "", stderr: [`${REPO}#6`, `${REPO}#7`].map(k => `  error     ${k}: refused`).join("\n") };
  const omitted = await run([pass, pass, pass], { reply: verdicts({ unit: `${REPO}#6`, verdict: "wait" }) });
  expect(omitted.asks).toHaveLength(3);
  expect(omitted.asks[1]!.prompt).not.toContain(`- ${REPO}#6:`);
  expect(omitted.asks[1]!.prompt).toContain(`- ${REPO}#7: error: refused`);
});

test("a retry the hourly limit holds back is judged again once it may run, even when the error is unchanged", async () => {
  const key = `${REPO}#5`;
  let t = 0, n = 0;
  const r = await run([], {
    reply: verdicts({ unit: key, verdict: "retry", reason: "capacity" }), now: () => t,
    runPass: async () => errorPass(key, ++n === 1 ? "529 overloaded" : "socket hang up"),
    sleep: async () => { t += 20 * 60_000; if (n === 5) signal("SIGTERM"); },
  });
  // Passes 1 and 2 are judged, pass 3 repeats a judged error, pass 4 is due, and pass 5 follows a fresh retry and meets the cap.
  expect(r.retries).toHaveLength(2);
  expect(r.asks).toHaveLength(4);
  expect(r.asks[2]!.prompt).toContain("a retry held back by the hourly limit is due: capacity");
  expect(r.logs.filter(l => l.includes(`retry ${key} skipped: already retried`))).toHaveLength(1);
  expect(r.escalations).toEqual([[key, "2 supervisor retries did not clear it; judged transient again: capacity"]]);
});

test("the retry cap counts only retries whose command succeeded", async () => {
  const key = `${REPO}#5`;
  let changedAt = 0;
  const attempts: string[] = [];
  const r = await run([...Array(4)].map(() => errorPass(key, "529 overloaded")), {
    reply: verdicts({ unit: key, verdict: "retry", reason: "capacity" }), intervalSec: 3700,
    retry: async k => { attempts.push(k); return 1; },
    ledgerRows: ks => Object.fromEntries(ks.map(k => [k, { key: k, state: "escalated", changedAt: ++changedAt }])),
  });
  expect(attempts).toHaveLength(4);
  expect(r.escalations).toEqual([]);
  expect(r.logs.filter(l => l.endsWith(`retry ${key} rc 1`))).toHaveLength(4);
});

test("only a new PR head or a state past the failure resets the retry cap, never the pr-open a retry restores", async () => {
  const key = `${REPO}#5`;
  let t = 0, n = 0;
  const head = () => (n >= 8 ? "b" : "a").repeat(40);
  const r = await run([], {
    reply: verdicts({ unit: key, verdict: "retry", reason: "capacity" }), now: () => t,
    runPass: async () => (++n % 2 ? errorPass(key, "529 overloaded") : clean()),
    ledgerRows: ks => Object.fromEntries(ks.map(k => [k, { key: k, state: n % 2 ? "escalated" : "pr-open", changedAt: n, attempts: [{ prHead: head() }] }])),
    sleep: async () => { t += 2 * HOUR; if (n === 9) signal("SIGTERM"); },
  });
  expect(r.retries).toHaveLength(3);
  expect(r.escalations).toEqual([[key, "2 supervisor retries did not clear it; judged transient again: capacity"]]);
});

test("a failed model call or a reply that is not JSON means every unit waits", async () => {
  for (const reply of [new Error("inference failed: timeout"), "I would retry it", '{"verdicts": "retry"}']) {
    const r = await run([errorPass(`${REPO}#2`)], { reply });
    expect(r.asks).toHaveLength(1);
    expect(r.retries).toEqual([]);
    expect(r.escalations).toEqual([]);
    expect(r.logs.some(l => l.includes("judgment failed, every unit waits"))).toBe(true);
    rmSync(r.options.paths.state, { force: true });
  }
});

test("the retry action is fleet orchestrate retry: it requeues an escalated unit and refuses one in flight", async () => {
  const path = join(dir, "ledger.jsonl"), key = `${REPO}#5`, was = process.env.FLEET_LEDGER;
  const ledger = new Ledger(path);
  await ledger.triage(key, "take");
  await ledger.dispatch(key, { runId: "run-1", host: "host-a", files: ["a.ts"], leaseMs: 100 });
  await ledger.finish(key, "run-1", { type: "failed", reason: "staging failed", escalate: true });
  expect((await ledger.get(key))?.state).toBe("escalated");
  process.env.FLEET_LEDGER = path;
  try {
    expect(await operatorRetry(key, "supervisor judged transient: capacity")).toBe(0);
    expect((await new Ledger(path).get(key))?.state).toBe("triaged");
    const before = readFileSync(path);
    expect(await operatorRetry(key, "supervisor judged transient: capacity")).toBe(1);
    expect(readFileSync(path)).toEqual(before);
  } finally {
    if (was === undefined) delete process.env.FLEET_LEDGER; else process.env.FLEET_LEDGER = was;
  }
});

test("the escalate action writes the day's supervisor digest entry and a Vigil event", () => {
  const rows: FleetEvent[] = [];
  const at = new Date(2026, 11, 17, 9, 5);
  const escalate = operatorEscalate(REPO, join(dir, "digests"), { write: ev => rows.push(ev) });
  escalate(`${REPO}#6`, "the deploy key was revoked", at);
  escalate(`${REPO}#7`, "needs a product decision", at);
  const path = escalationPath(join(dir, "digests"), at);
  expect(path).toBe(join(dir, "digests", "supervisor-2026-12-17.md"));
  expect(readFileSync(path, "utf8")).toBe(
    `# Fleet supervisor escalations 2026-12-17\n\n- 09:05 ${REPO}#6 the deploy key was revoked\n- 09:05 ${REPO}#7 needs a product decision\n`);
  expect(existsSync(join(dir, "digests", "digest-2026-12-17.md"))).toBe(false);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ what: "supervisor-escalation", severity: "medium", summary: "the deploy key was revoked",
    dedupKey: `fleet:supervise:${REPO}#6:2026-12-17`, meta: { repo: REPO, unit: `${REPO}#6` } });
});

test("the model call goes through Inference on the anthropic lane at the level thinkingModel() names, and a failure throws", async () => {
  const calls: Record<string, unknown>[] = [];
  let tier = "fable", ok = true;
  const ask = topRungAsk(async () => ({
    topTier: "fable", thinkingModel: () => tier,
    inference: (async (options: Record<string, unknown>) => {
      calls.push(options);
      return ok ? { success: true, output: verdicts(), latencyMs: 1, level: options.level } : { success: false, output: "", error: "timeout", latencyMs: 1, level: options.level };
    }) as never,
  }));
  const stop = new AbortController().signal;
  expect(await ask("sys", "prompt", stop)).toBe(verdicts());
  tier = "opus";
  await ask("sys", "prompt", stop);
  expect(calls.map(c => c.level)).toEqual(["max", "high"]);
  expect(calls[0]).toMatchObject({ systemPrompt: "sys", userPrompt: "prompt", vendor: "anthropic", allowVendorFallback: false, expectJson: true, signal: stop });
  ok = false;
  await expect(ask("sys", "prompt", stop)).rejects.toThrow("inference failed: timeout");
});

test("supervise refuses malformed arguments before reading any config", async () => {
  const errors: string[] = [];
  const write = console.error;
  console.error = (line: string) => errors.push(line);
  try {
    expect(await superviseCli([])).toBe(2);
    expect(await superviseCli(["--repo", REPO, "--interval", "soon"])).toBe(2);
    expect(await superviseCli(["--repo", REPO, "--once"])).toBe(2);
  } finally {
    console.error = write;
  }
  expect(errors.every(e => e.startsWith("usage: fleet orchestrate supervise"))).toBe(true);
});

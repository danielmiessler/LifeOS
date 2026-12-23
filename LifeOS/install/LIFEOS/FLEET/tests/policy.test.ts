import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { withDecisionSession, withTerminal } from "./policy-tty";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { decide, gate, reask, loadPolicy, modeFor, type Action, type Ask, type Policy } from "../lib/policy";

const actions: Action[] = ["push", "open-pr", "answer-review", "request-review", "merge", "rerun", "comment", "open-issue", "close"];
const repo = "Fleet/Tools";
const created = new Date("2026-01-01T00:00:00Z");
const decided = new Date("2026-01-01T00:01:00Z");
let dir: string;
let policyPath: string;
let asksPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".policy-test-"));
  policyPath = join(dir, "policy.json");
  asksPath = join(dir, "asks.jsonl");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function decision(id: string, approved: boolean, now?: Date) {
  return withDecisionSession(() => decide(asksPath, id, approved, now));
}

function configure(policy: Policy = { repos: {}, default: { merge: "ask" } }) {
  writeFileSync(policyPath, JSON.stringify(policy));
}

function request(subject = "#123", action: Action = "merge") {
  return { policyPath, asksPath, repo, action, subject, now: created };
}

function refusedAsk(result: ReturnType<typeof gate>): Ask {
  if (result.allow || result.reason !== "ask") throw new Error("Expected an ask refusal");
  return result.ask;
}

function entries(): (Ask & { consumedAt?: string })[] {
  const text = readFileSync(asksPath, "utf8");
  expect(text.endsWith("\n")).toBe(true);
  return text.slice(0, -1).split("\n").map(line => JSON.parse(line));
}

for (const action of actions) {
  for (const mode of ["auto", "off", "ask"] as const) {
    test(`${action} in ${mode} mode`, () => {
      configure({ repos: { [repo]: { [action]: mode } } });
      expect(modeFor(loadPolicy(policyPath), repo, action)).toBe(mode);
      const result = gate(request("#123", action));
      if (mode === "ask") {
        expect(refusedAsk(result)).toMatchObject({ action, subject: "#123", state: "pending" });
        expect(entries()).toEqual([refusedAsk(result)]);
      } else {
        expect(result).toEqual(mode === "auto" ? { allow: true } : { allow: false, reason: "off" });
        expect(existsSync(asksPath)).toBe(false);
      }
    });
  }
}

test("repo overrides are case-insensitive and fall back per action", () => {
  const policy: Policy = {
    repos: { [repo]: { push: "off", merge: "auto" } },
    default: { push: "auto", merge: "ask", "open-pr": "ask" },
  };
  configure(policy);
  expect(modeFor(policy, "FLEET/tools", "push")).toBe("off");
  expect(modeFor(policy, "fleet/TOOLS", "open-pr")).toBe("ask");
  expect(modeFor(policy, repo, "answer-review")).toBe("off");
  expect(modeFor(policy, "fleet/docs", "push")).toBe("auto");
  expect(gate({ ...request(), repo: "FLEET/TOOLS" })).toEqual({ allow: true });
});

test("missing policy asks for review requests and opening or closing issues, leaving other actions off", () => {
  const policy = loadPolicy(policyPath);
  for (const action of actions.filter(action => action !== "close" && action !== "open-issue" && action !== "request-review")) {
    expect(modeFor(policy, repo, action)).toBe("off");
    const options = { ...request("#123", action), skip: true, force: true, mode: "auto" };
    expect(gate(options)).toEqual({ allow: false, reason: "off" });
  }
  expect(existsSync(asksPath)).toBe(false);
  expect(modeFor(policy, repo, "close")).toBe("ask");
  expect(refusedAsk(gate(request("#123", "request-review")))).toMatchObject({ action: "request-review", state: "pending" });
  expect(refusedAsk(gate(request("thread A", "open-issue")))).toMatchObject({ action: "open-issue", state: "pending" });
  expect(refusedAsk(gate(request("#123", "close")))).toMatchObject({ action: "close", state: "pending" });
});

test("malformed JSON and invalid policy structures throw", () => {
  for (const text of ["{", "null", "[]", "{}", '{"repos":[]}', '{"repos":{"a/b":null}}',
    '{"repos":{}, "default":[]}', '{"repos":{"A/B":{},"a/b":{}}}']) {
    writeFileSync(policyPath, text);
    expect(() => loadPolicy(policyPath)).toThrow();
  }
});

test("unknown actions and modes name the offending key even in unrelated rules", () => {
  writeFileSync(policyPath, JSON.stringify({ repos: {}, default: { publish: "auto" } }));
  expect(() => loadPolicy(policyPath)).toThrow(/publish/);
  writeFileSync(policyPath, JSON.stringify({ repos: { "other/project": { push: "always" } } }));
  expect(() => loadPolicy(policyPath)).toThrow(/always.*push/);
});

test("a pending ask is reused, approved and consumed exactly once after execution", async () => {
  configure();
  const ask = refusedAsk(gate(request("  #123 \n")));
  expect(ask).toMatchObject({ subject: "#123", createdAt: created.toISOString(), state: "pending" });
  expect(refusedAsk(gate({ ...request(), repo: "fleet/TOOLS" }))).toEqual(ask);
  expect(statSync(asksPath).mode & 0o777).toBe(0o600);
  expect(entries()).toEqual([ask]);
  const approval = decision(ask.id, true, decided);
  expect(approval).toEqual({ ...ask, state: "approved", decidedAt: decided.toISOString(), decidedVia: "tty", decidedBy: userInfo().username });
  expect(() => decision(ask.id, false)).toThrow(/already decided/);
  expect(gate(request())).toEqual({ allow: true, approvalId: ask.id });
  expect(entries()).toEqual([ask, approval]);
  const calls: string[] = [];
  await gate({ ...request(), now: decided }, async () => { calls.push(ask.id); });
  expect(calls).toEqual([ask.id]);
  const next = refusedAsk(gate(request()));
  expect(next.id).not.toBe(ask.id);
  expect(next.state).toBe("pending");
  expect(entries()).toEqual([ask, approval, { ...approval, consumedAt: decided.toISOString() }, next]);
  expect(() => decision(ask.id, true)).toThrow(/already decided/);
});

test("denial keeps refusing the same request", () => {
  configure();
  const ask = refusedAsk(gate(request()));
  const denial = decision(ask.id, false, decided);
  expect(denial).toEqual({ ...ask, state: "denied", decidedAt: decided.toISOString(), decidedVia: "tty", decidedBy: userInfo().username });
  for (let i = 0; i < 3; i++) expect(refusedAsk(gate(request()))).toEqual(denial);
  expect(() => decision(ask.id, true)).toThrow(/already decided/);
  expect(entries()).toEqual([ask, denial]);
});

test("unknown decisions throw", () => {
  expect(() => decision("missing", false)).toThrow(/unknown.*missing/i);
});

test("a damaged history blocks approval use and releases the lock", async () => {
  configure();
  const ask = refusedAsk(gate(request()));
  const approval = decision(ask.id, true);
  const history = readFileSync(asksPath, "utf8");
  for (const bad of ["{", JSON.stringify({ ...approval, state: ["approved"] })]) {
    writeFileSync(asksPath, history + bad);
    expect(() => gate(request())).toThrow();
    expect(readFileSync(asksPath, "utf8")).toBe(history + bad);
    const probe = tryKernelLock(asksPath + ".lock");
    expect(probe.status).toBe("held");
    if (probe.status === "held") probe.release();
  }
  writeFileSync(asksPath, history.trimEnd());
  expect(gate(request())).toEqual({ allow: true, approvalId: ask.id });
  await gate(request(), async () => { await Bun.sleep(1); });
  expect(entries()).toHaveLength(3);
});

test("an approval only applies to its repo, action and complete trimmed subject", () => {
  configure({ repos: {}, default: { merge: "ask", push: "ask" } });
  const prefix = "a".repeat(200);
  const subject = prefix + "-one";
  const ask = refusedAsk(gate(request(`  ${subject}  `)));
  expect(ask.subject).toBe(prefix);
  expect(entries()[0].subject).toBe(prefix);
  decision(ask.id, true);
  for (const other of [request(prefix), request(prefix + "-two"), request(subject, "push"),
    { ...request(subject), repo: "fleet/other" }]) {
    expect(refusedAsk(gate(other)).state).toBe("pending");
  }
  expect(gate(request(subject))).toEqual({ allow: true, approvalId: ask.id });
});

test("20 concurrent calls leave one complete pending JSONL record", async () => {
  configure();
  const results = await Promise.all(Array.from({ length: 20 }, async () => gate(request("a\nb"))));
  const first = refusedAsk(results[0]);
  expect(first.state).toBe("pending");
  expect(new Set(results.map(result => refusedAsk(result).id))).toEqual(new Set([first.id]));
  expect(entries()).toEqual([first]);
});

test("concurrent Bun processes consume once and preserve every distinct ask", async () => {
  configure();
  const ask = refusedAsk(gate(request()));
  decision(ask.id, true);
  const results = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const child = Bun.spawn([process.execPath, "-e", `
      import { gate } from "../lib/policy.ts";
      const options = ${JSON.stringify({ ...request(), now: undefined })};
      const result = await gate(options, async () => { await Bun.sleep(20); });
      gate({ ...options, subject: "branch-${i}" });
      console.log(JSON.stringify(result));
    `], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
    if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text());
    return JSON.parse(await new Response(child.stdout).text()) as ReturnType<typeof gate>;
  }));
  expect(results.filter(result => result.allow)).toHaveLength(1);
  const pending = results.filter(result => !result.allow).map(refusedAsk);
  expect(new Set(pending.map(ask => ask.id)).size).toBe(1);
  const rows = entries();
  expect(rows).toHaveLength(12);
  expect(rows.filter(row => row.consumedAt)).toHaveLength(1);
  expect(new Set(rows.map(row => row.subject)).size).toBe(9);
});

for (const marker of ["CLAUDECODE", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID"]) {
  test(`${marker} bars both close decisions even with two TTYs`, () => {
    configure();
    const ask = refusedAsk(gate(request("#42", "close")));
    for (const yes of [true, false]) {
      expect(() => withDecisionSession(() => decide(asksPath, ask.id, yes), marker)).toThrow(/agent session/);
    }
    expect(entries()).toEqual([ask]);
    expect(decision(ask.id, true).state).toBe("approved");
  });
}

test("decisions require both TTYs and never accept legacy unverified approvals", () => {
  configure();
  const ask = refusedAsk(gate(request()));
  for (const [input, output] of [[false, true], [true, false], [false, false]]) {
    for (const yes of [true, false]) {
      expect(() => withTerminal(() => decide(asksPath, ask.id, yes), input, output)).toThrow("TTY");
    }
  }
  expect(entries()).toEqual([ask]);
  const legacy = { ...ask, state: "approved", decidedAt: decided.toISOString() };
  writeFileSync(asksPath, [ask, legacy].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  expect(refusedAsk(gate(request())).id).not.toBe(ask.id);
});

test("only a current denial can be re-asked, preserving the complete operation", () => {
  configure();
  const subject = "a".repeat(201);
  const ask = refusedAsk(gate(request(subject)));
  expect(() => reask(asksPath, ask.id)).toThrow("denied");
  decision(ask.id, false);
  const fresh = reask(asksPath, ask.id, decided);
  expect(fresh.id).not.toBe(ask.id);
  expect(fresh).toEqual({ ...ask, id: fresh.id, createdAt: decided.toISOString() });
  expect(refusedAsk(gate(request(subject)))).toEqual(fresh);
  expect(() => reask(asksPath, ask.id)).toThrow("denied");
  decision(fresh.id, true);
  expect(gate(request(subject)).allow).toBe(true);
  expect(gate(request(subject + "b")).allow).toBe(false);
});

import { appendFileSync, closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { lifeosDir } from "./roster";
import { inAgentSession } from "../../TOOLS/lib/AgentSession";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";

export const actions = ["push", "open-pr", "answer-review", "request-review", "merge", "rerun", "comment", "open-issue", "close"] as const;
export type Action = typeof actions[number];
export type Mode = "off" | "ask" | "auto";
type Rules = Partial<Record<Action, Mode>>;
export type Policy = { repos: Record<string, Rules>; default?: Rules };
export type Ask = {
  id: string;
  repo: string;
  action: Action;
  subject: string;
  /** Full close evidence when the display subject is abbreviated. */
  proof?: string;
  createdAt: string;
  state: "pending" | "approved" | "denied";
  decidedAt?: string;
  decidedVia?: "tty";
  decidedBy?: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAction(value: unknown): value is Action {
  return actions.some(action => action === value);
}

function validateRules(rules: unknown, key: string) {
  if (!isObject(rules)) throw new Error(`Expected an object at ${key}`);
  for (const [action, mode] of Object.entries(rules)) {
    if (!isAction(action)) throw new Error(`Unknown action at ${key}.${action}`);
    if (mode !== "off" && mode !== "ask" && mode !== "auto") {
      throw new Error(`Unknown mode ${JSON.stringify(mode)} at ${key}.${action}`);
    }
  }
}

export function loadPolicy(path: string): Policy {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return { repos: {} };
    throw error;
  }
  const policy: unknown = JSON.parse(contents);
  if (!isObject(policy) || !isObject(policy.repos)) throw new Error("Expected a repos object");
  for (const key of Object.keys(policy)) {
    if (key !== "repos" && key !== "default") throw new Error(`Unknown policy key ${key}`);
  }
  if ("default" in policy) validateRules(policy.default, "default");
  const seen = new Set<string>();
  for (const [repo, rules] of Object.entries(policy.repos)) {
    if (seen.has(repo.toLowerCase())) throw new Error(`Duplicate repo ${repo}`);
    seen.add(repo.toLowerCase());
    validateRules(rules, `repos.${repo}`);
  }
  return policy as Policy;
}

export function modeFor(p: Policy, repo: string, action: Action): Mode {
  if (!isAction(action)) throw new Error(`Unknown action ${action}`);
  const name = repo.toLowerCase();
  const key = Object.keys(p.repos).find(k => k.toLowerCase() === name);
  const override = key === undefined ? undefined : p.repos[key]?.[action];
  return override ?? p.default?.[action] ?? (action === "close" || action === "open-issue" || action === "request-review" ? "ask" : "off");
}

type Entry = Ask & { consumedAt?: string; subjectHash?: string };

function sameOperation(a: Entry, b: Entry) {
  return a.repo.toLowerCase() === b.repo.toLowerCase() && a.action === b.action &&
    a.subject === b.subject && a.subjectHash === b.subjectHash;
}

function parseEntry(line: string, index: number): Entry {
  const row: unknown = JSON.parse(line);
  if (!isObject(row) || typeof row.id !== "string" || !row.id || typeof row.repo !== "string" ||
      !isAction(row.action) || typeof row.subject !== "string" || typeof row.createdAt !== "string" ||
      (row.state !== "pending" && row.state !== "approved" && row.state !== "denied") ||
      (row.state !== "pending" && typeof row.decidedAt !== "string") ||
      ("consumedAt" in row && (row.state !== "approved" || typeof row.consumedAt !== "string")) ||
      ("subjectHash" in row && typeof row.subjectHash !== "string")) {
    throw new Error(`Invalid ask on line ${index + 1}`);
  }
  return row as Entry;
}

// One kernel lock over read, decide and append: the kernel drops it if its holder dies, so a crash never wedges the
// file, and two callers can never consume the same approval.
function withAsks<T>(path: string, run: (rows: Entry[], append: (row: Entry) => void) => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 5000;
  let lock = tryKernelLock(path + ".lock");
  while (lock.status === "busy" && Date.now() < deadline) { Bun.sleepSync(5); lock = tryKernelLock(path + ".lock"); }
  if (lock.status !== "held") throw new Error(`Fleet policy lock ${lock.status}: ${path}`);
  try {
    const fd = openSync(path, "a+", 0o600);
    try {
      fchmodSync(fd, 0o600);
      const text = readFileSync(fd, "utf8");
      const rows = text ? text.replace(/\n$/, "").split("\n").map(parseEntry) : [];
      const separator = text && !text.endsWith("\n") ? "\n" : "";
      return run(rows, row => {
        appendFileSync(fd, separator + JSON.stringify(row) + "\n");
        fsyncSync(fd);
      });
    } finally {
      closeSync(fd);
    }
  } finally {
    lock.release();
  }
}

export type GateResult =
  | { allow: true; approvalId?: string }
  | { allow: false; reason: "off" }
  | { allow: false; reason: "ask"; ask: Ask };

type Request = {
  policyPath: string; asksPath: string; repo: string; action: Action; subject: string; now?: Date;
};
type ExecutionRequest = Omit<Request, "subject"> & { subject: string | (() => Promise<string>) };

// Keep a Fleet push from moving a branch between the tip check and PR creation.
// The synchronous history lock is never held during command I/O.
async function gateAndRun(input: ExecutionRequest, execute: (approvalId?: string) => Promise<void>): Promise<GateResult> {
  if (modeFor(loadPolicy(input.policyPath), input.repo, input.action) === "off") return { allow: false, reason: "off" };
  const digest = new Bun.CryptoHasher("sha256").update(input.repo.toLowerCase()).digest("hex");
  const path = `${input.asksPath}.${digest}.lock`;
  for (;;) {
    const lock = tryKernelLock(path);
    if (lock.status === "unavailable") throw new Error("Fleet operation lock unavailable");
    if (lock.status === "busy") {
      await Bun.sleep(5);
      continue;
    }
    try {
      const o = { ...input, subject: typeof input.subject === "string" ? input.subject : await input.subject() };
      const result = gate(o);
      if (!result.allow) return result;
      await execute(result.approvalId);
      if (result.approvalId) {
        withAsks(o.asksPath, (rows, append) => {
          const approval = rows.findLast(row => row.id === result.approvalId);
          if (approval?.state !== "approved" || approval.consumedAt !== undefined) throw new Error("Lost approval");
          append({ ...approval, consumedAt: (o.now ?? new Date()).toISOString() });
        });
      }
      return result;
    } finally {
      lock.release();
    }
  }
}

export function gate(o: ExecutionRequest, execute: (approvalId?: string) => Promise<void>): Promise<GateResult>;
export function gate(o: Request): GateResult;
export function gate(...args: [Request] | [ExecutionRequest, (approvalId?: string) => Promise<void>]): GateResult | Promise<GateResult> {
  if (args.length === 2) return gateAndRun({ ...args[0] }, args[1]);
  const [o] = args;
  const repo = o.repo.toLowerCase();
  const mode = modeFor(loadPolicy(o.policyPath), repo, o.action);
  if (mode === "off") return { allow: false, reason: "off" };
  if (mode === "auto") return { allow: true };

  const trimmed = o.subject.trim();
  const subject = Array.from(trimmed).slice(0, 200).join("");
  // Two long branch names can share the entire displayed prefix.
  const subjectHash = subject === trimmed ? undefined
    : new Bun.CryptoHasher("sha256").update(trimmed).digest("hex");
  return withAsks<GateResult>(o.asksPath, (rows, append) => {
    const ask: Entry = {
      id: crypto.randomUUID(), repo, action: o.action, subject,
      createdAt: (o.now ?? new Date()).toISOString(), state: "pending",
      ...(subjectHash && { subjectHash }),
      ...(subjectHash && o.action === "close" && { proof: trimmed }),
    };
    const latest = rows.findLast(row => sameOperation(row, ask));
    if (latest && latest.consumedAt === undefined) {
      if (latest.state !== "approved") return { allow: false, reason: "ask", ask: latest };
      if (latest.decidedVia === "tty" && typeof latest.decidedBy === "string" && latest.decidedBy.trim()) {
        return { allow: true, approvalId: latest.id };
      }
    }
    append(ask);
    return { allow: false, reason: "ask", ask };
  });
}

export function closeInstructions(id: string): string {
  return `Report this close ask and its proof to the principal. Do not decide it yourself. The principal runs fleet policy decide ${id} yes or fleet policy decide ${id} no in their own terminal.`;
}

export function decide(asksPath: string, id: string, approved: boolean, now?: Date): Ask {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Decisions require a TTY on stdin and stdout");
  if (inAgentSession(process.env)) throw new Error("Policy decisions require the principal's own terminal outside an agent session");
  if (typeof approved !== "boolean") throw new Error("Expected a boolean decision");
  return withAsks(asksPath, (rows, append) => {
    const ask = rows.findLast(row => row.id === id);
    if (!ask) throw new Error(`Unknown ask id ${id}`);
    if (ask.state !== "pending") throw new Error(`Ask ${id} already decided`);
    const decided: Entry = {
      ...ask, state: approved ? "approved" : "denied", decidedAt: (now ?? new Date()).toISOString(),
      decidedVia: "tty", decidedBy: userInfo().username,
    };
    append(decided);
    return decided;
  });
}

export function reask(asksPath: string, id: string, now = new Date()): Ask {
  return withAsks(asksPath, (rows, append) => {
    const denied = rows.findLast(row => row.id === id);
    if (denied?.state !== "denied" || rows.findLast(row => sameOperation(row, denied)) !== denied) {
      throw new Error("Only the latest denied ask can be re-asked");
    }
    const { repo, action, subject, subjectHash } = denied;
    const pending: Entry = {
      id: crypto.randomUUID(), repo, action, subject, subjectHash, createdAt: now.toISOString(), state: "pending",
      ...(denied.proof && { proof: denied.proof }),
    };
    append(pending);
    return pending;
  });
}

/** USER/CONFIG/fleet-policy.json. Unconfigured actions are off except close and open-issue, which ask. */
export const policyFile = (env: NodeJS.ProcessEnv = process.env) =>
  env.FLEET_POLICY ?? join(lifeosDir(env), "USER", "CONFIG", "fleet-policy.json");
export const asksFile = (env: NodeJS.ProcessEnv = process.env) =>
  env.FLEET_POLICY_ASKS ?? join(lifeosDir(env), "MEMORY", "STATE", "fleet", "policy-asks.jsonl");

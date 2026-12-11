// Airlock's deploy clock (Airlock ISA ISC-261..263): how long the whole deploy command took, the
// caller's build included, against a time budget. A deploy that goes over says so and files itself,
// so a slow build is accounted for even when it runs before the deployment step.

/** Seconds a whole deploy may take before it is reported slow. AIRLOCK_DEPLOY_BUDGET_S overrides it for one app. */
export const DEPLOY_BUDGET_S = 300;
/** The phase that holds the time the deploy command spent before Airlock started: the caller's build and checks. */
export const BEFORE_AIRLOCK = "before Airlock (build)";
/** The stage row is the sum of its "stage: x" parts, so the parts never add to a total. */
const STAGE_PART = /^stage: /;

export interface PsRow { pid: number; ppid: number; etimeS: number; command: string }

/** ps etime ("[[dd-]hh:]mm:ss") in seconds; an unreadable value is null, never zero. */
export function etimeSeconds(etime: string): number | null {
  const m = etime.trim().match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** The rows of `ps -axo pid=,ppid=,etime=,command=`; a line that does not parse is skipped. */
export function parsePs(out: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const etimeS = etimeSeconds(m[3]!);
    if (etimeS !== null) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), etimeS, command: m[4]! });
  }
  return rows;
}

/**
 * A process that is a deploy command: a package script named deploy or ship, or a deploy script file.
 * Anchored at the program name, so a process that only carries those words in an argument (a prompt, a log line) is not one.
 */
const DEPLOY_COMMAND = new RegExp(
  "^(?:\\S*/)?(?:" +
    "(?:bun|npm|pnpm|yarn)\\s+(?:run\\s+)?(?:deploy|ship)(?::[\\w-]+)?(?:\\s|$)" +
    "|(?:bun|node|(?:ba|z)?sh)\\s+(?:run\\s+)?(?:\\S*/)?deploy\\.(?:sh|ts|mjs|js)(?:\\s|$)" +
  ")",
);
export const isDeployCommand = (command: string): boolean => DEPLOY_COMMAND.test(command.trim());

/**
 * Seconds since the outermost deploy command above `pid` started, or null when no process above it is one.
 * Null means the time before Airlock was not measured; it is never read as zero.
 */
export function deployCommandElapsedS(rows: PsRow[], pid: number): number | null {
  const by = new Map(rows.map((r) => [r.pid, r]));
  const seen = new Set<number>();
  let best: number | null = null;
  for (let cur = by.get(by.get(pid)?.ppid ?? -1); cur && !seen.has(cur.pid); cur = by.get(cur.ppid)) {
    seen.add(cur.pid);
    if (isDeployCommand(cur.command)) best = Math.max(best ?? 0, cur.etimeS);
  }
  return best;
}

/** The budget in seconds from AIRLOCK_DEPLOY_BUDGET_S, or the default when it is unset or not a positive number. */
export function deployBudgetS(env: string | undefined): number {
  const n = Number(env);
  return env !== undefined && Number.isFinite(n) && n > 0 ? n : DEPLOY_BUDGET_S;
}

/** A whole deploy's seconds: every top-level phase, the time before Airlock included. */
export function wholeDeployS(timings: Record<string, number>): number {
  let s = 0;
  for (const [k, v] of Object.entries(timings)) if (!STAGE_PART.test(k) && Number.isFinite(v) && v > 0) s += v;
  return Math.round(s);
}

export interface SlowDeploy { totalS: number; budgetS: number; slowest: { name: string; s: number } }

/** The deploy's total against its budget; null when it fit. The slowest step is the most specific row: a part of the stage, not the stage. */
export function slowDeploy(timings: Record<string, number>, budgetS: number): SlowDeploy | null {
  const totalS = wholeDeployS(timings);
  if (totalS <= budgetS) return null;
  const hasParts = Object.keys(timings).some((k) => STAGE_PART.test(k));
  let slowest = { name: "unknown", s: 0 };
  for (const [k, v] of Object.entries(timings)) {
    if (hasParts && /^stage \(/.test(k)) continue;
    if (Number.isFinite(v) && v > slowest.s) slowest = { name: k, s: Math.round(v) };
  }
  return { totalS, budgetS, slowest };
}

const span = (s: number): string => (s >= 60 ? `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, "0")}s` : `${Math.round(s)}s`);

/** One line a person reads: how long, against what, and where the time went. */
export function slowDeployLine(slow: SlowDeploy): string {
  return `SLOW DEPLOY: ${span(slow.totalS)} against a ${span(slow.budgetS)} budget. Slowest step: ${slow.slowest.name}, ${span(slow.slowest.s)}. Fix the step, never the budget.`;
}

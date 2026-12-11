/**
 * The verification stream (Replay ISA F23): VerificationGate's verdict on every turn end, pass or block, with the
 * session that ended it, and the join that answers "how was this commit checked?".
 *
 * recordVerification(rec, session)  one `verification` row; never throws, never changes the gate's decision.
 * commitVerdicts(rows)               pure: each `commit` row paired with the first verdict its session reached at or
 *                                    after it (the Stop of the turn that made the commit), or null when none exists yet.
 * commitsReport(opts)                the same over the local record, `days` back.
 *
 * A commit is `verified` only when that verdict is `pass-verified`: the gate matched the turn's done-claim to tool
 * evidence. Every other verdict (no claim, a block, an honest downgrade, a skipped re-check) and no verdict at all read
 * unverified: "verified-by: none", computed from the record instead of stamped on the commit.
 * Under a test runner with no STATVS_DIR nothing is written, so tests never reach the live record.
 * @version 1.0.0.0
 */
import { invariant } from "../../TOOLS/Invariant";
import { append, scan, utcDate } from "./record";
import type { ReplayRow } from "./types";

export const VERIFICATION_WRITER = "hook:VerificationGate";
const TEXT_MAX = 200;
const SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** One verdict row. `rec` is the gate's own log record ({decision, type?, unit?, ...counts}). Never throws. */
export function recordVerification(rec: Record<string, unknown>, session: string | undefined): string {
  try {
    if (process.env.NODE_ENV === "test" && !process.env.STATVS_DIR) return "skipped: test runner";
    const decision = typeof rec.decision === "string" ? rec.decision : "";
    if (!decision) return "skipped: no decision";
    const type = typeof rec.type === "string" ? rec.type : undefined;
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v === "number" || typeof v === "boolean") data[k] = v;
      else if (typeof v === "string") data[k] = v.replace(/\s+/g, " ").slice(0, TEXT_MAX);
    }
    const row = {
      writer: VERIFICATION_WRITER, stream: "verification", class: "personal" as const, kind: "verdict",
      title: type ? `${decision} ${type}` : decision,
      ...(session && SESSION_RE.test(session) ? { session } : {}),
      data,
    };
    let r = append(row, { noDrain: true });
    // A claim excerpt the record reads as credential-shaped is dropped; the verdict itself is kept.
    if (!r.ok && "refused" in r && typeof data.unit === "string") {
      const { unit: _dropped, ...rest } = data;
      r = append({ ...row, data: { ...rest, unit_dropped: true } }, { noDrain: true });
    }
    if (r.ok) return "recorded";
    return "spooled" in r ? "spooled" : `refused: ${r.refused}`;
  } catch (e) {
    return `unavailable: ${e instanceof Error ? e.message : String(e)}`;
  }
}

export interface CommitVerdict {
  ts: string;
  ref: string;
  session: string | null;
  subject: string;
  repo: string | null;
  verdict: string | null;
  type: string | null;
  verified: boolean;
}

/** Pair each commit with the first verdict its session reached at or after it. Pure; rows in any order. */
export function commitVerdicts(rows: ReplayRow[]): CommitVerdict[] {
  const bySession = new Map<string, ReplayRow[]>();
  for (const r of rows) {
    if (r.stream !== "verification" || typeof r.session !== "string") continue;
    const list = bySession.get(r.session) ?? [];
    list.push(r);
    bySession.set(r.session, list);
  }
  for (const list of bySession.values()) list.sort((a, b) => a.ts.localeCompare(b.ts));
  const out: CommitVerdict[] = [];
  for (const c of rows) {
    if (c.stream !== "commit") continue;
    const session = typeof c.session === "string" ? c.session : null;
    const v = session ? (bySession.get(session) ?? []).find((r) => r.ts >= c.ts) ?? null : null;
    const vd = (v?.data ?? {}) as { decision?: unknown; type?: unknown };
    const verdict = typeof vd.decision === "string" ? vd.decision : null;
    const cd = (c.data ?? {}) as { repo?: unknown };
    out.push({
      ts: c.ts, ref: typeof c.ref === "string" ? c.ref : "", session, subject: c.title ?? "",
      repo: typeof cd.repo === "string" ? cd.repo : null,
      verdict, type: typeof vd.type === "string" ? vd.type : null,
      verified: verdict === "pass-verified",
    });
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts));
  invariant(out.every((c) => c.verified === (c.verdict === "pass-verified")), "verified means exactly a pass-verified verdict");
  return out;
}

/** Commits from the local record, `days` back, each with its turn's verdict. */
export function commitsReport(opts: { dir?: string; days?: number; now?: number } = {}): { commits: CommitVerdict[]; problems: string[] } {
  const days = opts.days ?? 7;
  invariant(Number.isInteger(days) && days > 0, "a commits read covers a whole number of days");
  const fromDate = utcDate((opts.now ?? Date.now()) - days * 86_400_000);
  const { rows, problems } = scan({ streams: ["commit", "verification"], fromDate, ...(opts.dir ? { dir: opts.dir } : {}) });
  return { commits: commitVerdicts(rows), problems: problems ?? [] };
}

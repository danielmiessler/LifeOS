/**
 * The socrates source's sample (Pulse ISA F67): a whole /api/socrates answer for an install whose standing-question check
 * never ran. Fourteen invented questions across five domains with their latest answers: twelve pass, one low-stakes
 * question fails with its finding already routed, and one waits on a source not yet connected, beside four named blind
 * spots. A healthy example, not an alarm. Every question, value and reference is invented and belongs to no one.
 */

/** The fixed point every sample time is drawn back from: the start of the reader's current hour, so polls within the hour give identical rows. */
function anchorOf(now: Date): number {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

const MIN = 60_000;
const HOUR = 3600_000;

type Verdict = "pass" | "fail" | "unknown";
/** A registry-shaped id for sample row `n`: numbered by position, so no row carries one written by hand. */
const sampleId = (prefix: "SOC" | "ACH", n: number): string => prefix + "-" + String(n).padStart(4, "0");

type ActiveRow = [string, string, string, string, string, Verdict[], string | null, string];
/** [domain, question, ideal, severity, cadence, verdict per instance, value, evidence]. */
const ACTIVE_ROWS: ActiveRow[] = [
  ["security", "Are all my laptop disks encrypted?", "Every disk encrypted", "critical", "daily", ["pass"], "on", "The disk encryption status reads on."],
  ["security", "Is any password manager entry reused across sites?", "No reused passwords", "high", "weekly", ["pass"], "0 reused", "The vault health report lists no reused entries."],
  ["security", "Do my public repositories hold any secret?", "No secret in any public repo", "critical", "daily", ["pass", "pass", "pass"], "0 findings", "The secret scan found nothing in three repositories."],
  ["infra", "Did last night's backup finish?", "A complete backup every night", "high", "daily", ["pass"], "finished 02:14", "The backup log ends with a completed run."],
  ["infra", "Is free disk space above 15%?", "At least 15% free", "medium", "hourly", ["pass"], "41% free", "The volume reports 41% free."],
  ["infra", "Are my sites answering?", "Every site answers 200", "high", "hourly", ["pass", "pass"], "2 of 2 up", "Both sites answered 200 at the last probe."],
  ["infra", "Is any scheduled job overdue?", "No job overdue", "medium", "hourly", ["pass"], "0 overdue", "Every scheduled job ran in its window."],
  ["health", "Did I sleep seven hours on average this week?", "Seven hours or more", "medium", "daily", ["pass"], "7.3 h", "The weekly sleep average is 7.3 hours."],
  ["health", "Have I trained three times this week?", "Three sessions a week", "low", "daily", ["fail"], "1 session", "One workout is logged since Monday."],
  ["money", "Is spending under this month's budget?", "Under budget", "high", "daily", ["pass"], "62% used", "62% of the budget is used with 45% of the month gone."],
  ["money", "Are there subscriptions I have not used in 90 days?", "None unused", "low", "weekly", ["unknown"], null, "No usage source is connected for two of the subscriptions."],
  ["money", "Is the emergency fund at six months of expenses?", "Six months covered", "medium", "weekly", ["pass"], "6.4 months", "The savings balance covers 6.4 months."],
  ["work", "Is any open issue older than 30 days without an update?", "No stale issues", "medium", "daily", ["pass"], "0 stale", "Every open issue has an update in the last 30 days."],
  ["work", "Did I ship something this week?", "At least one release a week", "low", "daily", ["pass"], "2 releases", "Two releases were tagged this week."],
];
/** [domain, question, ruled out]: named blind spots no adapter can answer yet. */
const BLIND_ROWS: Array<[string, string, string[]]> = [
  ["health", "Am I drinking enough water?", ["no hydration source"]],
  ["work", "Am I spending my best hours on my most important work?", ["calendar shows meetings, not focus"]],
  ["security", "Has any of my accounts been in a breach this month?", []],
  ["money", "Are my insurance policies still the right size?", ["policy documents are not machine-readable"]],
];

/** The rows with their ids: the active questions first, then the blind spots, numbered from 1. */
const ACTIVE: Array<[string, ...ActiveRow]> = ACTIVE_ROWS.map((row, i) => [sampleId("SOC", i + 1), ...row]);
const BLIND: Array<[string, string, string, string[]]> = BLIND_ROWS.map((row, i) => [sampleId("SOC", ACTIVE_ROWS.length + i + 1), ...row]);

const AGO: Record<string, number> = { hourly: 20 * MIN, daily: 7 * HOUR, weekly: 3 * 24 * HOUR };

function snapshot(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const at = (ms: number) => new Date(anchor - ms).toISOString();
  const base = { experiential: false, node_type: null, provenance: "seed", accounted_for: null, ruled_out: [] as string[], verifier: "adapter", answerer: "adapter" };
  const questions = [
    ...ACTIVE.map(([id, domain, text, ideal, severity, cadence]) => ({ ...base, id, domain, text, ideal, status: "active", severity, cadence, telos_ref: null })),
    ...BLIND.map(([id, domain, text, ruled_out]) => ({ ...base, id, domain, text, ideal: "", status: "unanswerable", severity: "medium", cadence: "weekly", answerer: null, experiential: true, ruled_out, telos_ref: null })),
  ];
  const answers = ACTIVE.flatMap(([id, , , , , cadence, verdicts, value, evidence], qi) => verdicts.map((verdict, k) => ({
    question_id: id,
    instance_key: verdicts.length > 1 ? ["primary", "secondary", "archive"][k]! : "",
    ts: at(AGO[cadence]! + qi * 2 * MIN),
    verdict,
    value: verdict === "unknown" ? null : value,
    evidence,
    computed_from: JSON.stringify({ touched: ["local check"], untouched: verdict === "unknown" ? ["the source that timed out"] : [] }),
    closer_version: "1.0.0",
    run_id: 412,
  })));
  const findings = ACTIVE.filter(([, , , , , , v]) => v.includes("fail")).map(([id, , , , , , , value], i) => ({
    question_id: id, instance_key: "", first_seen: at((i + 2) * 24 * HOUR), last_seen: at(20 * MIN), seen_count: 6 + i * 5,
    last_verdict: "fail", last_value: value, ...(i === 0 ? { routed: { achilles_id: sampleId("ACH", 42), work_issue: 118, routed_at: at(2 * 24 * HOUR) } } : {}),
  }));
  return {
    generated_at: at(20 * MIN),
    stale: false,
    age_minutes: 20,
    stale_reason: null,
    domains: domainsOf(questions, answers),
    questions,
    answers,
    findings,
    status: {},
  };
}

/** The per-domain rollup the module computes for a real snapshot: fail beats unknown beats pass; unanswerable apart. */
function domainsOf(questions: Array<{ id: string; domain: string; status: string }>, answers: Array<{ question_id: string; verdict: string }>) {
  const out = new Map<string, { domain: string; pass: number; fail: number; unknown: number; unanswerable: number }>();
  for (const q of questions) {
    const d = out.get(q.domain) ?? { domain: q.domain, pass: 0, fail: 0, unknown: 0, unanswerable: 0 };
    const vs = answers.filter((a) => a.question_id === q.id).map((a) => a.verdict);
    if (q.status === "unanswerable") d.unanswerable++;
    else if (vs.includes("fail")) d.fail++;
    else if (vs.length === 0 || vs.includes("unknown")) d.unknown++;
    else d.pass++;
    out.set(q.domain, d);
  }
  return [...out.values()].sort((a, b) => a.domain.localeCompare(b.domain));
}

export const routes = { "/api/socrates": snapshot };

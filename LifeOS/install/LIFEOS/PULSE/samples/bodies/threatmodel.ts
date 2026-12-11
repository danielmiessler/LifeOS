/**
 * The threatmodel source's sample (Pulse ISA F67): a whole /api/threatmodel answer for an install whose estate risk register
 * was never set up. Eight invented standing risks, each tied to one of the cassandra sample's life risks (R0..R4) so the
 * links on /achilles and /risk resolve. No real person, company, host or account; owners are roles.
 *
 * The register reads as a well-kept one (Pulse ISA F67: sample data never wears alarm styling): every open row is medium or
 * low, most are being mitigated, and no review is past due. Review dates are drawn against a fixed anchor, the start of the
 * reader's current day, so every poll that day returns the same rows.
 */

export interface SampleEstateRisk {
  id: string; telos_ref: string | null; scope: string; title: string; threat: string;
  likelihood: number; impact: number; status: "open" | "mitigating" | "accepted" | "closed";
  assets: string[]; data_classes: string[]; owner: string; response: string; mitigations: string[];
  /** Days from the anchor day to the review date; negative is past. */
  review_in: number;
}

/** The estate rows, shared with the cassandra sample so both pages tell one story. */
export const ESTATE: readonly SampleEstateRisk[] = [
  { id: "R-001", telos_ref: "R0", scope: "personal", title: "Sign-ins left open in an old browser profile", threat: "A spare computer keeps a session open to an online account.", likelihood: 2, impact: 3, status: "mitigating", assets: ["laptop", "browser"], data_classes: ["credentials"], owner: "you", response: "Sign out everywhere and reset the password.", mitigations: ["Old profile removed from the spare computer"], review_in: 30 },
  { id: "R-002", telos_ref: "R0", scope: "business", title: "The demo site admin page relies on a password alone", threat: "A reused password opens the admin page of the demo site.", likelihood: 1, impact: 4, status: "mitigating", assets: ["demo site"], data_classes: ["publishing"], owner: "you", response: "Turn on a second factor and reset the password.", mitigations: ["Second factor on for the main account"], review_in: 21 },
  { id: "R-003", telos_ref: "R2", scope: "personal", title: "Photo backups are restored only once a year", threat: "A backup turns out unreadable on the day it is needed.", likelihood: 2, impact: 3, status: "mitigating", assets: ["photo library", "backup drive"], data_classes: ["personal media"], owner: "you", response: "Restore from the second copy.", mitigations: ["A restore of one album each quarter"], review_in: 34 },
  { id: "R-004", telos_ref: "R0", scope: "business", title: "A third-party script on the sample site", threat: "The script's host changes it and the sign-up form changes with it.", likelihood: 2, impact: 2, status: "mitigating", assets: ["sample site"], data_classes: ["subscriber emails"], owner: "your assistant", response: "Remove the script and pin its replacement.", mitigations: ["The script is pinned to one version"], review_in: 14 },
  { id: "R-005", telos_ref: "R1", scope: "personal", title: "Tax records kept in a single folder", threat: "One failed drive loses the records a filing needs.", likelihood: 2, impact: 2, status: "accepted", assets: ["tax records"], data_classes: ["financial"], owner: "you", response: "Request copies from the accountant.", mitigations: ["An encrypted copy each April"], review_in: 60 },
  { id: "R-006", telos_ref: "R0", scope: "personal", title: "Home router firmware updates by hand", threat: "A router update is missed for a few months.", likelihood: 1, impact: 2, status: "open", assets: ["home router"], data_classes: [], owner: "you", response: "Update the firmware and check the admin password.", mitigations: [], review_in: 25 },
  { id: "R-007", telos_ref: "R4", scope: "business", title: "A side project depends on one free hosting plan", threat: "The plan's limits change and the project pauses until it moves.", likelihood: 2, impact: 2, status: "open", assets: ["side project"], data_classes: [], owner: "you", response: "Move the project to the second host listed in its notes.", mitigations: [], review_in: 40 },
  { id: "R-008", telos_ref: "R1", scope: "personal", title: "An expired card saved in an old shopping account", threat: "A breach at the shop exposes a card no one watches.", likelihood: 1, impact: 3, status: "closed", assets: ["shopping account"], data_classes: ["payment"], owner: "you", response: "Cancel the card.", mitigations: ["Card removed and account closed"], review_in: -40 },
];

const LEVELS = ["Critical", "High", "Medium", "Low"] as const;
const STATUSES = ["open", "mitigating", "accepted", "closed"] as const;
const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());

export function levelFor(score: number): (typeof LEVELS)[number] {
  return score >= 15 ? "Critical" : score >= 10 ? "High" : score >= 5 ? "Medium" : "Low";
}

/** The start of the reader's current day: every review date is drawn against it. */
export function anchorOf(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** A review date as the register writes it: a local day key. */
export function reviewBy(anchor: Date, days: number): string {
  return dayKey(new Date(anchor.getTime() + days * DAY + 12 * 3_600_000));
}

function threatmodel(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const today = dayKey(anchor);
  const risks = ESTATE.map((r) => {
    const score = r.likelihood * r.impact;
    const review_by = reviewBy(anchor, r.review_in);
    return {
      id: r.id, telos_ref: r.telos_ref, scope: r.scope, title: r.title, threat: r.threat, level: levelFor(score), score,
      likelihood: r.likelihood, impact: r.impact, status: r.status, assets: r.assets, data_classes: r.data_classes,
      owner: r.owner, response: r.response, review_by, overdue: r.status !== "closed" && review_by <= today,
    };
  }).sort((a, b) => b.score - a.score);
  const open = risks.filter((r) => r.status !== "closed");
  const byLevel = Object.fromEntries(LEVELS.map((l) => [l, open.filter((r) => r.level === l).length]));
  const overdue = open.filter((r) => r.overdue).length;
  return {
    available: true,
    register_age_ms: 2 * DAY,
    updated: new Date(anchor.getTime() - 2 * DAY + 10 * 3_600_000).toISOString(),
    grade: byLevel.Critical! > 0 ? "red" : byLevel.High! > 0 || overdue > 0 ? "orange" : "green",
    total: risks.length,
    open: open.length,
    overdue_review: overdue,
    byLevel,
    byStatus: Object.fromEntries(STATUSES.map((s) => [s, risks.filter((r) => r.status === s).length])),
    risks,
  };
}

export const routes = {
  "/api/threatmodel": threatmodel,
};

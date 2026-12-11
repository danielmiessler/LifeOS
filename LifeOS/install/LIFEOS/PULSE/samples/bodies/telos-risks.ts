/**
 * The telos-risks source's sample (Pulse ISA F67): a whole /api/telos/risks answer for an install whose TELOS has no Risks
 * section yet, or one holding only the release's "(sample) …" placeholders. The five invented life risks are the
 * cassandra sample's (same ids, titles, domains, likelihood and impact), written the way TELOS writes them: each with its
 * scenario, owner, review date and what prevents, watches and answers it. Each links the standing risks of the
 * threatmodel sample filed under it, and counts the achilles sample's open technical findings rolled up through those
 * rows, exactly as the module rolls up the reader's own, so a sampled /telos, /risk and /achilles agree.
 *
 * Every title, scenario and reason is invented and belongs to no one. Drawn against a fixed anchor, the start of the
 * reader's current day, so every poll that day returns the same answer.
 */
import { anchorOf, entries } from "./achilles";
import { ESTATE, levelFor, reviewBy } from "./threatmodel";

type State = "have" | "partial" | "none";
type Leg = { state: State; text: string };

interface Risk {
  id: string; title: string; domain: string; likelihood: number; impact: number; owner: string; review_in: number; scenario: string;
  prevent: Leg; detect: Leg; respond: Leg;
}

const leg = (state: State, text: string): Leg => ({ state, text });

const RISKS: readonly Risk[] = [
  {
    id: "R0", title: "An old password is reused on a new account", domain: "security", likelihood: 2, impact: 3, owner: "you", review_in: 20,
    scenario: "A sign-up form takes an old password out of habit; a breach at a small site years later puts that password on a public list.",
    prevent: leg("have", "The password manager makes every new password and flagged none reused this month."),
    detect: leg("have", "The weekly breach check runs on schedule and has found nothing new."),
    respond: leg("partial", "A reset checklist is written; one step is still done by hand."),
  },
  {
    id: "R1", title: "A large annual bill lands in a slow month", domain: "finance", likelihood: 2, impact: 3, owner: "you", review_in: 45,
    scenario: "The yearly insurance renewal falls in a quiet month, and the bill is paid from the buffer instead of the month's income.",
    prevent: leg("have", "A bills buffer is set aside every month and is fully funded."),
    detect: leg("have", "A monthly cash check compares the buffer with the balance."),
    respond: leg("partial", "A short list of costs that can pause is written."),
  },
  {
    id: "R2", title: "The laptop fails before the nightly backup runs", domain: "continuity", likelihood: 2, impact: 3, owner: "your assistant", review_in: 30,
    scenario: "The laptop stops starting late in the afternoon, and the day's drafts have not reached the nightly backup yet.",
    prevent: leg("have", "A nightly backup goes to two places, and both were checked this week."),
    detect: leg("have", "A restore drill ran last quarter and the backup alert fires after one missed night."),
    respond: leg("have", "The restore steps were walked through end to end this quarter."),
  },
  {
    id: "R3", title: "Long desk days cut into sleep", domain: "health", likelihood: 3, impact: 2, owner: "you", review_in: 9,
    scenario: "A busy fortnight of late evenings at the desk trims sleep, and the next week starts slower than it should.",
    prevent: leg("partial", "A wind-down alarm most nights."),
    detect: leg("have", "Sleep is tracked and the weekly review reads it."),
    respond: leg("partial", "A short reset plan for a run of short nights."),
  },
  {
    id: "R4", title: "A side project loses momentum over the summer", domain: "work", likelihood: 2, impact: 2, owner: "you", review_in: 12,
    scenario: "Travel and long evenings outside push the side project down the list until a month has passed without a change.",
    prevent: leg("partial", "A weekly hour is held for it."),
    detect: leg("have", "The weekly review notes when it was last touched."),
    respond: leg("none", "There is no plan yet for handing it on."),
  },
];

function risks(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  // Open technical findings per life risk, rolled up through the register row each finding names.
  const open: Record<string, number> = {};
  for (const e of entries(anchor)) {
    if (!(e.status === "open" || e.status === "in_progress") || e.category !== "technical") continue;
    const parent = ESTATE.find((r) => r.id === e.risk_ref)?.telos_ref;
    if (parent) open[parent] = (open[parent] ?? 0) + 1;
  }
  const rows = RISKS.map((r) => {
    const score = r.likelihood * r.impact;
    return {
      id: r.id, title: r.title, domain: r.domain, score, level: levelFor(score), likelihood: r.likelihood, impact: r.impact,
      owner: r.owner, review_by: reviewBy(anchor, r.review_in), scenario: r.scenario,
      prevent: r.prevent, detect: r.detect, respond: r.respond,
      links: ESTATE.filter((e) => e.telos_ref === r.id).map((e) => ({ raw: e.id, kind: "register", ref: e.id })),
      open_findings: open[r.id] ?? 0,
    };
  });
  return { count: rows.length, section_line: 61, errors: [], risks: rows };
}

export const routes = {
  "/api/telos/risks": risks,
};

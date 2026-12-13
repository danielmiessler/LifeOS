/**
 * The today source's samples (Pulse ISA F67): the parts of /api/today a first install has not set up, each filled only
 * while the composite files that part under `unavailable`. Every event, reading, card, check-in, parcel and calendar name
 * is invented, and the day is drawn against the anchor passed in, so the agenda is always the reader's today.
 *
 * The move, the work in motion and the blockers are read from the work and prioritize samples themselves, so Today names
 * the same cards, counts and recommendations /work and /prioritize show on the same first install (one invented person).
 * The week is four invented dated steps of three invented matters. The goals are three invented ones, with what today,
 * this week and this month ask toward them.
 */
import { routes as workRoutes } from "./work";
import { routes as prioritizeRoutes } from "./prioritize";
import { routes as healthRoutes } from "./health";

type EvState = "past" | "now" | "next" | "later";

const pad = (n: number) => String(n).padStart(2, "0");
const label = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** [start hour, start minute, minutes, title, calendar] for the sample day and the next morning. */
const DAY: Array<[number, number, number, string, string]> = [
  [8, 30, 30, "Plan the day", "Personal"],
  [10, 0, 90, "Studio: build session", "Work"],
  [12, 30, 45, "Lunch walk", "Personal"],
  [15, 0, 30, "Design review", "Work"],
  [17, 30, 60, "Training", "Personal"],
  [19, 30, 90, "Dinner with friends", "Personal"],
];
const TOMORROW: Array<[number, number, number, string, string]> = [
  [9, 0, 60, "Studio: write the launch note", "Work"],
  [11, 0, 30, "Weekly review", "Personal"],
];

function events(base: Date, rows: typeof DAY, now: Date, prefix: string, live: boolean) {
  let sawNext = false;
  return rows.map(([h, m, minutes, title, calendar], i) => {
    const start = new Date(base);
    start.setHours(h, m, 0, 0);
    const end = new Date(start.getTime() + minutes * 60_000);
    let state: EvState = "later";
    if (live && end <= now) state = "past";
    else if (live && start <= now) state = "now";
    else if (!sawNext) { state = "next"; sawNext = true; }
    return {
      id: `${prefix}${i}`, title, calendar, start: start.toISOString(), end: end.toISOString(),
      startLabel: label(start), endLabel: label(end), minutes, location: null, link: null, state,
      minutesUntil: start > now ? Math.round((start.getTime() - now.getTime()) / 60_000) : null,
    };
  });
}

function calendar(now: Date): Record<string, unknown> {
  const today = events(now, DAY, now, "sample-today-", true);
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  const tomorrow = events(next, TOMORROW, now, "sample-tomorrow-", false).map((e) => ({ ...e, state: "later" as EvState }));
  const ahead = today.filter((e) => e.state !== "past");
  return {
    agenda: {
      date: dayKey(now),
      events: today,
      allDay: [{ title: "Recycling day", calendar: "Personal" }],
      frames: [],
      next: today.find((e) => e.state === "next") ?? null,
      current: today.find((e) => e.state === "now") ?? null,
      tomorrow,
      bookedMinutes: today.reduce((n, e) => n + e.minutes, 0),
      remainingMinutes: ahead.reduce((n, e) => n + e.minutes, 0),
    },
  };
}

interface SampleDay { day: string; sleepH: number; sleepScore: number; readiness: number; sleepEff: number; hrv: number; steps: number }

/** The last week of nights, read from the health sample itself, so Today and /health show the same invented person's
 * sleep and readiness on the same first install. */
function health(now: Date): Record<string, unknown> {
  const days = ((healthRoutes["/api/life/health"](now) as { live: { days: SampleDay[] } }).live.days).slice(-7);
  const series = days.map((d) => ({
    date: d.day, sleep_score: d.sleepScore, readiness: d.readiness, sleep_h: Math.round(d.sleepH * 10) / 10,
    efficiency: d.sleepEff, hrv: d.hrv, steps: d.steps,
  }));
  const avg = (k: "sleep_h" | "sleep_score" | "readiness" | "hrv" | "steps", digits = 0) =>
    Number((series.reduce((n, s) => n + s[k], 0) / series.length).toFixed(digits));
  const last = series[series.length - 1]!;
  return {
    health: {
      generated_at: now.toISOString(),
      last_night: { sleep_h: last.sleep_h, efficiency: last.efficiency, sleep_score: last.sleep_score, readiness: last.readiness },
      series,
      averages: { sleep_h: avg("sleep_h", 1), sleep_score: avg("sleep_score"), readiness: avg("readiness"), hrv: avg("hrv"), steps: avg("steps") },
      sources: [{ name: "sample", status: "ok", lastError: null, lastSuccess: now.toISOString() }],
    },
  };
}

// ── Work: the work sample's board, as Today's composer reads a board ──

interface SampleIssue { number: number; title: string; column: string; labels: string[]; updatedAt: string }

/** The work sample's open board, one row per card, read through its own builder. */
function board(now: Date): { columns: Record<string, SampleIssue[]>; flat: SampleIssue[] } {
  const columns = (workRoutes["/api/work"](now) as { columns: Record<string, SampleIssue[]> }).columns;
  return { columns, flat: Object.values(columns).flat() };
}

const priorityOf = (labels: string[]): number | null => {
  const m = labels.map((l) => /^Priority:P(\d)$/.exec(l)?.[1]).find((x) => x !== undefined);
  return m === undefined ? null : Number(m);
};
const OPEN = /^(Inbox|Queued|In-Progress|Blocked|In-Review)$/;
const DAY_MS = 86_400_000;

function work(now: Date): Record<string, unknown> {
  const { columns, flat } = board(now);
  const t = now.getTime();
  const open = flat.filter((i) => OPEN.test(i.column));
  const top = [...open]
    .sort((a, b) => (priorityOf(a.labels) ?? 9) - (priorityOf(b.labels) ?? 9) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 6)
    .map((i) => ({
      number: i.number, title: i.title, url: null, column: i.column, priority: priorityOf(i.labels),
      owner: i.column === "In-Progress" ? "you" : "unassigned", fire: false, updatedAt: i.updatedAt,
    }));
  // What moved in the last day, as the composer's In motion reads a board: cards running or finished, newest first.
  const motion = flat
    .filter((i) => /^(In-Progress|Complete)$/.test(i.column) && t - Date.parse(i.updatedAt) < DAY_MS)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 6)
    .map((i) => ({
      key: `card-${i.number}`, kind: "card", title: i.title, state: i.column === "Complete" ? "done" : "running",
      detail: `#${i.number}`, at: i.updatedAt, href: null, launch: null, card: i.number,
    }));
  return {
    work: { top, counts: Object.fromEntries(Object.entries(columns).map(([c, l]) => [c, l.length])), idle: 0, stale: false },
    motion,
  };
}

/** An invented project's label as a reader would say it: "Property:garden-planner" reads "Garden planner". */
const projectOf = (labels: string[]): string | null => {
  const slug = labels.map((l) => /^Property:(.+)$/.exec(l)?.[1]).find((x) => x !== undefined);
  if (!slug || slug === "internal") return null;
  const words = slug.replace(/-/g, " ");
  return words[0]!.toUpperCase() + words.slice(1);
};

/**
 * The board's blocked cards, each a calm medium row that waits on something, linked to /work. The detail says what the
 * card waits on, as the dispatch board's own sample does, under its invented project: never a bare card number, which
 * reads like someone's real tracker (Pulse ISA F67).
 */
function blockers(now: Date): Record<string, unknown> {
  const blocked = board(now).columns["Blocked"] ?? [];
  const cards = (workRoutes["/api/work/board"](now) as { columns: Array<{ cards: Array<{ number: number; blockReason: string | null }> }> }).columns.flatMap((c) => c.cards);
  const reason = new Map(cards.map((c) => [c.number, c.blockReason]));
  const items = blocked.map((i) => ({
    id: `work-${i.number}`, source: "work", severity: "medium", title: i.title,
    detail: [projectOf(i.labels), reason.get(i.number) ?? "waiting on the board"].filter(Boolean).join(" · "),
    href: "/work", ts: i.updatedAt, count: 1,
    // A card blocked on the board is waiting on him, as the composer files every board blocker.
    owner: "you",
  }));
  return {
    blockers: {
      items,
      total: items.length,
      counts: { board: items.length, achilles_open: null, achilles_high: 0, exposure_line: null, last_audit: null },
    },
  };
}

// ── Your call's top pick: the prioritize sample's first focus, with the rest of its focus and deck behind it (Pulse ISA F71) ──

interface SampleRec { id: string; title: string; why: string; next_action: string; priority: string; confidence: number; category: string; evidence: Array<{ label: string; source: string }> }

function prioritize(now: Date): Record<string, unknown> {
  const latest = (prioritizeRoutes["/api/prioritize"](now) as { latest: { generated_at: string; summary: string; focus: string[]; recommendations: SampleRec[] } }).latest;
  const byId = new Map(latest.recommendations.map((r) => [r.id, r]));
  const ordered = [...latest.focus.map((id) => byId.get(id)).filter((r): r is SampleRec => !!r), ...latest.recommendations];
  const top = ordered[0]!;
  const deck = [...new Map(ordered.map((r) => [r.id, r])).values()].filter((r) => r.id !== top.id).slice(0, 4);
  const recommendation = {
    id: top.id, title: top.title, why: top.why, next_action: top.next_action, priority: top.priority, confidence: top.confidence,
    category: top.category, evidence: top.evidence.slice(0, 4).map((e) => ({ label: e.label, source: e.source })), context: [],
    alsoOnDeck: deck.map((r) => ({ id: r.id, title: r.title, priority: r.priority })),
    summary: latest.summary, generated_at: latest.generated_at, settled: 0,
  };
  // The sample's top pick is drawn as the assistant's call, so a first install sees Your call filled (ISC-1405).
  return { recommendation, call: { ...recommendation, actor: "assistant", alsoOnDeck: [] } };
}

// ── Mind: a day of check-ins, every one logged within the day, none aging or overdue (a sample wears no amber nudge) ──

/** [dim, name, label, kind, value, hours since logged]; names and letters are the shipped State roster's. */
const CHECKINS: Array<[string, string, string, "rating" | "freshness", number | null, number]> = [
  ["M", "mood", "MOOD", "rating", 4, 2],
  ["E", "energy", "ENRG", "rating", 3, 2],
  ["H", "overall", "OVR", "rating", 4, 6],
  ["S", "sleep", "SLEEP", "rating", 4, 9],
  ["C", "overall creativity", "CREAT", "rating", 3, 11],
  ["CF", "creative freedom", "FREE", "rating", 4, 20],
  ["R", "relationships", "RELS", "rating", 5, 16],
  ["F", "financial", "FIN", "rating", 3, 23],
  ["W", "workout", "WKOUT", "freshness", null, 22],
  ["K", "walk", "WALK", "freshness", null, 7],
  ["A", "affirmation", "AFFIRM", "freshness", null, 14],
];

function mood(now: Date): Record<string, unknown> {
  const t = now.getTime();
  const dims = CHECKINS.map(([dim, name, label, kind, value, hours]) => ({
    dim, name, label, kind, value, ts: new Date(t - hours * 3_600_000).toISOString(), ageHours: hours,
    // Every reading is within the day, so all read fresh: a sample is never aging or overdue.
    tier: "fresh", note: null,
  }));
  return { mood: { dims, needsCheckin: [] } };
}

// ── Week: four invented dated steps of three invented matters, soonest first, none of them a real one ──

/** [days from today, time or null for the whole day, matter key, matter title, step label]. */
const WEEK: Array<[number, string | null, string, string, string]> = [
  [0, null, "sample-library-card", "Renew the library card", "Bring proof of address"],
  [1, "09:30", "sample-shed-permit", "Garden shed permit", "Inspector visit"],
  [3, null, "sample-shed-permit", "Garden shed permit", "Fee due"],
  [5, null, "sample-coast-trip", "Weekend on the coast", "Book the ferry"],
];

function week(now: Date): Record<string, unknown> {
  return {
    week: WEEK.map(([days, time, key, title, label]) => {
      const d = new Date(now);
      d.setDate(d.getDate() + days);
      return { key, title, label, when: time ? `${dayKey(d)} ${time}` : dayKey(d), days };
    }),
  };
}

// ── On task: three invented goals and what today, this week and this month ask toward them (Pulse ISA F70) ──

function horizons(now: Date): Record<string, unknown> {
  const inDays = (n: number) => { const d = new Date(now); d.setDate(d.getDate() + n); return dayKey(d); };
  const item = (key: string, kind: string, text: string, over: Record<string, unknown> = {}) => ({
    key, kind, text, sub: null, goal: null, owner: "you", when: null, days: null, count: null, done: false, href: null, ...over,
  });
  return {
    horizons: {
      today: [
        item("rec:sample-launch-note", "do", "Draft the launch note for the studio site", { goal: "G0", sub: "The site is ready and a note gives the first visitors a reason to come." }),
        item("matter:sample-library-card:" + inDays(0) + ":Bring proof of address", "date", "Bring proof of address", { sub: "Renew the library card", when: inDays(0), days: 0 }),
      ],
      week: [
        item("rec:sample-first-buyer", "do", "Ask the first three buyers for a quote", { goal: "G1" }),
        item("pace:sample-notes:week", "count", "Publish at least 2 studio notes a week", { goal: "G0", count: { have: 1, need: 2 }, when: inDays(4), days: 4 }),
        item("matter:sample-shed-permit:" + inDays(3) + ":Fee due", "date", "Fee due", { sub: "Garden shed permit", when: inDays(3), days: 3 }),
        item("card:sample-12", "do", "Tidy the shop's checkout page", { sub: "In Progress", goal: "G1", owner: "assistant" }),
      ],
      month: [
        item("goal:G1:" + inDays(24), "milestone", "Reach ten paying customers", { goal: "G1", when: inDays(24), days: 24 }),
        item("matter:sample-coast-trip:" + inDays(12) + ":Book the ferry", "date", "Book the ferry", { sub: "Weekend on the coast", when: inDays(12), days: 12 }),
      ],
      goals: [
        { id: "G0", title: "Publish the studio site", text: "Publish the studio site and write about it every week", by: null, days: null, moving: true },
        { id: "G1", title: "Reach ten paying customers", text: "Reach ten paying customers by " + inDays(24), by: inDays(24), days: 24, moving: true },
        { id: "G2", title: "Run a half marathon", text: "Run a half marathon by " + inDays(160), by: inDays(160), days: 160, moving: false },
      ],
      parked: 0,
      pace_as_of: new Date(now.getTime() - 6 * 3_600_000).toISOString(),
      pace_stale: false,
      next: "rec:sample-launch-note",
    },
  };
}

// ── To do: four invented follow-ups, one of each standing a first install should see (Pulse ISA ISC-1392) ──

function todos(now: Date): Record<string, unknown> {
  const inDays = (n: number) => { const d = new Date(now); d.setDate(d.getDate() + n); return dayKey(d); };
  const row = (key: string, title: string, kind: string, state: string, when: string | null, days: number | null) => ({ key: "followup-sample-" + key, title, detail: title + ". An invented follow-up.", kind, when, days, state });
  return {
    todos: {
      items: [
        row("framer-quote", "Quote from the picture framer", "waiting", "answered", inDays(-1), -1),
        row("dentist", "Book the dentist", "reminder", "reminded", inDays(-1) + " 09:00", -1),
        row("passport", "Renew the passport", "reminder", "upcoming", inDays(2) + " 09:15", 2),
        row("landlord", "Answer from the landlord about the boiler", "waiting", "waiting", inDays(4), 4),
      ],
      older: 0,
      watching: 0,
    },
  };
}

// ── Deliveries: three parcels on their way and one that came yesterday, from no real store ──

const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function deliveries(now: Date): Record<string, unknown> {
  const inDays = (n: number) => { const d = new Date(now); d.setDate(d.getDate() + n); return d; };
  const parcel = (id: string, status: string, eta: Date, shipped: boolean, stage: string | null, title: string, qty = 1) => ({
    merchant: "sample", order_id: id, status, eta_start: eta.toISOString(), stage, shipped, carrier: null, items: [{ title, qty }],
  });
  return {
    deliveries: {
      as_of: new Date(now.getTime() - 50 * 60_000).toISOString(),
      age_hours: 0.8,
      stale: false,
      items: [
        parcel("sample-order-1", "Arriving tomorrow", inDays(1), true, "In transit", "Seed starter kit"),
        parcel("sample-order-2", `Arriving ${WEEKDAY[inDays(3).getDay()]}`, inDays(3), true, "Shipped", "Dotted notebooks", 3),
        parcel("sample-order-3", `Arriving ${WEEKDAY[inDays(5).getDay()]}`, inDays(5), false, null, "Bike light"),
      ],
      delivered: [
        { merchant: "sample", order_id: "sample-order-0", status: "Delivered", delivered_on: dayKey(inDays(-1)), items: [{ title: "Watering can", qty: 1 }] },
      ],
    },
  };
}

export const parts = {
  "/api/today": { calendar, health, prioritize, work, blockers, mood, deliveries, week, goals: horizons, todos },
};

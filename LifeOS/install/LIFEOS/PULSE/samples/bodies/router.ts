/**
 * The router source's sample (Pulse ISA F67): a whole /api/router answer for an install whose route ledger never recorded
 * a turn. Six weeks of invented turns split across the model lanes LifeOS ships, three routing changes (the newest a
 * routing-card rewrite twelve days back, with its before and after), Errata counts, the weekly Claude-family share, two
 * versions of an invented routing card and two usage pools. Every count, label, card line and account name is invented.
 *
 * Model and lab names are the ledger's fixed vocabulary (Router ISA F39: family names, never ids), because the page
 * stacks, colours and explains by them; nothing else here names a real person, place, device or account.
 *
 * The recorded days are generated, then rolled up exactly as modules/router.ts buildRouterPayload rolls them up for the
 * default 30-day range (tests/sample-router.test.tsx holds the two side by side). Days are drawn back from the reader's
 * own day (local midnight of `now`), so every poll on one day draws the same rows.
 */

type Lab = "anthropic" | "openai" | "google" | "xai" | "local" | "unknown";
interface WorkedModel { model: string; lab: Lab; turns: number; main: number }
interface RouteDay {
  day: string; turns: number; substantive: number; soloSubstantive: number; chosenSecondLab: number; forcedSecondLab: number; chosenAny: number;
  models: Record<string, { chosen: number; forced: number; named?: number; mandated?: number; judge?: number; mode?: number }>;
  judged: number; hard: number; hardGoogle: number; hardGoogleChosen: number; fable: number; fableGoogle: number;
  labeled: number; corrected: number; frustrated: number; praised: number; cards: string[]; worked: WorkedModel[];
}
interface RouteMarker { ts: string; day: string; kind: "card" | "registry" | "judge" | "mode"; label: string; commits: number }
interface ErrataDay { day: string; complaint: number; correction: number; bug: number; praise: number }
interface Interval { rate: number; lo: number; hi: number }
interface CardVersion { hash: string; hashes: string[]; ts: string; day: string; label: string; text: string; commits: number }

const pad = (n: number) => String(n).padStart(2, "0");
const keyOf = (d: Date) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const addDays = (day: string, n: number) => new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86_400_000);
const weekOf = (day: string) => addDays(day, -((new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7));

const WINDOW_DAYS = 30, RECORDED_DAYS = 44, CARD_AGO = 12, BEFORE_DAYS = 30, ROLLING_DAYS = 7, RECENT_DAYS = 14, NOW_DAYS = 7, NOW_READ_DAYS = 28, THIN_BELOW_DAY = 25;
const CARD_BEFORE = "3c9e7a21", CARD_AFTER = "8b04d5f6";

const CARD_TEXT_BEFORE = [
  "## Routing",
  "- Default to the main model for every turn.",
  "- Hand research to a second lab when the question spans sources.",
  "- Ask a second lab to review any plan longer than a page.",
  "- Keep a second opinion out of quick edits.",
].join("\n");
const CARD_TEXT_AFTER = [
  "## Routing",
  "- Default to the main model for every turn.",
  "- Hand research and long reads to a second lab when the question spans sources.",
  "- Ask a second lab to review any plan longer than a page.",
  "- Send hard reasoning turns to the reasoning lane first.",
  "- Keep a second opinion out of quick edits.",
].join("\n");

/** The raw record behind the sample: what the ledger, git and Errata would hand the module. */
export function inputs(now: Date) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const today = keyOf(midnight);
  const generatedAt = new Date(midnight.getTime() - 17 * 60_000).toISOString();
  const cardDay = addDays(today, -CARD_AGO);
  // The nightly roll has written every day up to yesterday; today is not in the record yet.
  const days: RouteDay[] = Array.from({ length: RECORDED_DAYS }, (_, k) => {
    const ago = RECORDED_DAYS - k, i = k;
    const day = addDays(today, -ago);
    const dow = new Date(day + "T00:00:00Z").getUTCDay();
    const after = day > cardDay;
    // a quiet weekend still clears the 25-turn line, so the share chart never draws a blank day in the sample
    const turns = dow === 0 || dow === 6 ? 28 + (i % 5) * 3 : 46 + ((i * 7) % 29);
    const substantive = Math.round(turns * 0.55);
    const chosenSecondLab = Math.round(substantive * (after ? 0.27 : 0.16) + (i % 3));
    const forcedSecondLab = Math.round(substantive * 0.07);
    const soloSubstantive = Math.max(0, substantive - chosenSecondLab - forcedSecondLab - (i % 4));
    const judged = Math.round(turns * 0.72), hard = Math.round(judged * 0.13), hardGoogle = Math.round(hard * (after ? 0.7 : 0.4));
    const fable = Math.round(hard * 0.8);
    const labeled = Math.round(turns * 0.8);
    const sol = Math.round(chosenSecondLab * 0.55), neon = chosenSecondLab - sol;
    return {
      day, turns, substantive, soloSubstantive, chosenSecondLab, forcedSecondLab, chosenAny: chosenSecondLab + 2 + (i % 3),
      models: {
        Fable: { chosen: 2 + (i % 3), forced: 0, judge: Math.round(fable * 0.5) },
        Sol: { chosen: sol, forced: Math.round(forcedSecondLab * 0.6), named: i % 4 === 0 ? 1 : 0 },
        Neon: { chosen: neon, forced: forcedSecondLab - Math.round(forcedSecondLab * 0.6), mandated: i % 5 === 0 ? 1 : 0, judge: Math.round(hardGoogle * 0.3) },
      },
      judged, hard, hardGoogle, hardGoogleChosen: Math.round(hardGoogle * 0.6), fable, fableGoogle: Math.round(fable * 0.4),
      labeled, corrected: Math.round(labeled * (after ? 0.025 : 0.04)) + (i % 2), frustrated: (i % 5 === 0 ? 2 : i % 3 === 0 ? 1 : 0), praised: 1 + (i % 4),
      cards: [after ? CARD_AFTER : CARD_BEFORE],
      worked: [
        { model: "Opus", lab: "anthropic", turns: Math.round(turns * 0.86), main: Math.round(turns * 0.82) },
        { model: "Fable", lab: "anthropic", turns: fable + 3, main: Math.round(turns * 0.12) },
        { model: "Sonnet", lab: "anthropic", turns: 2 + (i % 3), main: Math.round(turns * 0.06) },
        { model: "Sol", lab: "openai", turns: sol + Math.round(forcedSecondLab * 0.6) + 2, main: 0 },
        { model: "Neon", lab: "google", turns: neon + forcedSecondLab - Math.round(forcedSecondLab * 0.6) + hardGoogle, main: 0 },
      ],
    };
  });
  const markers: RouteMarker[] = [
    { ts: addDays(today, -33) + "T16:12:00.000Z", day: addDays(today, -33), kind: "judge", label: "Hard-turn judge threshold lowered", commits: 1 },
    { ts: addDays(today, -25) + "T09:40:00.000Z", day: addDays(today, -25), kind: "registry", label: "Reasoning lane moved to Neon", commits: 2 },
    { ts: cardDay + "T10:05:00.000Z", day: cardDay, kind: "card", label: "Routing card: reasoning lane first", commits: 3 },
  ];
  const churn: Record<string, number> = {};
  for (const ago of [2, 5, 6, 9, 14, 17, 20, 23, 27, 29]) churn[addDays(today, -ago)] = 1 + (ago % 3);
  const errata: ErrataDay[] = [3, 6, 8, 11, 13, 16, 19, 22, 24, 28].map((ago, i) => ({ day: addDays(today, -ago), complaint: i % 3 === 0 ? 1 : 0, correction: 1 + (i % 2), bug: i % 4 === 1 ? 1 : 0, praise: i % 3 === 2 ? 1 : 0 }));
  const cards: CardVersion[] = [
    { hash: CARD_BEFORE, hashes: [CARD_BEFORE], ts: addDays(today, -96) + "T11:20:00.000Z", day: addDays(today, -96), label: "Routing card: second lab for research", text: CARD_TEXT_BEFORE, commits: 2 },
    { hash: CARD_AFTER, hashes: [CARD_AFTER], ts: markers[2]!.ts, day: cardDay, label: markers[2]!.label, text: CARD_TEXT_AFTER, commits: 3 },
  ];
  return { today, generatedAt, days, markers, churn, errata, cards };
}

const Z = 1.96;
function wilson(k: number, n: number): Interval | null {
  if (n <= 0) return null;
  const p = k / n, z2 = Z * Z, denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { rate: p * 100, lo: Math.max(0, center - half) * 100, hi: Math.min(1, center + half) * 100 };
}
const SECOND = ["judged", "hard", "hardGoogle", "hardGoogleChosen", "fable", "fableGoogle"] as const;
function side(sorted: RouteDay[], from: string, to: string) {
  const s = { from, to, shortened: false, days: 0, turns: 0, substantive: 0, chosenSecondLab: 0, soloSubstantive: 0, forcedSecondLab: 0, labeled: 0, friction: 0, frictionInterval: null as Interval | null, judged: 0, hard: 0, hardGoogle: 0, hardGoogleChosen: 0, fable: 0, fableGoogle: 0 };
  for (const d of sorted) {
    if (d.day < from || d.day > to) continue;
    s.days++; s.turns += d.turns; s.substantive += d.substantive; s.chosenSecondLab += d.chosenSecondLab; s.soloSubstantive += d.soloSubstantive; s.forcedSecondLab += d.forcedSecondLab;
    s.labeled += d.labeled; s.friction += d.corrected + d.frustrated;
    for (const k of SECOND) s[k] += d[k];
  }
  s.frictionInterval = wilson(s.friction, s.labeled);
  return s;
}
const FAMILY_ORDER = ["Fable", "Opus", "Sonnet", "Haiku", "Sol", "Astra", "Neon", "Carbon", "Argon", "Grok", "Other"];

/** The routing card's two versions as the page lists them: newest first, each with its turns and what it changed. */
function cardViews(cards: CardVersion[], windowDays: RouteDay[]) {
  const count = (hash: string) => {
    const ds = windowDays.filter((d) => d.cards.includes(hash));
    return { turns: ds.reduce((s, d) => s + d.turns, 0), substantive: ds.reduce((s, d) => s + d.substantive, 0), chosenSecondLab: ds.reduce((s, d) => s + d.chosenSecondLab, 0) };
  };
  const [before, after] = cards as [CardVersion, CardVersion];
  return [
    {
      hash: after.hash, ts: after.ts, day: after.day, label: after.label, section: after.text, commits: after.commits, current: true, ...count(after.hash),
      diff: [
        { kind: "fold", lines: 1 },
        { kind: "same", line: "- Default to the main model for every turn." },
        { kind: "edit", words: [{ kind: "same", run: "- Hand research " }, { kind: "add", run: "and long reads " }, { kind: "same", run: "to a second lab when the question spans sources." }] },
        { kind: "same", line: "- Ask a second lab to review any plan longer than a page." },
        { kind: "add", line: "- Send hard reasoning turns to the reasoning lane first." },
        { kind: "same", line: "- Keep a second opinion out of quick edits." },
      ],
    },
    { hash: before.hash, ts: before.ts, day: before.day, label: before.label, section: before.text, commits: before.commits, current: false, ...count(before.hash), diff: null },
  ];
}

function router(now: Date): Record<string, unknown> {
  const x = inputs(now);
  const to = x.today, from = addDays(to, -(WINDOW_DAYS - 1));
  const sorted = [...x.days].sort((a, b) => a.day.localeCompare(b.day));
  const windowDays = sorted.filter((d) => d.day >= from && d.day <= to);
  const recordedFrom = windowDays[0]!.day, recordedTo = windowDays.at(-1)!.day;
  const axis = Array.from({ length: daysBetween(recordedFrom, recordedTo) + 1 }, (_, i) => addDays(recordedFrom, i));
  const onAxis = (d: string) => d >= recordedFrom && d <= recordedTo;
  const base = sorted.filter((d) => d.day > addDays(to, -NOW_READ_DAYS) && d.day <= to);
  const nowSpan = { end: base.at(-1)!.day, days: Math.max(1, Math.min(NOW_DAYS, Math.floor((daysBetween(base[0]!.day, base.at(-1)!.day) + 1) / 2))) };
  const byDay = new Map(sorted.map((d) => [d.day, d]));
  const friction = axis.map((day) => {
    let n = 0, events = 0;
    for (let i = 0; i < ROLLING_DAYS; i++) { const d = byDay.get(addDays(day, -i)); if (d) { n += d.labeled; events += d.corrected + d.frustrated; } }
    const w = wilson(events, n);
    return { day, n, events, rate: w?.rate ?? null, lo: w?.lo ?? null, hi: w?.hi ?? null };
  });
  const markers = x.markers.filter((m) => onAxis(m.day)).sort((a, b) => a.ts.localeCompare(b.ts));
  const churn: Record<string, number> = {};
  for (const [day, n] of Object.entries(x.churn)) if (onAxis(day)) churn[day] = n;
  const card = x.markers.filter((m) => m.kind === "card").sort((a, b) => a.ts.localeCompare(b.ts)).at(-1)!;
  const origins = new Map<string, { model: string; chosen: number; named: number; mandated: number; judge: number; mode: number }>();
  for (const d of windowDays) for (const [model, o] of Object.entries(d.models)) {
    const r = origins.get(model) ?? { model, chosen: 0, named: 0, mandated: 0, judge: 0, mode: 0 };
    r.chosen += o.chosen;
    for (const k of ["named", "mandated", "judge", "mode"] as const) r[k] += o[k] ?? 0;
    origins.set(model, r);
  }
  const rank = (m: string) => { const i = FAMILY_ORDER.indexOf(m); return i < 0 ? FAMILY_ORDER.length : i; };
  // Twelve weeks of Claude-family messages, from the weekly usage store.
  const firstWeek = addDays(weekOf(to), -77);
  const weeks = Array.from({ length: 12 }, (_, i) => {
    const Fable = 140 + i * 22, Opus = 980 - i * 18 + (i % 3) * 40, Sonnet = 210 - i * 9, Haiku = 60 + (i % 4) * 8, Other = 12;
    return { week: addDays(firstWeek, i * 7), messages: Fable + Opus + Sonnet + Haiku + Other, families: { Fable, Opus, Sonnet, Haiku, Other } };
  });
  const weekAxis: string[] = [];
  for (let w = firstWeek; w <= weekOf(to); w = addDays(w, 7)) weekAxis.push(w);
  const reset = (days: number, hour: number) => new Date(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10) + days, hour).getTime();
  return {
    generatedAt: x.generatedAt, state: "ready", setup: null,
    window: { kind: "days", days: WINDOW_DAYS, from, to, recordedFrom, recordedTo }, axis, days: windowDays,
    recent: sorted.filter((d) => d.day > addDays(nowSpan.end, -RECENT_DAYS) && d.day <= nowSpan.end), now: nowSpan,
    pending: x.markers.filter((m) => m.day > recordedTo).sort((a, b) => a.ts.localeCompare(b.ts)), markers, churn,
    errata: x.errata.filter((e) => onAxis(e.day)).sort((a, b) => a.day.localeCompare(b.day)),
    headline: side(windowDays, from, to),
    origins: [...origins.values()].filter((r) => r.chosen + r.named + r.mandated + r.judge + r.mode > 0).sort((a, b) => rank(a.model) - rank(b.model) || a.model.localeCompare(b.model)),
    friction,
    comparison: { marker: card, before: side(sorted, addDays(card.day, -BEFORE_DAYS), addDays(card.day, -1)), after: side(sorted, addDays(card.day, 1), to) },
    context: { routingMarkers: markers.length, otherDoctrineCommits: Object.values(churn).reduce((a, b) => a + b, 0) },
    share: { unit: "day", axis, rows: windowDays.map((d) => ({ slot: d.day, turns: d.turns, worked: d.worked })), markers: x.markers.map((m) => ({ ...m, slot: m.day })).filter((m) => onAxis(m.slot)).sort((a, b) => a.ts.localeCompare(b.ts)), thinBelow: THIN_BELOW_DAY },
    claudeShare: { label: "Claude models only", axis: weekAxis, weeks, markers: x.markers.filter((m) => m.day >= firstWeek && m.day <= to).sort((a, b) => a.ts.localeCompare(b.ts)) },
    card: { versions: cardViews(x.cards, windowDays) },
    mode: null,
    pools: {
      state: "ready",
      groups: [
        { type: "claude", rows: [{ name: "Main plan", access: "Signed in", weeklyLeft: 58, weeklyResetAt: reset(3, 9), shortLeft: 81, shortResetAt: reset(0, 23) }] },
        { type: "chatgpt", rows: [{ name: "Second plan", access: "Signed in", weeklyLeft: 74, weeklyResetAt: reset(5, 14), shortLeft: null, shortResetAt: null }] },
      ],
    },
  };
}

export const routes = {
  "/api/router": router,
};

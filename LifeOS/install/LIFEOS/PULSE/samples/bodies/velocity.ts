/**
 * The velocity source's sample (Pulse ISA F67): whole /api/velocity/meta, /query and /presets answers for an install
 * whose commit collector never ran. Eight invented repos in three categories, two months of commits to main with a
 * model switch, two lane pins, agent dispatches and a few releases. Every repo, model, vendor and label is invented.
 *
 * The commits are generated, then counted the way modules/velocity.ts query() counts them, so the tiles, charts and
 * tables agree with one another. Days are drawn back from the reader's own day (local midnight of `now`), so every poll
 * on one day draws the same rows. A sample answers the default view (30 days by day, grouped by category) whatever
 * the filters ask: it shows the shape of the page, not a query engine.
 */

type FileClass = "code" | "docs" | "data" | "other";
interface Commit { day: string; t: number; hr: number; dow: number; project: string; category: string; ins: number; del: number; files: number; fc: Record<FileClass, [number, number]>; cls: string; model: string; ev: boolean; mv?: string }

const pad = (n: number) => String(n).padStart(2, "0");
const keyOf = (d: Date) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const shift = (day: string, n: number) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const between = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86_400_000);
const mondayOf = (day: string) => shift(day, -((new Date(day + "T12:00:00Z").getUTCDay() + 6) % 7));
/** The local instant of a day and hour, for the model switches and lane pins. */
const at = (day: string, hr: number) => new Date(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), hr).getTime();

const CATEGORIES = ["Products", "Tools", "Writing"] as const;
/** [project, category, commits on a busy day, days since its last commit when it has stalled]. */
const PROJECTS: readonly [string, (typeof CATEGORIES)[number], number, number | null][] = [
  ["seed-ledger", "Products", 5, null], ["quiet-loom", "Products", 3, null], ["lantern-api", "Products", 2, null],
  ["tide-clock", "Tools", 3, null], ["kiln-scripts", "Tools", 1, 41], ["harbor-notes", "Writing", 2, null],
  ["field-guide", "Writing", 1, null], ["orchard-site", "Writing", 1, 23],
];
const CLASSES = ["feature", "fix", "feature", "docs", "test", "feature", "fix", "claim"];
const CARRIER = "Wrenworks", ADVISOR = "Heronfield";
/** Days back from today with no commit at all, so the streaks and gaps read like a real month. */
const QUIET_DAYS = new Set([4, 15, 16, 26, 38, 49]);

/** Sixty days of commits ending today: the range and the window before it. */
function commits(today: string): Commit[] {
  const out: Commit[] = [];
  for (let ago = 59; ago >= 0; ago--) {
    const day = shift(today, -ago);
    const dowSun = new Date(day + "T12:00:00Z").getUTCDay();
    const weekend = dowSun === 0 || dowSun === 6;
    if (QUIET_DAYS.has(ago)) continue;
    PROJECTS.forEach(([project, category, busy, stalled], p) => {
      if (stalled !== null && ago < stalled) return;
      const pulse = (ago * 7 + p * 13) % 9;
      if (pulse >= busy * 1.6 || (weekend && pulse % 2 === 1)) return;
      const n = 1 + ((ago + p) % Math.max(1, busy - (ago < 18 ? 0 : 1)));
      for (let k = 0; k < n; k++) {
        const hr = (ago * 5 + p * 3 + k * 7) % 17 === 0 ? 23 : 9 + ((ago * 5 + p * 3 + k * 7) % 13);
        const ins = 18 + ((ago * 31 + p * 17 + k * 11) % 160), del = 4 + ((ago * 13 + p * 7 + k * 5) % 60);
        const code: [number, number] = [Math.round(ins * 0.7), Math.round(del * 0.7)];
        const docs: [number, number] = [Math.round(ins * 0.2), Math.round(del * 0.2)];
        const data: [number, number] = [ins - code[0] - docs[0], del - code[1] - docs[1]];
        const trailer = (ago + p + k) % 5 === 0;
        out.push({
          day, t: at(day, hr), hr, dow: (dowSun + 6) % 7, project, category, ins, del, files: 1 + ((ago + k) % 6),
          fc: { code, docs, data, other: [0, 0] }, cls: CLASSES[(ago + p * 3 + k) % CLASSES.length]!,
          model: trailer ? "Heron 2.5" : ago < 18 ? "Wren 4" : "Wren 3", ev: trailer, ...(trailer ? { mv: ADVISOR } : {}),
        });
      }
    });
  }
  return out;
}

function agg(rows: Commit[]) {
  const t = { commits: rows.length, ins: 0, del: 0, files: 0, code: [0, 0] as [number, number], docs: [0, 0] as [number, number], data: [0, 0] as [number, number], other: [0, 0] as [number, number], activeDays: 0 };
  const days = new Set<string>();
  for (const r of rows) {
    t.ins += r.ins; t.del += r.del; t.files += r.files; days.add(r.day);
    for (const k of ["code", "docs", "data", "other"] as FileClass[]) { t[k][0] += r.fc[k][0]; t[k][1] += r.fc[k][1]; }
  }
  t.activeDays = days.size;
  return t;
}

/** Everything the three routes share: the day, the commits, the switches and pins, the tags and dispatches. */
function world(now: Date) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const today = keyOf(midnight);
  const generated = new Date(midnight.getTime() - 17 * 60_000).toISOString();
  const rows = commits(today);
  const switches = [
    { at: at(shift(today, -140), 10), raw: "wren-3-0", label: "Wren 3" },
    { at: at(shift(today, -17), 9), raw: "wren-4-0", label: "Wren 4" },
  ];
  const lanes = [
    { lane: "carrier", vendor: CARRIER, at: switches[0]!.at, raw: "wren-3-0", label: "Wren 3" },
    { lane: "carrier", vendor: CARRIER, at: switches[1]!.at, raw: "wren-4-0", label: "Wren 4" },
    { lane: "advisor", vendor: ADVISOR, at: at(shift(today, -52), 11), raw: "heron-2-5", label: "Heron 2.5" },
  ];
  const tags = [
    { project: "seed-ledger", tag: "v2.0", day: shift(today, -9), kind: "major" },
    { project: "quiet-loom", tag: "v1.4", day: shift(today, -15), kind: "feature" },
    { project: "tide-clock", tag: "v0.9", day: shift(today, -24), kind: "feature" },
    { project: "seed-ledger", tag: "v1.9.2", day: shift(today, -27), kind: "patch" },
  ];
  const custom = [{ date: shift(today, -12), label: "Opened the public beta" }];
  /** [days ago, agent, model, vendor, dispatches]: helpers handed work, one row per agent per day. */
  const dispatches = Array.from({ length: 30 }, (_, i) => shift(today, -i)).flatMap((day, i) => [
    { day, agent: "researcher", model: i < 17 ? "Wren 4" : "Wren 3", vendor: CARRIER, n: 3 + (i % 4), secs: 900 + (i % 5) * 120 },
    { day, agent: "reviewer", model: "Heron 2.5", vendor: ADVISOR, n: 1 + (i % 3), secs: 420 + (i % 4) * 60 },
    ...(i % 3 === 0 ? [{ day, agent: "builder", model: i < 17 ? "Wren 4" : "Wren 3", vendor: CARRIER, n: 2, secs: 1800 }] : []),
  ]);
  return { today, generated, rows, switches, lanes, tags, custom, dispatches };
}

function meta(now: Date): Record<string, unknown> {
  const w = world(now);
  const repos = PROJECTS.map(([name, category], i) => {
    const mine = w.rows.filter((r) => r.project === name);
    return { id: "sample-" + (i + 1), name, category, commits: mine.length + 40 + i * 9, lastDay: mine.at(-1)?.day ?? null };
  });
  return {
    available: true, refreshing: false, error: null, generated: w.generated, age_ms: 17 * 60_000,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", since: shift(w.today, -400),
    authorsLabel: "you", authors: ["you"], models: ["Wren 4", "Wren 3", "Heron 2.5"], categories: [...CATEGORIES], repos,
    modelTimeline: w.switches, lanes: w.lanes, rows: repos.reduce((s, r) => s + r.commits, 0), collect: { repos: repos.length, ms: 4180 },
  };
}

function query(now: Date): Record<string, unknown> {
  const w = world(now);
  const to = w.today, from = shift(to, -29);
  const prev = { from: shift(from, -30), to: shift(from, -1) };
  const days = 30;
  const inRange = w.rows.filter((r) => r.day >= from && r.day <= to);
  const inPrev = w.rows.filter((r) => r.day >= prev.from && r.day <= prev.to);

  const byCat = new Map<string, number>();
  for (const r of inRange) byCat.set(r.category, (byCat.get(r.category) ?? 0) + 1);
  const groups = [...byCat.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const series = Array.from({ length: days }, (_, i) => {
    const key = shift(from, i);
    const rs = inRange.filter((r) => r.day === key);
    return { key, total: rs.length, ins: rs.reduce((s, r) => s + r.ins, 0), del: rs.reduce((s, r) => s + r.del, 0), parts: Object.fromEntries(groups.map((g) => [g, rs.filter((r) => r.category === g).length])), partial: key === to };
  });
  const total = inRange.length;
  const table = groups.map((g) => {
    const rs = inRange.filter((r) => r.category === g), a = agg(rs), pc = inPrev.filter((r) => r.category === g).length;
    return { group: g, ...a, share: total ? a.commits / total : 0, prevCommits: pc, delta: a.commits - pc, lastDay: rs.at(-1)?.day ?? null };
  });

  const matrix = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
  const hours = Array(24).fill(0) as number[], dows = Array(7).fill(0) as number[];
  for (const r of inRange) { matrix[r.dow]![r.hr]!++; hours[r.hr]!++; dows[r.dow]!++; }

  const perDay = new Map<string, number>();
  for (const r of inRange) perDay.set(r.day, (perDay.get(r.day) ?? 0) + 1);
  let bestDay = { day: "", commits: 0 };
  for (const [d, n] of perDay) if (n > bestDay.commits) bestDay = { day: d, commits: n };
  const perWeek = new Map<string, number>();
  for (const [d, n] of perDay) perWeek.set(mondayOf(d), (perWeek.get(mondayOf(d)) ?? 0) + n);
  let bestWeek = { week: "", commits: 0 };
  for (const [wk, n] of perWeek) if (n > bestWeek.commits) bestWeek = { week: wk, commits: n };
  let longest = 0, run = 0, cur = 0, lFrom = "", lTo = "", rFrom = "";
  for (let d = from; d <= to; d = shift(d, 1)) {
    if ((perDay.get(d) ?? 0) > 0) { if (run === 0) rFrom = d; run++; if (run > longest) { longest = run; lFrom = rFrom; lTo = d; } } else run = 0;
  }
  for (let d = to; d >= from; d = shift(d, -1)) { if ((perDay.get(d) ?? 0) > 0) cur++; else if (d !== to) break; }

  const count = (rs: Commit[]) => { const m = new Map<string, number>(); for (const r of rs) m.set(r.project, (m.get(r.project) ?? 0) + 1); return m; };
  const nowP = count(inRange), prevP = count(inPrev);
  const movers = [...new Set([...nowP.keys(), ...prevP.keys()])]
    .map((p) => ({ project: p, now: nowP.get(p) ?? 0, prev: prevP.get(p) ?? 0 }))
    .filter((m) => Math.max(m.now, m.prev) >= 5)
    .map((m) => ({ ...m, delta: m.now - m.prev, ratio: m.prev ? m.now / m.prev : null }))
    .sort((a, b) => b.delta - a.delta);
  const stalls = PROJECTS.filter(([, , , stalled]) => stalled !== null).map(([project, category]) => {
    const lastDay = w.rows.filter((r) => r.project === project).at(-1)?.day ?? null;
    return { project, category, lastDay, daysSince: lastDay ? between(lastDay, to) : null };
  }).sort((a, b) => (b.daysSince ?? 0) - (a.daysSince ?? 0));

  const fromMs = at(from, 0), toMs = at(shift(to, 1), 0);
  const windows = w.switches.map((s, i) => ({ label: s.label, from: Math.max(s.at, fromMs), to: Math.min(i + 1 < w.switches.length ? w.switches[i + 1]!.at : toMs, toMs) })).filter((x) => x.to > x.from);
  const modelDays = new Map<string, number>(windows.map((x) => [x.label, (x.to - x.from) / 86_400_000]));
  modelDays.set("Heron 2.5", 0);
  const models = [...modelDays.entries()].map(([label, d]) => {
    const a = agg(inRange.filter((r) => r.model === label));
    return { label, days: Math.round(d * 10) / 10, commits: a.commits, perDay: d ? a.commits / d : 0, ins: a.ins, del: a.del, linesPerDay: d ? (a.ins + a.del) / d : 0, codeLinesPerDay: d ? (a.code[0] + a.code[1]) / d : 0, windows: windows.filter((x) => x.label === label).map((x) => ({ from: new Date(x.from).toISOString(), to: new Date(x.to).toISOString() })) };
  }).sort((a, b) => b.commits - a.commits);

  const laneIds = [...new Set(w.lanes.map((l) => l.lane))];
  const lanes = laneIds.map((lane) => {
    const pins = w.lanes.filter((l) => l.lane === lane);
    const wins = pins.map((p, i) => ({ p, a: Math.max(p.at, fromMs), b: Math.min(i + 1 < pins.length ? pins[i + 1]!.at : toMs, toMs) })).filter((x) => x.b > x.a)
      .map(({ p, a, b }) => ({ label: p.label, vendor: p.vendor, from: new Date(a).toISOString(), to: new Date(b).toISOString(), days: Math.round(((b - a) / 86_400_000) * 10) / 10 }));
    const last = pins.at(-1)!;
    return { lane, vendor: last.vendor, now: last.label, since: keyOf(new Date(last.at)), windows: wins };
  });

  const disp = w.dispatches.filter((d) => d.day >= from && d.day <= to);
  const vendorNames = [...new Set(disp.map((d) => d.vendor))];
  const dispatchTotal = disp.reduce((s, d) => s + d.n, 0);
  const vendors = vendorNames.map((vendor) => {
    const rs = disp.filter((d) => d.vendor === vendor);
    const byAgent = new Map<string, { agent: string; model: string; n: number; secs: number; lastDay: string }>();
    for (const d of rs) { const k = d.agent + "|" + d.model; const a = byAgent.get(k) ?? { agent: d.agent, model: d.model, n: 0, secs: 0, lastDay: d.day }; a.n += d.n; a.secs += d.secs; if (d.day > a.lastDay) a.lastDay = d.day; byAgent.set(k, a); }
    const n = rs.reduce((s, d) => s + d.n, 0);
    return { vendor, dispatches: n, share: dispatchTotal ? n / dispatchTotal : 0, secs: rs.reduce((s, d) => s + d.secs, 0), lastDay: rs.map((d) => d.day).sort().pop() ?? null, agents: [...byAgent.values()].sort((a, b) => b.n - a.n) };
  }).sort((a, b) => b.dispatches - a.dispatches);
  const dispatchSeries = series.map((s) => {
    const rs = disp.filter((d) => d.day === s.key);
    return { key: s.key, total: rs.reduce((t, d) => t + d.n, 0), parts: Object.fromEntries(vendorNames.map((v) => [v, rs.filter((d) => d.vendor === v).reduce((t, d) => t + d.n, 0)])), partial: s.partial };
  });

  const events = [
    ...w.tags.filter((t) => t.day >= from && t.day <= to && t.kind !== "patch").map((t) => ({ type: "tag" as const, day: t.day, label: t.tag, project: t.project, kind: t.kind })),
    ...w.switches.filter((s) => s.at >= fromMs && s.at < toMs).map((s) => ({ type: "model" as const, day: keyOf(new Date(s.at)), label: s.label, project: null, kind: "model" })),
    ...w.custom.filter((e) => e.date >= from && e.date <= to).map((e) => ({ type: "custom" as const, day: e.date, label: e.label, project: null, kind: "custom" })),
  ].sort((a, b) => a.day.localeCompare(b.day));
  const evidence = inRange.filter((r) => r.ev).length;

  return {
    generated: w.generated, today: to, range: { from, to, days }, prev, bucket: "day", group: "category", filters: { project: null, category: null, author: null, model: null, cls: null },
    groups, seriesGroups: groups, series, table, totals: { ...agg(inRange), perDay: total / days, days }, prevTotals: { ...agg(inPrev), perDay: inPrev.length / days },
    rhythm: { matrix, hours, dows }, records: { bestDay, bestWeek, streak: { current: cur, longest, from: lFrom, to: lTo } },
    movers: { up: movers.filter((m) => m.delta > 0).slice(0, 6), down: movers.filter((m) => m.delta < 0).slice(-6).reverse() },
    stalls, models, lanes, vendors, dispatchSeries, dispatchSince: shift(to, -29),
    attribution: { evidence, inferred: inRange.length - evidence, vendors: evidence ? [{ vendor: ADVISOR, commits: evidence }] : [] },
    events, releases: w.tags.filter((t) => t.day >= from && t.day <= to).length,
  };
}

function presets(now: Date): Record<string, unknown> {
  const w = world(now);
  const sw = keyOf(new Date(w.switches[1]!.at));
  const len = Math.max(7, Math.min(28, between(sw, w.today) + 1));
  const out = [{ id: "model-1", label: "Wren 3 → Wren 4 (" + sw + ")", a: { from: shift(sw, -len), to: shift(sw, -1) }, b: { from: sw, to: shift(sw, len - 1) < w.today ? shift(sw, len - 1) : w.today } }];
  for (const t of w.tags.filter((x) => x.kind === "feature" || x.kind === "major").sort((a, b) => a.day.localeCompare(b.day))) {
    out.push({ id: "tag-" + t.project + "-" + t.tag, label: t.project + " " + t.tag + " (" + t.day + ")", a: { from: shift(t.day, -14), to: shift(t.day, -1) }, b: { from: t.day, to: shift(t.day, 13) < w.today ? shift(t.day, 13) : w.today } });
  }
  return { presets: out };
}

export const routes = {
  "/api/velocity/meta": meta,
  "/api/velocity/query": query,
  "/api/velocity/presets": presets,
};

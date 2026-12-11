/**
 * The velocity-deeds source's sample (Pulse ISA F67): whole /api/velocity/deeds and /api/velocity/prs answers for an
 * install whose deeds counter never ran. Eight invented repos, a month of caps, fixes and tends, and the pull requests
 * merged over the same weeks. Every repo, capability and hash is invented and belongs to no one.
 *
 * Days are drawn back from the reader's own day (local midnight of `now`), never from the clock at call time, so every
 * poll on one day draws the same rows. The shapes are modules/velocity.ts deedsView and prsView over the default 30 days.
 */

const pad = (n: number) => String(n).padStart(2, "0");
const keyOf = (d: Date) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
/** A day key moved by whole calendar days, as the module moves them. */
const shift = (day: string, n: number) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (day: string) => shift(day, -((new Date(day + "T12:00:00Z").getUTCDay() + 6) % 7));
/** The sample's today and the instant its numbers were "collected": local midnight of the reader's day, less 17 minutes. */
function anchor(now: Date): { today: string; generated: string } {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { today: keyOf(midnight), generated: new Date(midnight.getTime() - 17 * 60_000).toISOString() };
}
/** The default range: the 30 days ending today, and every Monday inside it, as the module counts weeks. */
function range(today: string) {
  const from = shift(today, -29);
  const weeks: string[] = [];
  for (let w = mondayOf(from) < from ? shift(mondayOf(from), 7) : from; w <= today; w = shift(w, 7)) weeks.push(w);
  return { from, to: today, days: 30, weeks };
}

/** [repo, fixes per week, tends per week]: each week varies around these by a fixed pattern. */
const REPOS: readonly [string, number, number][] = [
  ["seed-ledger", 5, 7], ["quiet-loom", 3, 5], ["harbor-notes", 2, 4], ["tide-clock", 3, 3],
  ["lantern-api", 2, 3], ["field-guide", 1, 3], ["kiln-scripts", 1, 2], ["orchard-site", 0, 2],
];

/** [capability, repo index, change, days before today]. A healthy month: every cap is new or deepened. */
const CAPS: readonly [string, number, "new" | "deepened" | "regressed" | "removed", number][] = [
  ["Search across every notebook", 0, "new", 1], ["Weekly digest email", 1, "new", 2], ["Offline mode for field notes", 2, "deepened", 2],
  ["Export a reading list as Markdown", 0, "new", 4], ["Keyboard shortcuts for the board", 1, "deepened", 5], ["Recurring tasks", 3, "new", 6],
  ["Shareable read-only links", 4, "new", 8], ["Tag suggestions while typing", 0, "deepened", 9], ["Calendar view of due dates", 3, "new", 11],
  ["Retry failed uploads", 4, "deepened", 12], ["Two-step sign-in", 4, "new", 13], ["Undo for bulk edits", 1, "new", 15],
  ["Inline image previews", 2, "new", 16], ["Sharing dialog with link expiry", 1, "deepened", 16], ["Command palette", 0, "new", 18],
  ["CSV import for budgets", 5, "new", 19], ["Pin notes to the top", 2, "deepened", 20], ["Faster cold start", 0, "deepened", 21],
  ["Daily backup to local disk", 6, "new", 22], ["Print-friendly invoice", 5, "deepened", 23],
];

const capValue = (change: string) => (change === "regressed" || change === "removed" ? -1 : 1);

function deeds(now: Date): Record<string, unknown> {
  const { today, generated } = anchor(now);
  const r = range(today);
  const inWeeks = new Set(r.weeks);
  const caps = CAPS
    .map(([name, repo, change, ago], i) => ({ name, change, repo: REPOS[repo]![0], date: shift(today, -ago), sha: (0x5a3f1e0 + i * 0x1f3).toString(16) }))
    .filter((c) => inWeeks.has(mondayOf(c.date)));
  const repos = REPOS.map(([repo, fix, tend], ri) => {
    const row = { repo, cap: 0, fix: 0, tend: 0 };
    r.weeks.forEach((_, wi) => { row.fix += Math.max(0, fix + ((ri + wi) % 3) - 1); row.tend += tend + ((ri * 2 + wi) % 4); });
    for (const c of caps) if (c.repo === repo) row.cap += capValue(c.change);
    return row;
  });
  const weeks = r.weeks.map((week, wi) => {
    const w = { week, cap: 0, fix: 0, tend: 0 };
    REPOS.forEach(([, fix, tend], ri) => { w.fix += Math.max(0, fix + ((ri + wi) % 3) - 1); w.tend += tend + ((ri * 2 + wi) % 4); });
    for (const c of caps) if (mondayOf(c.date) === week) w.cap += capValue(c.change);
    return w;
  });
  const totals = { cap: 0, fix: 0, tend: 0 };
  for (const w of weeks) { totals.cap += w.cap; totals.fix += w.fix; totals.tend += w.tend; }
  repos.sort((a, b) => b.cap - a.cap || a.repo.localeCompare(b.repo));
  caps.sort((a, b) => b.date.localeCompare(a.date) || a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name));
  return {
    available: true, generated, range: { from: r.from, to: r.to, days: r.days }, totals,
    coverage: { repos: REPOS.length, commits: 346, judged: 329, notJudged: 17, cached: 301 },
    weeks, repos, caps,
  };
}

/** Merged pull requests per repo per week: two repos land straight on main and merge none. */
const MERGED: readonly number[] = [2, 2, 1, 1, 1, 1, 0, 0];
/** How busy each week of the range was against an ordinary one. */
const WEEK_PACE: readonly number[] = [0.6, 1.4, 1, 1.7, 0.8];

function prs(now: Date): Record<string, unknown> {
  const { today, generated } = anchor(now);
  const r = range(today);
  const perWeek = (ri: number, wi: number) => (MERGED[ri]! === 0 ? 0 : Math.round(MERGED[ri]! * WEEK_PACE[wi % WEEK_PACE.length]!) + ((ri + wi) % 2));
  const weeks = r.weeks.map((week, wi) => ({ week, merged: REPOS.reduce((s, _, ri) => s + perWeek(ri, wi), 0) }));
  const repos = REPOS.map(([repo], ri) => ({ repo, merged: r.weeks.reduce((s, _, wi) => s + perWeek(ri, wi), 0) }))
    .sort((a, b) => b.merged - a.merged || a.repo.localeCompare(b.repo));
  return { available: true, generated, range: { from: r.from, to: r.to, days: r.days }, total: weeks.reduce((s, w) => s + w.merged, 0), weeks, repos };
}

export const routes = {
  "/api/velocity/deeds": deeds,
  "/api/velocity/prs": prs,
};

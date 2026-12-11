/**
 * The vigil source's sample (Pulse ISA F67): a whole /api/vigil v2 answer for an install where Vigil has never ticked.
 * A day of invented events from the adapters that ship with Vigil and two example watches, each at its own cadence. It
 * reads as a healthy Vigil (Pulse ISA F67: sample data never wears alarm styling): every emitter live or watching, every
 * read clean, nothing above medium, one usage note that texted as asked, two held for the evening digest, and a
 * twelve-tick ping history. Every figure (counts, the timeline, the matrix, the
 * kinds table, the minute strip, the store) is computed from that one event list, as the module computes it, so the
 * bands agree with each other.
 *
 * Every title is invented and names no person, place, host or account. Drawn against a fixed anchor, the last five-minute
 * tick boundary at or before the time passed in, with a seeded generator, so the same anchor always gives the same day.
 */

type Severity = "info" | "low" | "medium" | "high" | "critical";
type Decision = "sent" | "held" | "failed";
interface Event { id: string; ts: string; source: string; severity: Severity; kind: string; title: string; summary: string; ref: null }

/**
 * [source, cadence minutes, every N minutes it posts, minutes since its last post, kind, titles, read failed]. Every last
 * post sits at least six minutes inside its cadence, so even with the anchor up to five minutes past it no emitter reads
 * past its own limit (Pulse ISA ISC-1340: a healthy example never shows "23m / ≤15m").
 */
type Spec = [string, number, number, number, string, readonly string[], string | null];

const SPECS: readonly Spec[] = [
  ["pulse", 15, 15, 3, "system", ["Pulse answered every page within a second", "Pulse restarted its module cache"], null],
  ["workflows", 15, 20, 6, "workflow", ["The morning digest workflow finished", "A weekly report workflow is waiting on you", "The backup check workflow passed"], null],
  ["status pages", 15, 25, 9, "infra", ["All followed status pages are green", "A cloud provider finished planned maintenance"], null],
  ["running", 10, 30, 2, "work", ["Three long jobs running, none stuck", "A build has run for 40 minutes"], null],
  ["work", 30, 45, 14, "work", ["A card moved to In Review", "Two cards are blocked on a reply", "A card was closed"], null],
  ["glance", 15, 60, 8, "glance", ["The morning glance refreshed", "The glance found two new items worth a look"], null],
  ["achilles", 60, 70, 33, "security", ["The daily secret scan came back clean", "A finding was closed: a debug flag removed", "A new medium finding was filed"], null],
  ["workers", 60, 60, 41, "infra", ["All six cloud workers answered", "One worker answered slowly, then recovered"], null],
  ["overage", 60, 120, 44, "usage", ["Usage is at 62% of the monthly plan", "Usage is on pace for the month"], null],
  ["releases", 60, 180, 47, "news", ["A tool you follow shipped a new release", "A library you use published a small update"], null],
  ["errata", 60, 240, 52, "feedback", ["A complaint was filed about a slow page", "A fix closed two complaints"], null],
  ["jobs", 30, 60, 18, "jobs", ["Every scheduled job ran on time", "A job retried once and then passed"], null],
  ["readers", 60, 60, 38, "reading", ["Four new articles were saved for later", "The reading queue was trimmed"], null],
  ["estate", 360, 480, 230, "risk", ["A standing risk review is due in three days"], null],
  ["people", 720, 720, 300, "people", ["A birthday is coming up this week"], null],
  // Services posts only on a change, about twice a day, so its cadence is half a day: it reads live with its day's count.
  ["services", 720, 600, 380, "infra", ["A local service restarted cleanly", "A service finished its nightly update"], null],
  ["socrates", 1440, 720, 520, "question", ["A standing question changed its answer"], null],
  ["telos", 1440, 1440, 610, "telos", ["Two TELOS sections are past their refresh date"], null],
  ["interview", 1440, 1440, 905, "telos", ["An interview check-in is due"], null],
  ["watcher", 10, 30, 4, "system", ["Every watched process is up", "A watched process restarted on its own"], null],
];

/** The day's notable events, by source and how many minutes before the anchor they landed: nothing above medium. */
const ALERTS: Array<[string, number, Severity, string, Decision | null]> = [
  ["overage", 480, "medium", "Usage passed 60% of the monthly plan, as you asked to hear", "sent"],
  ["status pages", 140, "medium", "A cloud provider scheduled maintenance for the weekend", "held"],
  ["achilles", 95, "medium", "A medium finding was filed: a build tool is two versions behind", "held"],
  ["work", 1210, "medium", "A card has waited a day for review", null],
  ["workflows", 260, "medium", "A weekly report is ready for your review", null],
  ["jobs", 335, "medium", "A scheduled job took twice its usual time and finished", null],
  ["glance", 705, "medium", "The glance flagged a story worth a closer read", null],
  ["readers", 940, "medium", "Twelve saved articles are waiting to be read", null],
  ["people", 1090, "medium", "A friend's birthday is on Friday", null],
  ["telos", 1320, "low", "A goal's progress note was updated", null],
  ["jobs", 160, "low", "A job retried once and then passed", null],
  ["glance", 420, "low", "The glance added three items to your reading list", null],
  ["services", 380, "low", "A local service restarted cleanly after an update", null],
  ["workers", 610, "low", "One cloud worker answered slowly, then recovered", null],
  ["errata", 820, "low", "A complaint was closed by a fix", null],
  ["running", 47, "low", "A build has run for 40 minutes", null],
];

/** The example watches; every other emitter is one of the adapters that ship with Vigil. */
const WATCHES = new Set(["status pages", "releases"]);

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const SEVERITIES: Severity[] = ["info", "low", "medium", "high", "critical"];
const ADAPTERS = SPECS.map((s) => s[0]).filter((s) => !WATCHES.has(s));

/** A small seeded generator, so the same anchor draws the same day. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function day(anchorMs: number): { events: Event[]; notes: Array<{ ev: Event; decision: Decision; subject: Event }> } {
  const rand = seeded(20310314);
  const events: Event[] = [];
  let n = 0;
  const add = (source: string, ms: number, severity: Severity, kind: string, title: string): Event => {
    // A routine event's title says it all, so its summary is empty rather than the title again (F67 wave 7).
    const ev: Event = { id: "sample-" + source.replace(/ /g, "-") + "-" + String(++n).padStart(4, "0"), ts: new Date(ms).toISOString(), source, severity, kind, title, summary: severity === "info" || severity === "low" ? "" : "Filed by the " + source + " emitter for the evening digest.", ref: null };
    events.push(ev);
    return ev;
  };
  for (const [source, , every, lastAgo, kind, titles] of SPECS) {
    for (let t = anchorMs - lastAgo * MIN, i = 0; t > anchorMs - DAY - 6 * HOUR; t -= every * MIN, i++) {
      const jitter = Math.round((rand() - 0.5) * Math.min(every, 20)) * MIN;
      add(source, i === 0 ? t : t + jitter, rand() < 0.12 ? "low" : "info", kind, titles[i % titles.length]!);
    }
  }
  const notes: Array<{ ev: Event; decision: Decision; subject: Event }> = [];
  for (const [source, ago, severity, title, decision] of ALERTS) {
    const kind = SPECS.find((s) => s[0] === source)![4];
    const subject = add(source, anchorMs - ago * MIN, severity, kind, title);
    if (decision) notes.push({ ev: add("vigil", anchorMs - ago * MIN + 4 * MIN, "info", "notification", "Vigil notification " + decision), decision, subject });
  }
  for (let k = 0; k < 24; k++) add("vigil", anchorMs - k * 5 * MIN, "info", "heartbeat", "Vigil tick");
  events.sort((a, b) => b.ts.localeCompare(a.ts));
  return { events, notes };
}

function vigil(now: Date): Record<string, unknown> {
  const anchorMs = Math.floor(now.getTime() / (5 * MIN)) * 5 * MIN;
  const nowMs = Math.max(now.getTime(), anchorMs);
  const { events, notes } = day(anchorMs);
  const ms = (e: Event) => Date.parse(e.ts);
  const real = events.filter((e) => e.source !== "vigil");
  const real24 = real.filter((e) => ms(e) >= nowMs - DAY && ms(e) <= nowMs);
  const real1h = real24.filter((e) => ms(e) >= nowMs - HOUR);
  const tally = (rows: Event[], key: (e: Event) => string) => rows.reduce<Record<string, number>>((m, e) => ((m[key(e)] = (m[key(e)] ?? 0) + 1), m), {});

  const currentHour = Math.floor(nowMs / HOUR) * HOUR, firstHour = currentHour - 23 * HOUR;
  const timeline = Array.from({ length: 24 }, (_, i) => {
    const start = firstHour + i * HOUR;
    const inHour = real.filter((e) => ms(e) >= start && ms(e) < start + HOUR && ms(e) <= nowMs);
    return { hour_start: new Date(start).toISOString(), ...Object.fromEntries(SEVERITIES.map((s) => [s, inHour.filter((e) => e.severity === s).length])) };
  });

  const emitters = SPECS.map(([source, cadence, , lastAgo, , , readError]) => {
    const own = real.filter((e) => e.source === source);
    const tempo = Array.from({ length: 24 }, (_, i) => own.filter((e) => ms(e) >= firstHour + i * HOUR && ms(e) < firstHour + (i + 1) * HOUR).length);
    const lastAge = Math.round((nowMs - ms(own[0]!)) / MIN);
    const changeOnly = source === "services" || source === "socrates";
    const state = readError ? "error" : lastAge > 2 * cadence ? (changeOnly ? "watching" : "quiet") : "live";
    const count_1h = own.filter((e) => ms(e) >= nowMs - HOUR).length, count_24h = own.filter((e) => ms(e) >= nowMs - DAY).length;
    return {
      source, state, count_1h, count_24h, per_hour: count_1h, tempo_24h: tempo, last_age_minutes: lastAge, expected_cadence_minutes: cadence,
      last_read: readError
        ? { ok: false, ts: new Date(anchorMs - 2 * MIN).toISOString(), error: readError }
        : { ok: true, ts: new Date(anchorMs - (lastAgo % 5) * MIN).toISOString(), error: null },
    };
  });
  const selfRow = { source: "vigil", state: "live", count_1h: 12, count_24h: 288, per_hour: 12, tempo_24h: Array.from({ length: 24 }, () => 12), last_age_minutes: Math.round((nowMs - anchorMs) / MIN), expected_cadence_minutes: 5, last_read: { ok: true, ts: new Date(anchorMs).toISOString(), error: null } };

  const windowEnd = Math.floor(nowMs / MIN) * MIN, windowStart = windowEnd - 60 * MIN;
  const perMinute = Array.from({ length: 60 }, () => 0);
  for (const e of real) if (ms(e) >= windowStart && ms(e) < windowEnd) perMinute[Math.floor((ms(e) - windowStart) / MIN)]!++;
  const count1h = perMinute.reduce((a, b) => a + b, 0);
  const bySource = tally(real24, (e) => e.source);
  const busiest = Object.entries(bySource).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]!;
  const newest = real[0]!;
  const stats = {
    window: { start: new Date(windowStart).toISOString(), end: new Date(windowEnd).toISOString(), minutes: 60 },
    per_minute_60: perMinute, peak_per_minute: Math.max(...perMinute), count_1h: count1h, per_hour: count1h, events_per_minute: count1h / 60,
    count_24h: real24.length, events_per_minute_24h: real24.length / 1440, events_per_hour_24h: real24.length / 24,
    emitters: { reading_cleanly: emitters.filter((r) => ADAPTERS.includes(r.source) && r.state !== "error").length, registered: ADAPTERS.length },
    busiest_24h: { source: busiest[0], count: busiest[1], share: busiest[1] / real24.length },
    last_event: { ts: newest.ts, source: newest.source, age_minutes: Math.floor((nowMs - ms(newest)) / MIN) },
  };

  const kinds = [...new Set(real24.map((e) => e.kind))].sort();
  const kindRows = kinds.map((kind) => {
    const rows = real24.filter((e) => e.kind === kind);
    return { kind, count_1h: rows.filter((e) => ms(e) >= nowMs - HOUR).length, count_24h: rows.length, by_severity_24h: tally(rows, (e) => e.severity), last_ts: rows[0]?.ts ?? null };
  }).sort((a, b) => b.count_1h - a.count_1h || b.count_24h - a.count_24h || a.kind.localeCompare(b.kind));
  const noteCount = (d: Decision, since: number) => notes.filter((x) => x.decision === d && ms(x.ev) >= since).length;
  const notifications = Object.fromEntries((["sent", "held", "failed"] as Decision[]).map((d) => [d, { count_1h: noteCount(d, nowMs - HOUR), count_24h: noteCount(d, nowMs - DAY) }]));

  const subjectOf = new Map(notes.map((x) => [x.ev.id, x]));
  const feed = events.filter((e) => e.kind !== "heartbeat").slice(0, 100).map((e) => {
    const note = subjectOf.get(e.id);
    return {
      id: e.id, ts: e.ts, type: note ? "notification" : "event", source: e.source, kind: e.kind, severity: note ? note.subject.severity : e.severity,
      title: e.title, summary: e.summary, decision: note?.decision ?? null,
      reason: note ? (note.decision === "sent" ? "you asked to be texted when usage passes 60%" : "held for the evening digest") : null,
      subject: note ? { id: note.subject.id, source: note.subject.source, severity: note.subject.severity, kind: note.subject.kind, title: note.subject.title } : null,
    };
  });
  const ledger = notes.map((x) => ({
    ts: x.ev.ts, decision: x.decision,
    reason: x.decision === "sent" ? "you asked to be texted when usage passes 60%" : "held for the evening digest",
    event: { id: x.subject.id, source: x.subject.source, severity: x.subject.severity, title: x.subject.title }, state_inputs: null,
  })).sort((a, b) => b.ts.localeCompare(a.ts));

  const ticks = Array.from({ length: 12 }, (_, k) => {
    const ts = anchorMs - k * 5 * MIN;
    const pings = SPECS.filter((s) => !WATCHES.has(s[0])).map(([name, , , , , , readError], i) => ({
      name, ok: !readError, ...(readError ? { error: readError } : {}),
      events: real.filter((e) => e.source === name && ms(e) > ts - 5 * MIN && ms(e) <= ts).length, ms: 18 + ((i * 37 + k * 11) % 160) + (readError ? 10_000 : 0),
    }));
    const collected = pings.reduce((a, p) => a + p.events, 0);
    return { ts: new Date(ts).toISOString(), duration_ms: 640 + ((k * 53) % 300), collected, routed: collected, baseline: false, dry_run: false, error: null, pings };
  });

  const outboxRows = 48_213;
  const store = {
    configured: true, reachable: true, rows: outboxRows + 1_207, checked_at: new Date(anchorMs + MIN).toISOString(), latency_ms: 84, query_ms: 6,
    rows_1h: real1h.length + 12, rows_24h: real24.length + 288, oldest_ts: new Date(anchorMs - 96 * DAY).toISOString(), newest_ts: events[0]!.ts,
    db_size_bytes: 21_400_000, emitters: emitters.length + 1, events_per_minute_1h: (real1h.length + 12) / 60, events_per_minute_24h: (real24.length + 288) / 1440,
  };
  const held = noteCount("held", nowMs - DAY);
  const tickAge = Math.round((nowMs - anchorMs) / MIN);
  return {
    clock: { last_tick_ts: new Date(anchorMs).toISOString(), interval_seconds: 300, next_at: new Date(anchorMs + 5 * MIN).toISOString(), served_at: new Date(nowMs).toISOString() },
    tick: { stale: false, age_minutes: tickAge, reason: null, never_ran: false },
    health: { tick_age_minutes: tickAge, tick_stale: false, tick_reason: null, runs_24h: 288, store, texts_24h: noteCount("sent", nowMs - DAY), text_ceiling: 6, digest_pending: held + 2, held_24h: held, failed_24h: noteCount("failed", nowMs - DAY) },
    stats,
    emitters: [...emitters, selfRow],
    timeline,
    matrix: { kinds, severities: [...SEVERITIES], cells: kinds.map((k) => SEVERITIES.map((s) => real24.filter((e) => e.kind === k && e.severity === s).length)) },
    feed,
    events: events.slice(0, 200),
    ledger,
    pings: { interval_seconds: 300, registered: ADAPTERS, ticks },
    kinds: { window: { hour_start: new Date(nowMs - HOUR).toISOString(), day_start: new Date(nowMs - DAY).toISOString() }, rows: kindRows, total_1h: kindRows.reduce((a, r) => a + r.count_1h, 0), total_24h: kindRows.reduce((a, r) => a + r.count_24h, 0), notifications },
    database: {
      store,
      probes: Array.from({ length: 12 }, (_, k) => ({ ts: new Date(anchorMs - k * 15 * MIN).toISOString(), ok: true, latency_ms: 70 + ((k * 29) % 60), query_ms: 4 + (k % 5), rows: store.rows - k * 9 })),
      outbox: { rows: outboxRows, rows_1h: real1h.length + 12, rows_24h: real24.length + 288, bytes: 9_830_000, oldest_ts: store.oldest_ts, newest_ts: events[0]!.ts, pulled_rows: outboxRows - 40 },
      api: { compose_ms: 41, cached: false },
    },
    counts: { by_source: bySource, by_severity: tally(real24, (e) => e.severity), by_kind: tally(real24, (e) => e.kind) },
    sources: emitters.map((r) => ({ source: r.source, count_1h: r.count_1h, count_24h: r.count_24h, per_hour: r.per_hour, last_age_minutes: r.last_age_minutes, expected_cadence_minutes: r.expected_cadence_minutes, quiet: r.state === "quiet" })),
    digest_pending: held + 2,
    held_24h: held,
  };
}

export const routes = {
  "/api/vigil": vigil,
};

/**
 * The watcher page's parts (Pulse ISA F67, Decisions 2026-12-06 14:20): before Vigil's first tick, /api/vigil/health files
 * `checks` and `caught` under `unavailable` and /api/vigil/running files `findings`. Each fills only what no watcher has
 * read yet; the host's live readings (load, disk, processes, Pulse itself) stay the machine's own.
 *
 * `sample_checks`: a healthy reading for each check a watcher makes, keyed by the check's name as LIFEOS/VIGIL/Health.ts
 * names it. `judged: true` marks a check that is a verdict over the long-running findings, which are themselves sampled
 * until the watchers run, so it stands in even where the live scan has a reading. Every state is ok: a sample is a healthy
 * example. Processes is left out on purpose: the running scan beside it counts the real processes, and two counts of one
 * thing must agree.
 */
const SAMPLE_CHECKS: Readonly<Record<string, { readout: string; detail: string; judged?: true }>> = {
  CPU: { readout: "18%", detail: "Sampled a minute ago by the machine watch. 90% and above is pegged." },
  GPU: { readout: "6%", detail: "Sampled a minute ago by the machine watch. 90% and above is pegged." },
  "Hung turns": { readout: "None", detail: "No open turn has gone silent." },
  Stragglers: { readout: "None", detail: "No agent, hook or command is past its budget or deadline." },
  "Long turns": { readout: "1", detail: "Open past 30 minutes and still writing, so working and not hung." },
  "Stuck or orphaned": { readout: "None", detail: "Every long-running tree has a live owner and runs inside its schedule.", judged: true },
  Idle: { readout: "None", detail: "Nothing long-running is sitting idle.", judged: true },
  Scheduler: { readout: "2 min ago", detail: "The Workflows dispatcher is ticking." },
  "Failing workflows": { readout: "None", detail: "No workflow failed three times in a day. Counted 2 hours ago." },
  "Runs past deadline": { readout: "None", detail: "Every open run is inside its deadline.", judged: true },
  "Full queues": { readout: "None", detail: "No queue is over its budget." },
  "Vigil tick": { readout: "3 min ago", detail: "The tick that reads every source and routes what it finds is running." },
  Readers: { readout: "14 of 14 clean", detail: "Every source's last read succeeded." },
  "Machine watch": { readout: "1 min ago", detail: "The watch on CPU, GPU, load and disk jams is running." },
  Watches: { readout: "2 of 2 fresh", detail: "Every watch has beaten inside its cadence." },
  "Event store": { readout: "Reachable", detail: "The cloud store that keeps every event answers." },
  "Outside watcher": { readout: "Green", detail: "The dead-man switch off this machine is hearing the tick." },
  Texts: { readout: "None failed", detail: "Every text the watcher tried to send went out." },
  "Background services": { readout: "6 of 6 loaded", detail: "Every expected service is loaded." },
};

/**
 * What the watcher caught in the sample day: the infra events at medium or above that the /api/vigil sample itself holds,
 * picked by the rule LIFEOS/VIGIL/Health.ts readCaught uses, so the two pages tell the same day.
 */
function caught(now: Date): Record<string, unknown> {
  const anchorMs = Math.floor(now.getTime() / (5 * MIN)) * 5 * MIN;
  const rows = day(anchorMs).events
    .filter((e) => e.kind === "infra" && e.source !== "vigil" && (e.severity === "medium" || e.severity === "high" || e.severity === "critical") && Date.parse(e.ts) >= anchorMs - DAY)
    .sort((a, b) => b.ts.localeCompare(a.ts));
  const seen = new Set<string>();
  const unique = rows.filter((e) => !seen.has(e.title) && seen.add(e.title)).map((e) => ({ ts: e.ts, source: e.source, severity: e.severity, title: e.title, summary: e.summary || null }));
  return { caught: unique, caught_total: unique.length };
}

export const parts = {
  "/api/vigil/health": {
    checks: (): Record<string, unknown> => ({ sample_checks: SAMPLE_CHECKS }),
    caught,
  },
  // A healthy example: nothing stuck, idle or unowned, which agrees with the sampled checks above.
  "/api/vigil/running": {
    findings: (): Record<string, unknown> => ({ findings: [] }),
  },
};

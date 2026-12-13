/**
 * Tick — one run of the Loop's hours speed (Loop ISA ISC-18.2, 22, 39).
 *
 * gather    the conditions from TELOS Ideal State, the principal's zone, and the calendar events
 *           (from the `calendar` command in config, argv with {from}, {to} and {claude} filled in,
 *           printing `{ items: [...] }` in Google Calendar event shape; no command means no calendar)
 *           of the next lead window classified into kinds (cancelled, declined and "talk to/with"
 *           events skipped), plus the sensors (none yet: no meal sensor exists, so every condition
 *           that needs one asks instead of claiming). Every read is defensive: a bad config, a
 *           missing or unreadable ideal-state file, or a dead calendar becomes a problem on the
 *           heartbeat, and the tick goes on.
 * evaluate  `Hours.evaluateHours`, pure.
 * plan      one Replay event per gap, keyed by mode, condition and a short hash of the calendar
 *           event's id. The record is the move history: `writeEventOnce` skips a key already
 *           written inside the window, so one talk texts once even if it moves, and a shadow row
 *           never suppresses the enforce text. An unreadable start is a heartbeat problem, never a row.
 * heartbeat one row every tick, quiet ticks included; when the record refuses it, a minimal one.
 *
 * Mode comes from `LIFEOS/USER/LOOP/config.json`: `shadow` (the default) writes every text as an
 * info event marked `would_send`. Vigil's editor excludes source `loop` (policy
 * `editor_exclude_sources`) and `loop` is not text-trusted, so a shadow row never reaches the phone.
 * `enforce` writes it at high severity for Vigil's floor. Every text carries `valid_until` = its
 * deadline, and Vigil never texts an event past it (Vigil ISC-489), so a nudge routed late is dropped
 * there too (Loop ISC-40.1). Moving to enforce is the principal's call, and it also needs `loop` on
 * Vigil's text-trusted list.
 *
 * @version 0.0.4.0
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { EventInput } from "../REPLAY/lib/event";
import { principalTimezone } from "../TOOLS/lib/Timezone";
import { parseConditions, type Condition } from "./Conditions";
import { deliverable, evaluateHours, type CalendarEvent, type HoursMove, type Situation } from "./Hours";

export type Mode = "shadow" | "enforce";
export type LoopConfig = { mode: Mode; kinds: Record<string, string[]>; not?: Record<string, string[]>; calendar?: string[]; sensors?: string[] };
export const DEFAULT_CONFIG: LoopConfig = {
  mode: "shadow",
  kinds: { talk: ["talk", "keynote", "panel", "presentation", "presenting", "fireside", "on stage", "speaking", "speaker"] },
  not: { talk: ["talk to", "talk with", "talking to", "talking with"] },
};
/** How long a gap's key suppresses a second write; a talk's lead window is far shorter. */
export const DEDUP_DAYS = 1;

const ROOT = join(import.meta.dir, "..");
const userDir = () => join(ROOT, "USER");
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e)).slice(0, 160);
const words = (v: unknown): v is Record<string, string[]> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((a) => Array.isArray(a) && a.every((w) => typeof w === "string"));

export function loadConfig(file = join(userDir(), "LOOP", "config.json"), problems: string[] = []): LoopConfig {
  if (!existsSync(file)) return DEFAULT_CONFIG;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<LoopConfig>;
    return { mode: raw.mode === "enforce" ? "enforce" : "shadow", kinds: words(raw.kinds) ? raw.kinds : DEFAULT_CONFIG.kinds, not: words(raw.not) ? raw.not : DEFAULT_CONFIG.not, ...(Array.isArray(raw.calendar) && raw.calendar.length && raw.calendar.every((a) => typeof a === "string") ? { calendar: raw.calendar } : {}), ...(Array.isArray(raw.sensors) && raw.sensors.every((a) => typeof a === "string") ? { sensors: raw.sensors } : {}) };
  } catch (e) {
    problems.push(`config unreadable, using shadow defaults: ${msg(e)}`);
    return DEFAULT_CONFIG;
  }
}

export function loadConditions(dir = join(userDir(), "TELOS", "IDEAL_STATE"), problems: string[] = []): Condition[] {
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".md")); } catch (e) { problems.push(`conditions unreadable: ${msg(e)}`); return []; }
  return files.flatMap((f) => {
    try { return parseConditions(f, readFileSync(join(dir, f), "utf8")); } catch (e) { problems.push(`conditions unreadable: ${f}: ${msg(e)}`); return []; }
  });
}

const escape = (w: string) => w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasWord = (t: string, w: string) => new RegExp(`\\b${escape(w)}\\b`).test(t);

/** A calendar title's kind by whole-word keyword match, ignoring case; undefined when none matches. */
export function classify(title: string, kinds: LoopConfig["kinds"], not: LoopConfig["not"] = DEFAULT_CONFIG.not): string | undefined {
  const t = title.toLowerCase();
  for (const [kind, ws] of Object.entries(kinds)) {
    if ((not?.[kind] ?? []).some((w) => hasWord(t, w))) continue;
    if (ws.some((w) => hasWord(t, w))) return kind;
  }
  return undefined;
}

export type GoogleEvent = { id?: string; summary?: string; status?: string; start?: { dateTime?: string; date?: string }; attendees?: Array<{ self?: boolean; responseStatus?: string }> };

/** Timed, live, accepted-or-open events that match a kind. All-day events have no moment to be early for. */
export function toEvents(items: GoogleEvent[], kinds: LoopConfig["kinds"], not: LoopConfig["not"] = DEFAULT_CONFIG.not): CalendarEvent[] {
  return items.flatMap((it) => {
    if (it.status === "cancelled") return [];
    if (it.attendees?.some((a) => a.self && a.responseStatus === "declined")) return [];
    const start = it.start?.dateTime;
    const kind = it.summary ? classify(it.summary, kinds, not) : undefined;
    return start && kind && it.id ? [{ id: it.id, kind, start, title: it.summary }] : [];
  });
}

/**
 * Run the configured calendar command for the window. argv only, never a shell. `degraded` carries the calendars the
 * command reports it could not read (gcal.ts prints them under `degraded` when some, but not all, reads failed), so a
 * partial read is never reported as a whole one (public issue #3297).
 */
export function readCalendar(cmd: string[], now: Date, horizonMin: number): { items: GoogleEvent[]; degraded: string[] } {
  const vars: Record<string, string> = { from: now.toISOString(), to: new Date(now.getTime() + horizonMin * 60_000).toISOString(), claude: join(ROOT, "..") };
  const [bin, ...args] = cmd.map((a) => a.replace(/\{(from|to|claude)\}/g, (_, k: string) => vars[k]!));
  const out = execFileSync(bin!, args, { encoding: "utf8", timeout: 60_000 });
  const parsed = JSON.parse(out) as { items?: GoogleEvent[]; degraded?: unknown };
  const degraded = Array.isArray(parsed.degraded) ? parsed.degraded.map((d) => String(d)) : [];
  return { items: parsed.items ?? [], degraded };
}

/** A short, stable stand-in for a calendar id: long ids read as credentials to the record's refusal check. */
export const shortId = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);
export const gapKey = (mode: Mode, m: Pick<HoursMove, "conditionId" | "eventId">) => `loop:${mode}:${m.conditionId}:${shortId(m.eventId)}`;

/** The events the gaps write. Pure. */
export function plan(moves: HoursMove[], now: string, mode: Mode): Array<{ event: EventInput; once: boolean }> {
  const out: Array<{ event: EventInput; once: boolean }> = [];
  for (const m of moves) {
    if (m.reason === "unreadable event start") continue; // a heartbeat problem, never a row
    const key = gapKey(mode, m);
    const meta = { speed: m.speed, move: m.kind, reason: m.reason, condition: m.conditionId, deadline: m.deadline, deadline_local: m.deadlineLocal, tz: m.tz, mode };
    if (m.kind === "text" && !deliverable(m, now)) {
      out.push({ once: true, event: { source: "loop", ts: now, kind: "health", severity: "info", title: "Loop nudge dropped after its deadline", summary: "A text passed its deadline before it could go out.", privacy_class: "personal", dedup_key: `${key}:dropped`, meta: { ...meta, move: "let-be", reason: "deadline passed" } } });
      continue;
    }
    if (m.kind === "text") {
      const enforce = mode === "enforce";
      out.push({ once: true, event: { source: "loop", ts: now, kind: "health", severity: enforce ? "high" : "info", title: `Before your ${m.deadlineLocal.slice(11, 16)} talk`, summary: m.text ?? "", privacy_class: "personal", dedup_key: key, meta: { ...meta, form: m.form ?? null, would_send: !enforce, valid_until: m.deadline } } });
      continue;
    }
    out.push({ once: true, event: { source: "loop", ts: now, kind: "health", severity: "info", title: "Loop let a gap be", summary: m.reason, privacy_class: "personal", dedup_key: `${key}:${m.reason.replace(/\s+/g, "-")}`, meta } });
  }
  return out;
}

export type Writer = { once: (e: EventInput) => { skipped?: boolean; ok: boolean; error?: string }; always: (e: EventInput) => { ok: boolean; error?: string } };

/** A writer whose throws become refusals with the message, so no write can stop a run before its heartbeat (ISC-51). */
export function guarded(make: () => Writer): Writer {
  let w: Writer | undefined, failed: string | undefined;
  try { w = make(); } catch (e) { failed = msg(e); }
  const call = <T extends { ok: boolean; error?: string }>(f: (x: Writer) => T): T | { ok: false; error: string } => {
    if (!w) return { ok: false, error: `writer unavailable: ${failed}` };
    try { return f(w); } catch (e) { return { ok: false, error: msg(e) }; }
  };
  return { once: (e) => call((x) => x.once(e)), always: (e) => call((x) => x.always(e)) };
}

export type TickResult = { now: string; mode: Mode; calendar: "none" | "ok" | "degraded" | "error" | "injected"; conditions: number; events: number; moves: number; written: number; skipped: number; texts: number; problems: string[] };

type TickOptions = { now?: Date; config?: LoopConfig; configFile?: string; conditions?: Condition[]; idealDir?: string; items?: GoogleEvent[]; tz?: string; sensors?: Situation["sensors"]; writer?: Writer };

/** One tick. The clock, the inputs and the writer are injectable so tests write nothing real. */
export function tick(opts: TickOptions = {}): TickResult {
  const now = opts.now ?? new Date();
  const iso = now.toISOString();
  const problems: string[] = [];
  const config = opts.config ?? loadConfig(opts.configFile, problems);
  const conditions = opts.conditions ?? loadConditions(opts.idealDir, problems);
  const horizon = Math.max(0, ...conditions.map((c) => c.leadMin));
  let items: GoogleEvent[] = opts.items ?? [];
  let calendar: TickResult["calendar"] = opts.items ? "injected" : "none";
  if (!opts.items && conditions.length) {
    if (config.calendar) {
      try {
        const read = readCalendar(config.calendar, now, horizon);
        items = read.items;
        calendar = read.degraded.length ? "degraded" : "ok";
        if (read.degraded.length) problems.push(`calendar degraded: ${read.degraded.length} calendar(s) unread`);
      } catch (e) { calendar = "error"; problems.push(`calendar unreadable: ${msg(e)}`); }
    }
  }
  let tz = opts.tz;
  if (!tz) { try { tz = principalTimezone(); } catch (e) { problems.push(`zone unreadable: ${msg(e)}`); tz = "UTC"; } }
  const events = toEvents(items, config.kinds, config.not);
  const moves = evaluateHours(conditions, { now: iso, tz, events, sensors: opts.sensors ?? {} }, []);
  for (const m of moves) if (m.reason === "unreadable event start") problems.push(`unreadable event start: ${shortId(m.eventId)}`);
  const writer = guarded(() => opts.writer ?? realWriter());
  let written = 0, skipped = 0, texts = 0;
  for (const p of plan(moves, iso, config.mode)) {
    const r: { ok: boolean; skipped?: boolean; error?: string } = p.once ? writer.once(p.event) : writer.always(p.event);
    if (!r.ok) { problems.push(`refused: ${p.event.meta?.condition ?? "?"} ${p.event.meta?.move ?? "?"}${r.error ? ` (${r.error})` : ""}`); continue; }
    if (r.skipped) { skipped++; continue; }
    written++;
    if (p.event.meta?.move === "text") texts++;
  }
  const counts = { conditions: conditions.length, events: events.length, moves: moves.length, written, skipped, texts };
  // The heartbeat: every tick, quiet or not, so a dead Loop is visible as a missing row (ISC-39).
  const beat: EventInput = { source: "loop", ts: iso, kind: "infra", severity: problems.length ? "medium" : "info", title: "Loop hours tick", summary: `${moves.length} gap(s), ${written} written, ${skipped} already moved, ${problems.length} problem(s)${problems.length ? `: ${problems[0]}` : ""}`.slice(0, 300), privacy_class: "personal", dedup_key: `loop:tick:${iso}`, meta: { speed: "hours", mode: config.mode, calendar, ...counts } };
  if (!writer.always(beat).ok) {
    problems.push("heartbeat refused, minimal heartbeat written");
    writer.always({ source: "loop", ts: iso, kind: "infra", severity: "medium", title: "Loop hours tick", summary: "heartbeat refused in full form", privacy_class: "personal", dedup_key: `loop:tick:${iso}:min`, meta: { speed: "hours", mode: config.mode } });
  }
  return { now: iso, mode: config.mode, calendar, ...counts, problems };
}

/** The plain one-tick report `Loop.ts hours` prints. Pure. It names the calendar state, as Setup/Loop.md promises. */
export function hoursLine(r: TickResult): string {
  return `hours tick ${r.now} (${r.mode}): calendar ${r.calendar}, ${r.conditions} condition(s), ${r.events} event(s), ${r.moves} gap(s), ${r.written} written, ${r.skipped} already moved, ${r.texts} text(s)${r.problems.length ? `\nproblems: ${r.problems.join("; ")}` : ""}`;
}

/** The Replay writer: `once` skips a dedup key already written inside `windowDays`. */
export function realWriter(windowDays = DEDUP_DAYS): Writer {
  // Loaded lazily so tests that inject a writer never open the record.
  const { writeEvent, writeEventOnce } = require("../REPLAY/lib/event") as typeof import("../REPLAY/lib/event");
  return {
    once: (e) => { const r = writeEventOnce(e, { windowDays }); return { ok: r.ok, skipped: "skipped" in r && r.skipped === true }; },
    always: (e) => ({ ok: writeEvent(e).ok }),
  };
}

#!/usr/bin/env bun
/**
 * Plans.ts — Vigil F20: a plan {{PRINCIPAL_NAME}} settles by text lands on his Personal calendar, and he is told.
 * (LIFEOS/VIGIL/ISA.md F20, maintainer-side and not in the public release; ISC-499..504.)
 *
 * Each run reads the Messages reader's state file `threads.json` (never chat.db) and picks the threads with a new
 * message since this path last judged them. Each such thread, both sides of the last 48 hours, {{PRINCIPAL_NAME}}'s own lines
 * included, goes to ONE Assay judgment-layer caller, `plan-settled`: a noul `agreed` question (Clef-omni, through
 * decide()) and the who/what/date/time/where fields (Clairic, through extract()). Question and field definitions come
 * from `plan-settled/plan-settled.system.json`, the same file the Assay suite measures, so design and production ask alike.
 *
 * Everything after the answer is code, never a model: build the start in the principal's zone, list the Personal
 * calendar around it (`gcal.ts list --calendar personal`), dedupe against both the calendar and this path's own ledger,
 * create the event (`gcal.ts create --calendar personal`, 90 minutes, NEVER --attendees, so nobody is invited or
 * emailed; its notes say who, where, when it was agreed and the closing lines of the thread, ISC-531), read it back, then hand {{PRINCIPAL_NAME}} one line through Vigil's own job-text door (`Vigil.ts emit --class prep
 * --now`, F12: Vigil is the only unrequested sender). Times in the text are 24-hour.
 *
 * Every thread judged leaves exactly one personal-class row in Replay (stream `vigil`, writer `wf:vigil-plans`, kind
 * `plan-decision`): the thread pointer, the verdict, a code-written reason and the plan's start. Never message text,
 * never the extracted who/what/where (an invariant checks the row against the thread's words before append).
 *
 * MODE: USER/CONFIG/plans.json `{ "mode": "dry-run" | "live" }`, dry-run when the file is absent. Dry-run reads,
 * judges and records `would-add`, and never writes the calendar or sends a text. Live writes and texts, and acts only
 * on decide()'s `act`, so the `plan-settled` caller row must also be in enforce (earned labels or a principal waiver).
 * Switch live: write `{"mode":"live"}` to USER/CONFIG/plans.json and promote the `plan-settled` caller in
 * USER/CONFIG/assay-callers.json.
 *
 * Run: the advocate finds threads with new messages in Replay stream `conversations` and hands each to `planHandler`
 * (Vigil F16 ISC-506; `bun LIFEOS/VIGIL/Advocate.ts prepare`, the vigil-tick workflow's advocate step). `bun
 * LIFEOS/VIGIL/Plans.ts run [--json]` is the old whole-file scan, kept for a manual run and as the advocate's fallback
 * while the `conversations` stream has had no iMessage row for 24 hours.
 * Suite: `bun LIFEOS/ASSAY/QuestionSystem.ts run LIFEOS/VIGIL/plan-settled/plan-settled.system.json --cases LIFEOS/VIGIL/plan-settled/plan-settled.cases.jsonl --split all --caller plan-settled --out LIFEOS/MEMORY/STATE/assay/plan-settled`.
 * State: <Vigil state dir>/plans/{cursor.json, added.jsonl}.
 * @version 1.0.0
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { ExtractAnswers, ExtractFields } from "../ASSAY/Extract";
import type { Questions } from "../ASSAY/Engine";
import type { JudgeResult } from "../ASSAY/Assay";
import { invariant } from "../TOOLS/Invariant";
import { lifeosPath } from "../TOOLS/Paths";
import { principalTimezone } from "../TOOLS/lib/Timezone";
import type { ReplayInput, AppendResult } from "../REPLAY/index";
import { stateDir } from "./State";
import type { PrepareHandler } from "./Advocate";

const run = promisify(execFile);

export const CALLER = "plan-settled";
export const EVENT_MINUTES = 90;
export const WINDOW_MS = 48 * 3_600_000;
export const STATE_MAX_CHARS = 2_000;
/** An existing event starting this close to the plan's start counts as the plan already being on the calendar. */
export const SAME_SLOT_MS = 60 * 60_000;
export const DECISION_STREAM = "vigil";
export const DECISION_WRITER = "wf:vigil-plans";
export const DECISION_KIND = "plan-decision";
export const SYSTEM_PATH = join(import.meta.dir, "plan-settled", "plan-settled.system.json");
const CLAUDE_DIR = join(import.meta.dir, "..", "..");
const GCAL = join(CLAUDE_DIR, "skills", "_CALENDAR", "Tools", "gcal.ts");
const VIGIL = join(import.meta.dir, "Vigil.ts");

// ── Inputs ───────────────────────────────────────────────────────────────────

/** One message as the Messages reader writes it to threads.json (LIFEOS/TOOLS/Messages/ChatDb.ts ThreadEntry). */
export interface ThreadEntry { rowid: number; at: string; fromMe: boolean; from: string; text: string }
export interface Thread { name: string | null; group: boolean; last: number; messages: ThreadEntry[] }
export type Threads = Record<string, Thread>;

export type Mode = "dry-run" | "live";
/** "thread-has-plan": this thread already gave a plan in the window, so a reread adds nothing. It is not a settled plan of its own,
 *  so the Socrates plans-on-calendar check never asks the calendar for it (an event he removed is not a miss). */
export type Verdict = "add" | "would-add" | "no-plan" | "already-on-calendar" | "already-added" | "thread-has-plan" | "past" | "no-time" | "vague" | "error";

export interface CalendarEvent { id: string; start: string; title: string }

export interface Deps {
  mode: Mode;
  now: () => Date;
  threadsPath: string;
  stateDir: string;
  judge: (state: string, questions: Questions, opts: { caller: string }) => Promise<JudgeResult>;
  extract: (state: string, fields: ExtractFields, opts: { caller: string }) => Promise<ExtractAnswers>;
  /** Runs gcal.ts with these arguments and returns its stdout. */
  gcal: (args: string[]) => Promise<string>;
  /** Hands Vigil one job text for {{PRINCIPAL_NAME}}; true when Vigil accepted it. There is no recipient: it only reaches {{PRINCIPAL_NAME}}. */
  send: (text: string, key: string) => Promise<boolean>;
  append: (input: ReplayInput) => AppendResult;
  /** Handles never judged: {{DA_NAME}}'s own texting line and bots, from heartbeat.json imessage.excludeHandles (one list for every iMessage reader). */
  excluded?: Set<string>;
  /** Who the other side of a 1:1 chat is, from People, when chat.db and the thread carry no name; null when People cannot say. */
  nameOf?: (chatKey: string) => string | null;
}

/** The shared "senders never read" list; {{DA_NAME}}'s own line must be in it, or {{DA_NAME}}'s notifications read as plans. */
export function readExcludedHandles(path = lifeosPath("USER", "CONFIG", "heartbeat.json")): Set<string> {
  try {
    const list = (JSON.parse(readFileSync(path, "utf8")) as { imessage?: { excludeHandles?: unknown } }).imessage?.excludeHandles;
    return new Set(Array.isArray(list) ? list.filter((h): h is string => typeof h === "string").map((h) => h.trim().toLowerCase()) : []);
  } catch { return new Set(); }
}

export interface ThreadOutcome { pointer: string; verdict: Verdict; reason: string; start?: string; event_id?: string; texted?: boolean }

// ── Pure helpers ─────────────────────────────────────────────────────────────

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

export function readMode(path = lifeosPath("USER", "CONFIG", "plans.json")): Mode {
  try { return (JSON.parse(readFileSync(path, "utf8")) as { mode?: unknown }).mode === "live" ? "live" : "dry-run"; }
  catch { return "dry-run"; }
}

export function defaultThreadsPath(): string { return join(homedir(), ".local", "state", "lifeos", "messages", "threads.json"); }

/** A thread's pointer: a hash of its chat key plus the newest chat.db rowid judged. Rebuildable, and no handle in the clear. */
export function pointerOf(key: string, lastRowid: number): string { return `messages:${sha(key).slice(0, 16)}:${lastRowid}`; }

/** The zone plans are read and written in: the principal's (TOOLS/lib/Timezone), read per call so a trip moves it. */
export function planZone(): string { return principalTimezone(); }

/** A zone's offset from UTC at an instant, as "-08:00" or "+05:30"; UTC itself is "+00:00". */
export function zoneOffset(at: Date, tz: string = planZone()): string {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-]\d{2}):?(\d{2})?/.exec(part);
  return m ? `${m[1]}:${m[2] ?? "00"}` : "+00:00";
}

function offsetMs(offset: string): number {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  invariant(m !== null, `plans: zone offset "${offset}" is not ±HH:MM`);
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000;
}

/** Local wall-clock date and time in a zone, the principal's by default. */
export function localParts(at: Date, tz: string = planZone()): { date: string; time: string; weekday: string } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "long" });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday ?? "" };
}

/** ISO start with the zone's offset for a local date and time, e.g. 2026-11-09T18:00:00-08:00 in a UTC-8 zone. The
 *  offset is read at the instant the wall time names (a first guess, then once more), so a date across a DST change
 *  gets that date's offset. */
export function localIso(date: string, time: string, tz: string = planZone()): string {
  const wall = Date.parse(`${date}T${time}:00Z`);
  const offset = zoneOffset(new Date(wall - offsetMs(zoneOffset(new Date(wall), tz))), tz);
  return `${date}T${time}:00${offset}`;
}

/** Normalises an extracted time ("18:00", "6:00 PM", "6pm", "06:00:00") to HH:MM 24-hour; an evening meal at a bare 1–10 o'clock means pm. */
export function normaliseTime(raw: unknown, what: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*([ap]\.?m\.?)?\s*$/i.exec(raw);
  if (!m) return null;
  let h = Number(m[1]); const min = Number(m[2] ?? "0"); const ampm = m[3]?.toLowerCase();
  if (h > 23 || min > 59) return null;
  if (ampm?.startsWith("p") && h < 12) h += 12;
  else if (ampm?.startsWith("a") && h === 12) h = 0;
  else if (!ampm && h >= 1 && h <= 10 && typeof what === "string" && /dinner|drinks|supper|evening|night/i.test(what)) h += 12;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Resolve calendar expressions against the supplied local date. A weekday names its next occurrence after today. Unknown expressions return null. */
export function resolveDay(raw: unknown, today: string): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim().toLowerCase();
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1]!;
  const base = new Date(`${today}T12:00:00Z`);
  const plus = (n: number) => new Date(base.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  if (/^(tonight|today|this (evening|afternoon|morning)|later( today)?)$/.test(s)) return plus(0);
  if (/^(tomorrow|tmrw|tomorrow (night|evening|morning|afternoon))$/.test(s)) return plus(1);
  const wd = WEEKDAYS.findIndex((d) => s.replace(/^(this|next|on)\s+/, "").replace(/\s+(night|evening|morning|afternoon)$/, "") === d);
  if (wd >= 0) { const diff = (wd - base.getUTCDay() + 7) % 7 || 7; return plus(diff); }
  return null;
}

export function normaliseDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return m ? m[1]! : null;
}

/** The state the caller reads: a dated header and the last 48 hours of the thread, both sides, newest kept when clipped. */
export function threadState(thread: Thread, now: Date): string {
  const tz = planZone();
  const { date, weekday } = localParts(now, tz);
  const name = thread.name?.trim() || "them";
  const header = `Today is ${weekday} ${date} (${tz}). Text thread between {{PRINCIPAL_NAME}} and ${name}.`;
  const cutoff = now.getTime() - WINDOW_MS;
  const lines = thread.messages.filter((m) => Date.parse(m.at) >= cutoff).map((m) => `[${localParts(new Date(m.at), tz).time}] ${m.fromMe ? "{{PRINCIPAL_NAME}}" : name}: ${m.text.replace(/\s+/g, " ")}`);
  while (lines.length > 1 && header.length + lines.join("\n").length + 1 > STATE_MAX_CHARS) lines.shift();
  return [header, ...lines].join("\n");
}

/** Code prefilter: a plan needs both sides in the window, so a one-sided thread costs no engine call. */
export function hasBothSides(thread: Thread, now: Date): boolean {
  const cutoff = now.getTime() - WINDOW_MS;
  const recent = thread.messages.filter((m) => Date.parse(m.at) >= cutoff);
  return recent.some((m) => m.fromMe) && recent.some((m) => !m.fromMe);
}

/** The one text for an added plan: a 📅 card titled with the event as it reads on the calendar, then when and where. Times are 24-hour. */
export function textLine(p: { who: string | null; what: string; start: string; where: string | null }): string {
  const at = new Date(p.start);
  const tz = planZone();
  const { time } = localParts(at, tz);
  const end = localParts(new Date(at.getTime() + EVENT_MINUTES * 60_000), tz).time;
  const day = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(at);
  return `📅 **Added to your calendar: ${eventTitle(p.what, p.who)}**\n${day}, ${time}–${end}${p.where ? ` at ${p.where}` : ""}.`;
}

/** The event's calendar title: what, with whom. Only ever called once both are known (planIsReal). */
export function eventTitle(what: string, who: string | null): string { return who ? `${titleCase(what)} with ${who}` : titleCase(what); }

/** How many closing lines of the thread an event's notes quote. */
export const NOTE_LINES = 6;
/** Cut by whole characters, so an emoji at the edge is never split. */
const clip = (s: string, n: number): string => { const cs = [...s]; return cs.length > n ? `${cs.slice(0, n - 1).join("")}…` : s; };

/**
 * The event's notes: what it is and who it is with, where, when it was agreed, and the closing lines of the thread that settled
 * it, so the event explains itself with the thread closed. The words are his own
 * conversation on his own calendar, which nobody is invited to; the Replay row for the same plan still never carries them.
 */
export function eventNotes(p: { title: string; who: string; fullName: string | null; where: string | null; thread: Thread; now: Date }): string {
  const tz = planZone();
  const cutoff = p.now.getTime() - WINDOW_MS;
  const recent = p.thread.messages.filter((m) => Date.parse(m.at) >= cutoff);
  invariant(recent.length > 0, "plans: an event's notes need the thread that settled the plan");
  const last = new Date(recent.at(-1)!.at);
  const day = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(last);
  const said = recent.slice(-NOTE_LINES).map((m) => `[${localParts(new Date(m.at), tz).time}] ${m.fromMe ? "{{PRINCIPAL_NAME}}" : p.who}: ${clip(m.text.replace(/\s+/g, " "), 200)}`);
  return [`${p.title}.`, `With: ${p.fullName || p.who}`, ...(p.where ? [`Where: ${p.where}`] : []), `Agreed by text on ${day} at ${localParts(last, tz).time}.`, "", "From the thread:", ...said, "", "Added by {{DA_NAME}} from your texts. Nobody was invited."].join("\n");
}

/**
 * Generic words like plan or thing do not identify an event clearly enough for a calendar title.
 */
const VAGUE_WHAT = new Set(["plan", "plans", "a plan", "the plan", "something", "thing", "stuff", "it", "that", "this", "event", "hang", "hangout", "hang out", "get together", "meetup", "meet up", "catch up", "see each other", "meet", "meeting"]);
export function vagueWhat(what: string | null): boolean { return !what || VAGUE_WHAT.has(what.trim().toLowerCase().replace(/[.!?]+$/, "")); }

/**
 * Code check that the start time was said in the thread, not made up: the hour appears as a number in someone's message, with its
 * minutes when it is not on the hour. Confirm the time in the message body because its timestamp
 * indicates when it was sent, not when the event starts.
 */
export function timeSaid(thread: Thread, time: string, now: Date): boolean {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const cutoff = now.getTime() - WINDOW_MS;
  const hours = [...new Set([h, h % 12 || 12])].join("|");
  const mm = String(m).padStart(2, "0");
  // On the hour, the hour said as a number is enough ("6?", "7 works", "at 7pm"); off the hour, its minutes must be said too.
  const said = m === 0
    ? new RegExp(`(?<![\\w.:$])(?:${hours})(?::00)?(?=\\s*(?:a\\.?m\\.?|p\\.?m\\.?|o'?clock)\\b|(?![\\d%]|[.,]\\d)\\W|$)`, "i")
    : new RegExp(`(?<![\\w.:])(?:${hours})[:.]${mm}(?!\\d)`, "i");
  const words = h === 12 && m === 0 ? /\bnoon\b/i : h === 0 && m === 0 ? /\bmidnight\b/i : null;
  return thread.messages.some((x) => Date.parse(x.at) >= cutoff && (said.test(x.text) || (words?.test(x.text) ?? false)));
}

function titleCase(s: string): string { return s.charAt(0).toUpperCase() + s.slice(1); }

// ── State files ──────────────────────────────────────────────────────────────

function readJson<T>(path: string, fallback: T): T { try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return fallback; } }

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

export function addedKeys(dir: string): Set<string> {
  const path = join(dir, "added.jsonl");
  if (!existsSync(path)) return new Set();
  return new Set(readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [(JSON.parse(l) as { key: string }).key]; } catch { return []; } }));
}

/** True when this chat added a plan in the last WINDOW_MS. A row is this chat's when its key is the hash of this chat's key and its own start. */
export function addedFromThread(dir: string, chatKey: string, now: Date): boolean {
  const path = join(dir, "added.jsonl");
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf8").split("\n").filter(Boolean).some((l) => {
    try {
      const r = JSON.parse(l) as { key?: string; start?: string; ts?: string };
      return typeof r.key === "string" && typeof r.start === "string" && sha(`${chatKey}|${r.start}`).slice(0, 32) === r.key && now.getTime() - Date.parse(r.ts ?? "") < WINDOW_MS;
    } catch { return false; }
  });
}

function recordAdded(dir: string, row: { key: string; start: string; event_id: string; ts: string }): void {
  invariant(/^[0-9a-f]{32}$/.test(row.key) && row.event_id.length > 0, "plans: an added row needs a plan key and an event id");
  invariant(!addedKeys(dir).has(row.key), `plans: plan ${row.key} is already recorded as added`);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "added.jsonl"), JSON.stringify(row) + "\n", { mode: 0o600 });
}

// ── The record ───────────────────────────────────────────────────────────────

/** Every string in a value, flattened, for the no-message-text check. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
}

/** True when any message of the thread (8+ characters) appears inside the row. */
export function carriesMessageText(data: unknown, thread: Thread): boolean {
  const hay = strings(data).join("\n").toLowerCase();
  return thread.messages.some((m) => m.text.trim().length >= 8 && hay.includes(m.text.trim().toLowerCase()));
}

export function writeDecision(deps: Deps, thread: Thread, o: ThreadOutcome & { mode: Mode; p_agreed: number | null }): AppendResult {
  const data = { pointer: o.pointer, verdict: o.verdict, reason: o.reason, mode: o.mode, p_agreed: o.p_agreed, ...(o.start ? { start: o.start } : {}), ...(o.event_id ? { event_id: o.event_id } : {}), ...(o.texted !== undefined ? { texted: o.texted } : {}) };
  invariant(!carriesMessageText(data, thread), "plans: a decision row may never carry message text");
  const result = deps.append({ writer: DECISION_WRITER, stream: DECISION_STREAM, class: "personal", kind: DECISION_KIND, ref: o.pointer, data });
  if (!result.ok) console.error(`plans: decision row for ${o.pointer} refused: ${"refused" in result ? String(result.refused) : "unknown"}`);
  return result;
}

// ── Calendar (code only, never a model) ──────────────────────────────────────

export async function eventsAround(deps: Deps, startIso: string): Promise<CalendarEvent[]> {
  const t = Date.parse(startIso);
  const from = new Date(t - 3 * 3_600_000).toISOString(), to = new Date(t + 3 * 3_600_000).toISOString();
  const out = JSON.parse(await deps.gcal(["list", "--calendar", "personal", "--from", from, "--to", to])) as { items?: unknown; degraded?: unknown };
  invariant(Array.isArray(out.items), "plans: gcal list returned no items array");
  if (Array.isArray(out.degraded) && out.degraded.length) throw new Error(`calendar read degraded (${out.degraded.length} source(s))`);
  return out.items.flatMap((ev) => {
    const e = ev as { id?: unknown; summary?: unknown; start?: { dateTime?: unknown; date?: unknown } };
    const start = typeof e.start?.dateTime === "string" ? e.start.dateTime : typeof e.start?.date === "string" ? e.start.date : null;
    return typeof e.id === "string" && start ? [{ id: e.id, start, title: typeof e.summary === "string" ? e.summary : "" }] : [];
  });
}

export function sameSlot(events: CalendarEvent[], startIso: string): CalendarEvent | undefined {
  const t = Date.parse(startIso);
  return events.find((e) => e.start.length > 10 && Math.abs(Date.parse(e.start) - t) <= SAME_SLOT_MS);
}

export async function createEvent(deps: Deps, p: { title: string; start: string; location: string | null; description: string }): Promise<string> {
  const end = localIsoFromMs(Date.parse(p.start) + EVENT_MINUTES * 60_000);
  const args = ["create", "--calendar", "personal", "--start", p.start, "--end", end, "--title", p.title, ...(p.location ? ["--location", p.location] : []), "--description", p.description];
  invariant(!args.some((a) => a.startsWith("--attendees") || a.startsWith("--notify")), "plans: a plan event never invites or notifies anyone");
  invariant(Date.parse(end) > Date.parse(p.start), "plans: event end must follow its start");
  const out = JSON.parse(await deps.gcal(args)) as { id?: unknown };
  if (typeof out.id !== "string" || !out.id) throw new Error("gcal create returned no event id");
  return out.id;
}

function localIsoFromMs(ms: number): string { const tz = planZone(), { date, time } = localParts(new Date(ms), tz); return localIso(date, time, tz); }

// ── One thread ───────────────────────────────────────────────────────────────

type System = { stages: Array<{ questions: Array<{ id: string; kind: string; instructions: string; criteria?: { true?: string; false?: string } }> }>; extract: Array<{ id: string } & Record<string, unknown>> };

export function loadDefinitions(path = SYSTEM_PATH): { questions: Questions; fields: ExtractFields } {
  const sys = JSON.parse(readFileSync(path, "utf8")) as System;
  const q = sys.stages.flatMap((s) => s.questions).find((x) => x.id === "agreed");
  invariant(q && q.kind === "noul", "plans: the plan-settled system must define the noul question agreed");
  const instructions = [q.instructions, q.criteria?.true ? `Yes: ${q.criteria.true}` : "", q.criteria?.false ? `No: ${q.criteria.false}` : ""].filter(Boolean).join(" ");
  const fields: ExtractFields = {};
  for (const f of sys.extract) { const { id, purpose: _p, reads: _r, tolerance: _t, ...spec } = f; fields[id] = spec as ExtractFields[string]; }
  return { questions: { agreed: { type: "noul", instructions } } as Questions, fields };
}

export async function judgeThread(deps: Deps, key: string, thread: Thread, defs = loadDefinitions()): Promise<ThreadOutcome & { p_agreed: number | null }> {
  const now = deps.now();
  const last = thread.messages.reduce((m, x) => Math.max(m, x.rowid), 0);
  const pointer = pointerOf(key, last);
  const state = threadState(thread, now);
  const [judged, fields] = await Promise.all([deps.judge(state, defs.questions, { caller: CALLER }), deps.extract(state, defs.fields, { caller: CALLER })]);
  const agreed = judged.agreed;
  invariant(agreed && agreed.verdict, "plans: the judgment layer returned no answer for agreed");
  const p = agreed.answer.type === "noul" && Number.isFinite(agreed.answer.noul) ? agreed.answer.noul : null;
  const pText = p === null ? "p=?" : `p=${p.toFixed(2)}`;
  // Live mode requires a confident yes. In dry run, record the proposed action for any yes verdict.
  const yes = deps.mode === "live" ? agreed.verdict.act === true && agreed.verdict.yes === true : agreed.verdict.yes === true;
  if (!yes) return { pointer, verdict: "no-plan", reason: `not settled (${pText}, ${agreed.verdict.effectiveMode}${deps.mode === "live" && agreed.verdict.yes ? ", not licensed to act" : ""})`, p_agreed: p };
  const what = typeof fields.what?.value === "string" && fields.what.value.trim() ? fields.what.value.trim() : null;
  const date = resolveDay(fields.day?.value, localParts(now).date) ?? normaliseDate(fields.date?.value), time = normaliseTime(fields.time?.value, what);
  if (!date || !time) return { pointer, verdict: "no-time", reason: `settled (${pText}) but no ${date ? "time" : "date"} was read`, p_agreed: p };
  if (!timeSaid(thread, time, now)) return { pointer, verdict: "no-time", reason: `settled (${pText}) but the start time read was never said in the thread`, p_agreed: p };
  const start = localIso(date, time);
  if (Date.parse(start) < now.getTime() - 3_600_000) return { pointer, verdict: "past", reason: `settled (${pText}) for a start already past`, start, p_agreed: p };
  const planKey = sha(`${key}|${start}`).slice(0, 32);
  if (addedKeys(join(deps.stateDir, "plans")).has(planKey)) return { pointer, verdict: "already-added", reason: `settled (${pText}); this plan was already added`, start, p_agreed: p };
  // One plan per thread per window: the caller rereads the whole 48 hours on every new message, so a plan this thread already
  // gave is read again with a drifting time. Whether he kept that event or removed it, it never comes back as another.
  if (addedFromThread(join(deps.stateDir, "plans"), key, now)) return { pointer, verdict: "thread-has-plan", reason: `settled (${pText}); this thread already put a plan on the calendar in the last 48 hours`, start, p_agreed: p };
  const existing = sameSlot(await eventsAround(deps, start), start);
  if (existing) return { pointer, verdict: "already-on-calendar", reason: `settled (${pText}); an event already starts within an hour`, start, event_id: existing.id, p_agreed: p };
  // A 1:1 chat usually has no name in chat.db; with no name read from the thread either, the title says where it came from.
  const who = typeof fields.who?.value === "string" && fields.who.value.trim() ? fields.who.value.trim() : thread.name?.trim().split(/\s+/)[0] || deps.nameOf?.(key) || null;
  const where = typeof fields.where?.value === "string" && fields.where.value.trim() ? fields.where.value.trim() : null;
  // A real event has a real title: what it is and who it is with. "Plan", or nobody named, is never created.
  if (vagueWhat(what) || !who) return { pointer, verdict: "vague", reason: `settled (${pText}) but ${vagueWhat(what) ? "what it is" : "who it is with"} was not said`, start, p_agreed: p };
  if (deps.mode !== "live") return { pointer, verdict: "would-add", reason: `settled (${pText}); dry-run, nothing written`, start, p_agreed: p };

  const title = eventTitle(what!, who);
  const id = await createEvent(deps, { title, start, location: where, description: eventNotes({ title, who, fullName: thread.name?.trim() || null, where, thread, now }) });
  const readBack = (await eventsAround(deps, start)).find((e) => e.id === id);
  if (!readBack) return { pointer, verdict: "error", reason: `created event ${id} did not read back`, start, event_id: id, p_agreed: p };
  recordAdded(join(deps.stateDir, "plans"), { key: planKey, start, event_id: id, ts: now.toISOString() });
  const texted = await deps.send(textLine({ who, what: what!, start, where }), `plan:${planKey}`);
  return { pointer, verdict: "add", reason: `settled (${pText}); event created and read back`, start, event_id: id, texted, p_agreed: p };
}

// ── One run ──────────────────────────────────────────────────────────────────

export interface RunSummary {
  ok: boolean; mode: Mode; threads: number; judged: number; outcomes: ThreadOutcome[];
  /** Chat key → why a thread asked about was not judged (not due, group, excluded, one-sided). Only `only` keys are listed. */
  skipped?: Record<string, string>;
  /** Chat key → its outcome, for the keys judged. */
  byKey?: Record<string, ThreadOutcome>;
  error?: string;
}

/** Which threads have a message newer than the last one judged; on the first run, only threads active in the last 24 hours. */
export function dueThreads(threads: Threads, cursor: Record<string, number> | null, now: Date, excluded: Set<string> = new Set()): string[] {
  return Object.entries(threads).filter(([key, t]) => {
    if (excluded.has(key.trim().toLowerCase())) return false;
    if (t.group || !Array.isArray(t.messages) || t.messages.length === 0) return false;
    const last = t.messages.reduce((m, x) => Math.max(m, x.rowid), 0);
    if (cursor === null) return now.getTime() - Date.parse(t.messages.at(-1)!.at) < 24 * 3_600_000;
    return last > (cursor[key] ?? 0);
  }).map(([key]) => key);
}

/** The reader's chats, from `{ at, chats: { <chat id>: Thread } }` (MessagesSync.ts writeThreads); null when the file is absent. */
export function readThreads(path: string): Threads | null {
  if (!existsSync(path)) return null;
  const file = JSON.parse(readFileSync(path, "utf8")) as { chats?: unknown };
  const threads = file?.chats as Threads;
  invariant(threads && typeof threads === "object" && !Array.isArray(threads), "plans: threads.json carries no chats object");
  return threads;
}

/** Every thread of threads.json with a message newer than its cursor: the scan the advocate replaces (ISC-506). */
export async function runOnce(deps: Deps): Promise<RunSummary> {
  const threads = readThreads(deps.threadsPath);
  if (!threads) return { ok: true, mode: deps.mode, threads: 0, judged: 0, outcomes: [], error: "threads.json absent (the Messages reader has not run)" };
  return runThreads(deps, threads);
}

/**
 * Judges the due threads of `threads`; with `only`, just those chat keys (the advocate's plan handler, ISC-506), and
 * each asked-for key that is not judged gets its reason in `skipped`. The cursor rules are the scan's: a judged or
 * one-sided thread moves its cursor, a failed one keeps it so a retry judges it again.
 */
export async function runThreads(deps: Deps, threads: Threads, only?: Set<string>): Promise<RunSummary> {
  const now = deps.now();
  const cursorPath = join(deps.stateDir, "plans", "cursor.json");
  const cursor = readJson<Record<string, number> | null>(cursorPath, null);
  const due = dueThreads(threads, cursor, now, deps.excluded).filter((k) => !only || only.has(k));
  const skipped: Record<string, string> = {};
  for (const key of only ?? []) {
    if (due.includes(key)) continue;
    const t = threads[key];
    skipped[key] = !t ? "not in the reader's threads" : deps.excluded?.has(key.trim().toLowerCase()) ? "excluded handle" : t.group ? "group chat" : "no message newer than the last judged";
  }
  const defs = loadDefinitions();
  const next: Record<string, number> = { ...(cursor ?? {}) };
  for (const [key, t] of Object.entries(threads)) if (Array.isArray(t.messages) && t.messages.length && !due.includes(key) && cursor === null) next[key] = t.messages.reduce((m, x) => Math.max(m, x.rowid), 0);
  const outcomes: ThreadOutcome[] = [];
  const byKey: Record<string, ThreadOutcome> = {};
  let judged = 0;
  for (const key of due) {
    const thread = threads[key]!;
    const last = thread.messages.reduce((m, x) => Math.max(m, x.rowid), 0);
    if (!hasBothSides(thread, now)) { next[key] = last; skipped[key] = "one-sided in the last 48 hours"; continue; }
    judged++;
    let o: ThreadOutcome & { p_agreed: number | null };
    try { o = await judgeThread(deps, key, thread, defs); }
    catch (e) {
      // A failed engine or calendar call leaves the cursor where it was, so the next tick retries this thread.
      o = { pointer: pointerOf(key, last), verdict: "error", reason: `failed: ${(e as Error).message.slice(0, 160)}`, p_agreed: null };
      writeDecision(deps, thread, { ...o, mode: deps.mode });
      outcomes.push(o); byKey[key] = o;
      continue;
    }
    writeDecision(deps, thread, { ...o, mode: deps.mode });
    outcomes.push(o); byKey[key] = o;
    next[key] = last;
  }
  invariant(Object.values(next).every((v) => Number.isInteger(v) && v >= 0), "plans: cursor rowids are non-negative integers");
  writeJsonAtomic(cursorPath, next);
  return { ok: true, mode: deps.mode, threads: Object.keys(threads).length, judged, outcomes, ...(only ? { skipped, byKey } : {}) };
}

// ── The advocate's plan handler (Vigil F16 ISC-506) ──────────────────────────

/** Plan verdicts that mean the advocate prepared something for {{PRINCIPAL_NAME}} (a calendar event, or one dry-run would add). */
const PREPARED: ReadonlySet<Verdict> = new Set(["add", "would-add"]);

/**
 * F20's plan path as the advocate's first prepare handler: an iMessage thread with new `conversations` rows is judged
 * exactly as the scan judged it (same caller, same cursor, same dedupe, same mode), one thread at a time. A thread the
 * reader's threads.json has not caught up with, or a failed judgment, asks the advocate to retry on its next run.
 */
export function planHandler(makeDeps: () => Promise<Deps>): PrepareHandler {
  return {
    name: "plans",
    handles: (w) => w.rows.some((r) => r.channel === "imessage"),
    async handle(w) {
      if (!w.key || !w.chat) return { outcome: "let-be", reason: "plans: thread not in the reader's threads.json yet", retry: true };
      const newest = w.rows.filter((r) => r.channel === "imessage").reduce((m, r) => Math.max(m, Date.parse(r.at)), 0);
      const seen = w.chat.messages.reduce((m, x) => Math.max(m, Date.parse(x.at)), 0);
      if (seen < newest) return { outcome: "let-be", reason: "plans: the reader's threads.json is behind the record", retry: true };
      const deps = await makeDeps();
      const s = await runThreads(deps, { [w.key]: w.chat }, new Set([w.key]));
      const o = s.byKey?.[w.key];
      if (!o) return { outcome: "let-be", reason: `plans: ${s.skipped?.[w.key] ?? "not judged"}`, data: { mode: deps.mode } };
      if (o.verdict === "error") return { outcome: "let-be", reason: `plans: ${o.reason}`, retry: true, data: { mode: deps.mode, verdict: o.verdict } };
      return { outcome: PREPARED.has(o.verdict) ? "prepare" : "let-be", reason: `plans: ${o.verdict} (${o.reason})`, data: { mode: deps.mode, verdict: o.verdict, pointer: o.pointer } };
    },
  };
}

// ── Live seams ───────────────────────────────────────────────────────────────

function refuseUnderTest(what: string): void {
  if (process.env.NODE_ENV === "test") throw new Error(`plans: the real ${what} is refused under NODE_ENV=test; pass a stub`);
}

export async function liveDeps(): Promise<Deps> {
  const assay = await import("../ASSAY/Assay");
  const replay = await import("../REPLAY/index");
  return {
    mode: readMode(),
    now: () => new Date(),
    threadsPath: defaultThreadsPath(),
    stateDir: stateDir(),
    excluded: readExcludedHandles(),
    nameOf: (chatKey) => {
      // People names the other side of a 1:1 chat by its handle; an unknown handle names nobody.
      try {
        const { identify, UNKNOWN_ID } = require("../PEOPLE/Identity") as typeof import("../PEOPLE/Identity");
        const person = identify(chatKey);
        return person && person.id !== UNKNOWN_ID && person.name ? person.name.trim().split(/\s+/)[0]! : null;
      } catch { return null; }
    },
    judge: (state, questions, opts) => assay.judge(state, questions, opts),
    extract: (state, fields, opts) => assay.extract(state, fields, opts),
    gcal: async (args) => {
      refuseUnderTest("calendar");
      // The calendar reader ships with a private skill: an install without it is refused before any spawn.
      if (!existsSync(GCAL)) throw new Error(`no calendar reader installed (${GCAL} is absent)`);
      return (await run("bun", [GCAL, ...args], { timeout: 60_000, maxBuffer: 4 << 20 })).stdout;
    },
    send: async (text, key) => {
      refuseUnderTest("text send");
      const dir = mkdtempSync(join(tmpdir(), "vigil-plans-"));
      try {
        const file = join(dir, "text.txt");
        writeFileSync(file, text, { mode: 0o600 });
        const { stdout } = await run("bun", [VIGIL, "emit", "--text-file", file, "--source", "plans", "--class", "prep", "--key", key, "--now"], { timeout: 60_000 });
        const r = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { outcome?: string };
        return r.outcome === "sent";
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
    append: (input) => replay.append(input),
  };
}

if (import.meta.main) {
  const [cmd] = process.argv.slice(2);
  if (cmd !== "run") { console.log("Usage: bun LIFEOS/VIGIL/Plans.ts run [--json]   (mode: USER/CONFIG/plans.json, dry-run by default)"); process.exit(cmd ? 2 : 0); }
  liveDeps().then(runOnce).then((s) => {
    const summary = { ok: s.ok, mode: s.mode, threads: s.threads, judged: s.judged, verdicts: s.outcomes.map((o) => o.verdict), ...(s.error ? { note: s.error } : {}) };
    console.log(process.argv.includes("--json") ? JSON.stringify(summary) : `plans ${s.mode}: ${s.judged} judged of ${s.threads} threads; ${summary.verdicts.join(", ") || "nothing new"}`);
  }).catch((e) => { console.log(JSON.stringify({ ok: false, error: String((e as Error).message ?? e).slice(0, 300) })); process.exit(1); });
}

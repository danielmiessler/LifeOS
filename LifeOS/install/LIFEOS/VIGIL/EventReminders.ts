#!/usr/bin/env bun
/**
 * Vigil ISA F31: events the principal must never miss (named in LIFEOS/USER/VIGIL/event-reminders.json) get a phone call in
 * the DA's voice and a text, lead_minutes before they start, every time: prep class, so no budget, digest or quiet-hours hold applies.
 * Driven by the live calendar, so a moved or cancelled event moves or cancels its reminder. Run by the event-reminders
 * workflow every five minutes; a run that finds a reminder due within the next eleven minutes waits for it, checks the event
 * again, then texts and calls at once. One claim per event start, so overlapping runs never send twice.
 *
 *   bun EventReminders.ts run [--dry-run] [--now ISO]     fire what is due (dry-run: say what would fire, send nothing)
 *   bun EventReminders.ts upcoming [--days 45]            the reminders the calendar holds now
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifeosPath } from "../TOOLS/Paths";
import { textCard } from "../TOOLS/TextFormat";
import { invariant } from "../TOOLS/Invariant";
import { readJson, statePath, writeJson } from "./State";
import { callPrincipal, recordCall, type CallReport } from "./CallPrincipal";

export type Watch = { name: string; pattern: string };
/** text_covered_by: reminder keys (event id @ start) whose text another job already sends; the call still goes, the text does not, so he gets one text. */
export type ReminderConfig = { calendar: string; lead_minutes: number; watch: Watch[]; text_covered_by?: Record<string, string> };
export type CalEvent = { id: string; summary?: string; status?: string; start?: { dateTime?: string; date?: string; timeZone?: string }; location?: string; description?: string; hangoutLink?: string; conferenceData?: { entryPoints?: Array<{ entryPointType?: string; uri?: string }> } };
export type Due = { key: string; event: CalEvent; name: string; start: Date; fireAt: Date };
type Claim = { claimedAt: string; firedAt?: string; dropped?: string; text?: string; call?: CallReport };

// Runs come every five minutes but the dispatcher holds each start a fixed few minutes into its period (stagger.ts),
// so a run takes any reminder due in the next eleven minutes: two runs see each one, and the claim keeps it to one send.
const WINDOW_MS = 11 * 60_000;
const CLAIM_TTL_MS = 20 * 60_000; // a claim older than this with nothing sent is treated as a crashed run
const GCAL = join(lifeosPath("..", "skills", "_CALENDAR", "Tools", "gcal.ts"));
/** Nothing is watched until the USER config names it: the titles are the principal's own. */
export const DEFAULT_CONFIG: ReminderConfig = { calendar: "primary", lead_minutes: 5, watch: [] };
export const configPath = () => lifeosPath("USER", "VIGIL", "event-reminders.json");
export function loadConfig(path = configPath()): ReminderConfig {
  const c = { ...DEFAULT_CONFIG, ...readJson<Partial<ReminderConfig>>(path, {}) };
  invariant(Number.isFinite(c.lead_minutes) && c.lead_minutes > 0 && c.lead_minutes <= 60, "lead_minutes is between 1 and 60");
  invariant(Array.isArray(c.watch), "watch is a list of { name, pattern }");
  return c;
}
const statePathFor = () => statePath("event-reminders.json");
/** The job that already texts this reminder, when one does (a one-shot backstop). */
export const textCoveredBy = (key: string, cfg: ReminderConfig): string | null => cfg.text_covered_by?.[key] ?? null;

/** Which watched name an event title is, case and spacing aside ("Team Sync", "Teamsync", "team sync"). */
export function watchedName(summary: string | undefined, watch: Watch[]): string | null {
  for (const w of watch) if (summary && new RegExp(w.pattern, "i").test(summary)) return w.name;
  return null;
}
export const reminderKey = (e: CalEvent): string => `${e.id}@${e.start?.dateTime ?? ""}`;

/** The reminders due in this run: watched, confirmed, timed, not yet started, firing within the window, never fired or freshly claimed. */
export function dueReminders(events: CalEvent[], now: Date, cfg: ReminderConfig, state: Record<string, Claim>): Due[] {
  const out: Due[] = [];
  for (const e of events) {
    const name = watchedName(e.summary, cfg.watch);
    if (!name || e.status === "cancelled" || !e.start?.dateTime) continue;
    const start = new Date(e.start.dateTime), fireAt = new Date(start.getTime() - cfg.lead_minutes * 60_000), key = reminderKey(e);
    if (now.getTime() >= start.getTime() || fireAt.getTime() > now.getTime() + WINDOW_MS) continue;
    const s = state[key];
    if (s?.firedAt || s?.dropped || (s && now.getTime() - Date.parse(s.claimedAt) < CLAIM_TTL_MS)) continue;
    out.push({ key, event: e, name, start, fireAt });
  }
  return out;
}

/** The meeting link: Meet, a conference entry point, or the first web link in the location or the notes, in that order. */
export function joinLink(e: CalEvent): string | null {
  if (e.hangoutLink) return e.hangoutLink;
  const video = e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video" && p.uri)?.uri;
  if (video) return video;
  for (const text of [e.location ?? "", e.description ?? ""]) {
    const links = [...text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map((m) => m[0].replace(/[.,;:!?]+$/, "")); // a sentence's full stop is not part of the link
    const best = links.find((u) => /zoom\.us\/j\/|meet\.google|discord\.(?:gg|com)|teams\.microsoft|riverside|streamyard/i.test(u)) ?? links[0];
    if (best) return best;
  }
  return null;
}
const place = (e: CalEvent): string | null => { const l = (e.location ?? "").trim(); return l && !/^https?:/i.test(l) && l.length <= 40 ? l : null; };
export function clock(start: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(start);
}

/** The text: one emoji, the title in bold, when and where on the next line, the join link last. */
export function reminderText(d: Due, lead: number): string {
  // A link says where; the location field can disagree with it (an event can say Discord and meet on Zoom).
  const where = joinLink(d.event) ? null : place(d.event), when = clock(d.start, d.event.start?.timeZone);
  return textCard({ kind: "calendar", title: `${d.name} starts in ${lead} minutes`, body: [`${when}${where ? ` on ${where}` : ""}. Head over now so you're there when it opens.`], url: joinLink(d.event) ?? undefined });
}
/** The words {{DA_NAME}} says on the call, after "Hi {{PRINCIPAL_NAME}}, it's {{DA_NAME}}, your AI assistant." */
export function callNotice(d: Due, lead: number): string {
  const link = joinLink(d.event), where = link ? null : place(d.event);
  return `Heads up, the ${d.name} starts in ${lead === 5 ? "five" : lead} minutes, at ${clock(d.start, d.event.start?.timeZone)}${where ? `, on ${where}` : ""}. Time to head over.${link ? " I texted you the link." : ""}`;
}

async function gcal(args: string[]): Promise<any> {
  // The calendar reader ships with a private skill: an install without it is refused before any spawn (ISC-1425).
  if (!existsSync(GCAL)) throw new Error(`no calendar reader installed (${GCAL} is absent)`);
  const p = Bun.spawn(["bun", GCAL, ...args, "--json"], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`calendar read failed (exit ${code}): ${err.trim().slice(0, 200)}`);
  return JSON.parse(out);
}
export async function listEvents(cfg: ReminderConfig, from: Date, to: Date): Promise<CalEvent[]> {
  return ((await gcal(["list", "--from", from.toISOString(), "--to", to.toISOString(), "--calendar", cfg.calendar, "--max", "250"])).items ?? []) as CalEvent[];
}
async function stillOn(d: Due, cfg: ReminderConfig): Promise<string | null> {
  try {
    const e = (await gcal(["get", d.event.id, "--calendar", cfg.calendar])) as CalEvent;
    if (e.status === "cancelled") return "cancelled";
    if (!e.start?.dateTime || Date.parse(e.start.dateTime) !== d.start.getTime()) return "moved";
    return null;
  } catch { return null; } // a failed re-read is not a cancellation: send from the listing we already hold
}

/** The text through Vigil's job path as prep class, so it always sends: no daily budget, digest or quiet-hours hold. */
async function sendText(d: Due, text: string): Promise<string> {
  const f = statePath(`event-reminder-${d.key.replace(/[^A-Za-z0-9]/g, "").slice(-24)}.txt`);
  writeFileSync(f, text);
  const p = Bun.spawn(["bun", join(import.meta.dir, "Vigil.ts"), "emit", "--text-file", f, "--source", "event-reminders", "--class", "prep", "--key", `event-reminder:${d.key}`, "--now"], { stdout: "pipe", stderr: "pipe" });
  const [out, , code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  try { return String((JSON.parse(out.trim().split("\n").pop()!) as { outcome?: string }).outcome ?? `exit ${code}`); } catch { return `exit ${code}`; }
}

export async function run(o: { now?: Date; dryRun?: boolean; cfg?: ReminderConfig } = {}): Promise<Array<Record<string, unknown>>> {
  const cfg = o.cfg ?? loadConfig(), now = o.now ?? new Date(), path = statePathFor();
  if (cfg.watch.length === 0) return [];
  const state = readJson<Record<string, Claim>>(path, {});
  const events = await listEvents(cfg, new Date(now.getTime() - 60_000), new Date(now.getTime() + WINDOW_MS + cfg.lead_minutes * 60_000 + 60_000));
  const due = dueReminders(events, now, cfg, state);
  if (o.dryRun) return due.map((d) => ({ name: d.name, start: d.start.toISOString(), fireAt: d.fireAt.toISOString(), text: textCoveredBy(d.key, cfg) ? `covered by ${textCoveredBy(d.key, cfg)}` : reminderText(d, cfg.lead_minutes), call: callNotice(d, cfg.lead_minutes) }));
  const results: Array<Record<string, unknown>> = [];
  for (const d of due) { state[d.key] = { claimedAt: new Date().toISOString() }; }
  if (due.length) writeJson(path, state);
  await Promise.all(due.map(async (d) => {
    const wait = d.fireAt.getTime() - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    const off = await stillOn(d, cfg);
    const fresh = readJson<Record<string, Claim>>(path, {});
    if (off) { fresh[d.key] = { ...fresh[d.key]!, dropped: off }; writeJson(path, fresh); results.push({ name: d.name, dropped: off }); return; }
    const covered = textCoveredBy(d.key, cfg);
    const notice = callNotice(d, cfg.lead_minutes);
    const [text, call] = await Promise.all([covered ? Promise.resolve(`covered by ${covered}`) : sendText(d, reminderText(d, cfg.lead_minutes)), callPrincipal(notice)]);
    try { recordCall(call, { key: d.key, what: d.name, notice }); } catch (err) { console.error(`call record refused: ${String(err).slice(0, 160)}`); }
    const after = readJson<Record<string, Claim>>(path, {});
    after[d.key] = { ...after[d.key]!, firedAt: new Date().toISOString(), text, call };
    writeJson(path, after);
    results.push({ name: d.name, start: d.start.toISOString(), text, reached: call.reached, attempts: call.attempts.map((a) => a.result) });
  }));
  return results;
}

if (import.meta.main) {
  const args = process.argv.slice(2), flag = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
  const cmd = args[0] ?? "run";
  if (cmd === "run") {
    const now = flag("now") ? new Date(flag("now")!) : undefined;
    invariant(!now || !Number.isNaN(now.getTime()), "--now is an ISO time");
    const r = await run({ now, dryRun: args.includes("--dry-run") });
    console.log(JSON.stringify({ ok: true, fired: r }));
  } else if (cmd === "upcoming") {
    const cfg = loadConfig(), now = new Date(), days = Number(flag("days") ?? 45);
    const events = await listEvents(cfg, now, new Date(now.getTime() + days * 86_400_000));
    const list = events.filter((e) => watchedName(e.summary, cfg.watch) && e.status !== "cancelled" && e.start?.dateTime).map((e) => ({ name: watchedName(e.summary, cfg.watch), start: e.start!.dateTime, remindAt: new Date(Date.parse(e.start!.dateTime!) - cfg.lead_minutes * 60_000).toISOString(), link: !!joinLink(e) }));
    console.log(JSON.stringify(list, null, 2));
  } else { console.error("usage: EventReminders.ts run [--dry-run] [--now ISO] | upcoming [--days N]"); process.exit(2); }
}

#!/usr/bin/env bun
import { PRIVATE_SKILL_NAMES } from "../CodeDataBoundary.ts";
import { invariant } from "../Invariant.ts";
import { inQuietHours } from "../QuietHours.ts";
import { PREP_DEFAULTS, SPAN_WITHHELD, WITHHELD_NOTE, withholdSpans, fenceNotice, findingLine, gcSent, hasSenderText, newFenceNonce, organizedByPrincipal, sealFindings, selectDue, senderText, type InviteText, type PrepConfig } from "./MeetingPrep.ts";
import { imessageFindings, readInbox, readThreads, type InboxRow, type Threads } from "./Messages.ts";
import { splitByPlace } from "../../LOCATION/Plans.ts";
import { readSentTexts, type SentText } from "../Told.ts";
/**
 * Heartbeat Tick — the deterministic fast-loop check for the heartbeat agent job.
 *
 * Runs every 10 minutes as the pre-script of the `heartbeat` job (AgentJob.ts,
 * scheduled by the heartbeat Workflow). Spends ZERO model tokens: it does cheap
 * local/API checks and emits a wake-gate JSON line as its final stdout line.
 * `{"wakeAgent": false}` skips the LLM entirely (AgentJob's wake-gate contract);
 * any findings wake the agent with the findings injected as context.
 *
 * Checks (each deterministic, each stateful under $HEARTBEAT_STATE_DIR):
 *   1. Calendar — UPCOMING_EVENT once per event in the lookahead, and MEETING_PREP_DUE once per
 *      meeting with the configured people starting 2–20 minutes out (MeetingPrep.ts). A calendar
 *      read that came back degraded (an unreadable account or calendar) is reported in TICK_ERRORS.
 *      Invite text is written by whoever sent the invite, and the agent this wakes holds tools, so
 *      it reaches that agent only fenced as data with this run's random nonce (MeetingPrep.ts
 *      sealFindings, announced by an INVITE_TEXT_FENCE line), a description only from an invite
 *      the principal organized, and none of it at all unless the job runs with LIFEOS_NO_OUTBOUND=1
 *      (the agent inherits that environment, so nothing it does reaches anyone but the principal).
 *   2. Time-sensitive queue — items enqueued by slower jobs, due now, unless that job already texted the item.
 *   3. Location (optional) — public-venue daemon-update candidates, off by default.
 *   4. iMessages (optional) — new inbound texts from the Messages reader inbox (Messages.ts).
 *
 * Important-mail alerts are not a check here: JobGate.ts new-mail owns them.
 *
 * Quiet hours (QuietHours.ts, the principal's current zone) hold the wake, not the work: a calendar or
 * queue finding made inside them is marked sent as usual, ledgered, and kept in held-findings.json, then
 * delivered once on the first tick after they end. An iMessage finding is not marked: the cursor stays
 * put, so the same rows are found again on that first tick (their text is never copied into a state file).
 *
 * Config: $LIFEOS_ROOT/LIFEOS/USER/CONFIG/heartbeat.json (personal, never in code).
 * Non-interrupt findings are also appended to ledger.jsonl for the morning brief.
 *
 * The logic is exported (`runTick` and its pure parts); the script body runs only as the entry point.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "fs";
import { dirname, join } from "path";
import { spawnSync } from "child_process";
import { getClaudeDir } from "../Paths.ts";

const LIFEOS_ROOT = process.env.LIFEOS_ROOT || getClaudeDir();
// HEARTBEAT_STATE_DIR: set by the AgentJob runner from agent-jobs.json (`{{STATE}}/heartbeat`);
// absent → the same directory, so a manual run shares the scheduled job's state.
const STATE_DIR = process.env.HEARTBEAT_STATE_DIR || join(LIFEOS_ROOT, "LIFEOS", "USER", "MEMORY", "STATE", "agent-jobs", "heartbeat");
const CONFIG_PATH = join(LIFEOS_ROOT, "LIFEOS", "USER", "CONFIG", "heartbeat.json");

export interface Config {
  calendar: { lookaheadMinutes: number };
  meetingPrep: PrepConfig;
  location: { enabled: boolean };
  imessage?: { enabled: boolean };
}

export const DEFAULTS: Config = {
  calendar: { lookaheadMinutes: 90 },
  meetingPrep: PREP_DEFAULTS,
  location: { enabled: false },
};

export function loadJson<T>(path: string, fallback: T): T {
  try {
    if (!existsSync(path)) return fallback;
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    if (Array.isArray(fallback)) return (Array.isArray(parsed) ? parsed : fallback) as T;
    return { ...fallback, ...parsed };
  } catch {
    return fallback;
  }
}

function saveJson(path: string, data: unknown) {
  const text = JSON.stringify(data, null, 2);
  invariant(typeof text === "string", `heartbeat state ${path} is not JSON-serializable`);
  writeFileSync(path, text);
}

function run(cmd: string, args: string[]): { ok: boolean; stdout: string } {
  const r = spawnSync(cmd, args, { encoding: "utf-8", timeout: 30_000 });
  return { ok: r.status === 0, stdout: r.stdout || "" };
}

/** A finding made inside quiet hours, kept until the first tick after they end. */
export interface HeldFinding { finding: string; heldAt: string }

const DEGRADED_CLIP = 200;

/** TICK_ERRORS entries for the `degraded` array gcal.ts list prints: calendars or accounts it could not read. */
export function calendarDegraded(parsed: unknown): string[] {
  const degraded = (parsed as { degraded?: unknown } | null)?.degraded;
  if (!Array.isArray(degraded) || !degraded.length) return [];
  // The calendar names and reasons come back from the calendar service, so they are marked as outside text.
  return [`calendar degraded: ${senderText(degraded.map((d) => String(d).slice(0, DEGRADED_CLIP)).join("; "), 1000)}`];
}

/** Text from an outside source as one line: any run of whitespace becomes one space, and the private span marks only the calendar check writes are dropped. Pure. */

/**
 * UPCOMING_EVENT and MEETING_PREP_DUE findings for `events`, in emission order, with sender text marked for sealing
 * (or withheld). Mutates `prepSent` and `briefSent` (the once-only marks) and drops entries older than 7 days; the
 * caller persists both.
 */
export function calendarFindings(events: any[], now: Date, prepCfg: PrepConfig, prepSent: Record<string, string>, briefSent: Record<string, string>, inviteText: InviteText): string[] {
  const findings: string[] = [];
  for (const ev of selectDue(events, now, prepCfg, briefSent)) findings.push(findingLine(ev, now, prepCfg, inviteText));
  gcSent(briefSent, now);
  for (const ev of events) {
    if (ev.status === "cancelled" || !ev.start?.dateTime) continue; // skip all-day
    if (prepSent[ev.id]) continue;
    const start = new Date(ev.start.dateTime);
    if (!Number.isFinite(start.getTime())) continue;
    const startsIn = Math.round((start.getTime() - now.getTime()) / 60_000);
    const when = `starts in ${startsIn}m (${start.toISOString()})`;
    // Every field but the time is written by whoever sent the invite: each is one marked span on this one line (sealed
    // with the run's nonce on the way out), the notes only from an invite the principal organized.
    findings.push(
      inviteText === "withheld"
        ? `UPCOMING_EVENT: ${when} · ${ev.attendees?.length ?? 0} attendees · ${WITHHELD_NOTE}`
        : `UPCOMING_EVENT: ${senderText(ev.summary, 200) || "(untitled)"} ${when}` +
          (ev.attendees?.length ? ` · attendees: ${ev.attendees.map((a: any) => senderText(a.email ?? "?", 254)).join(", ")}` : "") +
          (ev.location ? ` · location: ${senderText(ev.location, 200)}` : "") +
          (ev.description && organizedByPrincipal(ev, prepCfg) ? ` · notes: ${senderText(ev.description, 300)}` : ""),
    );
    prepSent[ev.id] = now.toISOString(); // optimistic: guarantees no duplicate-prep spam
  }
  // GC entries older than 7 days
  for (const [id, ts] of Object.entries(prepSent))
    if (now.getTime() - new Date(ts).getTime() > 7 * 86_400_000) delete prepSent[id];
  return findings;
}

/**
 * QUEUE_DELIVERY findings for items due now; marks them delivered. `kept` is the queue to persist when `save` is true.
 * An item its own job already texted (`toldBy`: that job's sent log holds a text from after the item was made) is
 * marked delivered and not offered, so the heartbeat is never woken to repeat a text; an item no text covers is
 * still delivered, which keeps the queue the way a failed or silent job run never loses its news.
 */
export function queueFindings(queue: any[], now: Date, toldBy?: (item: any) => boolean): { findings: string[]; kept: any[]; save: boolean } {
  const findings: string[] = [];
  let dirty = false;
  for (const item of queue) {
    if (item.delivered || new Date(item.dueAt) > now) continue;
    if (toldBy?.(item)) { item.delivered = now.toISOString(); item.alreadyTold = true; dirty = true; continue; }
    // The message can carry text an outside source wrote: marked as sender text, so it is fenced or withheld like an invite.
    findings.push(`QUEUE_DELIVERY: [${senderText(item.source, 100)}] ${senderText(item.message, 1000)}`);
    item.delivered = now.toISOString();
    dirty = true;
  }
  const kept = queue.filter((i) => !i.delivered || now.getTime() - new Date(i.delivered).getTime() < 7 * 86_400_000);
  return { findings, kept, save: dirty || kept.length !== queue.length };
}

/**
 * Quiet hours hold the wake, never the finding. Inside them `durable` findings (already marked sent by their
 * check) join `held`; outside them the held ones come out first, once, stamped with when they were held, and
 * `held` empties.
 */
export function deliveryPlan(held: HeldFinding[], durable: string[], quiet: boolean, now: Date): { release: string[]; held: HeldFinding[] } {
  if (quiet) return { release: [], held: [...held, ...durable.map((finding) => ({ finding, heldAt: now.toISOString() }))] };
  return { release: [...held.map((h) => `${h.finding} · held_since=${h.heldAt}`), ...durable], held: [] };
}

function saveHeld(path: string, held: HeldFinding[]) {
  invariant(
    held.every((h) => typeof h.finding === "string" && h.finding.length > 0 && !Number.isNaN(Date.parse(h.heldAt))),
    "held-findings.json entries need a finding and a valid heldAt",
  );
  saveJson(path, held);
}

function loadHeld(path: string): HeldFinding[] {
  return loadJson<HeldFinding[]>(path, []).filter((h) => typeof h?.finding === "string" && h.finding.length > 0 && !Number.isNaN(Date.parse(h.heldAt)));
}

export interface TickDeps {
  now: Date;
  stateDir: string;
  cfg: Config;
  /** True inside the principal's quiet hours (QuietHours.ts). */
  quiet: boolean;
  /** Reads the calendar window as gcal.ts list prints it; null when the calendar tool is not installed. */
  calendar: ((fromIso: string, toIso: string) => { ok: boolean; stdout: string }) | null;
  /** The events he is where he can attend (Location ISA ISC-171). */
  splitHere: (events: any[], now: Date) => Promise<any[]>;
  inbox: () => InboxRow[];
  threads: () => Threads;
  /** True when the job that queued `item` has already texted it (see queueFindings); absent means no queue item is ever dropped. */
  toldBy?: (item: any) => boolean;
  /**
   * True when this tick runs with LIFEOS_NO_OUTBOUND=1, the environment the woken agent inherits from the same job, so
   * its tools reach no one but the principal. Only then does any invite text ride in a finding (MeetingPrep InviteText).
   */
  noOutbound: boolean;
  /** This run's fence nonce; a fresh random one when absent. */
  nonce?: string;
}

/** One tick: updates the state under `stateDir` and returns the stdout lines (findings, then the wake-gate JSON). */
export async function runTick(deps: TickDeps): Promise<string[]> {
  const { now, stateDir, cfg, quiet } = deps;
  const nonce = deps.nonce ?? newFenceNonce();
  const inviteText: InviteText = deps.noOutbound ? "fenced" : "withheld";
  const ledgerPath = join(stateDir, "ledger.jsonl");
  const durable: string[] = []; // marked sent by their check, so quiet hours must hold them
  const transient: string[] = []; // re-derived each tick, never marked
  const errors: string[] = [];
  mkdirSync(stateDir, { recursive: true });

  // ── 1. Calendar lookahead ──────────────────────────────────────────────
  const prepPath = join(stateDir, "prep-sent.json");
  const prepSent = loadJson<Record<string, string>>(prepPath, {});
  const briefPath = join(stateDir, "meeting-prep-sent.json");
  const briefSent = loadJson<Record<string, string>>(briefPath, {});
  const prepCfg: PrepConfig = { ...PREP_DEFAULTS, ...cfg.meetingPrep };
  // The calendar tool ships only with the private calendar skill — absent on a
  // public install, which is an unconfigured leg to skip, never a per-tick error.
  if (deps.calendar) {
    const to = new Date(now.getTime() + cfg.calendar.lookaheadMinutes * 60_000);
    const r = deps.calendar(now.toISOString(), to.toISOString());
    if (r.ok) {
      try {
        const parsed = JSON.parse(r.stdout);
        // A calendar gcal could not read is a gap in what follows, not an empty calendar.
        errors.push(...calendarDegraded(parsed));
        // Only events where he is: a calendar entry in a place he is not at and cannot reach in time
        // (a trip he cancelled) is never an upcoming event or a prep nudge (Location ISA ISC-171).
        const events = await deps.splitHere((parsed.items || []) as any[], now);
        durable.push(...calendarFindings(events, now, prepCfg, prepSent, briefSent, inviteText));
      } catch (e) {
        errors.push(`calendar parse failed (${(e as Error)?.name ?? "error"})`);
      }
    } else errors.push("calendar query failed");
  }

  // ── 2. Time-sensitive queue (fed by slower jobs, e.g. artist scanner) ──
  const queuePath = join(stateDir, "queue.json");
  const queue = loadJson<any[]>(queuePath, []);
  {
    const q = queueFindings(queue, now, deps.toldBy);
    durable.push(...q.findings);
    if (q.save) saveJson(queuePath, q.kept);
  }

  // ── 3. Location → public daemon update (off until plumbing exists) ─────
  if (cfg.location.enabled) {
    const locPath = join(stateDir, "location.json");
    const loc = loadJson<any>(locPath, null as any);
    if (loc?.updatedAt && now.getTime() - new Date(loc.updatedAt).getTime() < 20 * 60_000)
      transient.push(`LOCATION_CANDIDATE: ${senderText(JSON.stringify(loc), 1000)} — evaluate against venue allowlist before any daemon update`);
  }

  // ── 4. iMessages (from the Full-Disk-Access reader's inbox, never chat.db) ──
  // Text goes to the model only; the ledger gets metadata (see Messages.ts).
  // Inside quiet hours the cursor stays put, so the texts are found again on the first tick after them.
  const imPath = join(stateDir, "imessage-cursor.json");
  const imFindings: string[] = [];
  const privateLedger: string[] = [];
  if (cfg.imessage?.enabled) {
    // Texts are written by whoever sent them: fenced like invite text when this run cannot act outward, else withheld.
    const wrap = deps.noOutbound ? (s: string) => senderText(s, 1000) : () => SPAN_WITHHELD;
    const im = imessageFindings(deps.inbox(), loadJson<{ rowid: number }>(imPath, { rowid: -1 }).rowid, deps.threads(), wrap);
    if (!(quiet && im.findings.length)) {
      imFindings.push(...im.findings);
      privateLedger.push(...im.ledger);
      saveJson(imPath, { rowid: im.cursor });
    }
  }

  // ── Persist state, emit findings + wake gate ───────────────────────────
  saveJson(prepPath, prepSent);
  saveJson(briefPath, briefSent);

  const heldPath = join(stateDir, "held-findings.json");
  const heldBefore = loadHeld(heldPath);
  const plan = deliveryPlan(heldBefore, durable, quiet, now);
  if (plan.held.length || heldBefore.length) saveHeld(heldPath, plan.held);
  // Delivery re-checks the outbound restriction: a held finding marked by an earlier run releases no sender text here
  // unless this run cannot act outward either.
  const gate = (l: string) => (deps.noOutbound ? l : withholdSpans(l));
  const raw = [...plan.release, ...transient, ...imFindings].map(gate);
  // Error text can quote what a calendar or tool sent back, so it is marked, fenced or withheld like any finding.
  const errLine = errors.length ? gate(`TICK_ERRORS (report only if persistent): ${errors.join(" | ")}`) : "";
  // Sender text goes out only inside this run's fence, announced first; a held finding is sealed by the run that delivers it.
  const errFenced = hasSenderText(errLine);
  const findings = raw.some(hasSenderText) ? [...(errFenced ? [] : [fenceNotice(nonce)]), ...sealFindings(raw, nonce)] : raw;

  // Held findings were ledgered when they were made; only this tick's own are written now.
  for (const f of sealFindings([...[...durable, ...transient].filter((x) => !x.startsWith("IMESSAGE:")), ...privateLedger], nonce))
    appendFileSync(ledgerPath, JSON.stringify({ ts: now.toISOString(), finding: f }) + "\n");

  const lines: string[] = [];
  if (errLine) lines.push(errFenced ? `${fenceNotice(nonce)}\n${sealFindings([errLine], nonce)[0]}` : errLine);

  if (findings.length && !quiet) {
    lines.push(findings.join("\n"));
    lines.push(JSON.stringify({ wakeAgent: true }));
  } else {
    if (quiet && (durable.length || transient.length))
      appendFileSync(ledgerPath, JSON.stringify({ ts: now.toISOString(), finding: "QUIET_HOURS_HELD: findings held for morning brief" }) + "\n");
    lines.push(JSON.stringify({ wakeAgent: false }));
  }
  return lines;
}

/**
 * A queue item names the job that made it in `source`; that job's own sent log (`<jobs dir>/<source>/sent.jsonl`,
 * written by AgentJob after a send) says whether it already texted the item: a text sent at or after the item's `created`.
 */
export function queueItemToldBy(sent: SentText[] = readSentTexts(dirname(STATE_DIR))): (item: any) => boolean {
  return (item) => {
    const created = Date.parse(item?.created ?? "");
    return typeof item?.source === "string" && Number.isFinite(created) && sent.some((s) => s.origin === item.source && Date.parse(s.ts) >= created);
  };
}

if (import.meta.main) {
  const now = new Date();
  const cfg = loadJson<Config>(CONFIG_PATH, DEFAULTS);
  const gcalTool = join(LIFEOS_ROOT, "skills", PRIVATE_SKILL_NAMES.calendar, "Tools", "gcal.ts");
  const lines = await runTick({
    now,
    stateDir: STATE_DIR,
    cfg,
    quiet: inQuietHours(now, CONFIG_PATH),
    calendar: existsSync(gcalTool)
      ? (from, to) => run("bun", [gcalTool, "list", "--from", from, "--to", to, "--max", "50"])
      : null,
    splitHere: async (events, at) => (await splitByPlace(events, at)).here as any[],
    inbox: readInbox,
    threads: readThreads,
    toldBy: queueItemToldBy(),
    // Sender text rides only when the woken turn can neither send (LIFEOS_NO_OUTBOUND=1) nor reach past its job's closed
    // tool contract (LIFEOS_AGENT_CONTRACT=closed, set by AgentJob only for a job with an allow contract).
    noOutbound: process.env.LIFEOS_NO_OUTBOUND === "1" && process.env.LIFEOS_AGENT_CONTRACT === "closed",
  });
  for (const line of lines) console.log(line);
}

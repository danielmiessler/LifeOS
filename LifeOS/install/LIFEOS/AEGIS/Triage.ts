#!/usr/bin/env bun
/**
 * Triage — Aegis looks at every security alarm before the principal has to (Aegis ISA F7, ISC-47..55).
 *
 * Vigil's tick hands each high or critical `security` event (not Aegis's own, not a self-test) to the
 * `aegis-triage` workflow as the event `vigil.security`, id = the alarm id. That workflow runs `Triage.ts run`
 * with the alarm on stdin. Triage reads only our own records for anything that touched the alarm's resource
 * inside its window:
 *   - the Workflows ledger: runs that overlap the window, and the files each run wrote in its window
 *     (its definition's working directory and that directory's Logs/) that name the resource;
 *   - Claude Code session transcripts (main sessions and subagents): tool calls and results timestamped
 *     inside the window that name the resource, or failing that touch the same resource class.
 * The verdict is `ours` (something named the resource), `likely-ours` (something touched the class but never
 * named it) or `unknown`. It reaches the principal as one Replay `writeEvent` (source aegis), which Vigil routes
 * to a text; an unknown alarm also opens a security incident whose outside copies carry only id, kind and state.
 *
 * Deterministic code end to end (ISC-53): alarm fields are attacker-reachable text, so nothing here passes them
 * to a model, and the resource name is used only after it matches a strict pattern. Triage never contains,
 * rotates, deletes or sends anything else (ISC-52). The evidence goes to a local 0600 log, never off the machine.
 *
 *   bun LIFEOS/AEGIS/Triage.ts run [--dry-run] [--json] < alarm.json   triage one alarm (the workflow step)
 *   bun LIFEOS/AEGIS/Triage.ts replay <alarm-id> [--json]               dry-run triage of a past alarm from Vigil's logs
 *
 * Triage takes only an alarm that names a resource it can check (ISC-501): a decoy R2, D1 or KV, a canary tripwire's
 * bait, or the canary's decoy mailbox or account audit log, each named by its own alert id (ISC-502). Any other alarm keeps its own Vigil routing and opens no incident here. A test alarm (`meta.test === true` from an
 * allowlisted internal emitter, never inferred from words or keys) names no resource, so it is never taken. See isTestAlarm.
 *
 * @version 1.3.0.0
 */
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { invariant } from "../TOOLS/Invariant";

export type ResourceClass = "r2" | "d1" | "kv" | "tripwire" | "mailbox" | "audit";
export interface Resource { cls: ResourceClass; name: string }
export interface Alarm { id: string; source: string; ts: string; kind: string; severity: string; title: string; summary?: string; ref?: string | null; dedup_key?: string; meta?: Record<string, unknown> }
export interface Window { start: Date; end: Date }
export interface Match { kind: "workflow" | "session"; id: string; label: string; at: string; strength: "named" | "class"; where: string }
export type VerdictKind = "ours" | "likely-ours" | "unknown";
export interface Verdict { alarm_id: string; resource: Resource | null; window: { start: string; end: string }; verdict: VerdictKind; matches: Match[]; incident: string | null; event_id: string | null }

/** A name a Cloudflare bucket, database or namespace can carry, and nothing a shell or regex could misread. */
const NAME_RE = /^[a-z0-9][a-z0-9._-]{1,62}$/;
/** The canary's titles: "decoy R2 <bucket>: …", "decoy D1 <db>: …", "decoy KV <namespace>: …". */
const TITLE_RE = /^decoy (R2|D1|KV) ([a-z0-9][a-z0-9._-]{1,62}):/;
/**
 * ISC-501: the canary's bait-URL hit (meta.class "tripwire"), titled "Tripwire: <bait label>: <METHOD> <path>". The canary
 * raises it only when the path is one of its own bait tokens, so the path's hex segment (8 to 32 hex characters, the part
 * the seed generates) names exactly one planted bait: a URL or an API base and key planted in a decoy file, mail or sheet.
 */
const TRIPWIRE_TITLE_RE = /^Tripwire: [^\n]{1,100}: \S{1,20} (\/[A-Za-z0-9._\/-]{1,100})$/;
const TRIPWIRE_TOKEN_RE = /^[0-9a-f]{8,32}$/;
/**
 * ISC-502: the canary's decoy-mailbox hit (meta.class "mailbox", titled "Decoy mailbox: …") and its Cloudflare audit-log hit
 * (meta.class "audit", titled "Cloudflare account audit log: …": a decoy changed, a member added, a token created). Neither
 * carries a planted token, so the resource is named by the alert's own id from its ref ("pentest-canary:alert/<16 hex>"), which
 * nothing of ours can name before the alarm exists. Every real hit of these classes therefore opens an incident.
 */
const CANARY_ALERT_REF_RE = /^pentest-canary:alert\/([0-9a-f]{16})$/;
const CANARY_TITLE_PREFIX: Record<"mailbox" | "audit", string> = { mailbox: "Decoy mailbox: ", audit: "Cloudflare account audit log: " };
/**
 * What touching a resource class looks like in a command or a log line, when the name itself never appears. A tripwire has
 * no class: nothing of ours follows bait as routine, so only a run or session that named that exact bait explains a hit, and
 * anything less leaves the verdict unknown, which opens the incident.
 */
const CLASS_RE: Record<ResourceClass, RegExp | null> = {
  r2: /\br2\b|R2Mirror|ListObjects|r2\.cloudflarestorage|s3api/i,
  d1: /\bd1\b|D1Export|\/d1\/database/i,
  kv: /\bkv\b|kv:namespace|\/storage\/kv\//i,
  tripwire: null,
  // ISC-502: a class match makes a verdict "likely ours", which opens no incident, so these classes have none: a session that
  // happened to touch tokens or mail must never hide a member added or a token minted by someone else.
  mailbox: null,
  audit: null,
};
const classTouch = (cls: ResourceClass, text: string): boolean => CLASS_RE[cls]?.test(text) ?? false;
/** How far before the alarm's own timestamp a touch can sit: the canary polls analytics on a lag. */
export const LOOKBACK_MS = 60 * 60_000;
/** A tool result or log write lands a little after the call that caused it. */
const SLACK_MS = 2 * 60_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** The fields of an event triage reads to decide whether to take it. Vigil hands the whole event; tests may hand less. */
export type AlarmHead = Pick<Alarm, "source" | "kind" | "severity"> & Partial<Pick<Alarm, "title" | "summary" | "ref" | "dedup_key">> & { meta?: Record<string, unknown> | null };

/**
 * The internal emitters whose alarms may say they are tests. Each builds its event's `meta` from its own literal fields and
 * never copies outside data into it: `achilles` (TOOLS/AchillesRemediate.ts: the open-critical reminder,
 * escalation and run line, whose spread `extra` is string-valued so it can never hold a boolean `test`; VIGIL/adapters/achilles.ts
 * sets no meta) and `relay` (RELAY/bridge/record.ts `raise`, the only relay emitter). A source not listed here can never
 * mark an alarm a test, whatever its meta says.
 */
const TEST_EMITTERS: ReadonlySet<string> = new Set(["achilles", "relay"]);

/**
 * Whether an alarm is a test (proposed Aegis ISC-56): `meta.test === true` from an emitter on TEST_EMITTERS, and nothing
 * else. Alarm words, refs and keys never count: one outside record can fill all of them (a host or URL carrying "test", a
 * quoted title ending "(test)"), so reading them would let a real alarm vanish. An alarm naming a resource triage can check
 * (a canary decoy) is never a test; a canary self-test says so through `meta.selftest`.
 */
export function isTestAlarm(e: AlarmHead): boolean {
  if (resourceOf({ title: e.title ?? "", meta: e.meta ?? undefined, ref: e.ref }) !== null) return false;
  return e.meta?.test === true && TEST_EMITTERS.has(e.source);
}

/**
 * ISC-47, ISC-54, ISC-500, ISC-501: which events triage takes. Vigil's tick calls this after it has routed the alarm, so
 * whatever this answers, the alarm's own text, digest or Pulse row has already gone out. Triage asks one question, "did
 * something of ours touch this resource in the window?", so an alarm that names no resource triage can check (resourceOf
 * null) is not taken from any source: there is nothing to match, and the incident it would open could never be worked.
 * A test alarm is resourceless by definition (isTestAlarm), so it is never taken either.
 */
export function isTriageable(e: AlarmHead): boolean {
  if (e.kind !== "security" || (e.severity !== "high" && e.severity !== "critical")) return false;
  if (e.source === "aegis" || e.source === "vigil" || e.source.startsWith("advocate-")) return false;
  if (e.meta?.selftest === true || e.meta?.shadow === true) return false;
  return resourceOf({ title: e.title ?? "", meta: e.meta ?? undefined, ref: e.ref }) !== null;
}

/** ISC-53, ISC-501: the resource, only when it matches the strict pattern. Anything else is no resource. */
export function resourceOf(alarm: Pick<Alarm, "title" | "meta"> & { ref?: string | null }): Resource | null {
  const m = TITLE_RE.exec(alarm.title ?? "");
  if (m) return { cls: m[1]!.toLowerCase() as ResourceClass, name: m[2]! };
  if (alarm.meta?.class === "tripwire") {
    const path = TRIPWIRE_TITLE_RE.exec(alarm.title ?? "")?.[1];
    const token = path?.split("/").find((seg) => TRIPWIRE_TOKEN_RE.test(seg));
    return token ? { cls: "tripwire", name: token } : null;
  }
  if (alarm.meta?.class === "mailbox" || alarm.meta?.class === "audit") {
    const cls = alarm.meta.class;
    if (!(alarm.title ?? "").startsWith(CANARY_TITLE_PREFIX[cls])) return null;
    const id = CANARY_ALERT_REF_RE.exec(alarm.ref ?? "")?.[1];
    return id ? { cls, name: id } : null;
  }
  const cls = alarm.meta?.class, name = alarm.meta?.resource;
  if ((cls === "r2" || cls === "d1" || cls === "kv") && typeof name === "string" && NAME_RE.test(name)) return { cls, name };
  return null;
}

export function windowOf(alarm: Pick<Alarm, "ts">): Window {
  const end = new Date(alarm.ts);
  invariant(Number.isFinite(end.getTime()), `alarm ts "${alarm.ts}" is a time`);
  return { start: new Date(end.getTime() - LOOKBACK_MS), end: new Date(end.getTime() + SLACK_MS) };
}

const inWindow = (t: number, w: Window): boolean => t >= w.start.getTime() && t <= w.end.getTime();

/* ── Workflows ledger ──────────────────────────────────────────────────── */

export interface RunLine { run_id: string; workflow: string; definition_path?: string; started_at: string; finished_at?: string; status?: string }

/** Reads the ledger backward in 4 MB chunks until a chunk holds a run that started 24 h before the window, so a 300 MB ledger costs a few MB. */
export function runsInWindow(ledger: string, w: Window): RunLine[] {
  if (!existsSync(ledger)) return [];
  const size = statSync(ledger).size, fd = openSync(ledger, "r"), out: RunLine[] = [], floor = w.start.getTime() - 24 * 3_600_000;
  try {
    let pos = size, carry = "", done = false;
    while (pos > 0 && !done) {
      const len = Math.min(4 * 1024 * 1024, pos); pos -= len;
      const buf = Buffer.alloc(len); readSync(fd, buf, 0, len, pos);
      const text = buf.toString("utf8") + carry, lines = text.split("\n");
      carry = pos > 0 ? lines.shift() ?? "" : "";
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!; if (!line.startsWith("{")) continue;
        let r: RunLine; try { r = JSON.parse(line); } catch { continue; }
        if (!r.run_id || !r.started_at) continue;
        const s = Date.parse(r.started_at), f = r.finished_at ? Date.parse(r.finished_at) : Date.now();
        // The ledger is appended as runs finish, so it is only roughly in start order: an old line ends the scan after this chunk, not mid-chunk.
        if (s < floor) { done = true; continue; }
        if (s <= w.end.getTime() && f >= w.start.getTime()) out.push(r);
      }
    }
  } finally { closeSync(fd); }
  return [...new Map(out.map((r) => [r.run_id, r])).values()];
}

/** The directories a run works in: absolute or $HOME-relative paths its definition's argv names. */
export function runDirs(definitionText: string, home = homedir()): string[] {
  const dirs = new Set<string>();
  for (const m of definitionText.matchAll(/(?:\$HOME|~)(\/[A-Za-z0-9._\/-]+)|(?<![A-Za-z0-9._$~-])(\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g)) {
    const p = m[1] ? join(home, m[1]) : m[2]!;
    for (const cand of [p, dirname(p)]) { try { if (statSync(cand).isDirectory()) { dirs.add(cand); break; } } catch { /* not a path on this machine */ } }
  }
  // Never the home directory, a system directory or a whole tree root: only a project-sized directory is scanned.
  return [...dirs].filter((d) => d !== home && d.split("/").length > 4 && !/^\/(usr|opt|bin|sbin|etc|System|Library|private\/etc)(\/|$)/.test(d));
}

/** The text files directly in a directory or its Logs/ last written inside a span, log files first. */
function filesWritten(dir: string, w: Window): string[] {
  const out: string[] = [];
  for (const d of [dir, join(dir, "Logs"), join(dir, "logs")]) {
    let names: string[]; try { names = readdirSync(d); } catch { continue; }
    for (const n of names) {
      const p = join(d, n); let st: ReturnType<typeof statSync>; try { st = statSync(p); } catch { continue; }
      if (!st.isFile() || st.size > MAX_FILE_BYTES || !/\.(log|txt|json|jsonl|md)$/.test(n)) continue;
      if (inWindow(st.mtimeMs, w)) out.push(p);
    }
  }
  return out.sort((a, b) => Number(!a.endsWith(".log")) - Number(!b.endsWith(".log")));
}

export function runEvidence(run: RunLine, r: Resource, w: Window, artifactsDir: string): Match | null {
  const label = `workflow ${run.workflow} (run ${run.started_at.slice(11, 16)}–${(run.finished_at ?? "now").slice(11, 16)} UTC)`;
  const files: string[] = [];
  const art = join(artifactsDir, run.run_id);
  try { for (const n of readdirSync(art)) files.push(join(art, n)); } catch { /* no artifacts */ }
  // A file counts for this run only when the run itself was running as it was written, so two runs sharing a directory never share a file.
  const span: Window = { start: new Date(Math.max(Date.parse(run.started_at), w.start.getTime() - 24 * 3_600_000)), end: new Date((run.finished_at ? Date.parse(run.finished_at) : Date.now()) + SLACK_MS) };
  if (run.definition_path && existsSync(run.definition_path)) for (const d of runDirs(readFileSync(run.definition_path, "utf8"))) files.push(...filesWritten(d, span));
  let classHit: string | null = null;
  for (const f of files) {
    let text: string; try { text = readFileSync(f, "utf8"); } catch { continue; }
    if (text.includes(r.name)) return { kind: "workflow", id: run.run_id, label, at: run.started_at, strength: "named", where: f };
    if (!classHit && classTouch(r.cls, text)) classHit = f;
  }
  return classHit ? { kind: "workflow", id: run.run_id, label, at: run.started_at, strength: "class", where: classHit } : null;
}

/* ── Session transcripts ───────────────────────────────────────────────── */

function* transcriptFiles(root: string, w: Window): Generator<string> {
  const stack = [root];
  while (stack.length) {
    const d = stack.pop()!; let names: string[]; try { names = readdirSync(d); } catch { continue; }
    for (const n of names) {
      const p = join(d, n); let st: ReturnType<typeof statSync>; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { stack.push(p); continue; }
      // A file last written before the window cannot hold a line inside it; one born after it ended cannot either.
      if (n.endsWith(".jsonl") && st.mtimeMs >= w.start.getTime() && st.birthtimeMs <= w.end.getTime()) yield p;
    }
  }
}

const prefixes = (w: Window): string[] => {
  const out = new Set<string>();
  for (let t = w.start.getTime() - 3_600_000; t <= w.end.getTime() + 3_600_000; t += 3_600_000) out.add(`"timestamp":"${new Date(t).toISOString().slice(0, 13)}`);
  return [...out];
};

/** The words a transcript line carries in a tool call's input or a tool result, nothing else. */
function toolText(line: any): string {
  const parts: string[] = [];
  for (const c of line?.message?.content ?? []) {
    if (c?.type === "tool_use") parts.push(JSON.stringify(c.input ?? {}));
    else if (c?.type === "tool_result") parts.push(typeof c.content === "string" ? c.content : JSON.stringify(c.content ?? ""));
  }
  return parts.join("\n");
}

export function sessionEvidence(root: string, r: Resource, w: Window): Match[] {
  const out = new Map<string, Match>(), hours = prefixes(w);
  for (const f of transcriptFiles(root, w)) {
    let text: string; try { text = readFileSync(f, "utf8"); } catch { continue; }
    if (!hours.some((h) => text.includes(h))) continue;
    const sub = basename(dirname(f)) === "subagents";
    const session = sub ? basename(dirname(dirname(f))) : basename(f, ".jsonl");
    for (const raw of text.split("\n")) {
      if (!raw.includes('"tool_')) continue;
      let line: any; try { line = JSON.parse(raw); } catch { continue; }
      const t = Date.parse(line.timestamp ?? ""); if (!inWindow(t, w)) continue;
      const words = toolText(line); if (!words) continue;
      const strength = words.includes(r.name) ? "named" : classTouch(r.cls, words) ? "class" : null;
      if (!strength) continue;
      const key = `${session}:${sub ? basename(f, ".jsonl") : "main"}`, prev = out.get(key);
      if (prev && (prev.strength === "named" || strength === "class")) continue;
      out.set(key, { kind: "session", id: session, label: `${sub ? "a subagent of " : ""}Claude Code session ${session.slice(0, 8)} (${basename(dirname(sub ? dirname(dirname(f)) : f))})`, at: line.timestamp, strength, where: f });
    }
  }
  return [...out.values()];
}

/* ── Verdict ───────────────────────────────────────────────────────────── */

export function decide(matches: Match[]): VerdictKind {
  if (matches.some((m) => m.strength === "named")) return "ours";
  return matches.length ? "likely-ours" : "unknown";
}

/** The best match first: named before class, a workflow before a session (a workflow is the more specific owner). */
export const ranked = (ms: Match[]): Match[] => [...ms].sort((a, b) => (a.strength === b.strength ? 0 : a.strength === "named" ? -1 : 1) || (a.kind === b.kind ? 0 : a.kind === "workflow" ? -1 : 1));

const hhmm = (d: Date, tz: string): string => d.toLocaleTimeString("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false });

/** ISC-50: the one text. Plain, short, the job named, and what the principal can do next. */
export function textFor(v: Pick<Verdict, "verdict" | "matches" | "resource" | "incident" | "window">, tz: string): { title: string; summary: string; severity: "high" | "critical" } {
  const what = !v.resource ? "the resource" : v.resource.cls === "tripwire" ? `bait ${v.resource.name}` : v.resource.cls === "mailbox" ? "the decoy mailbox" : v.resource.cls === "audit" ? "the Cloudflare account" : `${v.resource.cls.toUpperCase()} ${v.resource.name}`;
  const span = `${hhmm(new Date(v.window.start), tz)}–${hhmm(new Date(v.window.end), tz)}`;
  const best = ranked(v.matches)[0];
  if (v.verdict === "ours") return { severity: "high", title: `Canary alert was ours: ${best!.label}`.slice(0, 140), summary: `Aegis triage: ${best!.label} named ${what} in that window, so the touch was our own tooling. ${v.matches.length > 1 ? `${v.matches.length - 1} more match(es) in the local triage log. ` : ""}No action needed unless that job should not touch it.` };
  if (v.verdict === "likely-ours") return { severity: "high", title: `Canary alert probably ours: ${best!.label}`.slice(0, 140), summary: `Aegis triage: ${best!.label} touched ${v.resource?.cls.toUpperCase() ?? "that service"} between ${span} but never named ${what}. Not proven ours; say "look closer" and I will dig.` };
  return { severity: "critical", title: `Canary alert UNKNOWN: nothing of ours touched ${what}`.slice(0, 140), summary: `Aegis triage found no workflow run or session that touched ${what} between ${span}. ${v.incident ? `${v.incident} is open. ` : ""}Nothing has been contained. Say the word and I start containment.` };
}

/* ── Effects, all behind deps so tests and replays touch nothing ─────────── */

/** The two calls triage makes into the Vigil incident loop, typed here because an install may not carry that loop. */
interface IncidentLoop {
  liveSinks(): { emit: (event: unknown) => string } & Record<string, unknown>;
  openIncident(input: { key: string; service: string; title: string; summary: string; severity: "high"; source: string }, deps: { sinks: Record<string, unknown> }): Promise<{ incident: { id: string } }>;
}

export interface TriageDeps {
  ledger: string; artifacts: string; transcripts: string; tz: string; logPath: string;
  emit: (e: { title: string; summary: string; severity: "high" | "critical"; alarm: Alarm; verdict: VerdictKind; incident: string | null }) => string | null;
  openIncident: (alarm: Alarm) => Promise<string | null>;
}

export async function triage(alarm: Alarm, deps: TriageDeps, o: { dryRun?: boolean } = {}): Promise<Verdict> {
  invariant(isTriageable(alarm), `alarm ${alarm.id} is not a triageable security event`);
  const resource = resourceOf(alarm), w = windowOf(alarm);
  invariant(resource !== null, `alarm ${alarm.id} names a resource triage can check`);
  const matches = ranked([...runsInWindow(deps.ledger, w).map((r) => runEvidence(r, resource, w, deps.artifacts)).filter((m): m is Match => m !== null), ...sessionEvidence(deps.transcripts, resource, w)]);
  const verdict = decide(matches);
  const v: Verdict = { alarm_id: alarm.id, resource, window: { start: w.start.toISOString(), end: w.end.toISOString() }, verdict, matches, incident: null, event_id: null };
  if (o.dryRun) return v;
  if (verdict === "unknown") v.incident = await deps.openIncident(alarm);
  const text = textFor(v, deps.tz);
  v.event_id = deps.emit({ ...text, alarm, verdict, incident: v.incident });
  writeLog(deps.logPath, v);
  return v;
}

function writeLog(path: string, v: Verdict): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...v }) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function liveDeps(): TriageDeps {
  const root = join(import.meta.dir, "..", "..");
  return {
    ledger: process.env.LIFEOS_WORKFLOWS_LEDGER || join(root, "LIFEOS", "MEMORY", "STATE", "workflows", "runs.jsonl"),
    artifacts: join(dirname(process.env.LIFEOS_WORKFLOWS_LEDGER || join(root, "LIFEOS", "MEMORY", "STATE", "workflows", "runs.jsonl")), "artifacts"),
    transcripts: join(root, "projects"),
    tz: (require("../TOOLS/lib/Timezone") as typeof import("../TOOLS/lib/Timezone")).principalTimezone(),
    logPath: join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "lifeos", "aegis", "triage.jsonl"),
    emit: ({ title, summary, severity, alarm, verdict, incident }) => {
      const { writeEvent } = require("../REPLAY/index") as typeof import("../REPLAY/index");
      const r: any = writeEvent({ id: `aegis-triage-${alarm.id}`.slice(0, 120), source: "aegis", ts: new Date().toISOString(), kind: "security", severity, title, summary, ref: alarm.id, privacy_class: "personal", dedup_key: `aegis:triage:${alarm.id}`, meta: { verdict, alarm: alarm.id, ...(incident ? { incident } : {}) } });
      return r?.event_id ?? null;
    },
    openIncident: async (alarm) => {
      // The Vigil incident loop (F15) is not yet released, so an install without it opens no incident; the verdict event still goes out.
      const loop = join(import.meta.dir, "..", "TOOLS", "Incident.ts");
      if (!existsSync(loop)) return null;
      const inc = (await import(loop)) as IncidentLoop;
      const sinks = inc.liveSinks();
      // ISC-51: the outside copies carry id, kind and state only. The verdict event is this incident's Vigil text, so its own filed event is not sent twice.
      const { incident } = await inc.openIncident({ key: `aegis:${alarm.id}`, service: "other", title: "Security incident", summary: "kind: security, state: filed; details stay local in Aegis", severity: "high", source: "aegis" }, { sinks: { ...sinks, emit: () => "suppressed: the aegis verdict is this incident's text" } });
      return incident.id;
    },
  };
}

/** A past alarm from Vigil's own logs, for replays (ISC-49). */
export function findAlarm(id: string): Alarm | null {
  const dir = join(process.env.VIGIL_STATE_DIR || join(homedir(), ".local", "state", "lifeos", "vigil"));
  for (const f of ["pulled.jsonl", "outbox.jsonl"]) {
    const p = join(dir, f); if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) { if (!line.includes(id)) continue; try { const e = JSON.parse(line); if (e.id === id) return e; } catch { /* skip */ } }
  }
  return null;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2), json = rest.includes("--json"), dryRun = rest.includes("--dry-run");
  const show = (v: Verdict) => { if (json) console.log(JSON.stringify(v)); else { console.log(`${v.verdict}: ${v.alarm_id} (${v.resource ? `${v.resource.cls} ${v.resource.name}` : "no resource"})`); for (const m of v.matches) console.log(`  ${m.strength} ${m.label} at ${m.at}\n    ${m.where}`); } };
  if (cmd === "run") {
    const input = await Bun.stdin.json() as { alarm?: Alarm; dry_run?: boolean } & Alarm;
    const alarm = (input.alarm ?? input) as Alarm;
    if (!alarm || typeof alarm !== "object" || !isTriageable(alarm)) { console.log(JSON.stringify({ ok: true, skipped: true, verdict: null, event_id: null, incident: null, matches: 0 })); process.exit(0); }
    const v = await triage(alarm, liveDeps(), { dryRun: dryRun || input.dry_run === true });
    if (json) show(v); else console.log(JSON.stringify({ ok: true, skipped: false, verdict: v.verdict, event_id: v.event_id, incident: v.incident, matches: v.matches.length }));
  } else if (cmd === "replay" && rest[0]) {
    const alarm = findAlarm(rest[0]); if (!alarm) { console.error(`no alarm ${rest[0]} in Vigil's logs`); process.exit(1); }
    show(await triage(alarm, liveDeps(), { dryRun: true }));
  } else { console.error("usage: Triage.ts run [--dry-run] [--json] < alarm.json | replay <alarm-id> [--json]"); process.exit(2); }
}

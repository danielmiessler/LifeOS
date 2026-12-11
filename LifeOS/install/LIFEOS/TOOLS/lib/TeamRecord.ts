/**
 * TeamRecord — the Team track's record: write a run's manifest and decisions, and project a TeamView from
 * the manifest plus the session's transcripts.
 *
 * Only two kinds of file are ever written, both under <teams dir>/<run>/ (ISC-3):
 *   run.json        the manifest (start, room open, end rewrite it whole, tmp + rename)
 *   decisions.jsonl one line per decision state (ask appends, answer appends)
 * There is deliberately no function that writes a message (ISC-1): a message exists only as a SendMessage
 * tool call in a transcript, and `viewRun` reads it from there.
 *
 * The projection itself is `projectView`, shared with the Native track: `viewRun` reads a manifest and hands it the
 * roster's transcripts; DevRecord.ts hands it a regular session's (Agents ISA F7, held unchanged for teams by ISC-82).
 *
 * Contract: ./TeamTypes.ts. ISA: LIFEOS/AGENTS/ISA.md (F0, F1, F5, F7, F16) (maintainer-side; not in the public release).
 *
 * @version 1.3.0.0
 */
import { readSync, appendFileSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { runFiles } from "../CodexProgress";
import { invariant } from "../Invariant";
import { aliveSessionIds } from "../LiveSessions";
import { lifeosPath } from "../Paths";
import { WORKERS } from "../Worker";
import { detect } from "../../REPLAY/core/lib/mask";
import { ANTI_HEADING_RE, BRIDGE_HEADING_RE, CLAIMS_HEADING_RE, claimText, isaBody, parseIsaClaimsText, stripBulletPrefix } from "./IsaClaims";
import {
  LEAD, MEMBER_PALETTE, TEAMS_DIR,
  type Decision, type MemberView, type RosterMember, type Room, type TeamManifest, type TeamMessage, type TeamView, type VendorRun,
} from "./TeamTypes";

export type { Decision, TeamManifest };
export const DEFAULT_TOKEN_CEILING = 3_000_000;

/** An expected failure (bad input, missing run). Never an InvariantViolation. */
export class TeamError extends Error {
  /** "not-found" for a missing run or decision, so a route answers 404; "invalid" for everything else. */
  constructor(message: string, readonly kind: "not-found" | "invalid" = "invalid") { super(message); this.name = "TeamError"; }
}

export type EventSink = (event: {
  source: string; ts: string; kind: "ai"; severity: "info"; title: string; summary: string;
  ref: string; privacy_class: "personal"; dedup_key: string;
}) => { ok: boolean; refused?: string };

export interface TeamOpts {
  /** The teams directory. Default: env TEAMS_DIR, else <claude root>/LIFEOS/MEMORY/STATE/teams. */
  root?: string;
  now?: () => Date;
  /** Replay writeEvent, injectable. Default: the real one (lazy import). */
  event?: EventSink;
  /** Where session transcripts live. Default: <claude root>/projects. */
  projectsDir?: string;
  /** Is this session running now? Default: LiveSessions, the one answer every surface reads (Agents ISA ISC-88). */
  alive?: (sessionId: string) => boolean;
  /** Where vendor runs keep their result files (ISC-101). Default: LIFEOS/MEMORY/WORK. */
  workRoot?: string;
}

/**
 * The run as it stands: a manifest with no end whose lead session is no longer running ended when that session last
 * wrote, because nothing will ever stamp its end (a killed terminal never reaches `Team.ts end`). Read-only: the
 * manifest on disk keeps `ended: null`, so the write paths still see the run as theirs to end.
 */
function asItStands(run: TeamManifest, opts: TeamOpts): TeamManifest {
  if (run.ended !== null) return run;
  const alive = opts.alive ?? ((id: string) => aliveSessionIds().has(id));
  if (alive(run.sessionId)) return run;
  let last = Date.parse(run.started);
  try { last = Math.max(last, statSync(run.transcript).mtimeMs); } catch { /* no transcript: it ended where it began */ }
  return { ...run, ended: iso(new Date(last)) };
}

const LIFEOS_DIR = resolve(import.meta.dir, "../..");
const CLAUDE_ROOT = resolve(LIFEOS_DIR, "..");

export const RUN_ID = /^tr_\d{8}-\d{4}-[a-z0-9][a-z0-9-]{0,60}$/;
const ROOM_ID = /^C-\d+$/;
const MEMBER_NAME = /^[a-z][a-z0-9-]{0,30}$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
// Any id shape an ISA uses (ISC-46, C60, A2.4.1, Anti-ISC-215); membership in the ISA is the real check (ISC-46).
const CRITERION_ID = /^[A-Za-z][A-Za-z-]*\d+(?:\.\d+)*$/;

export function teamsRoot(opts: TeamOpts = {}): string {
  return resolve(opts.root ?? process.env.TEAMS_DIR ?? join(CLAUDE_ROOT, TEAMS_DIR));
}

export const nowOf = (opts: TeamOpts) => (opts.now ?? (() => new Date()))();
export const iso = (d: Date) => d.toISOString();

// ───────────────────────── paths ─────────────────────────

/**
 * The directory of a run. The id must be a plain run id (it reaches the filesystem from a URL), and the resolved
 * directory, symlinks dereferenced, must sit inside the teams root.
 */
export function runDir(id: string, opts: TeamOpts = {}, mustExist = true): string {
  if (typeof id !== "string" || !RUN_ID.test(id)) throw new TeamError(`not a run id: ${String(id).slice(0, 60)}`);
  const root = teamsRoot(opts);
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const dir = join(realRoot, id);
  if (existsSync(dir)) {
    const real = realpathSync(dir);
    if (!real.startsWith(realRoot + sep)) throw new TeamError(`run path escapes the teams folder: ${id}`);
    return real;
  }
  if (mustExist) throw new TeamError(`no such run: ${id}`, "not-found");
  return dir;
}

// ───────────────────────── manifest ─────────────────────────

export function validateRoster(roster: RosterMember[]): void {
  invariant(Array.isArray(roster) && roster.length >= 2, "a roster has a lead and at least one member");
  const names = new Set<string>();
  let leads = 0;
  for (const m of roster) {
    invariant(MEMBER_NAME.test(m.name), `roster name is plain: ${m.name}`);
    invariant(!names.has(m.name), `roster name is unique: ${m.name}`);
    names.add(m.name);
    invariant(m.role === "lead" || m.role === "member", `roster role is lead or member: ${m.name}`);
    if (m.role === "lead") { leads++; invariant(m.name === "lead", "the lead is named lead"); }
    invariant(HEX.test(m.color), `roster color is a hex color: ${m.name}`);
    invariant(typeof m.lane === "string" && m.lane.length > 0 && typeof m.agent === "string" && m.agent.length > 0, `roster lane and agent are set: ${m.name}`);
    const holds = m.holds ?? [];
    invariant(Array.isArray(holds) && holds.every((h) => CRITERION_ID.test(h)), `roster holds are criterion ids: ${m.name}`);
    invariant(!(m.proves && holds.length > 0), `a prover holds no criteria: ${m.name}`);
    invariant(!(m.role === "lead" && holds.length > 0), "the lead holds no criteria");
  }
  invariant(leads === 1, "a roster has exactly one lead");
}

function validateManifest(m: TeamManifest): void {
  invariant(RUN_ID.test(m.id), "manifest id is a run id");
  invariant(typeof m.ask === "string" && m.ask.length > 0, "manifest holds the ask");
  invariant(typeof m.sessionId === "string" && m.sessionId.length > 0, "manifest holds the session id");
  invariant(typeof m.transcript === "string" && m.transcript.length > 0, "manifest holds the transcript path");
  invariant(m.track === "team", "manifest track is team");
  invariant(Number.isInteger(m.tokenCeiling) && m.tokenCeiling > 0, "manifest token ceiling is a positive integer");
  invariant(!Number.isNaN(Date.parse(m.started)), "manifest started is a time");
  invariant(m.ended === null || Date.parse(m.ended) >= Date.parse(m.started), "manifest ended is not before started");
  validateRoster(m.roster);
  const names = new Set(m.roster.map((r) => r.name));
  const ids = new Set<string>();
  invariant(m.rooms.some((r) => r.id === "C-0"), "room C-0 always exists");
  for (const r of m.rooms) {
    invariant(ROOM_ID.test(r.id) && !ids.has(r.id), `room id is C-n and unique: ${r.id}`);
    ids.add(r.id);
    invariant(r.members.length >= 2 && r.members.every((n) => names.has(n)), `room members are roster names: ${r.id}`);
  }
}

function writeManifest(dir: string, m: TeamManifest): void {
  validateManifest(m);
  const tmp = join(dir, `.run.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(m, null, 2) + "\n");
  renameSync(tmp, join(dir, "run.json"));
}

export function readManifest(id: string, opts: TeamOpts = {}): TeamManifest {
  const dir = runDir(id, opts);
  const file = join(dir, "run.json");
  if (!existsSync(file)) throw new TeamError(`run has no run.json: ${id}`, "not-found");
  try {
    const m = JSON.parse(readFileSync(file, "utf8")) as TeamManifest;
    m.tokenCeiling ??= DEFAULT_TOKEN_CEILING; // a manifest written before the ceiling existed
    return m;
  } catch (e) { throw new TeamError(`run.json unreadable for ${id}: ${(e as Error).message}`); }
}

/** Run ids in the teams folder with a readable manifest, newest `started` first. */
export function listManifests(opts: TeamOpts = {}): TeamManifest[] {
  const root = teamsRoot(opts);
  if (!existsSync(root)) return [];
  const out: TeamManifest[] = [];
  for (const name of readdirSync(root)) {
    if (!RUN_ID.test(name)) continue;
    try { out.push(readManifest(name, opts)); } catch { /* a broken run folder is skipped, never fatal to the list */ }
  }
  return out.sort((a, b) => Date.parse(b.started) - Date.parse(a.started));
}

// ───────────────────────── roster ─────────────────────────

/** One member as the lead names it at start: `name:Agent:ISC-1,ISC-2[:lane]`, or `name:Agent:proves[:lane]` for a prover. */
export interface MemberSpec { name: string; agent: string; holds: string[]; proves: boolean; lane?: string }

export function parseMemberSpec(spec: string): MemberSpec {
  const [name, agent, held, ...lane] = spec.split(":");
  if (!name || !agent || held === undefined) throw new TeamError(`--member must look like name:Agent:ISC-1,ISC-2[:lane] or name:Agent:proves[:lane], got "${spec}"`);
  const proves = held.trim().toLowerCase() === "proves";
  const holds = proves ? [] : held.split(",").map((s) => s.trim()).filter(Boolean);
  return { name: name.trim(), agent: agent.trim(), holds, proves, lane: lane.join(":").trim() || undefined };
}

/**
 * The run's roster: the lead plus exactly the members the lead named (Agents ISA ISC-14, ISC-63). There is no
 * built-in roster. The shape is checked against the ISA: every held id exists (ISC-46), none is held twice (ISC-61),
 * there is a prover (ISC-47) and it holds nothing (ISC-62). Returns the open criteria no member holds (ISC-48).
 */
export function composeRoster(specs: MemberSpec[], isa: Criteria): { roster: RosterMember[]; unheld: string[] } {
  if (specs.length === 0) throw new TeamError("start needs the team: one --member per specialist, composed from the ISA (name:Agent:ISC-1,ISC-2 or name:Agent:proves)");
  const ids = new Set(isa.items!.map((i) => i.id));
  const holder = new Map<string, string>();
  for (const s of specs) {
    if (!MEMBER_NAME.test(s.name) || s.name === "lead") throw new TeamError(`member name must be plain lowercase and not "lead": ${s.name}`);
    if (s.proves && s.holds.length) throw new TeamError(`${s.name} is a prover and cannot hold criteria: the builder never grades its own build`);
    if (!s.proves && s.holds.length === 0) throw new TeamError(`${s.name} holds no criteria; name what it builds, or mark it a prover`);
    for (const h of s.holds) {
      if (!CRITERION_ID.test(h) || !ids.has(h)) throw new TeamError(`${s.name} holds ${h}, which is not a criterion in the ISA`);
      const prev = holder.get(h);
      if (prev) throw new TeamError(`${h} is held by both ${prev} and ${s.name}; one member holds each criterion`);
      holder.set(h, s.name);
    }
  }
  if (!specs.some((s) => s.proves)) throw new TeamError("the team needs a prover: a member marked proves, who runs the ISA's evals and never builds");
  if (new Set(specs.map((s) => s.name)).size !== specs.length) throw new TeamError("member names must be unique");
  const roster: RosterMember[] = [{ ...LEAD, holds: [] }, ...specs.map((s, i) => ({
    name: s.name, role: "member" as const, agent: s.agent,
    lane: s.lane ?? (s.proves ? "Proof: runs the ISA's evals, opens the real thing, reports what fails. Never builds." : `Builds and closes ${s.holds.join(", ")}.`),
    color: MEMBER_PALETTE[i % MEMBER_PALETTE.length]!, holds: [...s.holds], proves: s.proves,
  }))];
  validateRoster(roster);
  const unheld = isa.items!.filter((i) => !i.checked && !holder.has(i.id)).map((i) => i.id);
  return { roster, unheld };
}

/** A roster member's held criteria and prover flag, read the same way for runs written before 2026-11-17. */
export const holdsOf = (r: RosterMember): string[] => r.holds ?? [];
export const provesOf = (r: RosterMember): boolean => r.proves ?? (r.role === "member" && r.name === "prover");

// ───────────────────────── Replay events ─────────────────────────

function emit(opts: TeamOpts, kind: "start" | "end", m: TeamManifest): { ok: boolean; problem?: string } {
  const sink: EventSink = opts.event ?? ((e) => {
    // Lazy import keeps a read-only status call off the record.
    const { writeEvent } = require("../../REPLAY/index.ts") as typeof import("../../REPLAY/index");
    return writeEvent(e) as { ok: boolean; refused?: string };
  });
  try {
    const r = sink({
      source: "team-track", ts: m[kind === "start" ? "started" : "ended"]!, kind: "ai", severity: "info",
      title: `Team run ${kind === "start" ? "started" : "ended"}: ${m.title}`.slice(0, 140),
      summary: `${m.id}, team ${m.team}, roster ${m.roster.map((r) => r.name).join(", ")}`.slice(0, 1000), // spaces keep each roster member readable as a separate name
      ref: m.id, privacy_class: "personal", dedup_key: `team-${kind}:${m.id}`, // ISC-1000: the colon keeps the key from reading as one long token
    });
    return r.ok ? { ok: true } : { ok: false, problem: r.refused ?? "refused" };
  } catch (e) {
    if ((e as Error).name === "InvariantViolation") throw e;
    return { ok: false, problem: (e as Error).message };
  }
}

// ───────────────────────── write functions ─────────────────────────

export interface StartInput {
  ask: string;
  title?: string;
  /** The governing ISA. Required (ISC-45). */
  isa?: string | null;
  /** The team the lead composed for this ask (ISC-14). */
  members?: MemberSpec[];
  sessionId: string;
  /** Main transcript path; found under ~/.claude/projects when omitted. */
  transcript?: string;
  slug?: string;
  /** Run-total token ceiling for the alert; default 3,000,000. */
  ceiling?: number;
}

const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

/** Find <sessionId>.jsonl in any project folder under ~/.claude/projects. */
export function findTranscript(sessionId: string, projectsDirIn?: string): string | null {
  const projectsDir = projectsDirIn ?? join(CLAUDE_ROOT, "projects");
  if (!existsSync(projectsDir)) return null;
  for (const d of readdirSync(projectsDir)) {
    const p = join(projectsDir, d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

export function startRun(input: StartInput, opts: TeamOpts = {}): { manifest: TeamManifest; unheld: string[]; event: { ok: boolean; problem?: string } } {
  const ask = input.ask;
  if (typeof ask !== "string" || ask.trim() === "") throw new TeamError("start needs the ask, verbatim (--ask)");
  if (!input.sessionId) throw new TeamError("start needs the session id (--session, or CLAUDE_CODE_SESSION_ID)");
  const transcript = input.transcript ?? findTranscript(input.sessionId, opts.projectsDir);
  if (!transcript || !existsSync(transcript)) throw new TeamError(`no transcript found for session ${input.sessionId}; pass --transcript`);
  if (!input.isa) throw new TeamError("start needs the run's ISA (--isa): a team works against criteria, and the prover runs that ISA's evals");
  if (!existsSync(input.isa)) throw new TeamError(`ISA not found: ${input.isa}`);
  const isaCriteria = criteriaOf(resolve(input.isa));
  if (!isaCriteria || isaCriteria.total === 0) throw new TeamError(`the ISA holds no criteria: ${input.isa}`);
  if (input.ceiling !== undefined && !(Number.isInteger(input.ceiling) && input.ceiling > 0)) throw new TeamError("--ceiling must be a positive whole number of tokens");
  const team = "composed";
  const { roster, unheld } = composeRoster(input.members ?? [], isaCriteria);
  const now = nowOf(opts);
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
  const title = (input.title ?? ask).replace(/\s+/g, " ").trim().slice(0, 120);
  // ISC-1000: the id stays under Replay's 48-character long-run secret pattern (tr_ + 13 + slug + "-NN").
  const slug = slugOf(input.slug ?? title).slice(0, 26).replace(/-+$/, "") || "run";
  let id = `tr_${stamp}-${slug}`;
  for (let n = 2; existsSync(join(teamsRoot(opts), id)); n++) id = `tr_${stamp}-${slug}-${n}`;
  const dir = runDir(id, opts, false);
  const started = iso(now);
  const manifest: TeamManifest = {
    id, title, ask, track: "team", team,
    isa: resolve(input.isa),
    sessionId: input.sessionId, transcript: resolve(transcript), started, ended: null,
    tokenCeiling: input.ceiling ?? DEFAULT_TOKEN_CEILING,
    roster,
    rooms: [{ id: "C-0", title: "Team", members: roster.map((r) => r.name), opened: started }],
  };
  validateManifest(manifest);
  mkdirSync(dir, { recursive: true });
  invariant(realpathSync(dir).startsWith(realpathSync(teamsRoot(opts)) + sep), "a new run folder sits inside the teams root");
  writeManifest(dir, manifest);
  return { manifest, unheld, event: emit(opts, "start", manifest) };
}

export function openRoom(runId: string, input: { title: string; members: string[]; id?: string }, opts: TeamOpts = {}): Room {
  const dir = runDir(runId, opts);
  const m = readManifest(runId, opts);
  if (m.ended) throw new TeamError(`run already ended: ${runId}`);
  const title = (input.title ?? "").trim();
  if (!title) throw new TeamError("room needs a title");
  const names = new Set(m.roster.map((r) => r.name));
  const bad = input.members.filter((n) => !names.has(n));
  if (bad.length) throw new TeamError(`not in the roster: ${bad.join(", ")}`);
  if (new Set(input.members).size < 2) throw new TeamError("a room needs at least two members");
  const next = Math.max(...m.rooms.map((r) => Number(r.id.slice(2)))) + 1;
  const id = input.id ?? `C-${next}`;
  if (!ROOM_ID.test(id)) throw new TeamError(`room id must look like C-1: ${id}`);
  if (m.rooms.some((r) => r.id === id)) throw new TeamError(`room already exists: ${id}`);
  const room: Room = { id, title, members: [...new Set(input.members)], opened: iso(nowOf(opts)) };
  m.rooms.push(room);
  writeManifest(dir, m);
  return room;
}

export function readDecisions(runId: string, opts: TeamOpts = {}): Decision[] {
  const file = join(runDir(runId, opts), "decisions.jsonl");
  if (!existsSync(file)) return [];
  const latest = new Map<string, Decision>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let d: Decision;
    try { d = JSON.parse(line) as Decision; } catch { continue; /* torn line */ }
    // ISC-34: an answer line that does not say how it arrived is ignored, so a hand-appended line decides nothing.
    if (d.answered && d.via !== "cli" && d.via !== "pulse") continue;
    latest.set(d.id, d);
  }
  return [...latest.values()].sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
}

export interface AskInput { from: string; question: string; options: string[]; pick?: number | null; why?: string | null; room?: string | null }

/** Record a pending decision. `pick` is the index into options of the lead's recommendation. */
export function askDecision(runId: string, input: AskInput, opts: TeamOpts = {}): Decision {
  const dir = runDir(runId, opts);
  const m = readManifest(runId, opts);
  if (m.ended) throw new TeamError(`run already ended: ${runId}`);
  if (!m.roster.some((r) => r.name === input.from)) throw new TeamError(`--from must be a roster name, got "${input.from}"`);
  if (!input.question?.trim()) throw new TeamError("a decision needs a question");
  const options = (input.options ?? []).map((o) => o.trim()).filter(Boolean);
  if (options.length < 2) throw new TeamError("a decision needs at least two options");
  const pick = input.pick ?? null;
  if (pick !== null && !(Number.isInteger(pick) && pick >= 0 && pick < options.length)) throw new TeamError(`pick must be an option index 0..${options.length - 1}`);
  const room = input.room ?? null;
  if (room !== null && !m.rooms.some((r) => r.id === room)) throw new TeamError(`no such room: ${room}`);
  const existing = readDecisions(runId, opts);
  const id = `D-${existing.length + 1}`;
  const d: Decision = { id, room, from: input.from, question: input.question.trim(), options, pick, why: input.why?.trim() || null, asked: iso(nowOf(opts)), answer: null, answered: null, via: null };
  invariant(!existing.some((x) => x.id === id), "a new decision id is unused");
  invariant(d.pick === null || d.pick < d.options.length, "the pick indexes an option");
  appendFileSync(join(dir, "decisions.jsonl"), JSON.stringify(d) + "\n");
  return d;
}

/**
 * Record the principal's answer. `choice` is an option's text or its 1-based number; with `other` it is free text
 * that need not be an option (ISC-11).
 */
export function answerDecision(runId: string, id: string, choice: string, input: { other?: boolean; via?: "cli" | "pulse" } = {}, opts: TeamOpts = {}): Decision {
  const dir = runDir(runId, opts);
  const m = readManifest(runId, opts);
  if (m.ended) throw new TeamError(`run already ended: ${runId}`);
  const d = readDecisions(runId, opts).find((x) => x.id === id);
  if (!d) throw new TeamError(`no such decision: ${id}`, "not-found");
  if (d.answered) throw new TeamError(`${id} is already answered: "${d.answer}"`);
  const text = String(choice ?? "").trim();
  if (!text) throw new TeamError("an answer is empty");
  let answer: string;
  if (input.other) answer = text;
  else {
    const byNumber = /^\d+$/.test(text) ? d.options[Number(text) - 1] : undefined;
    const found = byNumber ?? d.options.find((o) => o === text);
    if (!found) throw new TeamError(`"${text}" is not one of the options (${d.options.map((o, i) => `${i + 1}=${o}`).join("; ")}); use --other for a free answer`);
    answer = found;
  }
  const via = input.via ?? "cli";
  invariant(via === "cli" || via === "pulse", "an answer says how it arrived: cli or pulse");
  const next: Decision = { ...d, answer, answered: iso(nowOf(opts)), via };
  invariant(next.answered !== null && next.answer !== null && next.answer.length > 0, "an answered decision carries its answer and time");
  invariant(input.other || next.options.includes(next.answer), "an answer outside the options needs --other");
  appendFileSync(join(dir, "decisions.jsonl"), JSON.stringify(next) + "\n");
  return next;
}

export function endRun(runId: string, opts: TeamOpts = {}): { manifest: TeamManifest; event: { ok: boolean; problem?: string } } {
  const dir = runDir(runId, opts);
  const m = readManifest(runId, opts);
  if (m.ended) throw new TeamError(`run already ended: ${runId} at ${m.ended}`);
  const ended = iso(nowOf(opts));
  invariant(Date.parse(ended) >= Date.parse(m.started), "a run ends no earlier than it started");
  m.ended = ended;
  writeManifest(dir, m);
  return { manifest: m, event: emit(opts, "end", m) };
}

// ───────────────────────── brief ─────────────────────────

export function brief(runId: string, member: string, opts: TeamOpts = {}): string {
  const m = readManifest(runId, opts);
  const me = m.roster.find((r) => r.name === member);
  if (!me) throw new TeamError(`not in the roster: ${member} (${m.roster.map((r) => r.name).join(", ")})`);
  const lines = [
    `# Role card: ${me.name} (${me.role})`,
    ``,
    `Run: ${m.id}  ${m.title}`,
    `Lane: ${me.lane}`,
    `Agent: ${me.agent}   Color: ${me.color}`,
    `ISA: ${m.isa ?? "none"}`,
    ``,
    `## The ask, verbatim`,
    m.ask,
    ``,
    `## The roster`,
    ...m.roster.map((r) => `- ${r.name}${r.name === me.name ? " (you)" : ""}${provesOf(r) ? " [prover]" : ""}: ${r.lane}${holdsOf(r).length ? ` (holds ${holdsOf(r).join(", ")})` : ""}`),
    ``,
    ...criteriaSection(m, me),
    ``,
    `## How the team talks`,
    `Messages are SendMessage calls and nothing else. Address the lead as \`main\` (\`lead\` and \`team-lead\` read the same).`,
    `Start the first line of every message with the room tag, then one plain sentence saying what it is about:`,
    `    [C-n] <what this message is about>`,
    `A message with no tag lands in your most recent room, or C-0.`,
    `Rooms:`,
    ...m.rooms.map((r) => `- [${r.id}] ${r.title}: ${r.members.join(", ")}`),
    ``,
    `Members share one session scratchpad: keep your scratch files in a folder named after you (\`<scratchpad>/${me.name}/\`), never at its top level, so no member overwrites another.`,
    ``,
    `A choice that belongs to the principal goes to the lead as a message with the options and your pick; the lead files it as a decision.`,
    `A decision card's answer never authorizes a Permission Boundaries P6-P13 action (deploy, push, send, purchase, delete): those still need the principal's own ask in the terminal.`,
  ];
  return lines.join("\n") + "\n";
}

function criteriaSection(m: TeamManifest, me: RosterMember): string[] {
  const items = criteriaOf(m.isa)?.items ?? [];
  const textOf = (id: string) => items.find((i) => i.id === id);
  const line = (id: string) => { const c = textOf(id); return `- ${id}${c?.checked ? " (closed)" : ""}: ${c?.text ?? "not found in the ISA"}`; };
  if (provesOf(me)) {
    const builders = m.roster.filter((r) => holdsOf(r).length > 0);
    return [
      `## What you prove`,
      `You never build and never fix. Run the ISA's own evals and report each criterion as passed or failed, with the evidence:`,
      ...(existsSync(join(CLAUDE_ROOT, "LIFEOS/PULSE/Bunker/bin/bunker.ts")) // the row engine is maintainer-side; not in the public release
        ? [`    bun ${join(CLAUDE_ROOT, "LIFEOS/PULSE/Bunker/bin/bunker.ts")} test --isa ${m.isa} --json`] // maintainer-side row engine
        : [`    Run each row of the ISA's Test Strategy table yourself, with its tool command, and record what it printed.`]),
      `Add --feature F<n> for one Feature, and --deep to include judged rows. A skipped row is not evidence.`,
      ...builders.flatMap((b) => [``, `${b.name} holds:`, ...holdsOf(b).map(line)]),
      ``,
    ];
  }
  if (holdsOf(me).length) return [`## The criteria you hold`, `You build these and nothing else; the prover checks them with the ISA's evals.`, ...holdsOf(me).map(line), ``];
  return [];
}

// ───────────────────────── projection ─────────────────────────

export interface Line { type?: string; timestamp?: string; isCompactSummary?: boolean; message?: { id?: string; model?: string; stop_reason?: string | null; usage?: Record<string, number>; content?: unknown }; toolUseResult?: Record<string, unknown> }
interface Block { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; text?: string }

/** A transcript is recognized when it is empty, or at least one line is a user/assistant line with a timestamp and a message object. */
function recognized(lines: Line[]): boolean {
  if (lines.length === 0) return true;
  return lines.some((l) => (l.type === "assistant" || l.type === "user") && typeof l.timestamp === "string" && !!l.message && typeof l.message === "object");
}

// ───────────────────────── the transcript reader (Agents ISA F16) ─────────────────────────
// A Team view reads each transcript once and keeps only what the projection draws. The reader is synchronous (the CLI,
// the tests and teams-routes call the projection without awaiting) and incremental, with the semantics of DevRecord's
// async one: a grown file is read from where the last read stopped, a shrunk or replaced one from its start, and a
// torn last line waits for its writer.
// shortcut: the first read of a transcript is synchronous, so a 90 MB main transcript blocks the loop once while it is
// slimmed; upgrade to DevRecord's chunked async reader when the Team routes can await.

/** The largest slice read in one call. */
const TEAM_CHUNK_BYTES = 1024 * 1024;
/**
 * What the reader cache may hold: transcripts, and the JSON bytes of their slim lines. The least recently read is
 * dropped past either. Tests lower them to see the drop; nothing else writes them.
 */
export const teamCacheLimits = { maxEntries: 256, maxBytes: 96 * 1024 * 1024 };
/** Longest string kept for a tool input the projection only summarises (it shows 100 characters). */
export const SUMMARY_KEEP = 1000;
/** The tool an agent calls to deliver its final report to whoever spawned it. */
export const HANDBACK_TOOL = "SubagentHandback";
/** Preferred keys `summarize` shows, in its order; a tool call carrying one never needs its other strings. */
const SUMMARY_KEYS = ["file_path", "notebook_path", "description", "command", "pattern"];

/**
 * A string copied into storage of its own. A bare slice of a long string pins the whole parent, so a kept string is
 * re-encoded (Buffer.from(s).toString()) and nothing the cache holds points into a line's discarded bulk.
 */
const own = (s: string): string => (s.length < 24 ? s : Buffer.from(s, "utf8").toString("utf8"));

/** A tool result's text: the string itself, or the text blocks joined by newlines. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return own(content);
  if (Array.isArray(content)) return own(content.map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : "")).join("\n"));
  return "";
}

/** The input strings kept whole, per tool: a brief, a message, a hand-back. */
const WHOLE_KEYS: Record<string, readonly string[]> = {
  Agent: ["name", "description", "subagent_type", "prompt"], Task: ["name", "description", "subagent_type", "prompt"],
  SendMessage: ["to", "summary", "message"], [HANDBACK_TOOL]: ["message"],
};

/**
 * Keep the input fields the projection reads: paths, a summary string, the whole of a brief, message or question, and
 * the Worker.ts calls a shell text made. The kept set always includes whatever `summarize` would pick from the full input
 * (its preferred keys, else the first string), so the card line reads the same from a slim line as from a full one.
 */
export function slimInput(name: string, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (name === "AskUserQuestion") {
    const qs = Array.isArray(input.questions) ? input.questions as Array<Record<string, unknown>> : [];
    out.questions = qs.map((q) => ({
      question: typeof q?.question === "string" ? own(q.question) : "",
      options: Array.isArray(q?.options) ? (q.options as Array<Record<string, unknown>>).map((o) => (typeof o?.label === "string" ? own(o.label) : String(o ?? ""))) : [],
    }));
    return out;
  }
  const whole = WHOLE_KEYS[name] ?? [];
  const summarised = SUMMARY_KEYS.some((k) => typeof input[k] === "string");
  // summarize falls back to the first string value when no preferred key is present (SendMessage has its own line).
  const lead = summarised || name === "SendMessage" ? undefined : Object.keys(input).find((k) => typeof input[k] === "string");
  const cut = (v: string) => own(v.slice(0, SUMMARY_KEEP));
  for (const [k, v] of Object.entries(input)) {
    if (typeof v !== "string") continue;
    if (whole.includes(k) || k === "file_path" || k === "notebook_path") out[k] = own(v);
    else if (SUMMARY_KEYS.includes(k) || k === lead) out[k] = cut(v);
  }
  // A shell call that ran Worker.ts keeps the calls themselves, read from its whole text, never the body (ISC-80, ISC-101).
  const shell = SHELL_TEXT[name];
  const text = shell ? input[shell] : undefined;
  if (typeof text === "string" && text.includes("Worker.ts")) out[WORKER_CALLS] = workerCallsIn(text);
  return out;
}

const TYPE_FIRST = Buffer.from('{"type":"');

/** One transcript line slimmed, with what a caller that wants more than the projection needs (DevRecord's first prompt, notes, idles). */
export interface SlimLine {
  /** Only the fields the projection reads. */
  line: Line;
  /** The parsed line as written, for the caller's own extras; never kept. */
  raw: Record<string, unknown>;
  /** The line's text blocks (or its string content), in order. */
  texts: string[];
  /** True when the line carries a tool result. */
  toolResult: boolean;
}

/**
 * The one line-slimming function (Agents ISA ISC-1002): keep a user or assistant line's type, timestamp, compaction
 * flag, message id, model, stop reason, token counts, tool calls (inputs slimmed) and the result bodies of `tracked`
 * calls; drop every other line and every other result body. `tracked` holds the Agent, Task and AskUserQuestion call
 * ids seen so far in this transcript, and this adds to it. A torn or foreign line is null.
 */
export function slimLine(buf: Buffer, tracked: Set<string>): SlimLine | null {
  if (buf.length === 0) return null;
  // Bookkeeping lines (request blobs, titles, modes) open with their type; skip them without parsing.
  if (buf.subarray(0, TYPE_FIRST.length).equals(TYPE_FIRST)) {
    const end = buf.indexOf(0x22, TYPE_FIRST.length);
    const type = end > 0 ? buf.subarray(TYPE_FIRST.length, end).toString() : "";
    if (type !== "user" && type !== "assistant") return null;
  }
  let l: Record<string, unknown>;
  try { l = JSON.parse(buf.toString("utf8")) as Record<string, unknown>; } catch { return null; /* torn or foreign line */ }
  if (!l || typeof l !== "object" || (l.type !== "user" && l.type !== "assistant")) return null;
  const out: Line = { type: l.type, timestamp: typeof l.timestamp === "string" ? own(l.timestamp) : undefined };
  if (l.isCompactSummary === true) out.isCompactSummary = true;
  const msg = l.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") { if (msg !== undefined) out.message = msg as Line["message"]; return { line: out, raw: l, texts: [], toolResult: false }; }

  const m: NonNullable<Line["message"]> = {};
  if (typeof msg.id === "string") m.id = own(msg.id);
  if (typeof msg.model === "string") m.model = own(msg.model);
  if (typeof msg.stop_reason === "string" || msg.stop_reason === null) m.stop_reason = msg.stop_reason as string | null;
  if (msg.usage && typeof msg.usage === "object") {
    const u = msg.usage as Record<string, unknown>;
    const usage: Record<string, number> = {};
    for (const k of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) if (typeof u[k] === "number") usage[k] = u[k] as number;
    m.usage = usage;
  }
  const content = msg.content;
  const blocks: Array<Record<string, unknown>> = [];
  const texts: string[] = [];
  let toolResult = false, trackedResult = false;
  if (typeof content === "string") texts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content as Array<Record<string, unknown>>) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
        if (b.name === "Agent" || b.name === "Task" || b.name === "AskUserQuestion") tracked.add(b.id);
        blocks.push({ type: "tool_use", id: own(b.id), name: own(b.name), input: slimInput(b.name, (b.input ?? {}) as Record<string, unknown>) });
      } else if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
        toolResult = true;
        const keep = tracked.has(b.tool_use_id);
        trackedResult ||= keep;
        blocks.push(keep ? { type: "tool_result", tool_use_id: own(b.tool_use_id), content: textOf(b.content), is_error: b.is_error === true } : { type: "tool_result", tool_use_id: own(b.tool_use_id) });
      } else if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    }
  }
  m.content = blocks;
  out.message = m;
  if (trackedResult && l.toolUseResult && typeof l.toolUseResult === "object") {
    const r = l.toolUseResult as Record<string, unknown>;
    const slim: Record<string, unknown> = {};
    if (typeof r.status === "string") slim.status = own(r.status);
    if (typeof r.agentId === "string") slim.agentId = own(r.agentId);
    if (r.answers && typeof r.answers === "object") slim.answers = r.answers;
    out.toolUseResult = slim;
  }
  return { line: out, raw: l, texts, toolResult };
}

interface ReadEntry {
  dev: number; ino: number; size: number; mtimeMs: number;
  /** One past the last newline read: the next read resumes here. */
  offset: number;
  lines: Line[];
  /** Agent, Task and AskUserQuestion call ids seen so far, whose results are kept. */
  tracked: Set<string>;
  /** JSON bytes of `lines`, and the part of it the cache total counts. */
  bytes: number; counted: number;
}

const readCache = new Map<string, ReadEntry>();
let readCacheBytes = 0;
const readCounters = { parsedBytes: 0, fullReads: 0, resumes: 0, isaParses: 0, summariesProjected: 0, summariesReused: 0 };

/**
 * What the Team view's caches have done since the last reset (tests read these): bytes the reader has read from
 * transcripts, reads that started a transcript from its first byte, reads that resumed one, ISAs parsed, and run
 * summaries projected or reused by `listRuns`.
 */
export function teamReadStats(): Readonly<typeof readCounters> { return { ...readCounters }; }

/** Entries and slim-line bytes the reader cache holds now. */
export function teamCacheSize(): { entries: number; bytes: number } { return { entries: readCache.size, bytes: readCacheBytes }; }

/** Bytes (as JSON) the reader cache holds for one transcript; 0 when it is not cached. */
export function teamCachedBytes(path: string): number { return readCache.get(path)?.bytes ?? 0; }

/** Forget every cached transcript, ISA and run summary, and zero the counters (tests). */
export function resetTeamCaches(): void {
  readCache.clear(); readCacheBytes = 0; criteriaCache.clear(); summaryCache.clear();
  for (const k of Object.keys(readCounters) as Array<keyof typeof readCounters>) readCounters[k] = 0;
}

/** Cache `e` for `path` as the most recently read, then drop the least recently read past either bound (never `e` itself). */
function keepEntry(path: string, e: ReadEntry): void {
  invariant(e.offset >= 0 && e.offset <= e.size, `reader cache: ${path} resumes at ${e.offset} of ${e.size} bytes`);
  const old = readCache.get(path);
  if (old && old !== e) readCacheBytes -= old.counted;
  readCache.delete(path);
  readCache.set(path, e);
  readCacheBytes += e.bytes - e.counted;
  e.counted = e.bytes;
  while (readCache.size > teamCacheLimits.maxEntries || readCacheBytes > teamCacheLimits.maxBytes) {
    const [oldest, v] = readCache.entries().next().value!;
    if (oldest === path) break; // the transcript just read stays, however large (shortcut: one transcript may exceed the byte bound; upgrade if a single transcript's slim lines pass it)
    readCache.delete(oldest);
    readCacheBytes -= v.counted;
  }
  invariant(readCacheBytes >= 0 && readCache.size <= Math.max(1, teamCacheLimits.maxEntries), `reader cache out of bounds: ${readCache.size} entries, ${readCacheBytes} bytes`);
}

function dropEntry(path: string): void {
  const old = readCache.get(path);
  if (!old) return;
  readCache.delete(path);
  readCacheBytes -= old.counted;
}

const parses = (buf: Buffer): boolean => { try { JSON.parse(buf.toString("utf8")); return true; } catch { return false; } };

/**
 * A transcript's slim lines, user and assistant only (ISC-1002). A file already read is read again only from where it
 * stopped, after the newline it stopped at is confirmed; a shrunk or replaced file is read from its start, and a last
 * line with no newline is taken only once it is whole JSON (ISC-1001). The array is the cache's own: callers read it.
 */
export function readJsonl(path: string): Line[] {
  let st;
  try { st = statSync(path); } catch { dropEntry(path); return []; }
  let e = readCache.get(path);
  if (e && (e.dev !== st.dev || e.ino !== st.ino || st.size < e.offset)) e = undefined; // replaced, or shorter than where we stopped
  if (e && e.size === st.size && e.mtimeMs === st.mtimeMs) { keepEntry(path, e); return e.lines; }
  let fd: number;
  try { fd = openSync(path, "r"); } catch { dropEntry(path); return []; }
  try {
    if (e && e.offset > 0) {
      // The byte before the resume point must still be the newline the last read stopped after; else the file was rewritten.
      const probe = Buffer.alloc(1);
      if (readSync(fd, probe, 0, 1, e.offset - 1) !== 1 || probe[0] !== 0x0a) e = undefined;
    }
    if (e) readCounters.resumes++;
    else { e = { dev: st.dev, ino: st.ino, size: 0, mtimeMs: 0, offset: 0, lines: [], tracked: new Set(), bytes: 0, counted: 0 }; readCounters.fullReads++; }
    const entry = e;
    const take = (b: Buffer) => {
      const s = slimLine(b, entry.tracked);
      if (!s) return;
      entry.lines.push(s.line);
      entry.bytes += JSON.stringify(s.line).length;
    };
    let pos = entry.offset;
    let pending: Buffer[] = [];
    while (pos < st.size) {
      const len = Math.min(TEAM_CHUNK_BYTES, st.size - pos);
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, pos);
      if (n === 0) break; // truncated while reading; the next read sees the shorter file and starts over
      readCounters.parsedBytes += n;
      const chunk = buf.subarray(0, n);
      let from = 0;
      for (let nl = chunk.indexOf(0x0a, from); nl !== -1; nl = chunk.indexOf(0x0a, from)) {
        const piece = chunk.subarray(from, nl);
        take(pending.length ? Buffer.concat([...pending, piece]) : piece);
        pending = [];
        entry.offset = pos + nl + 1;
        from = nl + 1;
      }
      if (from < chunk.length) pending.push(chunk.subarray(from));
      pos += n;
    }
    // A final line with no newline yet is taken only when it is already whole JSON; a torn one waits for the writer.
    if (pending.length) {
      const tail = Buffer.concat(pending);
      if (parses(tail)) { take(tail); entry.offset = pos; }
    }
    entry.size = st.size; entry.mtimeMs = st.mtimeMs; entry.dev = st.dev; entry.ino = st.ino;
    keepEntry(path, entry);
    return entry.lines;
  } finally {
    closeSync(fd);
  }
}

export interface ToolUse { id: string; name: string; input: Record<string, unknown>; at: string }

export function toolUses(lines: Line[]): ToolUse[] {
  const seen = new Set<string>();
  const out: ToolUse[] = [];
  for (const l of lines) {
    if (l.type !== "assistant" || !Array.isArray(l.message?.content)) continue;
    for (const b of l.message!.content as Block[]) {
      if (b.type !== "tool_use" || !b.id || !b.name || seen.has(b.id)) continue;
      seen.add(b.id);
      out.push({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown>, at: l.timestamp ?? "" });
    }
  }
  return out;
}

const ZERO = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

/** Token usage, one entry per API message: a message is streamed as several transcript lines carrying the same id. */
export function tokens(lines: Line[], since?: number): { t: MemberView["tokens"]; model: string | null } {
  const byMsg = new Map<string, Record<string, number>>();
  let model: string | null = null;
  for (const l of lines) {
    if (l.type !== "assistant" || !l.message?.usage) continue;
    if (since !== undefined && Date.parse(l.timestamp ?? "") < since) continue;
    const key = l.message.id ?? `${l.timestamp}`;
    const u = l.message.usage, prev = byMsg.get(key) ?? {};
    byMsg.set(key, {
      i: Math.max(prev.i ?? 0, u.input_tokens ?? 0), o: Math.max(prev.o ?? 0, u.output_tokens ?? 0),
      r: Math.max(prev.r ?? 0, u.cache_read_input_tokens ?? 0), w: Math.max(prev.w ?? 0, u.cache_creation_input_tokens ?? 0),
    });
    if (l.message.model && !l.message.model.startsWith("<")) model = l.message.model;
  }
  const t = ZERO();
  for (const u of byMsg.values()) { t.input += u.i!; t.output += u.o!; t.cacheRead += u.r!; t.cacheWrite += u.w!; }
  t.total = t.input + t.output + t.cacheWrite; // cacheRead is reported, never summed in
  return { t, model };
}

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function editedPath(u: ToolUse): string | null {
  if (!FILE_TOOLS.has(u.name)) return null;
  const p = u.input.file_path ?? u.input.notebook_path;
  return typeof p === "string" && p.length > 0 ? p : null;
}

function summarize(u: ToolUse): string {
  const i = u.input;
  const pick = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : null);
  const s = pick("file_path") ?? pick("notebook_path") ?? pick("description") ?? pick("command") ?? pick("pattern")
    ?? (u.name === "SendMessage" ? `${pick("to") ?? "?"}: ${pick("summary") ?? ""}` : null)
    ?? Object.values(i).find((v) => typeof v === "string") as string | undefined ?? "";
  return maskSecrets(s.replace(/\s+/g, " ").slice(0, 100));
}

/** How many of a member's newest tool calls its card trails (Pulse ISA ISC-622). */
export const RECENT_TOOLS = 5;

/** A member's newest tool calls, newest first, each summarised and masked as `lastTool` is. */
function recentTools(uses: ToolUse[]): MemberView["recentTools"] {
  return uses.slice(-RECENT_TOOLS).reverse().map((u) => ({ name: u.name, summary: summarize(u), at: u.at }));
}

type Activity = { state: "working" | "idle" | "stalled"; first: string | null; last: string | null };

/** Mid-turn silence longer than this reads stalled (ISC-42). */
export const STALL_MS = 600_000;

/** idle once the last assistant message ends its turn; working while mid-turn; stalled when mid-turn and silent for ten minutes. */
function activity(lines: Line[], now: number): Activity {
  let first: string | null = null, last: string | null = null, kind: "assistant" | "user" | null = null, stop: string | null = null;
  for (const l of lines) {
    if (l.type !== "assistant" && l.type !== "user") continue;
    // The harness writes a compaction summary when a session is continued; it is not a turn (Agents ISA ISC-86).
    if (l.isCompactSummary === true) continue;
    if (!first) first = l.timestamp ?? null;
    last = l.timestamp ?? last;
    kind = l.type;
    stop = l.type === "assistant" ? (l.message?.stop_reason ?? null) : null;
  }
  const ended = kind === "assistant" && stop === "end_turn";
  const stale = last !== null && now - Date.parse(last) > STALL_MS;
  return { state: ended || kind === null ? "idle" : stale ? "stalled" : "working", first, last };
}

interface SpawnInfo { toolUseId: string; at: string; agentId: string | null }

/** Agent spawns by name in the main transcript, with the agent id read from the spawn result. */
function spawnsIn(lines: Line[]): Map<string, SpawnInfo> {
  const uses = toolUses(lines).filter((u) => u.name === "Agent" && typeof u.input.name === "string");
  const results = new Map<string, string>();
  for (const l of lines) {
    if (l.type !== "user" || !Array.isArray(l.message?.content)) continue;
    for (const b of l.message!.content as Block[]) {
      if (b.type !== "tool_result" || !b.tool_use_id) continue;
      const text = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? (b.content as Block[]).map((c) => c.text ?? "").join("\n") : "";
      const m = /agent_id:\s*(\S+)/.exec(text);
      if (m) results.set(b.tool_use_id, m[1]!);
    }
  }
  const out = new Map<string, SpawnInfo>();
  for (const u of uses) out.set(u.input.name as string, { toolUseId: u.id, at: u.at, agentId: results.get(u.id) ?? null });
  return out;
}

interface Meta { name?: string; agentType?: string; toolUseId?: string; finished?: boolean }
interface SubFile { agentId: string; file: string; meta: Meta }

export function subagentFiles(transcript: string): SubFile[] {
  const dir = join(dirname(transcript), basename(transcript, ".jsonl"), "subagents");
  if (!existsSync(dir)) return [];
  const out: SubFile[] = [];
  for (const f of readdirSync(dir)) {
    const m = /^agent-(.+)\.jsonl$/.exec(f);
    if (!m) continue;
    let meta: Meta = {};
    try { meta = JSON.parse(readFileSync(join(dir, `agent-${m[1]}.meta.json`), "utf8")) as Meta; } catch { /* no meta */ }
    out.push({ agentId: m[1]!, file: join(dir, f), meta });
  }
  return out;
}

/** The lead's addresses ("main", "team-lead", "lead") all read "lead"; any other address is returned as is. */
export const normalize = (n: string) => (n === "main" || n === "team-lead" || n === "lead" ? "lead" : n);
const TAG = /^\s*\[(C-\d+)\][ \t]*/;

/**
 * Replace secret-shaped values with a fixed `⟦masked:<class>⟧` (ISC-35). Uses the Replay detector; with no key there is
 * no per-secret hash, so two copies of one secret are not linkable here, which is the point on a display surface.
 */
export function maskSecrets(text: string): string {
  const spans = detect(text).filter((sp) => sp.end > sp.start).sort((a, b) => a.start - b.start || b.end - a.end);
  if (spans.length === 0) return text;
  let out = "", at = 0;
  for (const sp of spans) {
    if (sp.start < at) { if (sp.end > at) at = sp.end; continue; } // overlapping span: already covered
    out += text.slice(at, sp.start) + `⟦masked:${sp.cls}⟧`;
    at = sp.end;
  }
  return out + text.slice(at);
}

type Criteria = NonNullable<TeamView["criteria"]>;

/**
 * An ISA's criteria, recognized by IsaClaims: the one parser the Work board, ISASync and the gates count with, so
 * `ticked` and `total` here are the board's numbers (Pulse ISA ISC-606). This adds only what a view shows: each
 * criterion's text, its feature (the nearest `### F<n>` above it), and `checked`, the stricter closed state of
 * ISC-44: ticked AND a non-empty segment after the falsifier, judged from the criterion's own text.
 * An ISA with no criteria heading at all (a bare checklist, as a team fixture writes) is read as one criteria section.
 */
export function criteriaOf(isa: string | null): Criteria | null {
  if (!isa) return null;
  let st;
  try { st = statSync(isa); } catch { criteriaCache.delete(isa); return null; }
  // Parse an ISA once per file version because the view reads it often and large documents are costly to parse (ISC-1004).
  const sig = `${st.size}:${st.mtimeMs}`;
  const hit = criteriaCache.get(isa);
  if (hit?.sig === sig) { criteriaCache.delete(isa); criteriaCache.set(isa, hit); return hit.crit; }
  readCounters.isaParses++;
  const crit = parseCriteria(isa, readFileSync(isa, "utf8"));
  criteriaCache.delete(isa);
  criteriaCache.set(isa, { sig, crit });
  while (criteriaCache.size > CRITERIA_CACHE_MAX) criteriaCache.delete(criteriaCache.keys().next().value!);
  return crit;
}

/** ISAs kept parsed, by path; the least recently read is dropped past this. */
export const CRITERIA_CACHE_MAX = 256;
const criteriaCache = new Map<string, { sig: string; crit: Criteria }>();

function parseCriteria(isa: string, text: string): Criteria {
  const headed = isaBody(text).split(/\r?\n/).some((l) => CLAIMS_HEADING_RE.test(l) || BRIDGE_HEADING_RE.test(l) || ANTI_HEADING_RE.test(l));
  const source = headed ? text : `## Criteria\n${isaBody(text)}`;
  const lines = isaBody(source).split(/\r?\n/);
  const featureAt: Array<string | null> = [];
  let feature: string | null = null;
  for (const line of lines) {
    const h = /^###\s+(F\d+)\b/.exec(line);
    if (h) feature = h[1]!;
    featureAt.push(feature);
  }
  // A [DROPPED] tombstone is not work (IsaClaims claimsProgress), so the board never lists or counts it.
  const items: NonNullable<Criteria["items"]> = parseIsaClaimsText(source, { path: isa }).claims.filter((c) => !c.dropped).map((c) => {
    const raw = lines[c.line - 1] ?? "";
    const parsed = c.source === "table"
      ? raw.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => claimText(cell.trim())).find(Boolean) ?? null
      : claimText(stripBulletPrefix(raw));
    const segs = (parsed?.body ?? "").split(/\s+·\s+/);
    const fal = segs.findIndex((x) => /^Falsifier:/.test(x));
    // ISC-44: closed means ticked AND a non-empty segment follows the falsifier. A bare tick is not evidence.
    const evidenced = fal >= 0 && segs.slice(fal + 1).some((x) => x.trim().length > 0);
    return { id: c.id, text: segs[0]!.trim().slice(0, 300), checked: c.checked && evidenced, ticked: c.checked, feature: featureAt[c.line - 1] ?? null };
  });
  return { checked: items.filter((i) => i.checked).length, ticked: items.filter((i) => i.ticked).length, total: items.length, items };
}

const isProductFile = (p: string, m: TeamManifest): boolean => {
  const base = basename(p);
  if (m.isa && resolve(p) === resolve(m.isa)) return false;
  if (base === "ISA.md" || base === "ISA.html") return false;
  if (p.includes("/LIFEOS/MEMORY/") || p.includes(`/${TEAMS_DIR}/`)) return false;
  return true;
};

/** Compute a run's TeamView from its manifest and the session's transcripts. Read-only. */
export function viewRun(runId: string, opts: TeamOpts = {}): TeamView {
  return viewRunFrom(runId, opts, readJsonl);
}

/** `viewRun` with the transcript reader given: the slim reader in production, a full parse in the test that proves the slim one changes no view (ISC-1005). */
export function viewRunFrom(runId: string, opts: TeamOpts, read: (path: string) => Line[]): TeamView {
  const run = asItStands(readManifest(runId, opts), opts);
  const mainLines = read(run.transcript);
  const spawns = spawnsIn(mainLines);
  const subs = subagentFiles(run.transcript);
  const names = new Set(run.roster.map((r) => r.name));

  // A roster member is the Agent spawn carrying its name; one never spawned is left out and projects as not-started.
  const members = new Map<string, MemberSource>();
  for (const r of run.roster) {
    if (r.role === "lead") continue;
    const spawn = spawns.get(r.name);
    const sub = subs.find((s) => (spawn?.agentId && s.agentId === spawn.agentId) || (spawn && s.meta.toolUseId === spawn.toolUseId) || (s.meta.name ?? s.meta.agentType) === r.name);
    if (!spawn && !sub) continue;
    members.set(r.name, {
      agentId: sub?.agentId ?? spawn?.agentId ?? null, file: sub?.file ?? null, lines: sub ? read(sub.file) : [],
      finished: sub?.meta.finished === true, spawnAt: spawn?.at ?? null,
    });
  }

  return projectView({
    run, nowMs: nowOf(opts).getTime(), mainLines, members, decisions: readDecisions(runId, opts), workRoot: opts.workRoot,
    // Messages: every SendMessage tool call by a roster member inside the run window.
    messages: (senders, inWindow) => {
      const raw: RawMessage[] = [];
      const seenIds = new Set<string>();
      for (const s of senders) for (const u of s.uses) {
        if (u.name !== "SendMessage" || seenIds.has(u.id) || !inWindow(u.at)) continue;
        if (typeof u.input.message !== "string" || typeof u.input.to !== "string") continue; // protocol messages carry an object
        const to = normalize(u.input.to);
        if (to !== "*" && !names.has(to)) continue; // talk with an agent outside the roster (an auditor) is not the team's thread
        seenIds.add(u.id);
        raw.push({ from: s.name, to, at: u.at, summary: typeof u.input.summary === "string" ? u.input.summary : null, body: u.input.message });
      }
      return raw;
    },
  });
}

/** One spawned member as the projection reads it. A roster member absent from `ProjectionInput.members` was never spawned. */
export interface MemberSource {
  agentId: string | null;
  /** The member's transcript, or null when it was spawned but has no transcript yet. */
  file: string | null;
  lines: Line[];
  /** True when the record says the member finished (its meta file, or its workflow's result). */
  finished: boolean;
  /** When the lead spawned it, if the main transcript says; else its transcript's first line stands in. */
  spawnAt: string | null;
}

/**
 * A message before the projection numbers, orders, rooms and masks it. With `room` set the room is taken as given and
 * the body is not read for a `[C-n]` tag (the Native track has one room); without it, the Team track's tag rule applies.
 */
export interface RawMessage { from: string; to: string; at: string; summary: string | null; body: string; room?: string; kind?: "brief" | "handback" }

export interface ProjectionInput {
  /** A team run's manifest, or a regular session's stand-in for one (DevRecord). */
  run: TeamManifest;
  nowMs: number;
  mainLines: Line[];
  /** Spawned members by roster name. */
  members: Map<string, MemberSource>;
  /** Picks the thread from what the lead and each spawned member called; `inWindow` is the run's time window. */
  messages: (senders: Array<{ name: string; uses: ToolUse[] }>, inWindow: (at: string) => boolean) => RawMessage[];
  decisions: Decision[];
  /** Where vendor runs keep their result files (ISC-101). Default: LIFEOS/MEMORY/WORK. */
  workRoot?: string;
}

// ───────────────────────── vendor runs (Agents ISA F10) ─────────────────────────

/** The tool input a shell command arrives in: Bash's `command`, the REPL's `code`. */
export const SHELL_TEXT: Record<string, string> = { Bash: "command", REPL: "code" };
/**
 * The input key under which DevRecord's slim reader keeps a shell call's Worker.ts calls in place of its body, so the
 * body is never cached (ISC-80). A raw transcript's input never carries it; it is honoured only on a shell tool.
 */
export const WORKER_CALLS = "workerCalls";
/** The slug charset Worker.ts and CodexProgress.ts accept, since a slug names a directory. */
const WORKER_SLUG = /^[A-Za-z0-9._-]+$/;
/** A result file larger than this is not read: the helper's line, final message included, is far smaller. */
const RESULT_MAX_BYTES = 1024 * 1024;

export interface WorkerCall { lane: string; slug: string }

const isWorkerCall = (v: unknown): v is WorkerCall => {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return typeof c.lane === "string" && Object.prototype.hasOwnProperty.call(WORKERS, c.lane) && typeof c.slug === "string" && WORKER_SLUG.test(c.slug) && c.slug !== "." && c.slug !== "..";
};
const unquote = (w: string) => (w.length >= 2 && /^(['"]).*\1$/.test(w) ? w.slice(1, -1) : w);

/**
 * Every `Worker.ts <lane> --slug S` and `Worker.ts wait <lane> --slug S` in a shell text, in order. The text is
 * transcript content, so it is untrusted: a lane must be one of Worker.ts's own, a slug must be in its charset, and
 * anything else (a variable, a path, a retired lane) is not a call. A heredoc's body is a brief, never a call.
 */
/** At most this many Worker.ts calls are kept from one tool call. */
export const WORKER_CALLS_MAX = 32;

export function workerCallsIn(text: string): WorkerCall[] {
  const bare = text.replace(/<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?!\w)/g, "");
  const out: WorkerCall[] = [];
  for (const m of bare.matchAll(/(?:^|[\s/"'`])Worker\.ts[ \t]+([^\n;&|<>`)]*)/g)) {
    const words = (m[1] ?? "").trim().split(/[ \t]+/).map(unquote);
    const lane = ((words[0] === "wait" ? words[1] : words[0]) ?? "").toLowerCase();
    const flag = words.indexOf("--slug");
    const call = { lane, slug: flag >= 0 ? words[flag + 1] ?? "" : "" };
    if (isWorkerCall(call)) out.push(call);
    if (out.length >= WORKER_CALLS_MAX) break; // one tool call never carries more; bounds what the cache keeps (ISC-80)
  }
  return out;
}

/** The Worker.ts calls one tool call made: those DevRecord kept for it, else those in its shell text. */
function workerCallsOf(u: ToolUse): WorkerCall[] {
  const key = SHELL_TEXT[u.name];
  if (!key) return [];
  const kept = u.input[WORKER_CALLS];
  if (Array.isArray(kept)) return kept.filter(isWorkerCall);
  const text = u.input[key];
  return typeof text === "string" && text.includes("Worker.ts") ? workerCallsIn(text) : [];
}

/** A result file's verdict-bearing facts plus the binding CodexProgress stamps into it (RunBinding). */
interface ResultRecord { result: NonNullable<VendorRun["result"]>; sessionId: string | null; agentId: string | null }

/**
 * One result file, opened without following a link: a regular file no larger than RESULT_MAX_BYTES carrying a
 * verdict. `sig` names the file as it was read (inode, size, mtime), so a cache can tell when it changed. The record is
 * null for an absent, linked, oversize, torn or verdict-less file.
 */
function readResultFile(path: string): { sig: string | null; rec: ResultRecord | null } {
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); } catch { return { sig: null, rec: null }; } // absent, a link, or unreadable
  let parsed: unknown;
  let sig: string;
  try {
    const st = fstatSync(fd);
    sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (!st.isFile() || st.size > RESULT_MAX_BYTES) return { sig, rec: null };
    vendorCounters.resultReads++;
    const buf = Buffer.alloc(RESULT_MAX_BYTES + 1); // read at most the cap plus one byte, so a file still growing cannot run on
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > RESULT_MAX_BYTES) return { sig, rec: null };
    parsed = JSON.parse(buf.subarray(0, n).toString("utf8"));
  } catch { return { sig: null, rec: null }; } // a torn or foreign file is not a result
  finally { closeSync(fd); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { sig, rec: null };
  const r = parsed as Record<string, unknown>;
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? maskSecrets(v.trim().slice(0, max)) : null);
  const verdict = text(r.verdict, 40);
  if (!verdict) return { sig, rec: null };
  const ms = r.duration_ms;
  const id = (v: unknown) => (typeof v === "string" && BINDING_ID.test(v) ? v : null);
  return {
    sig,
    rec: {
      result: { verdict, model: text(r.observed_model, 120) ?? text(r.model, 120), durationMs: typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : null },
      sessionId: id(r.session_id), agentId: id(r.agent_id),
    },
  };
}

/**
 * A run's result file, read without writing and without following a link: the slug directory must be a real
 * directory directly inside the real WORK root, and the file a regular file no larger than RESULT_MAX_BYTES carrying
 * a verdict. null when any of that fails, the plain case being a run with no result file yet; undefined when the
 * slug has no folder at all, because Worker.ts makes the folder when a run starts, so a slug with none was only
 * mentioned (a brief, a test fixture), never run.
 */
function readVendorResult(realRoot: string, lane: string, slug: string): VendorRun["result"] | undefined {
  const dir = join(realRoot, slug);
  try { if (!lstatSync(dir).isDirectory()) return null; } catch { return undefined; } // lstat: a symlinked slug is not a directory
  return readResultFile(runFiles(dir, WORKERS[lane]!.name).resultFile).rec?.result ?? null;
}

/** The vendor runs a member's calls name, one per lane and slug at its first call, each with its result as read now. */
function vendorRuns(uses: ToolUse[], workRoot: string): VendorRun[] {
  const runs = new Map<string, VendorRun>();
  for (const u of uses) for (const c of workerCallsOf(u)) {
    const key = `${c.lane}/${c.slug}`;
    if (!runs.has(key)) runs.set(key, { lane: c.lane, slug: c.slug, at: u.at, result: null });
  }
  if (runs.size === 0) return [];
  let realRoot: string | null = null;
  try { realRoot = realpathSync(workRoot); } catch { /* no WORK root: no run has a result */ }
  const out = [...runs.values()];
  if (!realRoot) return out;
  const started: VendorRun[] = [];
  for (const r of out) { const res = readVendorResult(realRoot, r.lane, r.slug); if (res === undefined) continue; r.result = res; started.push(r); }
  return started;
}

// ── runs found by their binding (ISC-108) ──
// A call may write its slug any way (a REPL variable, a shell variable), so the calls alone miss runs. Every result
// file carries the session and agent that launched it, so the view also reads the result files that name its session.
// The WORK root holds thousands of slug folders; reading stays cheap because a result written during the session
// renamed into its folder after the session began, so only folders modified since then are looked in, a folder is
// looked in again only when its mtime moved, and a result file is parsed again only when its inode, size or mtime did.

/** The session and agent id charset CodexProgress's runBinding accepts. */
const BINDING_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Result files kept parsed and slug folders kept looked-in, by path; beyond this many of either the oldest goes first. */
const RESULT_CACHE_MAX = 16_384;
const resultCache = new Map<string, { sig: string; rec: ResultRecord | null }>();
interface FolderEntry { sig: string; results: Array<{ lane: string; rec: ResultRecord; endedMs: number }> }
/** Slug folders already looked in, by path, with what they held. */
const folderCache = new Map<string, FolderEntry>();
let slugListing: { root: string; mtimeMs: number; names: string[] } | null = null;
const vendorCounters = { resultReads: 0 };

/** How many result files have been parsed since the process started: a warm view parses none it parsed before. */
export function vendorReadStats(): { resultReads: number } { return { ...vendorCounters }; }

/** The slug folders directly inside the real WORK root, listed again only when the root itself changed. */
function slugFolders(realRoot: string): string[] {
  let mtimeMs: number;
  try { mtimeMs = lstatSync(realRoot).mtimeMs; } catch { return []; }
  if (slugListing && slugListing.root === realRoot && slugListing.mtimeMs === mtimeMs) return slugListing.names;
  let names: string[];
  try {
    names = readdirSync(realRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && WORKER_SLUG.test(d.name) && d.name !== "." && d.name !== "..") // a dirent of a link is not a directory
      .map((d) => d.name);
  } catch { return []; }
  slugListing = { root: realRoot, mtimeMs, names };
  return names;
}

/** One result file's record and when it was written, parsed only when the file changed since it was last read. */
function cachedResult(path: string): { rec: ResultRecord; endedMs: number } | null {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || !st.isFile()) { resultCache.delete(path); return null; } // absent (the common case) or a link
  const hit = resultCache.get(path);
  if (hit && hit.sig === `${st.ino}:${st.size}:${st.mtimeMs}`) return hit.rec ? { rec: hit.rec, endedMs: st.mtimeMs } : null;
  const { sig, rec } = readResultFile(path);
  resultCache.delete(path);
  if (sig) {
    resultCache.set(path, { sig, rec });
    if (resultCache.size > RESULT_CACHE_MAX) resultCache.delete(resultCache.keys().next().value!);
  }
  return rec ? { rec, endedMs: st.mtimeMs } : null;
}

/**
 * The results a slug folder holds, every session's, read again only when the folder changed: a result lands by a
 * rename (writeResult) and a stale one leaves by an unlink, and either moves the folder's mtime.
 */
function folderResults(dir: string, st: { ino: number | bigint; mtimeMs: number }): FolderEntry["results"] {
  const sig = `${st.ino}:${st.mtimeMs}`;
  const hit = folderCache.get(dir);
  if (hit && hit.sig === sig) return hit.results;
  const results: FolderEntry["results"] = [];
  for (const lane of Object.keys(WORKERS)) {
    const found = cachedResult(runFiles(dir, WORKERS[lane]!.name).resultFile);
    if (found) results.push({ lane, ...found });
  }
  folderCache.delete(dir);
  folderCache.set(dir, { sig, results });
  if (folderCache.size > RESULT_CACHE_MAX) folderCache.delete(folderCache.keys().next().value!);
  return results;
}

interface BoundRun { lane: string; slug: string; agentId: string | null; launchMs: number; result: NonNullable<VendorRun["result"]> }

/**
 * Every vendor run whose result file names `sessionId`, in real slug folders directly inside the real WORK root that
 * changed at or after `sinceMs`. Its launch time is when the result was written less the run's duration. Reads only.
 */
/**
 * Snapshot WORK folders and their lstat once and share the result briefly (Agents ISC-137). Team views ask once
 * per run, so reuse avoids repeated walks on Pulse's main thread. Links and vanished folders are omitted.
 */
const WORK_FOLDERS_TTL_MS = 5_000;
let workFolderWalk: { root: string; at: number; list: { slug: string; dir: string; st: import("node:fs").Stats }[] } | null = null;
export function workFolders(realRoot: string, now = Date.now()): { slug: string; dir: string; st: import("node:fs").Stats }[] {
  if (workFolderWalk && workFolderWalk.root === realRoot && now - workFolderWalk.at < WORK_FOLDERS_TTL_MS) return workFolderWalk.list;
  const list: { slug: string; dir: string; st: import("node:fs").Stats }[] = [];
  for (const slug of slugFolders(realRoot)) {
    const dir = join(realRoot, slug);
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st && st.isDirectory()) list.push({ slug, dir, st });
  }
  workFolderWalk = { root: realRoot, at: now, list };
  return list;
}

function boundRuns(workRoot: string, sessionId: string, sinceMs: number): BoundRun[] {
  if (!BINDING_ID.test(sessionId) || !Number.isFinite(sinceMs)) return [];
  let realRoot: string;
  try { realRoot = realpathSync(workRoot); } catch { return []; } // no WORK root: no run has a result
  const out: BoundRun[] = [];
  for (const { slug, dir, st: walked } of workFolders(realRoot)) {
    // The shared walk (at most 5 s old) only picks candidates; a candidate is read fresh, so a rewritten result is seen at once.
    if (walked.mtimeMs < sinceMs) continue; // untouched since the session began
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) continue; // a link now, or gone
    for (const r of folderResults(dir, st)) {
      if (r.rec.sessionId !== sessionId) continue;
      out.push({ lane: r.lane, slug, agentId: r.rec.agentId, launchMs: r.endedMs - (r.rec.result.durationMs ?? 0), result: r.rec.result });
    }
  }
  return out;
}

/**
 * Adds the runs whose result file names this session (ISC-108): each goes on the member its `agent_id` names, or the
 * lead when that is null. A run a member's own call already names stays where that call put it, so a run found both
 * ways shows once; an `agent_id` no member of this view carries puts the run nowhere. A run launched after the view's
 * window closed is not this run's.
 */
function addBoundRuns(members: MemberView[], sessionId: string, workRoot: string, startedMs: number, endedMs: number | null): void {
  const seen = new Set(members.flatMap((m) => (m.vendorRuns ?? []).map((r) => `${r.lane}/${r.slug}`)));
  const lead = members.find((m) => m.role === "lead");
  const byAgent = new Map(members.filter((m) => m.role !== "lead" && m.agentId).map((m) => [m.agentId!, m] as const));
  const grown = new Set<MemberView>();
  for (const b of boundRuns(workRoot, sessionId, startedMs)) {
    const key = `${b.lane}/${b.slug}`;
    if (seen.has(key) || (endedMs !== null && b.launchMs > endedMs)) continue;
    const m = b.agentId === null ? lead : byAgent.get(b.agentId);
    if (!m) continue;
    seen.add(key);
    (m.vendorRuns ??= []).push({ lane: b.lane, slug: b.slug, at: new Date(b.launchMs).toISOString(), result: b.result });
    grown.add(m);
  }
  for (const m of grown) m.vendorRuns!.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)); // stable: a call's runs keep their order
}

const withVendorRuns = (runs: VendorRun[]) => (runs.length > 0 ? { vendorRuns: runs } : {});

/**
 * The projection both tracks share: members, thread, rooms, criteria, alerts, record health, lead edits and totals,
 * from a manifest (or a session's stand-in for one) and the transcripts already read. Read-only, and it reads no file
 * except the ISA, the result files of the vendor runs a member's Worker.ts calls name (ISC-101), and the result files
 * in WORK folders changed since the run began, for the runs that name its session (ISC-108). A Team run reaches
 * it through `viewRun`; a regular session through DevRecord's `viewSession`.
 */
export function projectView(input: ProjectionInput): TeamView {
  const { run, nowMs, mainLines } = input;
  const startedMs = Date.parse(run.started);
  const endedMs = run.ended ? Date.parse(run.ended) : null;
  const inWindow = (at: string) => { const t = Date.parse(at); return t >= startedMs && (endedMs === null || t <= endedMs); };

  const crit = criteriaOf(run.isa);
  const closedIds = new Set((crit?.items ?? []).filter((i) => i.checked).map((i) => i.id));
  const heldView = (r: RosterMember) => { const held = holdsOf(r); return { held, closed: held.filter((h) => closedIds.has(h)).length }; };
  const mainUses = toolUses(mainLines);
  const names = new Set(run.roster.map((r) => r.name));
  const workRoot = input.workRoot ?? lifeosPath("MEMORY", "WORK");

  const senders: Array<{ name: string; uses: ToolUse[] }> = [{ name: "lead", uses: mainUses }];
  const unrecognized: string[] = [];
  const nonEmptyRaw = (p: string) => { try { return statSync(p).size > 0; } catch { return false; } };
  if (!recognized(mainLines) || (mainLines.length === 0 && nonEmptyRaw(run.transcript))) unrecognized.push(run.transcript);
  const members: MemberView[] = [];

  for (const r of run.roster) {
    if (r.role === "lead") {
      const act = activity(mainLines, nowMs);
      const { t, model } = tokens(mainLines, startedMs);
      const uses = mainUses.filter((u) => inWindow(u.at));
      const files: string[] = [];
      for (const u of uses) { const p = editedPath(u); if (p && !files.includes(p)) files.push(p); }
      const lastU = uses[uses.length - 1];
      members.push({
        ...r, holds: holdsOf(r), proves: provesOf(r), spawned: true, agentId: null, state: endedMs !== null ? "done" : act.state, model, tokens: t,
        tools: uses.length, lastTool: lastU ? { name: lastU.name, summary: summarize(lastU), at: lastU.at } : null, recentTools: recentTools(uses),
        files, started: run.started, lastActive: act.last, criteria: heldView(r), ...withVendorRuns(vendorRuns(uses, workRoot)),
      });
      continue;
    }
    const src = input.members.get(r.name);
    if (!src) {
      members.push({ ...r, holds: holdsOf(r), proves: provesOf(r), spawned: false, agentId: null, state: "not-started", model: null, tokens: ZERO(), tools: 0, lastTool: null, recentTools: [], files: [], started: null, lastActive: null, criteria: heldView(r) });
      continue;
    }
    const lines = src.lines;
    if (src.file && (!recognized(lines) || (lines.length === 0 && nonEmptyRaw(src.file)))) unrecognized.push(src.file);
    const uses = toolUses(lines);
    senders.push({ name: r.name, uses });
    const act = activity(lines, nowMs);
    const { t, model } = tokens(lines);
    const files: string[] = [];
    for (const u of uses) { const p = editedPath(u); if (p && !files.includes(p)) files.push(p); }
    const lastU = uses[uses.length - 1];
    const done = src.finished || endedMs !== null;
    members.push({
      ...r, holds: holdsOf(r), proves: provesOf(r), spawned: true, agentId: src.agentId,
      state: done ? "done" : src.file ? act.state : "working", model, tokens: t, tools: uses.length,
      lastTool: lastU ? { name: lastU.name, summary: summarize(lastU), at: lastU.at } : null, recentTools: recentTools(uses),
      files, started: act.first ?? src.spawnAt ?? null, lastActive: act.last, criteria: heldView(r), ...withVendorRuns(vendorRuns(uses, workRoot)),
    });
  }

  addBoundRuns(members, run.sessionId, workRoot, startedMs, endedMs);

  // The thread, in time order (a stable sort: equal times keep the order the caller gave).
  const raw = input.messages(senders, inWindow).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const lastRoom = new Map<string, string>();
  const messages: TeamMessage[] = raw.map((m, i) => {
    const tag = m.room === undefined ? TAG.exec(m.body.split("\n")[0] ?? "") : null;
    const room = m.room ?? (tag ? tag[1]! : lastRoom.get(m.from) ?? "C-0");
    lastRoom.set(m.from, room);
    const text = maskSecrets(tag ? m.body.replace(TAG, "") : m.body);
    const files = [...new Set((text.match(/(?:\/|~\/)?(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,6}\b/g) ?? []).filter((f) => !f.includes("://")))].slice(0, 20);
    return {
      id: `M-${i + 1}`, at: m.at, from: m.from, to: m.to, room,
      summary: m.summary === null ? null : maskSecrets(m.summary), text,
      refs: { criteria: [...new Set(text.match(/ISC-\d+(?:\.\d+)?/g) ?? [])], files },
      ...(m.kind ? { kind: m.kind } : {}),
    };
  });

  // Rooms: the manifest's, plus any room a message names that the manifest never opened.
  const roomsOut: TeamView["rooms"] = run.rooms.map((r) => ({ ...r, messages: 0, last: null }));
  for (const msg of messages) {
    let r = roomsOut.find((x) => x.id === msg.room);
    if (!r) { r = { id: msg.room, title: msg.room, members: [], opened: msg.at, messages: 0, last: null }; roomsOut.push(r); }
    r.messages++; r.last = msg.at;
    for (const n of [msg.from, msg.to]) if (names.has(n) && !r.members.includes(n)) r.members.push(n);
  }

  const leadEdits = [...new Set(mainUses.filter((u) => inWindow(u.at)).map(editedPath).filter((p): p is string => p !== null && isProductFile(p, run)))];

  const totalTokens = members.reduce((a, m) => a + m.tokens.total, 0);
  const alerts: TeamView["alerts"] = [];
  if (run.tokenCeiling > 0 && totalTokens > run.tokenCeiling) alerts.push({ kind: "token-ceiling", detail: `${totalTokens} tokens against a ceiling of ${run.tokenCeiling}` });
  const toolTimes = new Map(senders.map((x) => [x.name, x.uses.filter((u) => u.name !== "SendMessage").map((u) => Date.parse(u.at))]));
  const quiet = (n: string, from: string, to: string) => !(toolTimes.get(n) ?? []).some((t) => t > Date.parse(from) && t < Date.parse(to));
  for (let i = 0; i < messages.length; ) {
    const a = messages[i]!.from, b = messages[i]!.to;
    let j = i + 1;
    if (a !== b && names.has(a) && names.has(b)) {
      while (j < messages.length) {
        const prev = messages[j - 1]!, cur = messages[j]!;
        if (cur.from !== prev.to || cur.to !== prev.from) break;
        if (!quiet(a, prev.at, cur.at) || !quiet(b, prev.at, cur.at)) break;
        j++;
      }
    }
    if (j - i >= 4) { alerts.push({ kind: "ping-pong", detail: `${a} and ${b} traded ${j - i} messages with no tool call between them (${messages[i]!.id} to ${messages[j - 1]!.id})` }); i = j; } else i++;
  }
  return {
    run, members, messages, rooms: roomsOut, decisions: input.decisions, criteria: crit, alerts, recordHealth: { status: unrecognized.length ? "unrecognized" : "ok", files: unrecognized }, leadEdits,
    totals: { tokens: totalTokens, tools: members.reduce((a, m) => a + m.tools, 0), messages: messages.length, elapsedMs: Math.max(0, (endedMs ?? nowMs) - startedMs) },
  };
}

export interface TeamRunSummary {
  id: string; title: string; ask: string; team: string; started: string; ended: string | null; live: boolean;
  criteria: { checked: number; ticked: number; total: number } | null; totals: TeamView["totals"]; messages: number; leadEdits: number; alerts: number; health: "ok" | "unrecognized";
  members: Array<{ name: string; color: string; role: "lead" | "member"; state: MemberView["state"] }>;
}

/** Ended runs' summaries kept by run folder; the least recently listed is dropped past this. */
export const SUMMARY_CACHE_MAX = 512;
const summaryCache = new Map<string, { sig: string; summary: TeamRunSummary }>();

const fileSig = (p: string | null | undefined): string => {
  if (!p) return "-";
  try { const s = statSync(p); return `${s.size}:${s.mtimeMs}`; } catch { return "-"; }
};

/**
 * Every run, newest first, as a summary the Teams tab lists. A run that has ended (by its manifest, or because its
 * lead session is gone: asItStands) is projected once and its summary reused until something it was drawn from
 * changes: its manifest, its decisions file, its ISA, or its lead transcript (ISC-1003). A live run is projected on
 * every call.
 * shortcut: an ended run's subagent transcripts and vendor result files are not in the check, because a run that
 * ended has none still being written; upgrade if a member can outlive its run.
 */
export function listRuns(opts: TeamOpts = {}): TeamRunSummary[] {
  const out: TeamRunSummary[] = [];
  for (const m of listManifests(opts)) {
    try {
      const dir = runDir(m.id, opts);
      const stands = asItStands(m, opts);
      const sig = stands.ended === null ? null : [fileSig(join(dir, "run.json")), fileSig(join(dir, "decisions.jsonl")), fileSig(m.isa), fileSig(m.transcript), stands.ended, opts.workRoot ?? ""].join("|");
      const key = join(dir, "run.json");
      const hit = sig === null ? undefined : summaryCache.get(key);
      if (hit && hit.sig === sig) {
        summaryCache.delete(key);
        summaryCache.set(key, hit);
        readCounters.summariesReused++;
        out.push(hit.summary);
        continue;
      }
      const v = viewRun(m.id, opts);
      readCounters.summariesProjected++;
      const summary: TeamRunSummary = {
        id: m.id, title: m.title, ask: m.ask, team: m.team, started: m.started, ended: v.run.ended, live: v.run.ended === null,
        criteria: v.criteria ? { checked: v.criteria.checked, ticked: v.criteria.ticked, total: v.criteria.total } : null, totals: v.totals,
        messages: v.messages.length, leadEdits: v.leadEdits.length, alerts: v.alerts.length, health: v.recordHealth.status,
        members: v.members.map((x) => ({ name: x.name, color: x.color, role: x.role, state: x.state })),
      };
      if (sig !== null && summary.ended !== null) {
        summaryCache.delete(key);
        summaryCache.set(key, { sig, summary });
        while (summaryCache.size > SUMMARY_CACHE_MAX) summaryCache.delete(summaryCache.keys().next().value!);
        invariant(summaryCache.size <= SUMMARY_CACHE_MAX, "run summary cache out of bounds");
      }
      out.push(summary);
    } catch { /* one unreadable run never hides the others */ }
  }
  return out;
}

/** The newest run id, or null. */
export function latestRunId(opts: TeamOpts = {}): string | null {
  return listManifests(opts)[0]?.id ?? null;
}


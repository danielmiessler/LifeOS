/**
 * DevRecord — the Native track's view: a regular session drawn as a TeamView, with no manifest and nothing asked of
 * the run (Agents ISA F7, ISC-70 to ISC-83).
 *
 * The main session is the lead; every subagent transcript the session holds is a member:
 *   direct agents     <project>/<sessionId>/subagents/agent-<id>.jsonl (+ .meta.json)
 *   workflow lanes    <project>/<sessionId>/subagents/workflows/<wf_id>/agent-<id>.jsonl (+ .meta.json, + journal.jsonl)
 * An agent's brief (its Agent call's prompt) and its hand-back (its final report) are messages beside the SendMessage
 * calls the lead and its agents trade. Each AskUserQuestion in the main transcript is a decision.
 *
 * The projection is TeamRecord's `projectView`, the same code the Team tab reads; this module only finds the facts.
 * Its transcript reader is its own: incremental (a grown file is read from where the last read stopped; a shrunk or
 * replaced one from the start), slim (only the fields the projection reads are kept), and it yields to the event loop
 * after every chunk of at most 1 MB so the Pulse daemon never stalls on a 70 MB session.
 *
 * Read-only: nothing here writes, creates, renames or deletes a file (ISC-77).
 *
 * Contract: ./TeamTypes.ts. ISA: LIFEOS/AGENTS/ISA.md (F7) (maintainer-side; not in the public release). Served by LIFEOS/PULSE/Observability/dev-routes.ts.
 *
 * @version 1.0.0.0
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HANDBACK_TOOL, TeamError, criteriaOf, maskSecrets, normalize, projectView, slimLine, toolUses, type Line, type MemberSource, type RawMessage, type ToolUse } from "./TeamRecord";
import type { Decision, MemberView, RosterMember, TeamManifest, TeamView } from "./TeamTypes";

/** A Claude Code session id. Anything else from a URL never reaches the filesystem. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The facts a transcript cannot give, from the caller (the work registry). */
export interface SessionInput {
  sessionId: string;
  /** Absolute path of `<sessionId>.jsonl`. */
  transcript: string;
  title: string;
  /** Absolute path of the session's ISA, or null. */
  isa: string | null;
  /** The registry's own notion of live: a live session has no end time. */
  active: boolean;
  /** The registry row keys this session carries, its default row first. */
  rows: string[];
  /** The row whose ISA and title these are; when absent, the default row (`rows[0]`), or null when there is none. */
  row?: string | null;
  /** Every row's ISA and title, in `rows` order. When absent only the default row's is known (`title`, `isa`). */
  isas?: SessionIsa[];
}

/** One ISA a session touched: the work row that names it, that row's title, and the ISA's absolute path (or null). */
export interface SessionIsa { row: string; title: string; isa: string | null }

export interface DevOpts {
  now?: () => Date;
  /** Where vendor runs keep their result files (Agents ISA ISC-101). Default: LIFEOS/MEMORY/WORK. */
  workRoot?: string;
}

export interface DevRunSummary {
  id: string; title: string; ask: ""; team: "native"; started: string; ended: string | null; live: boolean;
  /** The newest write across the main transcript and every agent transcript, from stat (ISC-609). */
  lastActive: string;
  /** The default row's ISA, counted as the board counts it (ticked, total) plus the closed-with-evidence count. */
  criteria: { checked: number; ticked: number; total: number } | null; totals: null; messages: null; leadEdits: null; alerts: null; health: "ok";
  members: Array<{ name: string; color: string; role: "lead" | "member"; state: MemberView["state"] }>;
  agents: number;
  rows: string[];
  /** One entry per work row, default first (ISC-607), so the tab can name and switch between every ISA. */
  isas: SessionIsa[];
}

export const NATIVE_LEAD: RosterMember = { name: "lead", role: "lead", agent: "main", lane: "The main session", color: "var(--series-1)" };

/** Member colours: CSS series variables 2..8, cycled in spawn order. The client resolves them per theme. */
const seriesColor = (i: number) => `var(--series-${2 + (i % 7)})`;

// ───────────────────────── the reader ─────────────────────────

/** The largest slice read before yielding to the event loop (ISC-83). */
export const CHUNK_BYTES = 1024 * 1024;
/** Transcripts kept in the reader cache; the least recently read is dropped past this. */
const MAX_CACHED = 1000;

interface Stamped { text: string; at: string }
/** A background agent's stop, as the harness announces it in the spawner's transcript. */
interface TaskNote { toolUseId: string | null; taskId: string | null; result: string; at: string }
/** An in-process teammate going idle with a result, as the harness relays it to its spawner (`from` is its name). */
interface IdleNote { from: string; result: string; at: string }

/** What one transcript holds that the projection reads. */
export interface TranscriptRecord {
  lines: Line[];
  /** The first real prompt: the principal's first message in a main transcript, the brief in an agent's. */
  first: Stamped | null;
  /** The newest assistant text, the hand-back of an agent that finished. */
  lastText: Stamped | null;
  notes: TaskNote[];
  idles: IdleNote[];
  /** Agent and AskUserQuestion call ids seen so far, whose results are kept; every other result's body is dropped. */
  tracked: Set<string>;
}

interface CacheEntry { dev: number; ino: number; size: number; mtimeMs: number; offset: number; rec: TranscriptRecord }

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<TranscriptRecord>>();
const counters = { parsedBytes: 0, yields: 0 };

/** Bytes the reader has read from transcripts, and times it yielded, since the last reset. Tests read these. */
export function readerStats(): { parsedBytes: number; yields: number } { return { ...counters }; }

/** Forget every cached transcript and zero the counters (tests). */
export function resetReader(): void { cache.clear(); counters.parsedBytes = 0; counters.yields = 0; }

/** Bytes the cache holds for one transcript, as JSON (ISC-80); 0 when it is not cached. */
export function cachedBytes(path: string): number {
  const e = cache.get(path);
  if (!e) return 0;
  const { lines, first, lastText, notes, idles } = e.rec;
  return Buffer.byteLength(JSON.stringify({ lines, first, lastText, notes, idles }));
}

const emptyRecord = (): TranscriptRecord => ({ lines: [], first: null, lastText: null, notes: [], idles: [], tracked: new Set() });
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));

/** Read a transcript through the cache. Reads of one path are serialized so two callers never append twice. */
export function readTranscript(path: string): Promise<TranscriptRecord> {
  const prev = inflight.get(path);
  const next = (prev ? prev.then(() => readInto(path), () => readInto(path)) : readInto(path));
  inflight.set(path, next);
  const clear = () => { if (inflight.get(path) === next) inflight.delete(path); };
  next.then(clear, clear);
  return next;
}

async function readInto(path: string): Promise<TranscriptRecord> {
  let st;
  try { st = await stat(path); } catch { cache.delete(path); return emptyRecord(); }
  let e = cache.get(path);
  // A replaced file (new inode) or one shorter than where we stopped is read again from the start.
  if (e && (e.dev !== st.dev || e.ino !== st.ino || st.size < e.offset)) e = undefined;
  if (e && e.size === st.size && e.mtimeMs === st.mtimeMs) { touch(path, e); return e.rec; }
  const fh = await open(path, "r");
  try {
    if (e && e.offset > 0) {
      // The byte before the resume point must still be the newline the last read stopped after; else the file was rewritten.
      const probe = Buffer.alloc(1);
      const { bytesRead } = await fh.read(probe, 0, 1, e.offset - 1);
      if (bytesRead !== 1 || probe[0] !== 0x0a) e = undefined;
    }
    const entry: CacheEntry = e ?? { dev: st.dev, ino: st.ino, size: 0, mtimeMs: 0, offset: 0, rec: emptyRecord() };
    let pos = entry.offset;
    let pending: Buffer[] = [];
    while (pos < st.size) {
      const len = Math.min(CHUNK_BYTES, st.size - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead === 0) break; // truncated while reading; the next read sees the shorter file and starts over
      counters.parsedBytes += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      let from = 0;
      for (let nl = chunk.indexOf(0x0a, from); nl !== -1; nl = chunk.indexOf(0x0a, from)) {
        const piece = chunk.subarray(from, nl);
        ingest(entry.rec, pending.length ? Buffer.concat([...pending, piece]) : piece);
        pending = [];
        entry.offset = pos + nl + 1;
        from = nl + 1;
      }
      if (from < chunk.length) pending.push(chunk.subarray(from));
      pos += bytesRead;
      counters.yields++;
      await yieldToLoop();
    }
    // A final line with no newline yet is taken only when it is already whole JSON; a torn one waits for the writer.
    if (pending.length) {
      const tail = Buffer.concat(pending);
      if (parses(tail)) { ingest(entry.rec, tail); entry.offset = pos; }
    }
    entry.size = st.size;
    entry.mtimeMs = st.mtimeMs;
    entry.dev = st.dev;
    entry.ino = st.ino;
    touch(path, entry);
    return entry.rec;
  } finally {
    await fh.close();
  }
}

function touch(path: string, e: CacheEntry): void {
  cache.delete(path);
  cache.set(path, e);
  while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
}

function parses(buf: Buffer): boolean {
  try { JSON.parse(buf.toString("utf8")); return true; } catch { return false; }
}

/** Keep one transcript line's projected fields (TeamRecord's slimLine, the one slimming function) and this reader's extras: the first prompt, the newest assistant text, task notes and idles. */
function ingest(rec: TranscriptRecord, buf: Buffer): void {
  const s = slimLine(buf, rec.tracked);
  if (!s) return;
  rec.lines.push(s.line);
  const at = s.line.timestamp;
  if (!at) return;

  const l = s.raw;
  const text = s.texts.join("\n");
  if (l.type === "assistant") {
    if (text.trim()) rec.lastText = { text: text.trim(), at };
    return;
  }
  if (text.includes("<task-notification>")) { rec.notes.push(...notesIn(text, at)); return; }
  if (text.includes("<teammate-message")) { rec.idles.push(...idlesIn(text, at)); return; } // relayed traffic, never a prompt
  if (rec.first || s.toolResult || l.isMeta === true) return;
  const origin = l.origin as { kind?: unknown } | undefined;
  if (origin && typeof origin === "object" && origin.kind !== "human") return;
  const prompt = promptText(text);
  if (prompt) rec.first = { text: prompt, at };
}

const TAG_FIELD = (block: string, tag: string): string | null => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return m ? m[1]!.trim() : null;
};

/** The marker the harness appends to a long idle result it cut; the cut text is all the record holds. */
const TRUNCATED = /\s*\[result truncated[^\]\n]*\]\s*$/;

/**
 * Idle notifications with a result inside `<teammate-message>` wrappers (one line can carry several). A wrapper whose
 * body is prose is the teammate's SendMessage, read from the teammate's own transcript instead; one with no result,
 * or an empty one, says nothing.
 */
function idlesIn(text: string, at: string): IdleNote[] {
  const out: IdleNote[] = [];
  for (const m of text.matchAll(/<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>/g)) {
    const body = m[2]!.trim();
    if (!body.startsWith("{")) continue;
    let j: { type?: unknown; from?: unknown; timestamp?: unknown; result?: unknown };
    try { j = JSON.parse(body) as typeof j; } catch { continue; }
    if (!j || j.type !== "idle_notification" || typeof j.result !== "string") continue;
    const result = j.result.replace(TRUNCATED, "").trim();
    const from = typeof j.from === "string" && j.from ? j.from : /teammate_id="([^"]+)"/.exec(m[1]!)?.[1];
    if (!result || !from) continue;
    out.push({ from, result, at: typeof j.timestamp === "string" && !Number.isNaN(Date.parse(j.timestamp)) ? j.timestamp : at });
  }
  return out;
}

function notesIn(text: string, at: string): TaskNote[] {
  const out: TaskNote[] = [];
  for (const m of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const block = m[1]!;
    const start = block.indexOf("<result>"), end = block.lastIndexOf("</result>");
    const result = start >= 0 && end > start ? block.slice(start + "<result>".length, end).trim() : "";
    if (!result) continue;
    out.push({ toolUseId: TAG_FIELD(block, "tool-use-id"), taskId: TAG_FIELD(block, "task-id"), result, at });
  }
  return out;
}

/** The words of a prompt with harness wrappers removed, or null when the line is harness traffic, not a prompt. */
function promptText(raw: string): string | null {
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (!text) return null;
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
    return `${command[1]!.trim()} ${args ? args[1]!.trim() : ""}`.trim() || null;
  }
  if (/^<[a-z][\w-]*[\s>]/i.test(text)) return null; // a harness tag (teammate message, local command output, caveat)
  return text;
}

// ───────────────────────── the session's agents ─────────────────────────

interface AgentMeta {
  name?: string; description?: string; agentType?: string; spawnedAgentType?: string; customAgentType?: string;
  toolUseId?: string; finished?: boolean; workflowPhase?: string;
}

interface AgentFile {
  agentId: string;
  file: string;
  meta: AgentMeta;
  /** wf_ id for a workflow lane agent, else null. */
  workflow: string | null;
  /** True when the record says it finished: its meta, or its workflow journal's result. */
  finished: boolean;
  /** Birth time in nanoseconds: spawn order. */
  born: bigint;
  /** Last write, epoch ms (0 when it could not be read). */
  modifiedMs: number;
}

const WORKFLOW_ID = /^wf_[A-Za-z0-9_-]{1,80}$/;
const AGENT_FILE = /^agent-(.+)\.jsonl$/;

function readMeta(path: string): AgentMeta {
  try {
    const m = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return m && typeof m === "object" && !Array.isArray(m) ? (m as AgentMeta) : {};
  } catch { return {}; /* no meta yet, or torn */ }
}

/** Agent ids a workflow's journal records a result for. */
function journalResults(dir: string): Set<string> {
  const out = new Set<string>();
  let text: string;
  try { text = readFileSync(join(dir, "journal.jsonl"), "utf8"); } catch { return out; }
  for (const line of text.split("\n")) {
    if (!line.startsWith('{"type":"result"')) continue;
    try { const j = JSON.parse(line) as { agentId?: unknown }; if (typeof j.agentId === "string") out.add(j.agentId); } catch { /* torn tail */ }
  }
  return out;
}

/** One stat of an agent transcript: its birth time (spawn order) and its last write. */
function timesOf(path: string): { born: bigint; modifiedMs: number } {
  const none = BigInt(0); // no bigint literal: the Pulse client build targets below ES2020
  try {
    const s = statSync(path, { bigint: true });
    return { born: s.birthtimeNs > none ? s.birthtimeNs : s.ctimeNs, modifiedMs: Number(s.mtimeMs) };
  } catch { return { born: none, modifiedMs: 0 }; }
}

/** Every subagent transcript of the session, in spawn order. Reads directories and meta files only, never a transcript. */
function agentFiles(transcript: string): AgentFile[] {
  const dir = join(dirname(transcript), basename(transcript, ".jsonl"), "subagents");
  if (!existsSync(dir)) return [];
  const out: AgentFile[] = [];
  const collect = (d: string, workflow: string | null, done: Set<string>) => {
    for (const f of readdirSync(d)) {
      const m = AGENT_FILE.exec(f);
      if (!m) continue;
      const meta = readMeta(join(d, `agent-${m[1]}.meta.json`));
      const file = join(d, f);
      out.push({ agentId: m[1]!, file, meta, workflow, finished: meta.finished === true || done.has(m[1]!), ...timesOf(file) });
    }
  };
  collect(dir, null, new Set());
  const wfRoot = join(dir, "workflows");
  if (existsSync(wfRoot)) {
    for (const wf of readdirSync(wfRoot)) {
      const wd = join(wfRoot, wf);
      if (!WORKFLOW_ID.test(wf) || !statSync(wd).isDirectory()) continue;
      collect(wd, wf, journalResults(wd));
    }
  }
  return out.sort((a, b) => (a.born < b.born ? -1 : a.born > b.born ? 1 : a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

const clean = (s: string | undefined) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");

/** Roster names, unique in the run and readable: the Agent call's name, else its description, " 2", " 3" on a clash. */
function nameAll(files: AgentFile[], spawnOf: (f: AgentFile) => AgentSpawn | null): string[] {
  const used = new Set<string>(["lead"]);
  return files.map((f) => {
    const s = spawnOf(f);
    const base = maskSecrets(clean(f.meta.name) || clean(s?.input.name) || clean(f.meta.description) || clean(s?.input.description) || clean(f.meta.agentType) || f.agentId);
    let name = base;
    for (let n = 2; used.has(name) || normalize(name) === "lead"; n++) name = `${base} ${n}`;
    used.add(name);
    return name;
  });
}

const agentTypeOf = (f: AgentFile, s: AgentSpawn | null): string =>
  maskSecrets(clean(f.meta.spawnedAgentType) || clean(f.meta.customAgentType) || clean(s?.input.subagent_type) || clean(f.meta.agentType) || "agent");

const laneOf = (f: AgentFile, s: AgentSpawn | null): string => {
  const label = clean(f.meta.description) || clean(s?.input.description) || agentTypeOf(f, s);
  return maskSecrets(f.workflow && clean(f.meta.workflowPhase) ? `${clean(f.meta.workflowPhase)} · ${label}` : label);
};

const heldIn = (text: string): string[] => [...new Set(text.match(/ISC-\d+(?:\.\d+)?/g) ?? [])];

// ───────────────────────── list ─────────────────────────

function statTimes(path: string): { started: string; modified: string; modifiedMs: number } | null {
  try {
    const s = statSync(path);
    const born = s.birthtimeMs > 0 ? s.birthtimeMs : s.ctimeMs;
    return { started: new Date(born).toISOString(), modified: new Date(s.mtimeMs).toISOString(), modifiedMs: s.mtimeMs };
  } catch { return null; }
}

/**
 * Every session as a summary for the Development tab's list: live first, then newest first. Parses no transcript
 * (ISC-81): the caller's facts, file stat times, the subagent directories and their meta files are all it reads.
 * A session whose transcript is missing is left out.
 */
export function listSessions(inputs: SessionInput[], _opts: DevOpts = {}): DevRunSummary[] {
  const out: DevRunSummary[] = [];
  for (const input of inputs) {
    if (!SESSION_ID.test(input.sessionId)) continue;
    const times = statTimes(input.transcript);
    if (!times) continue;
    const files = agentFiles(input.transcript);
    const names = nameAll(files, () => null);
    const crit = criteriaOf(input.isa);
    out.push({
      id: input.sessionId, title: maskSecrets(input.title), ask: "", team: "native",
      started: times.started, ended: input.active ? null : times.modified, live: input.active,
      lastActive: new Date(Math.max(times.modifiedMs, ...files.map((f) => f.modifiedMs))).toISOString(),
      criteria: crit ? { checked: crit.checked, ticked: crit.ticked, total: crit.total } : null,
      totals: null, messages: null, leadEdits: null, alerts: null, health: "ok",
      members: [
        { name: NATIVE_LEAD.name, color: NATIVE_LEAD.color, role: "lead", state: input.active ? "working" : "done" },
        ...files.map((f, i) => ({ name: names[i]!, color: seriesColor(i), role: "member" as const, state: (f.finished || !input.active ? "done" : "working") as MemberView["state"] })),
      ],
      agents: files.length,
      rows: [...input.rows],
      isas: (input.isas ?? (input.rows[0] !== undefined ? [{ row: input.row ?? input.rows[0], title: input.title, isa: input.isa }] : []))
        .map((x) => ({ row: x.row, title: maskSecrets(x.title), isa: x.isa })),
    });
  }
  return out.sort((a, b) => Number(b.live) - Number(a.live) || Date.parse(b.started) - Date.parse(a.started));
}

// ───────────────────────── view ─────────────────────────

interface AgentSpawn { use: ToolUse; input: { name?: string; description?: string; subagent_type?: string; prompt?: string }; owner: string }

/** The agent id a spawn's result names: from the harness's structured result, else its text. */
function agentIdOfResult(line: Line, text: string): string | null {
  const r = line.toolUseResult as { agentId?: unknown } | undefined;
  if (r && typeof r.agentId === "string") return r.agentId;
  const m = /agent_?id:\s*([A-Za-z0-9_-]+)/i.exec(text);
  return m ? m[1]! : null;
}

const LAUNCHED = /^(Async agent launched|Spawned successfully)/;

interface ToolResult { toolUseId: string; at: string; text: string; isError: boolean; line: Line }

function toolResults(lines: Line[]): ToolResult[] {
  const out: ToolResult[] = [];
  for (const l of lines) {
    if (l.type !== "user" || !Array.isArray(l.message?.content)) continue;
    for (const b of l.message!.content as Array<{ type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
      if (b.type !== "tool_result" || !b.tool_use_id || typeof b.content !== "string") continue;
      out.push({ toolUseId: b.tool_use_id, at: l.timestamp ?? "", text: b.content, isError: b.is_error === true, line: l });
    }
  }
  return out;
}

/** The answer a question got, from AskUserQuestion's structured result, else its text (`"question"="answer"`). */
function answerOf(result: ToolResult, question: string): string | null {
  const answers = (result.line.toolUseResult as { answers?: Record<string, unknown> } | undefined)?.answers;
  if (answers && typeof answers[question] === "string") return answers[question] as string;
  const key = `"${question}"="`;
  const i = result.text.indexOf(key);
  if (i < 0) return null;
  const rest = result.text.slice(i + key.length);
  const end = rest.search(/"(?:[.,]\s|\.?$)/);
  return end >= 0 ? rest.slice(0, end) : null;
}

function validate(input: SessionInput): void {
  if (typeof input.sessionId !== "string" || !SESSION_ID.test(input.sessionId)) throw new TeamError(`not a session id: ${String(input.sessionId).slice(0, 60)}`);
  if (typeof input.transcript !== "string" || basename(input.transcript) !== `${input.sessionId}.jsonl`) throw new TeamError(`transcript is not ${input.sessionId}.jsonl`);
  if (!existsSync(input.transcript)) throw new TeamError(`no transcript for session ${input.sessionId}`, "not-found");
}

/**
 * A regular session's TeamView (ISC-70): the main session is the lead, each subagent transcript a member, briefs and
 * hand-backs and lead-agent SendMessages the thread, each AskUserQuestion a decision. Reads only; projects through
 * TeamRecord's `projectView`, the code the Team tab reads (ISC-82).
 */
export async function viewSession(input: SessionInput, opts: DevOpts = {}): Promise<TeamView> {
  validate(input);
  const nowMs = (opts.now ?? (() => new Date()))().getTime();
  const main = await readTranscript(input.transcript);
  const files = agentFiles(input.transcript);
  const recs: TranscriptRecord[] = [];
  for (const f of files) recs.push(await readTranscript(f.file));

  // Agent calls anywhere in the session (a member may spawn its own), and the agent id each spawn's result names.
  const spawnsById = new Map<string, AgentSpawn>();
  const spawnByAgent = new Map<string, AgentSpawn>();
  const spawnByName = new Map<string, AgentSpawn>();
  const resultsByOwner: Array<{ owner: number; results: ToolResult[] }> = [];
  const scanSpawns = (lines: Line[], owner: number) => {
    const results = toolResults(lines);
    resultsByOwner.push({ owner, results });
    const byUse = new Map(results.map((r) => [r.toolUseId, r]));
    for (const u of toolUses(lines)) {
      if (u.name !== "Agent" && u.name !== "Task") continue;
      const s: AgentSpawn = { use: u, input: u.input as AgentSpawn["input"], owner: String(owner) };
      spawnsById.set(u.id, s);
      const r = byUse.get(u.id);
      const agentId = r ? agentIdOfResult(r.line, r.text) : null;
      if (agentId) spawnByAgent.set(agentId, s);
      if (typeof s.input.name === "string") spawnByName.set(s.input.name, s);
    }
  };
  scanSpawns(main.lines, -1);
  recs.forEach((r, i) => scanSpawns(r.lines, i));
  const spawnOf = (f: AgentFile): AgentSpawn | null =>
    (f.meta.toolUseId ? spawnsById.get(f.meta.toolUseId) : undefined) ?? spawnByAgent.get(f.agentId) ?? (f.meta.name ? spawnByName.get(f.meta.name) : undefined) ?? null;

  const names = nameAll(files, spawnOf);
  const ownerName = (owner: string) => (owner === "-1" ? "lead" : names[Number(owner)] ?? "lead");
  const spawns = files.map(spawnOf);
  const briefs = files.map((f, i): { text: string; at: string; from: string } | null => {
    const s = spawns[i];
    if (s && typeof s.input.prompt === "string" && s.input.prompt.length > 0) return { text: s.input.prompt, at: s.use.at, from: ownerName(s.owner) };
    const first = recs[i]!.first;
    return first ? { text: first.text, at: first.at, from: "lead" } : null;
  });

  const roster: RosterMember[] = [{ ...NATIVE_LEAD }, ...files.map((f, i): RosterMember => ({
    name: names[i]!, role: "member", agent: agentTypeOf(f, spawns[i]!), lane: laneOf(f, spawns[i]!), color: seriesColor(i),
    holds: heldIn(briefs[i]?.text ?? ""), proves: false, ...(f.workflow ? { workflow: f.workflow } : {}),
  }))];

  const kept = main.lines.filter((l) => typeof l.timestamp === "string" && l.timestamp.length > 0);
  const stamps = statTimes(input.transcript);
  const started = kept[0]?.timestamp ?? stamps?.started ?? new Date(nowMs).toISOString();
  const lastStamp = kept[kept.length - 1]?.timestamp ?? stamps?.modified ?? started;
  const run: TeamManifest = {
    id: input.sessionId, title: maskSecrets(input.title), ask: main.first ? maskSecrets(main.first.text) : "",
    track: "native", team: "native", isa: input.isa, sessionId: input.sessionId, transcript: input.transcript,
    started, ended: input.active ? null : lastStamp, tokenCeiling: 0, roster,
    rooms: [{ id: "C-0", title: "Session", members: roster.map((r) => r.name), opened: started }],
    row: input.row !== undefined ? input.row : input.rows[0] ?? null,
  };

  const members = new Map<string, MemberSource>();
  files.forEach((f, i) => members.set(names[i]!, { agentId: f.agentId, file: f.file, lines: recs[i]!.lines, finished: f.finished, spawnAt: spawns[i]?.use.at ?? null }));

  return projectView({
    run, nowMs, mainLines: main.lines, members, decisions: decisionsIn(main.lines), workRoot: opts.workRoot,
    messages: (senders) => threadOf({ files, names, spawns, briefs, recs, main, resultsByOwner, ownerName, senders }),
  });
}

interface ThreadFacts {
  files: AgentFile[]; names: string[]; spawns: Array<AgentSpawn | null>; briefs: Array<{ text: string; at: string; from: string } | null>;
  recs: TranscriptRecord[]; main: TranscriptRecord; resultsByOwner: Array<{ owner: number; results: ToolResult[] }>;
  ownerName: (owner: string) => string; senders: Array<{ name: string; uses: ToolUse[] }>;
}

/** Briefs, hand-backs and the SendMessages between the lead and one of its agents, all in the one room. */
function threadOf(t: ThreadFacts): RawMessage[] {
  const raw: RawMessage[] = [];
  const room = "C-0";
  const byAddress = new Map<string, string>();
  t.files.forEach((f, i) => { byAddress.set(f.agentId, t.names[i]!); byAddress.set(t.names[i]!, t.names[i]!); if (f.meta.name) byAddress.set(f.meta.name, t.names[i]!); });
  const memberOfUse = new Map<string, number>();
  t.spawns.forEach((s, i) => { if (s) memberOfUse.set(s.use.id, i); });

  t.files.forEach((f, i) => {
    const b = t.briefs[i];
    if (b) raw.push({ from: b.from, to: t.names[i]!, at: b.at, summary: clean(f.meta.description) || clean(t.spawns[i]?.input.description) || null, body: b.text, room, kind: "brief" });
  });

  // What a member has already told its spawner, by member and whitespace-folded text: a report that arrives two ways
  // (its SendMessage or SubagentHandback call, then the notification relaying the same text, perhaps re-indented) is
  // one message, at the earliest time it was given.
  const seen = new Set<string>();
  const said = (i: number, body: string) => `${i}\u0000${body.replace(/\s+/g, " ").trim()}`;
  const memberOfName = new Map(t.names.map((n, i) => [n, i]));

  // SendMessage between the lead and one of its agents, read from the sender's transcript.
  const seenUse = new Set<string>();
  for (const s of t.senders) for (const u of s.uses) {
    if (u.name !== "SendMessage" || seenUse.has(u.id)) continue;
    if (typeof u.input.message !== "string" || typeof u.input.to !== "string") continue;
    const to = s.name === "lead" ? byAddress.get(u.input.to) : normalize(u.input.to) === "lead" ? "lead" : undefined;
    if (!to || to === s.name) continue;
    seenUse.add(u.id);
    const i = memberOfName.get(s.name);
    if (i !== undefined) seen.add(said(i, u.input.message));
    raw.push({ from: s.name, to, at: u.at, summary: typeof u.input.summary === "string" ? u.input.summary : null, body: u.input.message, room });
  }

  // Hand-backs: the agent's own SubagentHandback call, a foreground spawn's result, each stop a background agent's
  // spawner is told of, a teammate's idle result, a workflow lane's final text.
  const handback = (i: number, to: string, at: string, body: string) => {
    const key = said(i, body);
    if (!body.trim() || seen.has(key)) return;
    seen.add(key);
    raw.push({ from: t.names[i]!, to, at, summary: null, body, room, kind: "handback" });
  };
  for (const s of t.senders) {
    const i = memberOfName.get(s.name);
    if (i === undefined) continue; // the lead hands back to no one
    const spawner = t.spawns[i] ? t.ownerName(t.spawns[i]!.owner) : "lead";
    for (const u of s.uses) if (u.name === HANDBACK_TOOL && typeof u.input.message === "string") handback(i, spawner, u.at, u.input.message);
  }
  for (const { owner, results } of t.resultsByOwner) {
    for (const r of results) {
      const i = memberOfUse.get(r.toolUseId);
      if (i === undefined || r.isError) continue;
      const status = (r.line.toolUseResult as { status?: unknown } | undefined)?.status;
      if (status === "completed" || (status === undefined && !LAUNCHED.test(r.text.trim()))) handback(i, t.ownerName(String(owner)), r.at, r.text);
    }
  }
  const noteOwners: Array<{ owner: string; notes: TaskNote[] }> = [{ owner: "-1", notes: t.main.notes }, ...t.recs.map((r, i) => ({ owner: String(i), notes: r.notes }))];
  for (const { owner, notes } of noteOwners) {
    for (const n of notes) {
      const i = (n.toolUseId ? memberOfUse.get(n.toolUseId) : undefined) ?? (n.taskId ? t.files.findIndex((f) => f.agentId === n.taskId) : -1);
      if (i === undefined || i < 0) continue;
      handback(i, t.ownerName(owner), n.at, n.result);
    }
  }
  const idleOwners: Array<{ owner: string; idles: IdleNote[] }> = [{ owner: "-1", idles: t.main.idles }, ...t.recs.map((r, i) => ({ owner: String(i), idles: r.idles }))];
  for (const { owner, idles } of idleOwners) {
    for (const n of idles) {
      const name = byAddress.get(n.from);
      const i = name === undefined ? undefined : memberOfName.get(name);
      if (i === undefined || String(i) === owner) continue; // not one of this session's agents, or its own echo
      handback(i, t.ownerName(owner), n.at, n.result);
    }
  }
  t.files.forEach((f, i) => {
    const last = t.recs[i]!.lastText;
    if (f.workflow && f.finished && last) handback(i, "lead", last.at, last.text);
  });
  return raw;
}

/** Each AskUserQuestion in the main transcript, one decision per question, answered from its tool result when present. */
function decisionsIn(lines: Line[]): Decision[] {
  const results = new Map(toolResults(lines).map((r) => [r.toolUseId, r]));
  const out: Decision[] = [];
  for (const u of toolUses(lines)) {
    if (u.name !== "AskUserQuestion") continue;
    const qs = Array.isArray(u.input.questions) ? u.input.questions as Array<{ question?: unknown; options?: unknown }> : [];
    const r = results.get(u.id);
    for (const q of qs) {
      const question = typeof q.question === "string" ? q.question : "";
      if (!question) continue;
      const answer = r && !r.isError ? answerOf(r, question) : null;
      out.push({
        id: `D-${out.length + 1}`, room: "C-0", from: "lead", question: maskSecrets(question),
        options: (Array.isArray(q.options) ? q.options : []).map((o) => maskSecrets(String(o))), pick: null, why: null, asked: u.at,
        answer: answer === null ? null : maskSecrets(answer), answered: answer === null ? null : r!.at, via: answer === null ? null : "terminal",
      });
    }
  }
  return out;
}

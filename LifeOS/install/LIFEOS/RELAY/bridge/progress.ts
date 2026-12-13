/**
 * progress.ts — what the principal sees while a texted task runs.
 *
 * The agent runs with `--output-format stream-json`, so every tool call and every word the session writes between
 * steps arrives as it happens. This module keeps a short trail of them, schedules the status texts, hands the trail
 * to the status writer (status-line.ts) so each status says what is being done for this request (ISC-1387), decides in
 * code whether a written line may go out (ISC-1389), and pulls the final result line back out of the stream. When no
 * written line is available the status is a plain phrase from the last tool call ("your calendar", ISC-79).
 * Pure except for the timers in ProgressReporter.
 */
import { machineryIn } from "../../TOOLS/TextFormat.ts";

export type AgentEvent =
  | { kind: "init"; sessionId: string }
  | { kind: "tool"; name: string; input: Record<string, unknown> }
  /** Words the session wrote between steps: its own running note, never a helper's (ISC-1388). */
  | { kind: "note"; text: string }
  | { kind: "result"; line: string };

/** Parse one stream-json line into the events we act on. Unknown or malformed lines yield nothing. */
export function eventsFromStreamLine(line: string): AgentEvent[] {
  let j: any;
  try { j = JSON.parse(line); } catch { return []; }
  if (!j || typeof j !== "object") return [];
  if (j.type === "system" && j.subtype === "init" && typeof j.session_id === "string") return [{ kind: "init", sessionId: j.session_id }];
  if (j.type === "result") return [{ kind: "result", line }];
  if (j.type === "assistant" && Array.isArray(j.message?.content)) {
    // A helper's lines carry the id of the call that started it; its tool calls still count as activity, its words do not.
    const own = !(typeof j.parent_tool_use_id === "string" && j.parent_tool_use_id);
    const out: AgentEvent[] = [];
    for (const c of j.message.content as any[]) {
      if (c?.type === "tool_use" && typeof c.name === "string") out.push({ kind: "tool", name: c.name, input: c.input && typeof c.input === "object" ? c.input : {} });
      else if (own && c?.type === "text" && typeof c.text === "string" && c.text.trim()) out.push({ kind: "note", text: c.text.trim() });
    }
    return out;
  }
  return [];
}

/** The last `result` line of a stream-json run, which carries the same envelope `--output-format json` prints. */
export function resultLine(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (eventsFromStreamLine(lines[i]!).some((e) => e.kind === "result")) return lines[i]!;
  }
  return "";
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
function host(url: unknown): string | undefined {
  try { return new URL(String(url)).hostname.replace(/^www\./, ""); } catch { return undefined; }
}
const BASH_ACTIVITY: Array<[RegExp, string]> = [
  [/\bgcal\b|calendar/i, "your calendar"],
  [/\bgmail\b|\bmail\b/i, "your inbox"],
  [/People\.ts|contacts/i, "a contact lookup"],
  [/\bdd-cli\b|doordash/i, "the order"],
  [/\bgh\s/, "the GitHub side"],
  [/\bbun\s+test\b/, "the tests"],
  [/\bgit\s/, "the repo"],
  [/\bcurl\b/, "a service check"],
];

/**
 * A short, lower-case topic for what a tool call is working on ("your calendar"), or undefined when the call says
 * nothing a person would care about. An unrecognized shell command is undefined, so the text keeps the last real
 * topic or falls back to "it", never "running a command".
 */
export function describeActivity(e: AgentEvent, scrub: (text: string) => string = (t) => t): string | undefined {
  if (e.kind !== "tool") return undefined;
  const i = e.input;
  switch (e.name) {
    case "Bash": {
      const cmd = String(i.command ?? "");
      for (const [re, topic] of BASH_ACTIVITY) if (re.test(cmd)) return topic;
      return undefined;
    }
    // The query is the one input quoted into a status, so it is scrubbed before it is cut, like the trail.
    case "WebSearch": return i.query ? `a web search for "${clip(scrub(String(i.query)), 40)}"` : "a web search";
    case "WebFetch": { const h = host(i.url); return h ? h : "a web page"; }
    // Status texts name the activity without exposing local filenames.
    case "Read": return "some reading";
    case "Grep": case "Glob": return "a file search";
    case "Edit": case "MultiEdit": case "Write": case "NotebookEdit":
      return "the changes";
    case "Skill": { const s = String(i.skill ?? "").replace(/^_+/, "").toLowerCase(); return s ? `the ${clip(s, 30)} skill` : "a skill"; }
    case "Agent": case "Task": return "a side task with a helper";
    default: return undefined; // TodoWrite, ToolSearch and the like say nothing useful
  }
}

/** One entry of what the session has been doing: a note in its own words, or a step it ran. */
export interface TrailItem { kind: "note" | "step"; text: string }

/**
 * What a tool call was doing, with enough detail for the status writer to say something specific. This is the
 * writer's input and never a text: it may name a file or a command, and the check on the written line
 * (statusProblem) is what keeps those off the phone. A call that says nothing useful is undefined.
 */
export function stepDetail(e: AgentEvent, scrub: (text: string) => string = (t) => t): string | undefined {
  if (e.kind !== "tool") return undefined;
  const i = e.input;
  // Scrubbed before it is cut: a secret cut in half no longer matches the pattern that would have masked it.
  const s = (v: unknown, n: number) => clip(scrub(String(v ?? "")).replace(/\s+/g, " ").trim(), n);
  switch (e.name) {
    case "Bash": { const why = s(i.description, 140), cmd = s(i.command, 160); return why ? `${why} (${cmd})` : cmd ? `ran: ${cmd}` : undefined; }
    case "WebSearch": return i.query ? `searched the web for: ${s(i.query, 120)}` : undefined;
    case "WebFetch": return i.url ? `opened a web page: ${s(i.url, 140)}` : undefined;
    case "Read": return i.file_path ? `read: ${s(i.file_path, 140)}` : undefined;
    case "Grep": case "Glob": return i.pattern ? `searched files for: ${s(i.pattern, 100)}` : undefined;
    case "Edit": case "MultiEdit": case "Write": case "NotebookEdit": return i.file_path ? `changed: ${s(i.file_path, 140)}` : undefined;
    case "Skill": return i.skill ? `followed the playbook for: ${s(i.skill, 40)}${i.args ? ` (${s(i.args, 120)})` : ""}` : undefined;
    case "Agent": case "Task": { const what = s(i.description ?? i.prompt, 140); return what ? `also looking into, in parallel: ${what}` : undefined; }
    default: return undefined;
  }
}

/** The longest a written status may be; the writer is asked for less. */
export const STATUS_MAX_CHARS = 200;
/** Tool names that are also ordinary words at the start of a sentence ("Read through your inbox"); never refused. */
const ORDINARY_WORDS: ReadonlySet<string> = new Set(["Read", "Write", "Edit", "Agent", "Task", "Skill"]);
const sameWords = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A written line as it would be sent: the writer's own hourglass or wrapping quotes removed. */
export function cleanStatus(raw: string): string {
  return raw.trim().replace(/^⏳\s*/u, "").replace(/^["“”'`]+|["“”'`]+$/gu, "").trim();
}

/**
 * Why a written status may not go to the phone, or null when it may (ISC-1389). The line must be one statement of at
 * most STATUS_MAX_CHARS with no machinery (TextFormat's check: file names, paths, commands), no tool name this turn
 * used (that check passes "Bash" and "WebSearch"), no link or domain (a link in a text is fetched for its preview,
 * and the writer's input can carry words from a page the turn read), no number of four or more digits other than a
 * year (a one-time code or an id), nothing that asks him to answer or act (no question, no "reply", "tap" or "let me
 * know": a status asks nothing, and his answer to one would reach the running task as his own instruction), and not a
 * line already sent this turn. The fallback phrase passes the same check before it names an activity (ISC-79).
 */
export function statusProblem(line: string, seen: { earlier?: readonly string[]; tools?: Iterable<string> } = {}): string | null {
  if (!line.trim()) return "empty";
  if (/[\r\n]/.test(line)) return "multiline";
  if (line.length > STATUS_MAX_CHARS) return "long";
  if (line.includes("?")) return "question";
  if (machineryIn(line).length) return "machinery";
  if (/:\/\/|\bwww\.|[\p{L}\p{N}-]+\.[a-z]{2,}\b/iu.test(line)) return "link";
  if (/\d{5,}/.test(line) || /(?<!\d)(?!(?:19|20)\d\d(?!\d))\d{4}(?!\d)/.test(line)) return "digits";
  // Aimed at an instruction to him ("reply yes", "please approve it", "Tap the link"), never at the work itself
  // ("drafting the reply to Sarah", "I'll click through the results"). Words cannot settle who is being asked, so this
  // is a first net: the guard still holds every consequential action whatever he answers.
  if (/\b(?:(?:reply|respond|answer)\s+(?:yes|no|y|ok|okay|with|back|to (?:this|me))|text (?:me )?back|let me know|tell me|say (?:yes|no|ok|okay)|send me|please|you(?:'ll| will)? (?:need|have|should|must)|(?:can|could|would|will) you)\b/i.test(line)) return "asks";
  if (/(?:^|[.;!:,]\s+)(?:reply|respond|tap|click|approve|confirm|enter|visit)\s+(?:the|this|that|it|here|on|to|yes|no|with|your|my)\b/i.test(line)) return "asks";
  for (const t of seen.tools ?? []) {
    if (!ORDINARY_WORDS.has(t) && new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(t)}(?![\\p{L}\\p{N}_])`, "u").test(line)) return "tool_name";
  }
  const words = sameWords(line);
  if ((seen.earlier ?? []).some((e) => sameWords(e) === words)) return "repeat";
  return null;
}

// The fallback phrasing, used only when no written line is available (ISC-1391). Each list rotates, so consecutive
// texts never repeat a phrasing. {T} is the topic, {M} the minutes elapsed.
const FIRST_WITH = ["Working on {T} in the background…", "Digging into {T} in the background…", "Heads down on {T} in the background…", "Working through {T} in the background…"];
const FIRST_BARE = ["Still on this one, {M} min in…", "{M} min in and still going on this one…", "This one's taking a bit, {M} min so far…"];
const LATER_WITH = ["Still working on {T} in the background ({M} min in)…", "{M} min in, still on {T}…", "Still going on {T} in the background, {M} min so far…", "Still heads down on {T} ({M} min)…"];
const LATER_BARE = ["Still working on it in the background ({M} min in)…", "{M} min in and still going…", "Still at it in the background, {M} min so far…"];

/** The status text for the nth update (0-based); `seed` picks where in the rotation this task starts. */
export function progressText(activity: string | undefined, elapsedMs: number, n: number, seed = 0): string {
  const min = Math.max(1, Math.round(elapsedMs / 60_000));
  const list = n === 0 ? (activity ? FIRST_WITH : FIRST_BARE) : (activity ? LATER_WITH : LATER_BARE);
  const tpl = list[(seed + n) % list.length]!;
  return `⏳ ${tpl.split("{T}").join(activity ?? "").split("{M}").join(String(min))}`;
}

/** What the status writer is given for one status (ISC-1387). */
export interface StatusRequest {
  /** His words for this turn. */
  request: string;
  elapsedMs: number;
  /** How many statuses this turn has already sent. */
  n: number;
  /** Texts he sent while the task ran, oldest first. */
  added: readonly string[];
  trail: readonly TrailItem[];
  /** How many entries at the end of the trail are new since the last status; all of them on the first. */
  fresh: number;
  /** The status lines already sent this turn, without the hourglass. */
  earlier: readonly string[];
}
/** Writes one status line. The signal ends the call when the turn finishes first. */
export type StatusWriter = (r: StatusRequest, signal: AbortSignal) => Promise<string | undefined>;
/** Whether a sent status was written for the turn, and when it was not, why (ISC-1391). */
export interface SentMeta { written: boolean; reason?: string }

export interface ProgressOptions {
  /** Sends one status. A returned promise is the send itself, which stop() waits for (ISC-1390). */
  send: (text: string, meta: SentMeta) => unknown;
  /** His words for this turn. */
  request?: string;
  /** Masks secret values in what the trail keeps, before anything is cut to length. Absent, nothing is masked. */
  scrub?: (text: string) => string;
  /** Absent, every status is the fallback phrase. */
  write?: StatusWriter;
  writeTimeoutMs?: number;
  firstAfterMs?: number;
  everyMs?: number;
  max?: number;
  now?: () => number;
  /** Starting point in the phrasing rotation; random per task unless a test pins it. */
  seed?: number;
}

/** Delay status texts and cap their frequency and count. The typing indicator covers shorter turns. */
export const PROGRESS_DEFAULTS = { firstAfterMs: 120_000, everyMs: 600_000, max: 3, writeTimeoutMs: 15_000 } as const;
/** How many trail entries the writer sees, and how long one note may be. */
const TRAIL_MAX = 14, NOTE_MAX = 320;
/** The longest stop() waits for a status send already under way before the answer goes anyway: a send cannot be
 *  taken back, so past this the answer is no longer held for it. */
export const SEND_SETTLE_MS = 15_000;
/** How many mid-task texts the writer sees, and how long one may be. */
const ADDED_MAX = 3, ADDED_CHARS = 240;

/**
 * Sends the first status after `firstAfterMs`, then one every `everyMs`, at most `max`. Each is the line the writer
 * wrote for this turn when it passes statusProblem, else the fallback phrase naming the latest activity.
 */
export class ProgressReporter {
  private activity: string | undefined;
  private sent = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = 0;
  private stopped = false;
  private readonly request: string;
  private readonly added: string[] = [];
  /** Trail entries ever noted, and how many of them the last sent status had seen: their difference is what is new. */
  private noted = 0;
  private shown = 0;
  private writing: AbortController | undefined;
  private sending: Promise<unknown> | undefined;
  private readonly trail: TrailItem[] = [];
  private readonly tools = new Set<string>();
  private readonly lines: string[] = [];
  private readonly firstAfterMs: number;
  private readonly everyMs: number;
  private readonly max: number;
  private readonly writeTimeoutMs: number;
  private readonly now: () => number;
  private readonly seed: number;
  private readonly scrub: (text: string) => string;
  constructor(private readonly opts: ProgressOptions) {
    this.scrub = opts.scrub ?? ((t) => t);
    this.firstAfterMs = opts.firstAfterMs ?? PROGRESS_DEFAULTS.firstAfterMs;
    this.everyMs = opts.everyMs ?? PROGRESS_DEFAULTS.everyMs;
    this.max = opts.max ?? PROGRESS_DEFAULTS.max;
    this.writeTimeoutMs = opts.writeTimeoutMs ?? PROGRESS_DEFAULTS.writeTimeoutMs;
    this.now = opts.now ?? Date.now;
    this.seed = opts.seed ?? Math.floor(Math.random() * 12);
    this.request = (opts.request ?? "").trim();
  }
  start(): this { this.started = this.now(); this.schedule(this.firstAfterMs); return this; }
  note(e: AgentEvent): void {
    const a = describeActivity(e, this.scrub);
    if (a) this.activity = a;
    if (e.kind === "tool") { this.tools.add(e.name); const d = stepDetail(e, this.scrub); if (d) this.remember({ kind: "step", text: d }); }
    else if (e.kind === "note") this.remember({ kind: "note", text: clip(this.scrub(e.text).replace(/\s+/g, " "), NOTE_MAX) });
  }
  /** A text he sent while the task ran joins the request the writer sees (ISC-1388). */
  addRequest(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.added.push(clip(this.scrub(t).replace(/\s+/g, " "), ADDED_CHARS));
    if (this.added.length > ADDED_MAX) this.added.shift();
  }
  get count(): number { return this.sent; }
  get lastActivity(): string | undefined { return this.activity; }
  /**
   * Ends the reporter (ISC-1390): no later timer fires, a line still being written is dropped and its call ended, and
   * the returned promise settles once a status send already under way has finished, so the answer never overtakes it.
   */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.writing?.abort();
    this.writing = undefined;
    const open = this.sending;
    if (!open) return Promise.resolve();
    return new Promise((resolve) => {
      const cap = setTimeout(resolve, SEND_SETTLE_MS);
      void open.then(() => { clearTimeout(cap); resolve(); });
    });
  }
  private remember(item: TrailItem): void {
    const last = this.trail.at(-1);
    if (last && last.kind === item.kind && last.text === item.text) return;
    this.trail.push(item);
    if (this.trail.length > TRAIL_MAX) this.trail.shift();
    this.noted++;
  }
  /** The fallback phrase. The activity can quote a search the turn ran or name a site it opened, so the phrase passes
   *  the same check as a written line before it names one; failing it, the bare phrase goes. */
  private fallback(elapsedMs: number): string {
    const text = progressText(this.activity, elapsedMs, this.sent, this.seed);
    if (!this.activity || !statusProblem(cleanStatus(text), { tools: this.tools })) return text;
    return progressText(undefined, elapsedMs, this.sent, this.seed);
  }
  private schedule(ms: number): void {
    this.timer = setTimeout(() => { void this.fire(); }, ms);
  }
  private async fire(): Promise<void> {
    if (this.stopped || this.sent >= this.max) return;
    let text = this.fallback(this.now() - this.started);
    let meta: SentMeta = { written: false };
    const upTo = this.noted; // what this status has seen; anything noted while it is being written stays new
    if (this.opts.write) {
      const w = await this.written(this.opts.write);
      if (this.stopped) return; // the turn ended while the line was being written: nothing lands after the answer
      if (w.line) { text = `⏳ ${w.line}`; meta = { written: true }; }
      else meta = { written: false, reason: w.reason };
    }
    this.lines.push(cleanStatus(text));
    this.shown = upTo;
    try {
      const out = this.opts.send(text, meta);
      if (out && typeof (out as Promise<unknown>).then === "function") {
        const tracked: Promise<unknown> = (out as Promise<unknown>).then(() => {}, () => {}).finally(() => { if (this.sending === tracked) this.sending = undefined; });
        this.sending = tracked;
      }
    } catch { /* a failed status never breaks the turn */ }
    this.sent++;
    if (this.sent < this.max && !this.stopped) this.schedule(this.everyMs);
  }
  /** One written line that passed the check, or the reason there is none. Never throws. */
  private async written(write: StatusWriter): Promise<{ line?: string; reason?: string }> {
    const controller = new AbortController();
    this.writing = controller;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => { deadline = setTimeout(() => { controller.abort(); reject(new Error("deadline")); }, this.writeTimeoutMs); });
      const raw = await Promise.race([
        write({ request: this.request, added: [...this.added], elapsedMs: this.now() - this.started, n: this.sent, trail: [...this.trail], fresh: Math.min(this.noted - this.shown, this.trail.length), earlier: [...this.lines] }, controller.signal),
        late,
      ]);
      const line = cleanStatus(raw ?? "");
      const problem = statusProblem(line, { earlier: this.lines, tools: this.tools });
      return problem ? { reason: problem } : { line };
    } catch (e) {
      return { reason: (e as Error)?.message === "deadline" ? "deadline" : "writer_failed" };
    } finally {
      clearTimeout(deadline);
      if (this.writing === controller) this.writing = undefined;
    }
  }
}

// release-allow: profanity (the stop matcher must recognise the principal's own spoken words)
/** What a stop may be aimed at: nothing, or the running work itself, never a thing in the world ("the dryer"). */
const STOP_OBJECT = String.raw`(?:(?:the|that|this|your|it|all|everything)\s+)?(?:(?:fucking|damn|goddamn|whole)\s+)?(?:job|task|run|work|search|research|harvest|thing|one|it|that|this|everything|now)?`;
/** A stop from the principal: cancels the running task instead of queueing behind it. A bare stop word counts, and
 *  so does a sentence that opens on one aimed at the work ("Stop the job; we'll handle it") or repeats an
 *  earlier stop ("I told you to stop that task"); queued, either would wait behind the very work it means to stop. */
export function isStopCommand(text: string): boolean {
  const t = text.trim();
  if (/^(?:nevermind|never mind)[\s.!]*$/i.test(t)) return true;
  const verb = String.raw`(?:stop|cancel|abort|kill|halt)`;
  const aimed = new RegExp(String.raw`^(?:please\s+|just\s+|ok(?:ay)?\s+)?${verb}\s*${STOP_OBJECT}(?:\s+now)?\s*(?:$|[.!;,:\-—–]|\s+(?:we|i|i'm|im|i’m|please)\b)`, "i");
  if (aimed.test(t)) return true;
  return new RegExp(String.raw`\b(?:told you to|said to|asked you to)\s+${verb}\b`, "i").test(t);
}

/**
 * @version 1.0.1.0
 * Capture.ts — build a hook-captured erratum from the session transcript.
 *
 * Called by SatisfactionCapture on a low rating, an explicit correction, or a
 * frustration hit. Reads THIS session's transcript (never the global
 * last-response cache) for the response that drew the complaint, the ask that
 * preceded it, and the last few tool calls. Deterministic; no inference.
 */
import { createHash } from "crypto";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { getClaudeDir } from "../TOOLS/Paths";
import { invariant } from "../TOOLS/Invariant";
import { CROSS_VENDOR, CURRENT, resolveCarrierId, type ClaudeTier } from "../TOOLS/models";
import { roster, type AgentRoute } from "../ROUTER/Router";
import { modelOn } from "../TOOLS/lib/AgentModelMoves";
import { readOutputLines, type OutputLine } from "../TOOLS/lib/OutputLedger";
import { addLabel, readLabels, type Label, type LabelInput } from "../TOOLS/lib/LabelStore";
import { draftFalsePassForErratum } from "../TOOLS/FalsePassDraft";
import { askText, textOf } from "../TOOLS/lib/SessionAsk";
import { forEachTranscriptLineBackward } from "../../hooks/lib/transcript-tail";
// The one ask rule, shared with Proof (assay-everywhere ISC-56); re-exported for existing importers.
export { askText };
import { ErrataStore, responseHash } from "./Store";
import type { DispatchSummary, Erratum, ErratumLinks, Kind, ToolCallSummary } from "./Schema";

interface TranscriptRead {
  response_preview: string | null;
  response_hash: string | null;
  requested: string | null;
  /** Timestamp of the user entry the ask came from: the previous typed prompt, the lower bound for output_ids. */
  requested_ts: string | null;
  /** When present, the filing prompt ends the judged exchange, even if the row lacked a timestamp. */
  filing_prompt_ts?: string | null;
  tool_calls: ToolCallSummary[];
  model: string | null;
  cwd: string | null;
  /** Every Agent / Worker.ts dispatch in the judged exchange. */
  dispatches: DispatchSummary[];
}

export interface TranscriptOptions {
  /** Agent roster dir for route lookup; defaults to <claudeDir>/agents. Tests point it at a fixture. */
  agentsDir?: string;
  /** The recorder can exclude its own prompt and everything after it. */
  isFilingPrompt?: (prompt: string) => boolean;
}

/** Home-relative path so a ledger row never carries the OS username (audit note 2). */
export function tildePath(p: string): string {
  const h = homedir();
  return p.startsWith(h) ? "~" + p.slice(h.length) : p;
}

function toolSummary(block: any): ToolCallSummary {
  const input = block?.input ?? {};
  const pick = input.command ?? input.file_path ?? input.pattern ?? input.prompt ?? input.description ?? "";
  return { name: String(block?.name ?? "?"), summary: String(pick).slice(0, 160) };
}

/** A cheap test for a line collectDispatches could read, so the walk holds those lines and not the whole exchange. */
const mayDispatch = (line: string): boolean => line.includes("tool_use") && /"(?:Agent|Task)"|Worker\.ts/.test(line);

/**
 * Walk the transcript backwards: last text-bearing assistant message, the user prompt before it, the last three tool calls.
 * Lines are read one at a time from the end, so a session of any size costs only the distance to its last exchange.
 */
export function readTranscript(transcriptPath: string | undefined, opts: TranscriptOptions = {}): TranscriptRead {
  const out: TranscriptRead = { response_preview: null, response_hash: null, requested: null, requested_ts: null, tool_calls: [], model: null, cwd: null, dispatches: [] };
  if (!transcriptPath || !existsSync(transcriptPath)) return out;
  let end = Infinity; // byte offset of the filing prompt's line, once found
  if (opts.isFilingPrompt) {
    const isFiling = opts.isFilingPrompt;
    forEachTranscriptLineBackward(transcriptPath, (line, offset) => {
      let e: any;
      try { e = JSON.parse(line); } catch { return; }
      const text = e?.type === "user" ? askText(e) : null;
      if (!text) return;
      if (isFiling(text)) {
        end = offset;
        out.filing_prompt_ts = typeof e.timestamp === "string" ? e.timestamp : null;
      }
      return false;
    });
  }
  const cutOffFiling = end !== Infinity;
  let sawResponse = false;
  const dispatchLines: string[] = []; // newest first, from the judged span only
  forEachTranscriptLineBackward(transcriptPath, (line, offset) => {
    if (offset >= end) return;
    if (out.requested !== null && out.tool_calls.length >= 3) return false;
    let e: any;
    try { e = JSON.parse(line); } catch { return; }
    if (out.requested === null && mayDispatch(line)) dispatchLines.push(line);
    if (cutOffFiling && e?.isSidechain) return;
    if (!out.cwd && typeof e?.cwd === "string") out.cwd = tildePath(e.cwd);
    if (e?.type === "assistant" && e?.message?.content) {
      // "<synthetic>" marks a harness-made message (API error, interrupt), not a model: skip it so the real one is found.
      if (!out.model && typeof e.message.model === "string" && e.message.model !== "<synthetic>") out.model = e.message.model;
      const content = Array.isArray(e.message.content) ? e.message.content : [];
      for (const b of [...content].reverse()) {
        if (b?.type === "tool_use" && out.tool_calls.length < 3) out.tool_calls.unshift(toolSummary(b));
      }
      if (!sawResponse) {
        const text = textOf(e.message.content);
        if (text) { out.response_preview = text; out.response_hash = responseHash(text); sawResponse = true; }
      }
    } else if (e?.type === "user" && (sawResponse || cutOffFiling) && out.requested === null) {
      const text = askText(e);
      if (text) {
        out.requested = text; out.requested_ts = typeof e?.timestamp === "string" ? e.timestamp : null;
        if (cutOffFiling) return false;
      }
    }
  });
  // No real prompt found means no judged turn to attribute: leave dispatches empty rather than guess a span.
  if (out.requested !== null) out.dispatches = collectDispatches(dispatchLines.reverse(), opts.agentsDir ?? join(getClaudeDir(), "agents"));
  else if (cutOffFiling) {
    out.response_preview = null;
    out.response_hash = null;
    out.tool_calls = [];
    out.model = null;
  }
  return out;
}

// luna and terra stay in the match on purpose: this parses OLD transcripts, where Worker.ts still took those names (retired 2026-10-07).
// An unresolved lane yields model null below, so history still reads and nothing live depends on the two names.
const WORKER_RE = /\bbun\s+(?:run\s+)?\S*Worker\.ts\s+(luna|terra|sol|astra|neon|carbon|argon)\b/g;
const HEREDOC_RE = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)(?:\n\s*\1\s*(?:\n|$)|$)/;

function vendorOf(model: string | null): DispatchSummary["vendor"] {
  if (!model) return null;
  if (/^claude-/.test(model)) return "anthropic";
  if (/^gpt-/.test(model)) return "openai";
  if (/^gemini/.test(model)) return "google";
  if (/^grok/.test(model)) return "xai";
  return null;
}

function clip80(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const t = text.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 80) : null;
}

/**
 * Model an Agent dispatch ran on. Observe-only: reads the call and the roster, never alters either.
 * A codex-lane agent works in its codex child, so its lane wins over any wrapper override, and it reads the model its slot
 * held when the call was made (the call carries no model of the codex child, so the date decides; Router R468); a fork
 * always runs on the parent model (Agent tool contract). Anything unresolvable is null, never the carrier.
 */
function agentModel(input: any, route: AgentRoute | undefined, carrier: string | null, atMs: number): string | null {
  const agent = typeof input?.subagent_type === "string" && input.subagent_type ? input.subagent_type : "general-purpose";
  if (agent === "fork") return carrier;
  if (route?.runtime === "codex") return modelOn(route.agent, route.model, atMs);
  if (typeof input?.model === "string" && input.model) {
    const explicit = resolveCarrierId(input.model);
    if (explicit) return explicit;
  }
  if (!route || route.runtime !== "claude") return null;
  if (route.lane === "inherit") return carrier;
  return route.lane && route.lane in CURRENT ? CURRENT[route.lane as ClaudeTier] : null;
}

/** Forward pass over the judged span's candidate lines: every non-sidechain Agent call and Worker.ts leg. The roster is read at most once, and only if an Agent call exists. */
function collectDispatches(lines: string[], agentsDir: string): DispatchSummary[] {
  const out: DispatchSummary[] = [];
  let routes: Map<string, AgentRoute> | null = null;
  const routeFor = (agent: string): AgentRoute | undefined => {
    if (!routes) {
      try { routes = new Map(roster(agentsDir).map((r) => [r.agent, r])); } catch { routes = new Map(); }
    }
    return routes.get(agent);
  };
  for (const line of lines) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.isSidechain === true || e?.type !== "assistant" || !Array.isArray(e?.message?.content)) continue;
    const raw = typeof e.message.model === "string" ? e.message.model : null;
    const carrier = raw && raw !== "<synthetic>" ? raw : null;
    for (const b of e.message.content) {
      if (b?.type !== "tool_use") continue;
      const input = b.input ?? {};
      // "Task" is the Agent tool's name in older transcripts.
      if (b.name === "Agent" || b.name === "Task") {
        const agent = typeof input.subagent_type === "string" && input.subagent_type ? input.subagent_type : "general-purpose";
        const model = agentModel(input, agent === "fork" ? undefined : routeFor(agent), carrier, typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN);
        out.push({ agent, model, vendor: vendorOf(model), description: clip80(input.description) ?? clip80(input.prompt) });
      } else if (b.name === "Bash" && typeof input.command === "string") {
        const task = clip80(input.command.match(HEREDOC_RE)?.[2]);
        for (const m of input.command.matchAll(WORKER_RE)) {
          const lane = m[1];
          const model = CROSS_VENDOR[lane] ?? null;
          out.push({ agent: lane.charAt(0).toUpperCase() + lane.slice(1), model, vendor: vendorOf(model), description: task });
        }
      }
    }
  }
  return out;
}

/** The most output ids an erratum carries. */
export const MAX_OUTPUT_IDS = 20;

/** With no prompt time and no turn on the session's lines, the window of delivered outputs a complaint still links. */
export const OUTPUT_FALLBACK_WINDOW_MS = 30 * 60 * 1000;

/**
 * assay-everywhere S10: the output-ledger lines for this session since the previous typed prompt, oldest first, at most
 * MAX_OUTPUT_IDS (the newest, nearest the complaint). With no prompt time (no transcript), falls back to the session's
 * latest turn; when no line carries a turn (tool outputs the delivery backstop recorded outside a skill run, Errata ISA
 * F-Replay), to the session's lines from the last OUTPUT_FALLBACK_WINDOW_MS before `now`. So a complaint about a file a
 * tool delivered links it whichever way the output was recorded. A filing prompt requires both timestamps and excludes
 * receipts at or after that prompt. A missing or unreadable ledger, no session, or nothing
 * delivered is an empty list, never an error.
 */
export function outputIdsSince(sessionId: string | null | undefined, sinceTs: string | null | undefined, dir?: string, now: number = Date.now(), beforeTs?: string | null): string[] {
  try {
    if (!sessionId) return [];
    const since = sinceTs ? Date.parse(sinceTs) : NaN;
    const before = beforeTs ? Date.parse(beforeTs) : NaN;
    if (beforeTs !== undefined && (!Number.isFinite(since) || !Number.isFinite(before))) return [];
    const mine = readOutputLines(dir).filter((l) => l?.session_id === sessionId && typeof l.output_id === "string" && Number.isFinite(Date.parse(l.ts)));
    mine.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    let picked = mine;
    if (Number.isFinite(since)) picked = mine.filter((l) => {
      const t = Date.parse(l.ts);
      return t >= since && (beforeTs === undefined || t < before);
    });
    else {
      const turn = [...mine].reverse().find((l) => l.turn)?.turn;
      picked = turn ? mine.filter((l) => l.turn === turn) : mine.filter((l) => { const t = Date.parse(l.ts); return t <= now && now - t <= OUTPUT_FALLBACK_WINDOW_MS; });
    }
    return picked.slice(-MAX_OUTPUT_IDS).map((l) => l.output_id);
  } catch { return []; }
}

/** The lowest explicit rating that reads as acceptance of the outputs it cites (Errata ISC-80). */
export const ACCEPT_RATING = 7;
/** The highest explicit rating that can never read as acceptance, whatever kind the row carries (Errata ISC-81). */
export const REJECT_RATING = 4;

/**
 * The verdict an erratum gives the outputs it cites. A rating the principal typed decides first: ACCEPT_RATING or more is a
 * pass whatever the row's kind. Then the kind: praise is a pass (unless a rating of REJECT_RATING or less sits on it),
 * negative kinds are a fail. Requests and questions are no verdict.
 */
export function reactionVerdict(kind: Kind, rating?: number | null): "pass" | "fail" | null {
  const r = typeof rating === "number" && Number.isFinite(rating) ? rating : null;
  if (r !== null && r >= ACCEPT_RATING) return "pass";
  if (kind === "praise") return r !== null && r <= REJECT_RATING ? null : "pass";
  if (kind === "complaint" || kind === "bug" || kind === "correction" || kind === "incident") return "fail";
  return null;
}

/**
 * assay-everywhere: one principal "reaction" label per output an erratum cites (context.output_ids), so the reaction lands
 * in the one label store beside the receipt it judges. Kind "reaction" never counts toward earning (earnedStatus reads
 * principal right/wrong labels only). Fail-open: a missing ledger line or a label error skips that output and never
 * throws. Returns the number of labels written.
 */
export function writeReactionLabels(e: { id: string; kind: Kind; rating?: number | null; context?: { output_ids?: string[] } }, dir?: string): number {
  try {
    const verdict = reactionVerdict(e.kind, e.rating);
    const ids = e.context?.output_ids;
    if (!verdict || !ids?.length) return 0;
    const lines = new Map(readOutputLines(dir).map((l) => [l.output_id, l]));
    let n = 0;
    for (const id of ids) {
      try {
        const line = lines.get(id);
        if (!line?.sha256 || line.decision === "blocked") continue; // a refused hand-off was never delivered, so there is nothing to react to
        addLabel({ source: "principal", kind: "reaction", artifact_sha256: line.sha256, ...(line.receipt_id ? { receipt_id: line.receipt_id } : {}), verdict, note: e.id, by: "principal" });
        n++;
      } catch (err) { console.error(`[Errata] reaction label skipped: ${err}`); }
    }
    return n;
  } catch { return 0; }
}

// ── Acceptance (Errata ISC-80, ISC-81) ──────────────────────────────────────────────────────────────────────────────────
//
// A complaint reaches the join as erratum → output-ledger line → sha256 → principal "fail" reaction label. Acceptance takes
// the same path to a "pass" reaction label. Ratings and praise ride writeReactionLabels above, at capture. The two acts
// that are not errata, a publish and a bare ship "y", are read from the records that already hold them (the output ledger
// and the turn-outcome ledger) by LabelJoin.ts backfill (maintainer-side; not in the public release), which then joins
// every label to its receipt.

/** The two acceptance acts that are not errata. */
export type AcceptanceSignal = "publish" | "ship-yes";

/** A bare go-ahead the principal types to accept what the last turn delivered: y, yes, si, d (the shortcuts), ship it. */
export const SHIP_YES = /^\/?(?:y|yes|si|d|ship it)[.!]*$/i;

/** The turn-outcome fields acceptance reads: one record per turn, `ts` stamped when that turn ended (TurnOutcome hook). */
export type TurnLike = { turn: string; session: string; ts: string; prompt_excerpt: string };

/** The stable id of one acceptance label: a rerun, or the same act read twice, never appends twice. */
export function acceptanceLabelId(signal: AcceptanceSignal, outputId: string): string {
  return `accept-${createHash("sha256").update(`${signal}\u0000${outputId}`).digest("hex").slice(0, 32)}`;
}

/** A line the principal could have judged: delivered (not blocked) and carrying the sha256 the label joins on. */
function delivered(l: OutputLine): boolean {
  return typeof l?.sha256 === "string" && /^[0-9a-f]{64}$/.test(l.sha256) && l.decision !== "blocked" && Number.isFinite(Date.parse(l.ts));
}

/**
 * Outputs a bare ship "y" accepted, each with the time of that "y": every delivered line of the session whose ts falls in
 * the turn before the "y" (after the record of the turn before that, at or before the record that ended it). With no
 * earlier record, the window is OUTPUT_FALLBACK_WINDOW_MS before the delivering turn ended. A "y" that is the session's
 * first record answered nothing recorded and accepts nothing. Pure.
 */
export function shipYesOutputs(turns: readonly TurnLike[], outputs: readonly OutputLine[]): Array<{ line: OutputLine; at: string }> {
  const bySession = new Map<string, TurnLike[]>();
  for (const t of turns) {
    if (typeof t?.session !== "string" || !t.session || !Number.isFinite(Date.parse(t.ts)) || typeof t.prompt_excerpt !== "string") continue;
    (bySession.get(t.session) ?? bySession.set(t.session, []).get(t.session)!).push(t);
  }
  const outsBySession = new Map<string, OutputLine[]>();
  for (const l of outputs) if (delivered(l)) (outsBySession.get(l.session_id) ?? outsBySession.set(l.session_id, []).get(l.session_id)!).push(l);
  const out: Array<{ line: OutputLine; at: string }> = [];
  for (const [session, list] of bySession) {
    const lines = outsBySession.get(session);
    if (!lines?.length) continue;
    list.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    for (let i = 1; i < list.length; i++) {
      if (!SHIP_YES.test(list[i]!.prompt_excerpt.trim())) continue;
      const end = Date.parse(list[i - 1]!.ts);
      const start = i >= 2 ? Date.parse(list[i - 2]!.ts) : end - OUTPUT_FALLBACK_WINDOW_MS;
      for (const line of lines) {
        const t = Date.parse(line.ts);
        if (t > start && t <= end) out.push({ line, at: list[i]!.ts });
      }
    }
  }
  return out;
}

/** A publish the principal let out: a delivered line at the publish boundary. A pushed diff is code, not an artifact he judged. */
export function isAcceptedPublish(l: OutputLine): boolean {
  return delivered(l) && l.boundary === "publish" && l.kind !== "diff";
}

/**
 * Every acceptance label the two records yield, one per (signal, output): a principal "pass" reaction on the output's bytes
 * and receipt, timed at the act. Bytes that already carry a principal fail (a reaction or an artifact label) get none: an
 * explicit rejection outranks an implicit acceptance (ISC-81). Labels whose id is already in `labels` are left out. Pure.
 */
export function acceptanceLabels(input: { outputs: readonly OutputLine[]; turns: readonly TurnLike[]; labels: readonly Label[] }): Array<LabelInput & { id: string }> {
  const have = new Set(input.labels.map((l) => l.id));
  const rejected = new Set(input.labels.filter((l) => l.source === "principal" && l.verdict === "fail" && (l.kind === "reaction" || l.kind === "artifact") && l.artifact_sha256).map((l) => l.artifact_sha256!));
  const acts: Array<{ signal: AcceptanceSignal; line: OutputLine; at: string }> = [
    ...input.outputs.filter(isAcceptedPublish).map((line) => ({ signal: "publish" as const, line, at: line.ts })),
    ...shipYesOutputs(input.turns, input.outputs).map(({ line, at }) => ({ signal: "ship-yes" as const, line, at })),
  ];
  const out = new Map<string, LabelInput & { id: string }>();
  for (const { signal, line, at } of acts) {
    if (rejected.has(line.sha256)) continue;
    const id = acceptanceLabelId(signal, line.output_id);
    if (have.has(id) || out.has(id)) continue;
    out.set(id, { id, ts: at, source: "principal", kind: "reaction", artifact_sha256: line.sha256, ...(line.receipt_id ? { receipt_id: line.receipt_id } : {}), verdict: "pass", note: `accept:${signal}:${line.output_id}`, by: "principal" });
  }
  return [...out.values()];
}

/**
 * Append acceptance labels (append-only, idempotent by id). Each is asserted to be a principal pass reaction whose id
 * derives from its signal and output before it lands. Returns how many were new.
 */
export function writeAcceptanceLabels(labels: ReadonlyArray<LabelInput & { id: string }>, opts: { path?: string } = {}): number {
  let written = 0;
  const before = new Set(readLabels({ path: opts.path }).map((l) => l.id));
  for (const l of labels) {
    const m = /^accept:(publish|ship-yes):(.+)$/.exec(l.note ?? "");
    invariant(!!m && l.id === acceptanceLabelId(m[1] as AcceptanceSignal, m[2]!), `acceptance label ${l.id} id must derive from its signal and output`);
    invariant(l.source === "principal" && l.kind === "reaction" && l.verdict === "pass" && !!l.artifact_sha256, `acceptance label ${l.id} must be a principal pass reaction on an artifact sha256`);
    if (before.has(l.id)) continue;
    addLabel(l, { path: opts.path });
    before.add(l.id);
    written++;
  }
  return written;
}

/** ISA slug the session is climbing, from the work registry; null when none. */
export function isaForSession(sessionId: string): string | null {
  try {
    const reg = JSON.parse(readFileSync(join(getClaudeDir(), "LIFEOS/MEMORY/STATE/work.json"), "utf8"));
    const sessions = reg?.sessions ?? {};
    const hit = Object.values(sessions).find((s: any) => s?.sessionUUID === sessionId) as any;
    return hit?.slug ?? hit?.isa ?? null;
  } catch { return null; }
}

export interface HookErratumInput {
  prompt: string;
  sessionId: string;
  transcriptPath?: string;
  kind: Kind;
  rating?: number | null;
  frustration?: 0 | 1 | 2 | 3 | null;
  tags?: string[];
  /** Cross-references for this row: the FAILURES context dir, the Upgrades record it filed. */
  links?: ErratumLinks;
  store?: ErrataStore;
  /** Agent roster for dispatch attribution; defaults to <claudeDir>/agents. */
  agentsDir?: string;
}

/** Append one erratum for a principal signal caught by the hook. Fail-open: returns null on any error. */
export function recordHookErratum(input: HookErratumInput): Erratum | null {
  try {
    const t = readTranscript(input.transcriptPath, { agentsDir: input.agentsDir });
    const store = input.store ?? new ErrataStore();
    const row = store.append({
      system: "lifeos",
      source: "principal",
      channel: "hook:prompt",
      kind: input.kind,
      rating: input.rating ?? null,
      frustration: input.frustration ?? null,
      complaint: input.prompt.trim(),
      context: {
        requested: t.requested,
        doing: t.tool_calls.length ? t.tool_calls.map((c) => `${c.name}: ${c.summary}`).join(" · ") : null,
        response_preview: t.response_preview,
        response_hash: t.response_hash,
        session_id: input.sessionId,
        isa: isaForSession(input.sessionId),
        cwd: t.cwd,
        model: t.model,
        tool_calls: t.tool_calls,
        dispatches: t.dispatches,
        output_ids: outputIdsSince(input.sessionId, t.requested_ts),
      },
      reporter: { id: "principal", role: "principal" },
      tags: input.tags ?? [],
      links: input.links ?? {},
    });
    if (row) {
      writeReactionLabels(row);
      // ISC-40: a rejection of one output whose receipt passed drafts that criterion's eval revision as an Upgrades
      // recommendation. Deterministic, no model call, never throws.
      draftFalsePassForErratum(row);
    }
    return row;
  } catch (err) {
    console.error(`[Errata] capture failed: ${err}`);
    return null;
  }
}

#!/usr/bin/env bun
/**
 * @version 1.1.1.4
 * VoiceDraftGate.hook.ts — prose written as the principal (or as me) is never handed over without the Writing voice check (Stop).
 *
 * Why: every send
 * and publish tool already refuses text the voice check never passed (LIFEOS/TOOLS/lib/SendGate.ts), but a draft typed
 * into the reply for the principal to paste goes through no tool at all. This gate closes that door.
 *
 * Firing rule. BLOCK iff all hold:
 *   1. not a stop-hook recovery pass (loop guard), VOICEDRAFT_GATE is not "0", and the voice record is reachable
 *      (no Keychain key means no record can verify: fail open, never a block nobody can clear)
 *   2. this turn's text (every assistant text block since the principal's last prompt, plus the final message) carries
 *      a draft: a blockquote run, a prose fence (unmarked, text, md, markdown), or the paragraphs under a lead-in line
 *      that names a draft ("Here's the blurb:")
 *   3. that draft reads as authored prose: first person, not code or a table, 25+ words (12+ under a lead-in)
 *   4. the Writing voice check has no passing record for exactly that text; a recorded fail always holds
 *   5. the draft is not wholly someone else's words: it is held unless the whole text came into the session (a prompt,
 *      a tool result, the output of a tool call a script made) AND its opening is in nothing I wrote before it arrived
 *      (my text blocks and my tool inputs). So a model's own answer, shown as that model wrote it (a model's output the principal asks to see directly), is never a draft, a changed word makes
 *      it one again, and a draft I wrote and echoed back through a tool stays held.
 * Stop fires after the reply is shown, so a block's recovery turn opens by withdrawing the unchecked draft.
 * Fails open on any internal error (StopGates runs it under runGate("advise")); SendGate loads lazily, so a fault there
 * never silences the other Stop gates.
 *
 * TRIGGER: Stop (through StopGates.hook.ts)
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getClaudeDir } from "./lib/paths";
import { currentRun, openingLine } from "./lib/transcript-evidence";
import { forEachTranscriptLine, readTranscriptTailView, TRANSCRIPT_TAIL_BYTES } from "./lib/transcript-tail";
import { shQuote } from "./lib/subagent-sandbox-wrap";
import type { HookInput } from "./lib/hook-io";

type Canon = (t: string) => string;
type VoiceAudit = { passed: boolean };

const PROSE_FENCE = /^(?:text|txt|md|markdown)?$/i;
const LEAD_IN = /^(?:here'?s|here is|here are|draft|suggested|proposed|new|rewritten|revised|try)\b[^\n]*\b(?:drafts?|blurbs?|posts?|tweets?|threads?|comments?|replies|reply|emails?|captions?|openers?|intros?|messages?|copy|version)\b[^\n]*:\s*$/i;
const STOP_LINE = /^\s*(#{1,6}\s|[-*]\s|\d+\.\s|\||🔧|✅|❓|🤖|🗣️|🎯|💡|⚠️|◆)/u;

export type Candidate = { text: string; leadIn: boolean };

/** The draft-shaped blocks of a reply: blockquote runs, prose fences, and the paragraphs under a lead-in line. Pure. */
export function draftCandidates(msg: string): Candidate[] {
  const out: Candidate[] = [];
  const lines = msg.split("\n");
  let fence: { mark: string; len: number; info: string; body: string[] } | null = null;
  let quote: string[] = [];
  let lead: string[] | null = null;
  const flushQuote = () => { if (quote.length) out.push({ text: quote.join("\n").trim(), leadIn: false }); quote = []; };
  const flushLead = () => { if (lead && lead.join(" ").trim()) out.push({ text: lead.join("\n").trim(), leadIn: true }); lead = null; };
  for (const line of lines) {
    if (fence) {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1]![0] === fence.mark && close[1]!.length >= fence.len) {
        if (PROSE_FENCE.test(fence.info)) out.push({ text: fence.body.join("\n").trim(), leadIn: false });
        fence = null;
      } else fence.body.push(line);
      continue;
    }
    const open = line.match(/^\s*(`{3,}|~{3,})\s*([\w+-]*).*$/);
    if (open) { flushQuote(); flushLead(); fence = { mark: open[1]![0]!, len: open[1]!.length, info: open[2] ?? "", body: [] }; continue; }
    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) { flushLead(); quote.push(q[1]!); continue; }
    flushQuote();
    if (lead) {
      if (STOP_LINE.test(line)) { flushLead(); }
      else { lead.push(line); continue; }
    }
    if (LEAD_IN.test(line.trim()) && line.trim().length < 160) { lead = []; continue; }
  }
  flushQuote(); flushLead();
  return out.filter((c) => c.text);
}

/** Whether a block reads as prose someone authored in the first person, rather than code, a table or a log. Pure. */
export function looksAuthored(t: string, leadIn = false): boolean {
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length < (leadIn ? 12 : 25)) return false;
  if (!/\b(i|i'm|i've|i'd|i'll|my|me|we|we're|we've|our|us)\b/i.test(t)) return false;
  const code = (t.match(/[{};=<>$|]/g) ?? []).length;
  return code / t.length < 0.02;
}

/**
 * Whether a block is a sample of my own reply format (it carries the format's section labels or a 🗣️ closer), which shows
 * the shape of an answer and is never prose for publishing. A reply-shape example inside
 * an analysis was once held as a draft. Pure.
 */
export function isReplySample(t: string): boolean {
  return /^\s*(?:🔧\s*CHANGE:|✅\s*VERIFY:|❓\s*OPEN:|🗣️\s*[^:\n]{1,40}:)/mu.test(t);
}

const isDraft = (c: Candidate): boolean => looksAuthored(c.text, c.leadIn) && !isReplySample(c.text);

/** One transcript entry, in the order it happened: words that came in, or words I wrote. Canonical form. */
export type Segment = { side: "in" | "mine"; text: string };
export type SessionText = {
  incoming: string; mine: string; turn: string[]; segments?: Segment[];
  /**
   * Present when `segments` covers only a tail of the transcript: cameFromOutside over the whole file, with the
   * earlier entries streamed one line at a time instead of held. Same verdict as a full read would give.
   */
  historyCheck?: (text: string, probe: string) => boolean;
};

/**
 * What the session holds, in canonical form: incoming is every prompt and tool result; mine is every assistant text block
 * and tool input (what I wrote, including drafts I saved through a tool); turn is my text blocks since the principal's
 * last prompt, so a draft shown before a tool call is checked even when the final message is short. segments keeps the
 * same words entry by entry, in order, so a quote can be told from an echo. A tool call made inside a script leaves its
 * output in the entry's toolUseResult and nothing in message.content, so both are read as incoming.
 *
 * Reads are bounded: the last 4 MiB is held as segments, never the whole file — a 1.25 GB transcript put
 * Stop hooks into gigabytes of RSS. When the run opens before that window (one huge tool result can push it out), the
 * opener is found by scanning back from the end and only the run's own lines are streamed for the turn; and the
 * historyCheck closure answers the echo question over the whole file, streaming the earlier entries line by line.
 */
export function sessionText(transcriptPath: string, canon: Canon): SessionText {
  const empty: SessionText = { incoming: "", mine: "", turn: [] };
  if (!transcriptPath || !existsSync(transcriptPath)) return empty;
  const view = readTranscriptTailView(transcriptPath, TRANSCRIPT_TAIL_BYTES);
  if (!view || view.size === 0) return empty;
  // The cut-off first line is dropped (a partial row is not an entry); empty lines never carry one.
  const lines = (view.cut ? view.text.split("\n").slice(1) : view.text.split("\n")).filter((l) => l.trim().length > 0);
  const segments: Segment[] = []; let turn: string[] = [];
  const add = (side: Segment["side"], parts: string[]): void => { const text = canon(parts.join("\n")); if (text) segments.push({ side, text }); };
  const strings = (v: unknown, acc: string[]): void => {
    if (typeof v === "string") { acc.push(v); return; }
    if (Array.isArray(v)) { for (const x of v) strings(x, acc); return; }
    if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, acc);
  };
  type Entry = { type?: string; message?: { content?: unknown }; toolUseResult?: unknown };
  const entryOf = (line: string): Entry | null => {
    if (!line.trim()) return null;
    try { return JSON.parse(line) as Entry; } catch { return null; }
  };
  // Scope (Upgrades c62f69): the run. Its text is what this Stop judges; a draft from an earlier run of the same prompt
  // was judged at that run's Stop. Withdrawn drafts do not hold later wakes. The
  // shared reader finds the run's start, so a reminder or hook feedback row no longer resets it mid-run.
  const promptLine = openingLine(lines, "run");
  let openerBeforeTail = false;
  if (view.cut && promptLine < 0) {
    // The run opens before the tail. Find the opener by scanning back from the end of the file (bounded memory) and
    // stream only the run's own lines for the turn, so an earlier run's drafts are never re-judged at this Stop.
    const run = currentRun(transcriptPath);
    if (run && typeof run.offset === "number") {
      openerBeforeTail = true;
      forEachTranscriptLine(transcriptPath, (line) => {
        const e = entryOf(line);
        if (!e) return;
        const content = e.message?.content;
        if (e.type === "assistant" && Array.isArray(content)) {
          for (const c of content as Array<{ type?: string; text?: string }>) {
            if (c?.type === "text" && typeof c.text === "string") turn.push(c.text);
          }
        }
      }, { from: run.offset });
    }
    // Opener not locatable (an unreadable or marker-less file): the turn keeps every assistant text in the tail —
    // more text is checked, never less, so the gate only grows stricter, never looser.
  }
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    if (li === promptLine) turn = [];
    const e = entryOf(line);
    if (!e) continue;
    const content = e.message?.content;
    if (e.type === "user") {
      const got: string[] = [];
      strings(content, got); strings(e.toolUseResult, got);
      add("in", got);
    } else if (e.type === "assistant" && Array.isArray(content)) {
      const wrote: string[] = [];
      for (const c of content as Array<{ type?: string; text?: string; input?: unknown }>) {
        if (c?.type === "text" && typeof c.text === "string") { wrote.push(c.text); if (!openerBeforeTail) turn.push(c.text); }
        else if (c?.type === "tool_use") strings(c.input, wrote);
      }
      add("mine", wrote);
    }
  }
  const side = (s: Segment["side"]) => segments.filter((g) => g.side === s).map((g) => g.text).join(" ");
  const out: SessionText = { incoming: side("in"), mine: side("mine"), turn, segments };
  if (view.cut) {
    // The segments stop at the tail, but a draft's provenance can be older: stream the earlier entries once per
    // check (drafts are few) and answer the same question a full read would.
    const tailStart = view.size - Math.min(view.size, TRANSCRIPT_TAIL_BYTES);
    out.historyCheck = (text: string, probe: string): boolean => {
      const at = segments.findIndex((g) => g.side === "in" && g.text.includes(text));
      // Pre-tail state: the first in-segment holding the text decides; a mine-segment holding its opening
      // before that one is an echo. `mineAny` also counts, because every pre-tail entry precedes a tail in-segment.
      const st = { firstIn: false, mineBefore: false, mineAny: false };
      forEachTranscriptLine(transcriptPath, (line) => {
        const e = entryOf(line);
        if (!e) return;
        const content = e.message?.content;
        if (e.type === "user") {
          if (st.firstIn) return;
          const got: string[] = [];
          strings(content, got); strings(e.toolUseResult, got);
          const seg = canon(got.join("\n"));
          if (seg && seg.includes(text)) st.firstIn = true;
        } else if (e.type === "assistant" && Array.isArray(content)) {
          const wrote: string[] = [];
          for (const c of content as Array<{ type?: string; text?: string; input?: unknown }>) {
            if (c?.type === "text" && typeof c.text === "string") wrote.push(c.text);
            else if (c?.type === "tool_use") strings(c.input, wrote);
          }
          const seg = canon(wrote.join("\n"));
          if (seg && seg.includes(probe)) { st.mineAny = true; if (!st.firstIn) st.mineBefore = true; }
        }
      }, { to: tailStart });
      if (st.firstIn) return !st.mineBefore;
      if (at < 0) return false;
      return !(st.mineAny || segments.slice(0, at).some((g) => g.side === "mine" && g.text.includes(probe)));
    };
  }
  return out;
}

/**
 * Whether a text is someone else's words: it arrived whole in one incoming entry, and its opening is in nothing I wrote
 * before that entry. Showing it afterwards is a quote; writing it first and reading it back is an echo. Without the
 * ordered entries (a caller that gives only the two joined sides) anything I ever wrote counts against it. Pure.
 */
export function cameFromOutside(s: SessionText, text: string, probe: string): boolean {
  if (s.historyCheck) return s.historyCheck(text, probe);
  if (!s.segments) return s.incoming.includes(text) && !s.mine.includes(probe);
  const at = s.segments.findIndex((g) => g.side === "in" && g.text.includes(text));
  if (at < 0) return false;
  return !s.segments.slice(0, at).some((g) => g.side === "mine" && g.text.includes(probe));
}

export type VoiceDraftDeps = { audit: (text: string) => VoiceAudit | null; canon: Canon; session: (path: string) => SessionText };

/** The drafts in this turn's text that need the voice check, each with why. Pure over its deps. */
export function heldDrafts(texts: readonly string[], transcriptPath: string, deps: VoiceDraftDeps): string[] {
  const seen = new Set<string>();
  const drafts = texts.flatMap(draftCandidates).filter(isDraft).filter((c) => {
    const k = deps.canon(c.text); if (seen.has(k)) return false; seen.add(k); return true;
  });
  if (!drafts.length) return [];
  let session: SessionText | null = null;
  return drafts.flatMap(({ text }) => {
    const c = deps.canon(text);
    const head = c.split(" ").slice(0, 10).join(" ");
    const a = deps.audit(text);
    if (a?.passed) return [];
    if (a && !a.passed) return [`"${head}…": the Writing voice check failed this exact text`];
    session ??= deps.session(transcriptPath);
    // Someone else's words: the whole text came in from outside, and its opening is in nothing I wrote before it came.
    if (c.length >= 60 && cameFromOutside(session, c, c.slice(0, 120))) return [];
    return [`"${head}…": never went through the Writing voice check`];
  });
}

export async function run(input: HookInput): Promise<object | null> {
  if (input.stop_hook_active === true || process.env.VOICEDRAFT_GATE === "0") return null;
  const { canonPostText, voiceAuditFor, mintKey } = await import("../LIFEOS/TOOLS/lib/SendGate.ts");
  const final = input.last_assistant_message ?? "";
  const session = sessionText(input.transcript_path, canonPostText);
  const texts = [...session.turn.filter((t) => t !== final), final];
  if (!texts.some((t) => /^\s*(>|`{3}|~{3})|:\s*$/m.test(t))) return null;
  if (!texts.some((t) => draftCandidates(t).some(isDraft))) return null;
  const key = mintKey();
  if (key === null) {
    console.error("VoiceDraftGate: the voice record's Keychain key is unreadable here; drafts were not checked (fail open)");
    return null;
  }
  const held = heldDrafts(texts, input.transcript_path, {
    audit: (t) => voiceAuditFor(t, { mintKey: key }),
    canon: canonPostText,
    session: () => session,
  });
  if (!held.length) return null;
  const judge = shQuote(resolve(getClaudeDir(), "skills", "Writing", "Tools", "VoiceJudge.ts"));
  return {
    decision: "block",
    reason: `LifeOS: VOICE DRAFT GATE. This turn showed first-person prose for publishing that the Writing skill never checked, and it is already on screen. Open the next reply by saying that draft was unchecked and must not be pasted. Before stopping, run the draft through the Writing skill (bun ${judge} <file> --short for a post or blurb, --blind for an email or article, on exactly the words shown), fix what it flags, and give the checked text.\n- ${held.join("\n- ")}`,
  };
}

if (import.meta.main) {
  const { readHookInput } = await import("./lib/hook-io");
  const input = await readHookInput();
  const out = input ? await run(input) : null;
  if (out) console.log(JSON.stringify(out));
  process.exit(0);
}

#!/usr/bin/env bun
/**
 * @version 1.0.0
 * GrantMint — UserPromptSubmit, synchronous (register with timeout 15). The one place a waiver or ratification grant
 * is minted: the principal's own "y" in answer to a `Waiver <sha8>` / `Ratify <sha8>` line the assistant just showed.
 *
 * It mints only when every one of these holds (WaiverGrant.ts is the other half; this hook is what it names):
 *   a. a well-formed session id, and the input is not a subagent's (no agent_id, no agent_type);
 *   b. the trimmed prompt is exactly y / yes (a leading slash, a trailing . or !), optionally followed by one 8-hex id;
 *   c. prompt-origin holds a fresh principal record for this exact text (a machine delivery, an unknown origin or a
 *      principal `source` with no record never mints);
 *   d. the transcript is this session's own file inside the Claude projects dir;
 *   e. the line is in the assistant's last message: the text blocks of the trailing run of main-thread assistant entries
 *      before this prompt (tool results, earlier turns and sidechains never count);
 *   f. the request exists, is under 60 minutes old, and was made in this very session;
 *   g. the request is older than the recorded prompt;
 *   h. the line was on screen at least 2 s before the answer was typed (the transcript's queue-operation enqueue time
 *      when it is there, else when the reply arrived);
 *   i. an 8-hex id after the y narrows the mint to that one request.
 * The origin record is single use: the first decision made on it, minted or not, claims it, so a record can never be
 * replayed against a line that shows up later. A ship approval or a presence marker is never minted here. Any error exits 0 and mints nothing.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { getClaudeDir } from "../LIFEOS/TOOLS/Paths";
import { answerableRequests, grantLine, listRequests, mintGrant, ONEWAY_TTL_MS, type GrantKind, type GrantRequest } from "../LIFEOS/TOOLS/lib/WaiverGrant";
import { mintKey, PENDING_MAX_AGE_MS, sendGateStateDir, TOKEN_TTL_MS, type GateDeps } from "../LIFEOS/TOOLS/lib/SendGate";
import { principalRecord } from "./lib/prompt-origin";
import { readStdinJson } from "./lib/hook-stdin";

export type MintDeps = Pick<GateDeps, "stateDir" | "mintKey"> & {
  now?: () => Date;
  /** Root of the prompt-origin state (default: the LifeOS dir). */
  originRoot?: string;
  /** The Claude projects dir a transcript must sit in (default: <claude dir>/projects). */
  projectsDir?: string;
};
export type Minted = { kind: GrantKind; sha8: string; summary: string };
export type Decision = { minted: Minted[]; systemMessage?: string; additionalContext?: string };

const SESSION_ID = /^[\w-]{8,128}$/;
const ANSWER = /^\/?(?:y|yes)[.!]?(?:\s+([0-9a-f]{8}))?$/i;
const LINE = /\b(?:Waiver|Ratify) [0-9a-f]{8}\b/i;
/** How long the line must have been on screen before the answer counts. */
export const MIN_SHOWN_MS = 2000;
const TAIL_BYTES = 1024 * 1024;

const none: Decision = { minted: [] };
const reason = (why: string): Decision => ({ minted: [], systemMessage: `GrantMint: nothing minted: ${why}` });

type Entry = { type?: unknown; isSidechain?: unknown; timestamp?: unknown; message?: { content?: unknown } };

/** The last TAIL_BYTES of a file as lines; a first line cut by the window is dropped. */
function tailLines(file: string): string[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) { const n = readSync(fd, buf, got, len - got, size - len + got); if (n <= 0) break; got += n; }
    const lines = buf.subarray(0, got).toString("utf8").split("\n");
    if (size > len) lines.shift();
    return lines.filter((l) => l.trim());
  } finally { closeSync(fd); }
}

/** The transcript path when it is this session's own file under the projects dir, else null. */
function ownTranscript(path: unknown, session: string, projectsDir: string): string | null {
  if (typeof path !== "string" || !path) return null;
  try {
    const real = realpathSync(path), proj = realpathSync(projectsDir);
    if (!real.startsWith(proj + sep) || basename(real) !== `${session}.jsonl`) return null;
    return real;
  } catch { return null; }
}

const textOf = (e: Entry): string => {
  const c = e.message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.flatMap((b: { type?: unknown; text?: unknown }) => (b && b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n");
};

/**
 * What the assistant's last message showed: the text of the trailing run of main-thread assistant entries before this
 * prompt, and when the last of them was written. The walk goes back from the end, skips one trailing user-string entry
 * equal to this prompt and any non-message entry, and stops at the first other user entry (a tool result is one).
 */
export function shownBefore(lines: string[], prompt: string): { shown: string; lastTs: number; enqueuedAt: number | null } {
  const entries: Entry[] = [];
  for (const l of lines) { try { const e = JSON.parse(l) as Entry; if (e && typeof e === "object") entries.push(e); } catch { /* a torn line */ } }
  const run: Entry[] = [];
  let skipped = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.isSidechain === true) continue;
    if (e.type === "assistant") { run.unshift(e); continue; }
    if (e.type !== "user") continue;
    const c = e.message?.content;
    if (!skipped && run.length === 0 && typeof c === "string" && c.trim() === prompt.trim()) { skipped = true; continue; }
    break;
  }
  const last = run[run.length - 1];
  // When this prompt was typed: the newest queue-operation enqueue of exactly this text that is later than the previous
  // typed prompt (an older "y" enqueue belongs to an earlier turn).
  const at = (e: Entry): number => (typeof e.timestamp === "string" ? Date.parse(e.timestamp) : Number.NaN);
  let prevTyped = Number.NEGATIVE_INFINITY, skippedOwn = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type !== "user" || e.isSidechain === true || typeof e.message?.content !== "string") continue;
    if (!skippedOwn && e.message.content.trim() === prompt.trim()) { skippedOwn = true; continue; }
    if (Number.isFinite(at(e))) { prevTyped = at(e); break; }
  }
  let enqueuedAt: number | null = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as Entry & { operation?: unknown; content?: unknown };
    if (e.type === "queue-operation" && e.operation === "enqueue" && typeof e.content === "string" && e.content.trim() === prompt.trim()) {
      if (at(e) > prevTyped) enqueuedAt = at(e);
      break;
    }
  }
  return { shown: run.map(textOf).join("\n"), lastTs: last && typeof last.timestamp === "string" ? Date.parse(last.timestamp) : Number.NaN, enqueuedAt };
}

/** The mint decision. Mints through WaiverGrant.mintGrant with the injected state; never throws past its caller's catch. */
export function decide(input: Record<string, unknown>, deps: MintDeps = {}): Decision {
  const session = input.session_id;
  if (typeof session !== "string" || !SESSION_ID.test(session)) return none;
  if (input.agent_id !== undefined || input.agent_type !== undefined) return none;
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const m = ANSWER.exec(prompt.trim());
  if (!m) return none;
  const id = m[1]?.toLowerCase();

  const now = deps.now ?? (() => new Date());
  const gd = { stateDir: deps.stateDir, mintKey: deps.mintKey, now };
  const record = principalRecord(input, { root: deps.originRoot, now: now().getTime() });
  // The record is single use: claim it before anything else is read, even if no line is shown, so it can never be
  // replayed against a line that appears later. An EEXIST means this answer was already decided.
  // A lost claim is reported, so a real reply never vanishes without a word (Fable R1).
  if (record && !claimAnswer(session, record.ts, gd)) return reason("this reply was already claimed by another run of the hook");

  const file = ownTranscript(input.transcript_path, session, deps.projectsDir ?? join(getClaudeDir(), "projects"));
  // A recorded answer whose transcript cannot be read is reported, not dropped (Fable R3; payloads sometimes lack transcript_path).
  if (!file) return record ? reason("the session transcript could not be read, so no waiver line could be matched") : none;
  const { shown, lastTs, enqueuedAt } = shownBefore(tailLines(file), prompt);
  if (!LINE.test(shown)) return none;
  if (!record) return reason("origin unknown (this reply is not recorded as typed by you)");

  const lower = shown.toLowerCase();
  const named = listRequests(gd).filter((r) => lower.includes(grantLine(r.kind, r.sha).toLowerCase()));
  let want: GrantRequest[] = answerableRequests(shown, null, gd, session).filter((r) => r.session === session);
  if (want.length === 0) {
    if (named.some((r) => now().getTime() - Date.parse(r.ts) > PENDING_MAX_AGE_MS)) return reason("request older than 60 min, so rerun the gate");
    if (named.some((r) => r.session !== session)) return reason("that request belongs to another session");
    return reason("no request on record matches the line shown");
  }
  want = want.filter((r) => Date.parse(r.ts) < record.ts);
  if (want.length === 0) return reason("the request is newer than your reply");
  // When it was typed, if the transcript says; otherwise when it arrived.
  const answeredAt = enqueuedAt ?? record.ts;
  if (!(answeredAt - lastTs >= MIN_SHOWN_MS)) return reason("answered less than 2 s after the line appeared, so rerun and say y again");
  if (id) {
    want = want.filter((r) => r.sha.startsWith(id));
    if (want.length === 0) return reason(`no shown request starts with ${id}`);
  }

  const minted: Minted[] = [];
  const used: string[] = [], live: string[] = [], failed: string[] = [];
  for (const r of want) {
    try {
      if (mintGrant(r, gd)) { minted.push({ kind: r.kind, sha8: r.sha.slice(0, 8), summary: r.summary }); continue; }
      (existsSync(join(sendGateStateDir(gd), "waivers", "grants", `${r.id}.used`)) ? used : live).push(r.sha.slice(0, 8));
    } catch (e) { failed.push(`${r.sha.slice(0, 8)} (${e instanceof Error ? e.name : "error"})`); }
  }
  if (minted.length === 0) {
    if (failed.length) return reason(`minting failed for ${failed.join(", ")}`);
    if (mintKey(gd, false) === null) return reason("no mint key, or the keyring is locked");
    return reason(used.length ? "already used" : "already granted and still live (it is waiting for the gate)");
  }
  const list = minted.map((g) => `${g.kind} ${g.sha8}: ${g.summary}`).join("; ");
  const skipped = [used.length ? `${used.join(", ")} already used` : "", live.length ? `${live.join(", ")} already granted` : "", failed.length ? `minting failed for ${failed.join(", ")}` : ""].filter(Boolean).join("; ");
  return {
    minted,
    systemMessage: `GrantMint: granted ${list}${skipped ? ` (${skipped})` : ""}`,
    additionalContext: `The principal's own "y" just granted: ${list}. ${[...new Set(minted.map((g) => lifetime(g.kind)))].join("; ")}; the gate will admit exactly that state.`,
  };
}

/** What the grant of this kind lives for, as the gate will enforce it. */
const span = (ms: number): string => (ms >= 3_600_000 ? `${ms / 3_600_000} h` : `${ms / 60_000} min`);
const lifetime = (kind: GrantKind): string => kind === "ratify" ? "A ratification does not expire and is never consumed"
  : `The grant is one-use and expires in ${span(kind === "waive-oneway" ? ONEWAY_TTL_MS : TOKEN_TTL_MS)}`;

/** Claim the answer recorded at `ts` for this session: true the first time, false when it was already decided. Markers older than an hour are pruned. */
function claimAnswer(session: string, ts: number, gd: Pick<GateDeps, "stateDir">): boolean {
  const dir = join(sendGateStateDir(gd), "waivers", "answered");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    for (const f of readdirSync(dir)) { try { if (Date.now() - statSync(join(dir, f)).mtimeMs > 3_600_000) unlinkSync(join(dir, f)); } catch { /* raced */ } }
  } catch { /* pruning is housekeeping */ }
  try {
    closeSync(openSync(join(dir, `${createHash("sha256").update(session).digest("hex").slice(0, 16)}-${ts}`), "wx", 0o600));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

if (import.meta.main) {
  try {
    const input = await readStdinJson();
    if (input) {
      const out = decide(input);
      if (out.systemMessage) {
        process.stdout.write(JSON.stringify({
          systemMessage: out.systemMessage,
          ...(out.additionalContext ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: out.additionalContext } } : {}),
        }));
      }
    }
  } catch { /* an error mints nothing and never fails the prompt */ }
}

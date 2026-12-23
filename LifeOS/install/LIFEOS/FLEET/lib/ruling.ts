/**
 * The principal's own words. A ruling counts only when it is found verbatim in what the
 * principal wrote themselves, not inside a passage they quoted from someone else. A permit or a resume can only be
 * recorded with a token this module mints after that check, so the ledger cannot be told "the principal said yes" by a
 * caller that skipped it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isAttributed } from "../../TOOLS/AgentComment";
import { invariant } from "../../TOOLS/Invariant";
import { RELEASE_GRAMMAR } from "./release";
import { lifeosDir } from "./roster";
import { CUT } from "./transcript";

/** Where a ruling can be found verbatim. A transcript line counts only from the principal's side; an issue comment only from their login. */
export type RulingSource =
  | { kind: "issue-comment"; author: string; text: string; url?: string }
  | { kind: "transcript"; role: "user" | "assistant"; text: string }
  | { kind: "isa"; text: string; path?: string };
export type Verified = { verified: true; source: RulingSource["kind"]; where?: string } | { verified: false; reason: string };

export const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export const principalFile = (env: NodeJS.ProcessEnv = process.env): string => env.FLEET_PRINCIPAL ?? join(lifeosDir(env), "USER", "CONFIG", "fleet-principal.json");

/** USER/CONFIG/fleet-principal.json: `{ "githubLogin": "<login>" }`. A missing or empty login throws: no comment then counts as the principal's. */
export function principalLogin(path = principalFile()): string {
  let login: unknown;
  try { login = (JSON.parse(readFileSync(path, "utf8")) as { githubLogin?: unknown }).githubLogin; } catch { /* reported below */ }
  invariant(typeof login === "string" && login.trim() !== "", `${path} names no githubLogin for the principal`);
  return login.trim();
}

export const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Agent comments can use the principal's login, so the header is checked first. A quoted line leaves a cut, or the words around it would read as one sentence. */
export const ownWords = (text: string) => isAttributed(text) ? "" : text.split("\n").map((l) => /^\s*>/.test(l) ? CUT : l).join("\n").replace(new RegExp(`^[\\s${CUT}]+|[\\s${CUT}]+$`, "g"), "");

/** Spans the principal put in double quotes, as [open, close] indexes of the quote marks. */
function quotedSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  for (const [open, close] of [["“", "”"], ["\"", "\""]] as const) {
    for (let at = text.indexOf(open); at >= 0;) {
      const end = text.indexOf(close, at + 1);
      if (end < 0) break;
      spans.push([at, end]);
      at = text.indexOf(open, end + 1);
    }
  }
  return spans;
}

/** Where `q` first occurs in `text` outside every quoted span, or -1. A quote that itself carries the quote marks is outside. `whole` also skips an occurrence inside a longer word or number. */
function outsideQuotes(text: string, q: string, whole = false): number {
  const spans = quotedSpans(text);
  for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + 1)) {
    if (whole && (/[\w-]/.test(text[at - 1] ?? "") || /[\w-]/.test(text[at + q.length] ?? ""))) continue;
    if (!spans.some(([open, close]) => open < at && at + q.length <= close)) return at;
  }
  return -1;
}

/** The sentence (or sentences) holding text[at, at + length): a "no" there is part of what was said even when the quote leaves it out. */
function sentenceAround(text: string, at: number, length: number): string {
  let start = at, end = at + length;
  while (start > 0 && !/[.!?;]/.test(text[start - 1]!)) start--;
  while (end < text.length && !/[.!?;]/.test(text[end - 1]!)) end++;
  return text.slice(start, end);
}

/** `message` is the principal's whole message the ruling was found in, and `at` where in it. */
type Found = { verified: true; source: RulingSource["kind"]; where?: string; said: string; message: string; at: number } | { verified: false; reason: string };

function findRuling(quote: string, sources: RulingSource[], principal?: string, whole = false): Found {
  const q = squash(quote);
  if (q === "") return { verified: false, reason: "the ruling quotes nothing" };
  if (q.includes(CUT)) return { verified: false, reason: "the quote spans text that was cut from the message" };
  for (const s of sources) {
    if (s.kind === "transcript" && s.role !== "user") continue;
    if (s.kind === "issue-comment" && !sameLogin(s.author, (principal ??= principalLogin()))) continue;
    const text = s.kind === "isa" ? squash(s.text) : squash(ownWords(s.text));
    const at = s.kind === "isa" && !whole ? text.indexOf(q) : outsideQuotes(text, q, whole);
    if (at >= 0) return { verified: true, source: s.kind, where: s.kind === "issue-comment" ? s.url : s.kind === "isa" ? s.path : undefined, said: sentenceAround(text, at, q.length), message: text, at };
  }
  return { verified: false, reason: "no verbatim source in the principal's own words" };
}

/** Whether `quote` appears word for word, whitespace aside, in the principal's own words. A relayed, summarized or quoted ruling does not. */
export function verifyRuling(quote: string, sources: RulingSource[], principal?: string): Verified {
  const found = findRuling(quote, sources, principal);
  return found.verified ? { verified: true, source: found.source, where: found.where } : found;
}

// ── approvals ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const NEGATION = /\b(?:no|nope|not|never|don'?t|doesn'?t|won'?t|shouldn'?t|mustn'?t|stop|hold|wait|cancel|reject(?:ed)?|deny|denied|refuse[ds]?)\b/i;
const YES = /\b(?:yes|ok|okay|approved?|go ahead|do it|allowed?|fine|sure|proceed|lgtm)\b/i;
const VERBS: Record<string, RegExp> = {
  merge: /\bmerg/i,
  rerun: /\bre-?run/i,
  close: /\bclos(?:e|ing)\b/i,
  push: /\bpush/i,
  "open-pr": /\b(?:pr|pull request)\b/i,
  "open-issue": /\b(?:open|file|create) (?:an? |the )?(?:follow-up )?issue\b/i,
  comment: /\b(?:comment|post)/i,
  "answer-review": /\b(?:reply|answer|respond)/i,
  "request-review": /\brequest (?:a |another )?reviews?\b/i,
};
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Why `quote` is not the principal's yes to this action on this repo and target, or null when it is. `said` is the whole
 * sentence the quote was found in, so a "no" just outside the quoted words still counts. The repo may be named in full
 * or by its name alone (`tools#31`). Refusals recorded before the repo was kept on them are checked by target only. Pure.
 */
export function approvalGap(quote: string, refused: { action: string; target?: string; repo?: string }, said = quote): string | null {
  const q = squash(quote);
  if (NEGATION.test(q) || NEGATION.test(squash(said))) return "the quote says no";
  const verb = VERBS[refused.action];
  if (!verb || !verb.test(q)) return `the quote does not name the ${refused.action}`;
  const [owner, name] = (refused.repo ?? "").split("/");
  const repo = owner && name ? `(?:${escape(owner)}/)?${escape(name)}` : null;
  if (repo && !new RegExp(`(?<![\\w./-])${repo}(?![\\w/-])`, "i").test(q)) return `the quote does not name ${refused.repo}`;
  const target = refused.target && escape(refused.target);
  if (target && !new RegExp(`(?:(?<![\\w-])|${repo ?? "(?!)"})${target}(?![\\w-])`, "i").test(q)) return `the quote does not name ${refused.target}`;
  if (!YES.test(q) && !new RegExp(`^${verb.source}`, "i").test(q)) return "the quote is not a yes";
  return null;
}

// ── tokens ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A ruling this module verified: a permit for one refused action, or the answer to one question. Only `mint` makes one. `release`: an affirmative off-limits release. */
export type Ruling = Readonly<{ kind: "permit" | "answer"; ref: string; quote: string; source: RulingSource["kind"]; release?: true }>;
const minted = new WeakSet<object>();
const mint = (r: Ruling): Ruling => { const token = Object.freeze({ ...r }); minted.add(token); return token; };

export function isRuling(value: unknown, kind: Ruling["kind"]): value is Ruling {
  return typeof value === "object" && value !== null && minted.has(value) && (value as Ruling).kind === kind;
}

/** The principal's verified yes to the refused action `fingerprint`, as a permit token; or why there is none. */
export function approvalFor(fingerprint: string, refused: { action: string; target?: string; repo?: string }, quote: string, sources: RulingSource[], principal?: string): { ok: true; ruling: Ruling } | { ok: false; reason: string } {
  const v = findRuling(quote, sources, principal);
  if (!v.verified) return { ok: false, reason: v.reason };
  const gap = approvalGap(quote, refused, v.said);
  if (gap) return { ok: false, reason: `not an approval of this ${refused.action}: ${gap}` };
  return { ok: true, ruling: mint({ kind: "permit", ref: fingerprint, quote: squash(quote), source: v.source }) };
}

/**
 * The principal's affirmative `allow off-limits <paths> for <key>` answering release question `ref`, as a resume token;
 * or why there is none. It must name this exact unit, stand in a message of the principal's own that says no "no"
 * anywhere, and not be asked about inside a question.
 */
export function releaseFor(ref: string, key: string, quote: string, sources: RulingSource[], principal?: string): { ok: true; ruling: Ruling } | { ok: false; reason: string } {
  const q = squash(quote);
  if (RELEASE_GRAMMAR.exec(q)?.[2]?.toLowerCase() !== key.toLowerCase()) return { ok: false, reason: `not a release of the form "allow off-limits <paths> for ${key}"` };
  const v = findRuling(q, sources.filter(s => s.kind !== "isa"), principal, true);
  if (!v.verified) return { ok: false, reason: v.reason };
  if (NEGATION.test(v.message.slice(0, v.at) + " " + v.message.slice(v.at + q.length))) return { ok: false, reason: "the principal's message says no" };
  if (/\?/.test(v.said)) return { ok: false, reason: "the release is asked about inside a question" };
  return { ok: true, ruling: mint({ kind: "answer", ref, quote: q, source: v.source, release: true }) };
}

/** Whether `quote` is one or more whole sentences of `text`, so a fragment cannot drop the "do not" in front of it. */
function wholeSentences(text: string, quote: string): boolean {
  const said = squash(text), q = squash(quote);
  for (let at = said.indexOf(q); at >= 0; at = said.indexOf(q, at + 1)) {
    const rest = said.slice(at + q.length);
    if (/(?:^|[.!?] )$/.test(said.slice(0, at)) && (/^[.!?]*$/.test(rest) || /^[.!?]+ /.test(rest) || (/[.!?]$/.test(q) && rest.startsWith(" ")))) return true;
  }
  return false;
}

/** The principal's verified answer to question `ref`, as a resume token; or why there is none. `accepts`: for words a caller interprets. The quote must then be whole sentences of a reply that `accepts` allows and that is not tagged for another question. */
export function answerFor(ref: string, quote: string, sources: RulingSource[], principal?: string, preserveLines = false, accepts?: (reply: string) => boolean): { ok: true; ruling: Ruling } | { ok: false; reason: string } {
  const usable = (s: RulingSource) => {
    const own = s.kind === "isa" ? s.text : ownWords(s.text), tag = /^\s*answer\s+([0-9a-f]{12})\b\s*:?/i.exec(own);
    if (tag && tag[1]!.toLowerCase() !== ref) return false;
    const reply = own.slice(tag?.[0].length ?? 0).trim();
    return accepts!(reply) && wholeSentences(reply, quote);
  };
  const v = verifyRuling(quote, accepts ? sources.filter(usable) : sources, principal);
  if (accepts && !v.verified && verifyRuling(quote, sources, principal).verified) return { ok: false, reason: "quote the principal's whole sentence, from a reply that names no other option or question" };
  return v.verified ? { ok: true, ruling: mint({ kind: "answer", ref, quote: preserveLines ? quote.trim() : squash(quote), source: v.source }) } : { ok: false, reason: v.reason };
}

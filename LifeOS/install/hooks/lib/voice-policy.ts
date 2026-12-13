/**
 * @version 1.0.1.2
 * voice-policy.ts — when a finished turn is spoken (interaction-upgrade ISA ISC-9).
 *
 * A line is spoken only when it changes what the principal does next: the turn is blocked on
 * him, it reports a failure, it ran longer than a minute, or it finished in a tab he is not
 * looking at. A line from a tab that is not in front says the tab's name first. Voice mode is a
 * spoken conversation the principal turned on, so it always speaks.
 *
 * A run that a peer's message opened (a teammate, another agent, another session) is the lead's
 * housekeeping, never an answer to him: it is spoken only for a blocker or failure he has not
 * already heard, or when it reports the work done. Tab visibility alone does not make repetitive updates worth speaking.
 *
 * Pure. hooks/VoiceCompletion.hook.ts gathers the facts and acts on the decision.
 */

import { blockedOnPrincipal, turnEndState } from './rex-status';
import { LONG_RUN_MS, speechStanding } from '../../LIFEOS/TOOLS/VoiceMode';

export { LONG_RUN_MS };

export type SpeechReason = 'voice-mode' | 'blocker' | 'failure' | 'long-run' | 'unwatched' | 'background' | 'quiet' | 'peer-turn' | 'repeat';

export interface SpeechFacts {
  /** The whole final answer, as the harness handed it over. */
  answer: string;
  /** How long the turn ran, or null when it cannot be told. */
  tookMs: number | null;
  /** Whether this session's tab is the one in front of the principal; null when it cannot be told. */
  watched: boolean | null;
  voiceMode: boolean;
  /** Whether a peer's message opened this run, never the principal or the finish of his own task; null or absent when it cannot be told. */
  peerWoken?: boolean | null;
  /** On a peer-woken run: this same blocker or failure was already spoken since the principal last wrote. */
  repeat?: boolean;
}

export interface SpeechDecision {
  speak: boolean;
  reason: SpeechReason;
  /** Say the tab's name before the line: it comes from a tab that is not in front. */
  nameTab: boolean;
}

const SECTION_RE = /^\s*(?:🗣️|🔧|❓|⚙️|🧠|🩺|🔀|🤖|🎙️)/u;

/** The answer without its code fences: a fenced block is a sample, never the answer's own report. */
function outsideFences(answer: string): string {
  return (answer || '').replace(/```[\s\S]*?(?:```|$)/g, '');
}

/**
 * Whether the answer reports a failure: a bullet under ✅ VERIFY marked ✗ (or ✘ ✖ ❌), which
 * the format uses for a check that failed or did not run, so the done-claim is unproven either
 * way; or a lead that opens on ❌. Text inside code fences is a sample, never a report.
 */
export function reportsFailure(answer: string): boolean {
  const text = outsideFences(answer);
  const at = text.lastIndexOf('✅ VERIFY');
  if (at >= 0) {
    for (const line of text.slice(at).split('\n').slice(1)) {
      if (SECTION_RE.test(line)) break;
      if (/^\s*(?:[-*•]|\d+[.)])\s+(?:✗|✘|✖|❌)/u.test(line)) return true;
    }
  }
  const lead = text.split('\n').map((l) => l.trim()).find((l) => l && l !== '◆');
  return !!lead && /^(?:🎯\s*)?❌/u.test(lead);
}

/** Whether the answer opens on ✅: the work is done and nothing is needed from him. */
export function reportsDone(answer: string): boolean {
  const lead = outsideFences(answer).split('\n').map((l) => l.trim()).find((l) => l && l !== '◆');
  return !!lead && /^(?:🎯\s*)?✅/u.test(lead);
}

const ITEM_RE = /^(?:[-*•]|\d+[.)])\s+/;

/**
 * What an answer asks of the principal or reports as failed, as one comparable string: its ❓ OPEN
 * items and the ✗ bullets under ✅ VERIFY, case and spacing folded, in a fixed order. Empty when it
 * has neither. Two answers with the same key are saying the same thing to him again.
 */
export function attentionKey(answer: string): string {
  const items: string[] = [];
  let section: 'open' | 'verify' | '' = '';
  for (const raw of outsideFences(answer).split('\n')) {
    const line = raw.trim();
    if (/^❓\s*OPEN/u.test(line)) { section = 'open'; continue; }
    if (/^✅\s*VERIFY/u.test(line)) { section = 'verify'; continue; }
    if (SECTION_RE.test(line)) { section = ''; continue; }
    if (!ITEM_RE.test(line)) continue;
    const body = line.replace(ITEM_RE, '');
    if (section === 'open' || (section === 'verify' && /^(?:✗|✘|✖|❌)/u.test(body))) items.push(body.toLowerCase().replace(/\s+/g, ' '));
  }
  return items.sort().join('\n');
}

export function decideSpeech(f: SpeechFacts): SpeechDecision {
  if (speechStanding({ voiceMode: f.voiceMode }) === 'always') return { speak: true, reason: 'voice-mode', nameTab: false };
  const nameTab = f.watched === false;
  const text = outsideFences(f.answer);
  // Blocked on the principal is the narrow reading the sidebar's orange also starts from: a ⛔ or
  // 🚨 open item, or a closer that says the work waits on the principal. A closer that only asks or offers
  // ("Want me to rename the backup too?") turns the tab's light, and is never worth saying aloud.
  const peer = f.peerWoken === true;
  const heard = peer && f.repeat === true;
  if (blockedOnPrincipal(text)) return heard ? { speak: false, reason: 'repeat', nameTab: false } : { speak: true, reason: 'blocker', nameTab };
  if (reportsFailure(f.answer)) return heard ? { speak: false, reason: 'repeat', nameTab: false } : { speak: true, reason: 'failure', nameTab };
  // A turn that ended with its work still running in the background is not a finished turn.
  if (turnEndState(text).background === true) return { speak: false, reason: 'background', nameTab: false };
  // A peer's message opened this run: nothing in it answers him unless it says the work is done.
  if (peer && !reportsDone(f.answer)) return { speak: false, reason: 'peer-turn', nameTab: false };
  if (f.tookMs !== null && f.tookMs > LONG_RUN_MS) return { speak: true, reason: 'long-run', nameTab };
  if (f.watched === false) return { speak: true, reason: 'unwatched', nameTab };
  return { speak: false, reason: 'quiet', nameTab: false };
}

/** The voice server refuses a message over 500 characters; the name gives way before the line does. */
const SPOKEN_MAX = 480;

/** Words that end a session name’s object. For example, "Build Index From Catalog" is about the index. */
const PHRASE_BREAKS = new Set(['to', 'from', 'for', 'with', 'into', 'onto', 'via', 'per', 'in', 'on', 'at', 'by', 'of', 'and', 'or', 'vs', 'after', 'before', 'about']);
/** Words that say nothing on their own in a spoken handle. Every session is LifeOS work, so the name adds nothing when other words remain. */
const FILLER = new Set(['a', 'an', 'the', 'missing', 'new', 'all', 'every', 'more', 'lifeos']);
/** A plain capitalized word, the shape of a session name's opening verb; "LifeOS" or "DA" is a name, never a verb. */
const PLAIN = /^[A-Z][a-z]+$/;

/**
 * The tab named the way a person would say it across a desk: one or two words. A session name is
 * an imperative phrase ("Redesign LifeOS Website Dashboards"), so the verb goes, the object is
 * read up to its first preposition, filler leaves, and the first two words stay ("website
 * dashboards"). Plain words go lower case; a name with its own capitals (LifeOS, DA, AI) keeps them.
 */
export function spokenHandle(name: string): string {
  let words = (name || '').replace(/[\[\]]/g, '').replace(/\s+#\w+$|\s+\d$/, '').split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}'-]+/gu, '')).filter(Boolean);
  if (words.length >= 3 && PLAIN.test(words[0])) words = words.slice(1);
  const cut = words.findIndex((w, i) => i > 0 && PHRASE_BREAKS.has(w.toLowerCase()));
  if (cut > 0) words = words.slice(0, cut);
  const kept = words.filter((w) => !FILLER.has(w.toLowerCase()));
  if (kept.length) words = kept;
  return words.slice(0, 2).map((w) => (PLAIN.test(w) ? w.toLowerCase() : w)).join(' ');
}

/**
 * The line as spoken from a tab that is not in front, said conversationally, the tab's name first:
 * "On the website dashboards, okay, that's done."
 * A voice tag that opens the line stays first, because the voice reads only an opening
 * direction (ElevenPace.withPace) and a tag after the name would lose its feeling and pace.
 */
export function withTabName(line: string, tab: string): string {
  const lead = line.match(/^\s*(?:\[[^\]]+\]\s*)+/)?.[0] ?? '';
  let rest = line.slice(lead.length);
  const handle = spokenHandle(tab);
  const intro = handle ? `On the ${handle}, ` : '';
  if (!intro || intro.length + line.length > SPOKEN_MAX) return line;
  const first = rest.match(/^\S+/)?.[0] ?? '';
  if (/^[A-Z][a-z]/.test(first) && !/^I(?:['’]|$)/.test(first)) rest = rest[0].toLowerCase() + rest.slice(1);
  return `${lead}${intro}${rest}`;
}

/**
 * @version 1.1.0.3
 * TextFormat.ts — the one place model output is shaped for a text message.
 *
 * Two consumers: AgentJob.ts (scheduled-job deliveries) and the Photon texting
 * bridge (replies to the principal). Both were sending raw model output to
 * iMessage; an early screenshot showed status prose followed by a bare
 * `[SILENT]` line, and markdown bold/headers rendering as literal asterisks.
 *
 *   isSilent(result)      → true when the run has nothing to say. Exact match,
 *                            empty, OR a standalone [SILENT] line anywhere — the
 *                            model appending a summary above the token is the
 *                            drift that leaked, so the token wins over the prose.
 *   formatForText(result) → plain text for a phone: markdown stripped, banner and
 *                            closer bytes removed, whitespace collapsed.
 *   formatForRichText(result) → (1.3.0) the same scrub, but bold/italic/strike/inline code and
 *                            bullets are KEPT as CommonMark for spectrum-ts markdown(), which the
 *                            iMessage provider renders as styled text. Headers become bold lines,
 *                            tables flatten, code fences drop their fences.
 *   machineryIn(text)    → (1.1.0) every span of code or machinery in a text meant for the principal; [] for prose.
 *   plainName(id)        → (1.1.0) a system identifier said as words, for senders with no display name.
 */

const SILENT = "[SILENT]";

import { stripVoiceTags } from "./VoiceTags";

/** A line is the silence token when, stripped of markdown emphasis and trailing punctuation, it is [SILENT] in any case —
 *  or starts with it ("[SILENT] — nothing to report"). The exact-line check once let dressed-up tokens through. */
function isSilentLine(line: string): boolean {
  const l = line.trim().replace(/^[*_`\s]+|[*_`\s.!]+$/g, "");
  return /^\[silent\]$/i.test(l) || /^\[silent\]\s*[—–:-]/i.test(l);
}
export function isSilent(result: string): boolean {
  const t = result.trim();
  if (t === "") return true;
  return t.split("\n").some(isSilentLine);
}

/** True when the result carried prose AND a [SILENT] line — the drift worth logging. */
export function isSilentWithProse(result: string): boolean {
  const t = result.trim();
  return t !== "" && t !== SILENT && isSilent(t);
}

export function formatForText(result: string): string {
  let s = result.replace(/\r\n/g, "\n");
  // Terminal-format bytes that must never reach a phone.
  s = s.replace(/^[═]{3,}.*$/gm, "");
  s = s.replace(/^🗣️\s*\w+:\s*(.*)$/gm, (_m, said: string) => stripVoiceTags(said)); // voice tags are performed, never texted
  s = s.replace(/^[🤖👾🧠⚙️]\s*[A-Z]{2,}\s*$/gmu, "");
  s = s.replace(/^(🔧 CHANGE|✅ VERIFY|❓ OPEN|⚙️ SYSTEM|🧠 MEMORY|🩺 MEMORY HEALTH|✍️ WRITING-AUDIT|🧭 ALGO-NUDGE|⏫ VERSION-DRIFT):.*$/gm, "");
  s = s.split("\n").filter((l) => !isSilentLine(l)).join("\n");
  // Markdown → plain.
  s = s.replace(/^```[^\n]*\n([\s\S]*?)\n```\s*$/gm, "$1");
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  s = s.replace(/__([^_\n]+)__/g, "$1");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, "$1$2");
  s = s.replace(/`([^`\n]+)`/g, "$1");
  s = s.replace(/^[ \t]*(?:-{3,}|\*{3,})[ \t]*$\n?/gm, "");
  s = s.replace(/^[ \t]*[-*][ \t]+/gm, "• ");
  s = s.replace(/^[ \t]*>[ \t]?/gm, "");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)");
  // Tables: drop separator rows, turn pipes into " · ".
  s = s.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$\n?/gm, "");
  s = s.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_m, row: string) => row.split("|").map((c) => c.trim()).filter(Boolean).join(" · "));
  // Whitespace.
  s = s.split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

/** Shared scrub: terminal-format bytes, hook lines, [SILENT] lines — never reach a phone in either mode. */
function scrubTerminalBytes(result: string): string {
  let s = result.replace(/\r\n/g, "\n");
  s = s.replace(/^[═]{3,}.*$/gm, "");
  s = s.replace(/^🗣️\s*\w+:\s*(.*)$/gm, (_m, said: string) => stripVoiceTags(said)); // voice tags are performed, never texted
  s = s.replace(/^[🤖👾🧠⚙️]\s*[A-Z]{2,}\s*$/gmu, "");
  s = s.replace(/^(🔧 CHANGE|✅ VERIFY|❓ OPEN|⚙️ SYSTEM|🧠 MEMORY|🩺 MEMORY HEALTH|✍️ WRITING-AUDIT|🧭 ALGO-NUDGE|⏫ VERSION-DRIFT):.*$/gm, "");
  return s.split("\n").filter((l) => !isSilentLine(l)).join("\n");
}

/** Markdown kept where iMessage can render it (bold, italic, strike, inline code, bullets); everything else flattened. */
export function formatForRichText(result: string): string {
  let s = scrubTerminalBytes(result);
  s = s.replace(/^```[^\n]*\n([\s\S]*?)\n```\s*$/gm, "$1");
  s = s.replace(/^#{1,6}\s+(.+)$/gm, (_m, h: string) => `**${h.replace(/\*\*/g, "").trim()}**`);
  s = s.replace(/^[ \t]*(?:-{3,}|\*{3,})[ \t]*$\n?/gm, "");
  s = s.replace(/^[ \t]*[-*][ \t]+/gm, "• ");
  s = s.replace(/^[ \t]*>[ \t]?/gm, "");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)");
  s = s.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$\n?/gm, "");
  s = s.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_m, row: string) => row.split("|").map((c) => c.trim()).filter(Boolean).join(" · "));
  s = s.split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

// ── The card (1.4.0, 2026-10-03, Relay ISA F13) ──────────────────────────────
// Every text sent to the principal is formatted and carries emojis (2026-10-03).
// Every text that reaches their phone is a short designed card: a lead emoji, a bold title, short lines, the
// link alone on its last line. textCard() is the one renderer; send.ts adds a lead emoji to anything that arrives
// without one and logs the miss. Title and body are caller text and are escaped so a * or _ cannot restyle the card.

/** Default icons for text cards. */
export const CARD_EMOJI = {
  critical: "🚨", fire: "🔥", mail: "📬", money: "💸", calendar: "📅", security: "🛡️", scheduler: "⏰", recovered: "✅", news: "📰", workflow: "⚙️",
  down: "🔴", switch: "🔁", weather: "🌺", judge: "🧪", sale: "🎉", default: "💬",
} as const;
export type CardKind = keyof typeof CARD_EMOJI;
export const DEFAULT_CARD_EMOJI: string = CARD_EMOJI.default;

/** The emoji a text from each origin gets when it arrives without one. Unlisted origins get the default. */
export const ORIGIN_EMOJI: Readonly<Record<string, string>> = {
  vigil: CARD_EMOJI.fire, workflows: CARD_EMOJI.workflow, requested: CARD_EMOJI.default, cloudpager: CARD_EMOJI.down,
  "scheduler-watch": CARD_EMOJI.scheduler, calibrate: CARD_EMOJI.judge, heartbeat: CARD_EMOJI.calendar, "artist-scan": CARD_EMOJI.news,
  "mail-monitor": CARD_EMOJI.mail, "invoice-watch": CARD_EMOJI.money, "morning-brief": CARD_EMOJI.calendar, "lifelog-capture": CARD_EMOJI.calendar,
};
export function originEmoji(origin: string): string { return Object.hasOwn(ORIGIN_EMOJI, origin) ? ORIGIN_EMOJI[origin]! : DEFAULT_CARD_EMOJI; }

const EMOJI_UNIT = String.raw`\p{Extended_Pictographic}️?(?:‍\p{Extended_Pictographic}️?)*`;
const LEAD_EMOJI_RE = new RegExp(`^(?:${EMOJI_UNIT})`, "u");
const CARD_HEAD_RE = new RegExp(String.raw`^(?:${EMOJI_UNIT}) \*\*(?:[^*\n\\]|\\.)+\*\*(?:\n|$)`, "u");
/** The emoji a text opens with, or null. */
export function leadEmoji(text: string): string | null { return text.match(LEAD_EMOJI_RE)?.[0] ?? null; }
/** True when the text opens on a card head: an emoji, then the title in bold, alone on its line. */
export function isCard(text: string): boolean { return CARD_HEAD_RE.test(text); }

const URL_SPAN = /https?:\/\/\S+|www\.\S+/gi;
const MD_META = /[\\*_`\[\]~]/g;
const escapeSegment = (t: string): string => t.replace(MD_META, (m) => "\\" + m);
/** Caller text made literal under markdown: * _ ` [ ] ~ and backslash get a backslash, a leading # > - + is escaped, and a URL is left untouched so it stays clickable. */
export function escapeMd(text: string): string {
  let out = "", last = 0;
  for (const m of text.matchAll(URL_SPAN)) { out += escapeSegment(text.slice(last, m.index)) + m[0]; last = m.index! + m[0].length; }
  out += escapeSegment(text.slice(last));
  return out.split("\n").map((l) => l.replace(/^(\s*)([#>+-])(?=\s|#|$)/, (_m, sp: string, c: string) => `${sp}\\${c}`)).join("\n");
}
/** A card's text as plain words: bold markers and escapes removed. What the interruption ledger records. */
export function stripMarkup(text: string): string { return text.replace(/\*\*/g, "").replace(/\\([\\*_`\[\]~#>+-])/g, (_m, c: string) => c); }

/**
 * A meeting-prep brief opens `Prep: <title> at <HH:mm>` in plain words, because Vigil's Route classifies it by that prefix before it is sent.
 * The sender turns that one line into the card head (`📅 **Prep: …**`) and leaves the rest as written. Null when the text is not a prep brief.
 */
export function prepCard(text: string): string | null {
  const m = text.match(/^Prep: ([^\n]+)((?:\n[\s\S]*)?)$/);
  return m ? `${CARD_EMOJI.calendar} **${escapeMd(`Prep: ${m[1]!.trim()}`)}**${m[2]}` : null;
}

export type CardInput = {
  kind: CardKind;
  title: string;
  /** One line per entry, or a string split on newlines. */
  body?: string | string[];
  /** A trailing line kept above the link, such as the 👍/👎 answer line. */
  footer?: string;
  /** The link, alone on the last line as `🔗 <url>`, byte-identical. */
  url?: string | null;
  /** Longest card in characters. Default 400. */
  cap?: number;
};
const oneLineText = (s: string): string => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const cut = (s: string, n: number): string => { const cs = [...s]; return cs.length <= n ? s : cs.slice(0, Math.max(0, n - 1)).join("").trimEnd() + "…"; };

/**
 * `<emoji> **<title>**`, the body one short line each, an optional footer, then `🔗 <url>`, within `cap`. A card over its cap drops
 * whole body lines from the end, then shortens the last remaining line with …, then the title; the link is never touched.
 */
export function textCard(i: CardInput): string {
  const cap = i.cap ?? 400, emoji = CARD_EMOJI[i.kind];
  const footer = i.footer ? escapeMd(oneLineText(i.footer)) : null, link = i.url ? `🔗 ${i.url}` : null;
  let title = oneLineText(i.title) || "Update";
  let body = (Array.isArray(i.body) ? i.body : (i.body ?? "").split("\n")).map(oneLineText).filter(Boolean);
  const render = (t: string, b: string[]): string => [`${emoji} **${escapeMd(t)}**`, ...b.map(escapeMd), footer, link].filter((l): l is string => l !== null).join("\n");
  const fits = (t: string, b: string[]): boolean => render(t, b).length <= cap;
  while (body.length > 1 && !fits(title, body)) body = body.slice(0, -1);
  if (!fits(title, body) && body.length === 1) {
    let n = [...body[0]!].length;
    while (n > 1 && !fits(title, [cut(body[0]!, n)])) n--;
    body = fits(title, [cut(body[0]!, n)]) ? [cut(body[0]!, n)] : [];
  }
  if (!fits(title, body)) { let n = [...title].length; while (n > 1 && !fits(cut(title, n), body)) n--; title = cut(title, n); }
  return render(title, body);
}

// ── Delivery verdict ────────────────────────────────────────────────────────
// A routine tick can return status prose without a delivery token.
// A routine tick that took no action has nothing to say, whatever it wrote.
// Two deterministic teeth, applied before any text leaves for a phone:
//   1. status prose — a result matching the no-action vocabulary is silent;
//   2. the cap — a text message over maxChars is not a text message; it is
//      held in the job ledger instead of delivered.
export const DEFAULT_TEXT_CAP = 600;

/** Routine-tick vocabulary. Any hit means the run is reporting on itself, not delivering. */
export const STATUS_PROSE_RE: RegExp = new RegExp([
  String.raw`\bno (?:new |explicit )?(?:calendar[- ])?commitments?\b`,
  String.raw`\bnothing (?:else )?(?:needs|requires) your attention\b`,
  String.raw`\bnothing (?:actionable|to report|new|calendar-worthy)\b`,
  String.raw`\bno action (?:was )?(?:taken|needed|required)\b`,
  String.raw`\bstate file (?:is |was )?(?:verified|updated|saved)\b`,
  String.raw`\bqueued (?:in state )?for (?:a )?(?:clean |automatic )?(?:first-command )?retry\b`,
  String.raw`\bthis (?:cycle|tick)\b`,
  String.raw`\broutine (?:no-op )?check\b`,
  String.raw`\bstill (?:unavailable|shows no account)\b`,
].join("|"), "i");

export type DeliveryVerdict =
  | { deliver: true; text: string }
  | { deliver: false; reason: "silent" | "status-prose" | "over-cap"; text: string };

/** Decide whether a job result may be texted, and what text. */
export function deliveryVerdict(result: string, maxChars: number = DEFAULT_TEXT_CAP): DeliveryVerdict {
  if (isSilent(result)) return { deliver: false, reason: "silent", text: "" };
  // 1.4.0: the delivered text is the rich form (bold and bullets kept) and the cap measures it, markup included.
  const text = formatForRichText(result);
  if (STATUS_PROSE_RE.test(text)) return { deliver: false, reason: "status-prose", text };
  if (text.length > maxChars) return { deliver: false, reason: "over-cap", text };
  return { deliver: true, text };
}

// ── Machinery ───────────────────────────────────────────────────────────────
// Relay texts use readable status messages. send.ts checks outbound texts with machineryIn, and the bridge checks replies with it. It is pure
// (no IO, no clock) and linear in the text, so a caller can run it on every outbound message.

/** Words that join English compounds ("step-by-step", "end-to-end"); a lowercase hyphenated token with none of them reads as an identifier. */
const JOINERS: ReadonlySet<string> = new Set(["a", "an", "the", "of", "to", "by", "in", "on", "and", "or", "for", "at", "as", "with", "from", "up", "down", "out", "off", "over", "per", "vs", "de", "la", "le", "en", "et"]);
/** Commands that are never prose, whatever follows them. */
const ALWAYS_COMMANDS: ReadonlySet<string> = new Set(["bun", "bunx", "npm", "npx", "pnpm", "yarn", "deno", "node", "python", "python3", "pip", "pip3", "sudo", "launchctl", "wrangler", "kubectl", "systemctl", "brew", "curl", "wget", "rg", "jq", "chmod", "chown", "rsync", "scp", "ssh"]);
/** Commands that are also English words: code only when a code-shaped argument follows. */
const SOMETIMES_COMMANDS: ReadonlySet<string> = new Set(["git", "gh", "cf", "cd", "ls", "cat", "grep", "tail", "head", "sed", "awk", "bash", "zsh", "sh", "docker", "make", "open", "kill"]);
const GIT_VERBS = /^(?:push|pull|commit|status|diff|log|checkout|stash|reset|add|clone|fetch|rebase|merge|show|rev-parse|branch|restore|revert|tag|cherry-pick|worktree|blame)$/;
const GH_VERBS = /^(?:issue|pr|repo|api|run|workflow|auth|release|gist|secret|search)$/;
const BUN_VERBS = /^(?:run|test|x|install|add|build|-e|create|link)$/;
const FILE_EXT = "ts|tsx|mts|cts|js|mjs|cjs|jsx|json|jsonl|ya?ml|toml|md|mdx|sh|zsh|bash|py|rb|go|rs|swift|plist|env|lock|log|txt|csv|tsv|sql|db|sqlite|html?|css|diff|patch|ini|conf|cfg|xml|jpe?g|png|gif|webp|heic|mp4|mov|wav|mp3|m4a|pdf|zip|tgz|tar|gz|wasm|bin|sock|pid|tmp";
/** A token shaped like an argument to a command: a flag, a path, a file, a variable or a redirect. */
const CODE_ARG = new RegExp("^(?:-{1,2}[\\w-]|[~./$]|\\S*\\/|\\S+\\.(?:" + FILE_EXT + ")\\b|\\S*=|[<>|&])", "i");

type MachineryRule = { re: RegExp; keep?: (m: RegExpExecArray) => boolean };
const MACHINERY_RULES: readonly MachineryRule[] = [
  { re: /\x60{3}[\s\S]*?\x60{3}/g },                                                            // fenced code
  { re: /\x60[^\x60\n]+\x60/g },                                                                 // inline code
  { re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi },                // uuid
  { re: /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi },                              // hex hash or commit id
  { re: /\b(?:sha(?:1|224|256|384|512)|md5|base64)\b/gi },                                       // hash names
  { re: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g },        // ISO timestamp
  { re: /(?<![\w:])T?\d{2}:\d{2}:\d{2}\.\d{1,6}Z?\b/g },                                         // log clock with fractions
  { re: /\b[A-Z]{2,6}-\d{3,}(?:-[\w-]+)?\b/g, keep: (m) => !/^(?:CVE|CWE|RFC|ISO|PEP|EIP|BIP|GPT|RTX|GTX|KB|AB|SB|HR|NCT)-/.test(m[0]) }, // internal ids: ABC-1234; public id families (a CVE in security news) stay
  { re: /\bISC-\d+(?:\.\d+)?\b/g },                                                              // ISA criteria
  { re: /\b[A-Z]-0\d{2,}\b/g },                                                                   // zero-padded ids: R-017
  { re: /\bexit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[=:]?\s*-?\d+\b|\bexit(?:ed)?\s*[=:]\s*-?\d+\b|\bexit(?:ed|s)\s+(?:with\s+)?-?\d+\b/gi }, // exit codes ("Take exit 12" is a road)
  { re: /\b[1-5]xx\b/gi },                                                                         // status classes
  { re: /\b(?:HTTP|status|errno|error code)\s*[:=]?\s*[1-5]\d\d\b/gi },                           // HTTP status
  { re: /\b[A-Z][A-Za-z]*(?:Error|Exception)\b/g },                                              // TypeError
  { re: /\bE(?:NOENT|ACCES|PERM|CONNREFUSED|CONNRESET|TIMEDOUT|ADDRINUSE|EXIST|NOTDIR|ISDIR|PIPE|AGAIN|NOTFOUND|NOTEMPTY|MFILE)\b/g },
  { re: /\[[a-z][a-z0-9_-]*\]/g },                                                                // log tags: [security]
  { re: /<[a-z][\w-]*>/g },                                                                       // placeholders: <id>
  { re: /(?:^|[\s("'])((?:~|\.{1,2})?\/(?:[\w.@-]+\/)*[\w.@-]+\/?)/gm, keep: (m) => !/^\/\d+$/.test(m[1]!) }, // absolute and home paths
  { re: /(?:^|[\s("'])(~\/?)(?=[\s)"',;]|$)/gm },                                                 // a bare home path
  { re: /\b[A-Za-z_][\w.@-]*\/[\w.@-]+\/[\w.@\/-]*/g, keep: (m) => /[._]/.test(m[0]) || /(?:^|\/)[A-Z_]{3,}(?:\/|$)/.test(m[0]) }, // relative paths with two or more slashes
  { re: new RegExp("\\b[\\w.@-]+\\/[\\w.@\\/-]*\\.(?:" + FILE_EXT + ")\\b", "gi") },                   // relative file paths: scripts/ship.sh
  { re: /\b[A-Z][A-Z_]{2,}\/[A-Za-z_][\w.-]*/g },                                                 // config-root folders: LIFEOS/TOOLS
  { re: new RegExp("(?<![\\w/.-])[\\w@-]+(?:\\.[\\w-]+)*\\.(?:" + FILE_EXT + ")\\b", "gi"), keep: (m) => !/^[A-Z][a-z]+\.js$/.test(m[0]) }, // file names; Next.js stays a product
  { re: /(?:^|\s)(\.(?:env|git|claude|config|ssh)\w*)\b/gm },                                     // dot folders and files
  { re: /(?:^|\s)(--[a-z][\w-]*)/gm },                                                             // long flags
  { re: /(?:^|\s)(-[a-zA-Z]{1,2})(?=\s|$)/gm },                                                    // short flags
  { re: /\s(?:2>&1|&&|\|\||\|\s*(?:tail|head|grep|rg|jq|sort|wc|xargs|tee|less|sed|awk)\b)/g },   // pipes and redirects
  { re: /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g },                                                       // env names: NODE_ENV
  { re: /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/g },                                                       // snake_case
  { re: /\b[a-z]{2,}[a-z0-9]*[A-Z][a-z0-9]+[A-Za-z0-9]*\b/g },                                   // camelCase (iPhone and macOS stay)
  { re: /\b[A-Za-z_][\w.]*\((?:\)|[^()\n]*[:*\/=,."'$][^()\n]*\))/g },                           // call syntax: Bash(x:*), foo()
  { re: /\b(?:com|org|net|io|dev|app)\.[a-z0-9-]+\.(?:[a-z0-9.-]*[a-z0-9]\b|\*)/g },             // reverse-DNS labels, wildcards too
  { re: /\b[a-z][\w-]*:[a-z][\w.-]*[a-z0-9]\b/g },                                                 // prefixed ids: heartbeat:x, workflow:y
  { re: /\bv\d+(?:\.\d+)+\b/g },                                                                   // v0.0.18.4
  { re: /(?<![\d.])\d+\.\d+\.\d+(?:\.\d+)*(?![\d.]*\d)/g },                                        // 0.0.7.2, 10.0.0.1
  { re: /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g, keep: (m) => {                                      // kebab identifiers
    const parts = m[0].split("-");
    if (parts.some((p) => /[a-z]/.test(p) && /\d/.test(p))) return true;
    return parts.length >= 3 && !parts.some((p) => JOINERS.has(p));
  } },
];

/** Prose with markdown escapes and bold markers removed and every web link blanked: a link is never machinery. */
function machineryProse(text: string): string {
  return text.replace(/\\([\\\x60*_{}\[\]()#+\-.!~>|<])/g, "$1").replace(/\*\*/g, "").replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/gi, "$1").replace(/\bhttps?:\/\/[^\s)>\]]+/gi, " ");
}

/** English compounds that can open a clause in lowercase ("re-running", "follow-up"): a prefix or a particle half. */
const PREFIXES: ReadonlySet<string> = new Set(["re", "co", "pre", "non", "self", "ex", "anti", "multi", "sub", "post", "semi", "mid", "well", "half", "all", "one", "two", "low", "high", "full", "part", "long", "short", "over", "under", "cross", "double", "single"]);
const PARTICLES: ReadonlySet<string> = new Set(["up", "in", "out", "on", "off", "down", "over", "back", "by", "only", "based", "like", "free", "wide", "time", "day", "ish"]);
// The sentence-head check uses the same JOINERS rule as the mid-sentence one: an English compound of three or more
// parts joins its words with one (back-to-back, state-of-the-art); job ids never do.
const identifierHead = (word: string): boolean => {
  if (/[_.\d]/.test(word)) return true;
  const parts = word.split("-");
  if (parts.length > 2 && parts.slice(1, -1).some((p) => JOINERS.has(p))) return false;
  return parts.length > 1 && !(parts.length === 2 && (PREFIXES.has(parts[0]!) || PARTICLES.has(parts[1]!)));
};

/** The first word of a sentence, and the word after a "Label: " lead-in, is never a lowercase identifier in English. */
function sentenceHeads(prose: string): string[] {
  const out: string[] = [];
  for (const line of prose.split("\n")) {
    for (const sentence of line.split(/(?<=[.!?])\s+(?=\S)/)) {
      const s = sentence.replace(/^[\s\p{Extended_Pictographic}\u{FE0F}\u{200D}•·*>#+\-–—\d.)(]*/u, "");
      const lead = s.match(/^([a-z][\w.-]*[a-z0-9])(?=[\s,:;)]|$)/);
      if (lead && identifierHead(lead[1]!)) out.push(lead[1]!);
      const label = s.match(/^[A-Z][^:\n]{0,40}:\s+([a-z][\w.-]*[a-z0-9])(?=[\s,:;)]|$)/);
      if (label && identifierHead(label[1]!)) out.push(label[1]!);
    }
  }
  return out;
}

/** A command word followed by what makes it a command line; the span runs to the end of the clause. */
function commandSpans(prose: string): string[] {
  const out: string[] = [];
  for (const m of prose.matchAll(/(?<![\w./-])([a-z][a-z0-9]*)(?=[ \t]+(\S+))/g)) {
    const cmd = m[1]!, arg = m[2]!;
    const code = ALWAYS_COMMANDS.has(cmd)
      ? CODE_ARG.test(arg) || (/^[a-z][\w-]*$/.test(arg) && (cmd !== "bun" || BUN_VERBS.test(arg)))
      : SOMETIMES_COMMANDS.has(cmd) && (CODE_ARG.test(arg) || (cmd === "git" && GIT_VERBS.test(arg)) || (cmd === "gh" && GH_VERBS.test(arg)));
    if (code) out.push(prose.slice(m.index).match(/^[^\n;)\]]*?(?=\.(?:\s|$)|[\n;)\]]|$)/)![0].trim());
  }
  return out;
}

/**
 * Every span of code or machinery in a text meant for the principal: inline code, commands, file paths and names,
 * flags, hashes and uuids, exit codes, error strings, internal ids (ISC-12, ABC-1234), job and service
 * identifiers (heartbeat:com.lifeos.socrates, workflows-baseline-snapshot) and version ids. Ordinary prose, names,
 * links, clock times, money, dates and product names give []. Spans come back in rule order, each once.
 */
export function machineryIn(text: string): string[] {
  if (!text) return [];
  const prose = machineryProse(text);
  const found: string[] = [];
  for (const rule of MACHINERY_RULES) {
    for (const m of prose.matchAll(rule.re)) {
      if (rule.keep && !rule.keep(m)) continue;
      const span = (m[1] ?? m[0]).trim();
      if (span) found.push(span);
    }
  }
  found.push(...commandSpans(prose), ...sentenceHeads(prose));
  return [...new Set(found)];
}

/**
 * A system identifier said as words, for a sender that has no display name for it: a scheme prefix and a reverse-DNS
 * label are dropped, hyphens and underscores become spaces, hash-like parts go, and the first word is capitalised
 * (heartbeat:com.lifeos.socrates → Socrates, preview-abc123-stage → Preview stage). An id with no word left reads
 * "A background job".
 */
export function plainName(id: string): string {
  let s = id.trim().replace(/^[a-z][\w-]*:(?=\S)/i, "");
  if (/^(?:com|org|net|io|dev|app)\.[\w-]+\./i.test(s)) s = s.split(".").at(-1)!;
  // A hash-like part (hex with digits, or digits between letters) goes; a name with a trailing number (shop2) stays.
  const hashy = (w: string): boolean => /\d/.test(w) && /[a-z]/i.test(w) && (/^[0-9a-f]+$/i.test(w) || /[a-z]\d+[a-z]/i.test(w) || /^\d/.test(w));
  const words = s.split(/[-_.\s/]+|(?<=[a-z])(?=[A-Z][a-z])/).filter((w) => w && !hashy(w));
  if (!words.length) return "A background job";
  const joined = words.map((w) => (/[A-Z]/.test(w.slice(1)) ? w : w.toLowerCase())).join(" ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

/** Words a lowercase clause can open on and still have its subject: articles, determiners and pronouns. */
const SUBJECT_STARTS: ReadonlySet<string> = new Set(["a", "an", "the", "this", "that", "these", "those", "some", "any", "every", "each", "no", "one", "your", "my", "our", "his", "her", "their", "its", "it", "you", "we", "they", "someone", "anyone", "something", "anything"]);
/** Words a clause never ends on once it is cut short. */
const DANGLING: ReadonlySet<string> = new Set(["a", "an", "the", "of", "to", "by", "in", "on", "and", "or", "for", "at", "as", "with", "from", "through", "via", "into", "onto", "that", "which", "is", "are", "was", "its", "their", "my", "your", "can", "could", "may", "be"]);

/**
 * A sender's own wording made plain for the phone, or null when too little is left: every machinery span is cut, a lead-in
 * that was only machinery ("ABC-1234 — ", "job-name: ") goes, the clause stops before the first span left inside it, a
 * dangling joiner is dropped and the cut is marked with …, and the result is held to max characters on a word boundary.
 * Null when fewer than minWords words survive. Never returns text machineryIn flags.
 */
export function plainClause(text: string, max = 120, minWords = 4): string | null {
  let s = machineryProse(text).replace(/\s+/g, " ").trim();
  let cut = false;
  let subjectCut = false;
  for (let guard = 0; guard < 8; guard++) {
    const spans = machineryIn(s);
    if (!spans.length) break;
    const at = Math.min(...spans.map((span) => { const i = s.indexOf(span); return i < 0 ? Infinity : i; }));
    if (!Number.isFinite(at)) { s = ""; break; }
    const span = spans.find((x) => s.indexOf(x) === at)!;
    const head = s.slice(0, at).replace(/[\s:—–\-(,;/]+$/, "");
    if (head.trim().split(/\s+/).filter(Boolean).length < minWords) {
      // A lead-in: drop the span and its separators, keep the words around it.
      const rest = s.slice(at + span.length).replace(/^[\s:—–\-),;.\x60]+/, "");
      if (!head.trim()) subjectCut = true;
      s = head.trim() ? head + " " + rest : rest;
    } else { s = head; cut = true; }
  }
  s = s.replace(/\(\s*\)|\x60+/g, "").replace(/\s+([,.;:!?])/g, "$1").replace(/\s+/g, " ").trim().replace(/…$/, "");
  if (s.length > max) { s = s.slice(0, max).replace(/\s+\S*$/, ""); cut = true; }
  if (cut) { const w = s.split(" "); while (w.length > 1 && DANGLING.has(w[w.length - 1]!.toLowerCase().replace(/[^\w']/g, ""))) w.pop(); s = w.join(" ").replace(/[\s,;:—–/-]+$/, "") + "…"; }
  if (s.split(/\s+/).filter((w) => /\w/.test(w)).length < minWords || machineryIn(s).length) return null;
  // A clause whose subject was the machinery ("Bash(x:*) allows …") has none left: a lowercase verb is not a sentence.
  if (subjectCut && /^[a-z]/.test(s) && !SUBJECT_STARTS.has(s.split(/\s+/)[0]!.replace(/[^\w']/g, ""))) return null;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * The assistant speaks in the first person in its texts.
 * Rewrites phrases such as "wrote to the assistant" and "the assistant's inbox" to "wrote to me" and "my inbox".
 * Leave subjects alone because changing them to "I" can also require changing the verb.
 */
export function firstPerson(text: string, name: string): string {
  if (!name.trim()) return text;
  const n = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .replace(new RegExp(`\\b${n}(?:'|’)s\\b`, "g"), "my")
    .replace(new RegExp(`\\b(to|for|asked|emailed|texted|messaged|told|cc'd|copied|from|with|by) ${n}\\b`, "gi"), (_m, w: string) => `${w} me`);
}

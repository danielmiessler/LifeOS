/**
 * @version 1.0.2.4
 * label-redact.ts — the one label-aware secret redactor for captured and judged text.
 *
 * `redactSecretValues` (egress-shapes.ts) is shape-based: it replaces values that LOOK
 * like credentials, and its assignment rule needs 12+ characters. A short value under a
 * credential label (`password: hunter2`, `"token":"abc"`, `--password hunter2`) has no
 * shape, so it survived into the judge engine and the event logs
 * (EventLogger, via event-capture). This module adds a label pass that redacts the value
 * after any credential label regardless of its length, then runs the shape pass.
 *
 * 1.1.0 (ISA 20261015-boundary-primitives, C3/C6/C9): passphrases are redacted to the end of
 * their line (a passphrase has spaces), PIN and passcode labels are judged by their words so
 * `spin`, `hairpin` and `pinned` stay readable, verification codes next to a verification
 * phrase are redacted whether numeric or alphanumeric (`A7K2Q9`, `G-482913`, `7KQ2-M9XZ`),
 * `isVerificationCode` is the shared detector the message filter uses, and `redactStructured`
 * cuts cycles instead of overflowing the stack. `LIFEOS/TOOLS/lib/Boundary.ts` is the single
 * entry tools import; this file stays the implementation because hooks load it directly.
 *
 * Kept out of egress-shapes.ts on purpose: that file is byte-mirrored into the LifeOSHooks
 * plugin, and the egress gate refuses on its shapes; a label rule here only scrubs.
 *
 * Callers redact the WHOLE string first and cut afterwards (`redactThenCut`), so a cut
 * can never split a token or separate a label from its value.
 * Audit: hooks shard ac items 2-4 (2026-10-13).
 */

import { redactSecretValues } from './egress-shapes';
import {
  DECOR_AFTER_SRC, DECOR_BEFORE_SRC, LOOSE_NAME_SRC, LOOSE_SEP_SRC,
  NOT_DECOR_VALUE_SRC, SCHEME_SRC, SHORT_PW_NAME_SRC, SPACED_NAME_SRC,
} from '../../LIFEOS/REPLAY/core/lib/label-syntax';

const MARK = '[REDACTED]';

/** Between a credential label and its value: a closing quote, markdown decoration on either side of a ":" and an auth
 * scheme word, all syntax kept in clear (`**Password:** x`, `` `token`: x ``, `token: Bearer x`), so the value after them
 * is what gets replaced, never the decoration or the scheme word (public issues #2434 and #2435). The decoration and
 * scheme sources are Replay mask's own (label-syntax.ts), so the two detectors read a label the same way. */
const LABEL_SEP = String.raw`(?:\\?["'])?${DECOR_BEFORE_SRC}\s*(?:=|:${DECOR_AFTER_SRC})\s*${SCHEME_SRC}`;

/** Words that make a key or label a credential label. Matched as the LAST word of the label
 * (camelCase, snake_case and kebab-case split), so `apiKeyHelper` and `maxTokens` stay readable. */
const LABEL_LAST_WORD = 'password|passwd|passphrase|passcode|pwd|secret|token|cookie|credentials?|authorization|apikey|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|session[_-]?key|signing[_-]?key';

/** A quoted value closes at the corresponding unescaped delimiter, across lines and at any length (review 2026-12-11):
 * a closed double-quoted value, then an unclosed one to the line end, then a closed single-quoted value with YAML's ''
 * and a backslash escape (\\' reads as escaped, which can only widen what is redacted). A YAML block scalar
 * (`password: |` or `>`) takes every indented line under it. */
const QUOTED_VALUE = String.raw`"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|[|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*(?:#[^\r\n]*)?(?:(?:\r?\n[ \t]*)*\r?\n[ \t]+[^\r\n]*)+|\\"(?:[^"\\]|\\(?!")[\s\S])*\\"|\\"(?:[^"\\\n]|\\(?!")[^\n])*(?:\\"|(?=\n)|$)|"(?:[^"\\]|\\[\s\S])*"|"(?:[^"\\\n]|\\[^\n])*(?:"|(?=\n)|$)|'(?:[^'\\]|''|\\[\s\S])*'`;
/** Pass one (review 2026-12-11, round 5): only a quoted value that CLOSES on its own line, plus a block scalar. A value
 * that opens a quote it does not close on that line is left for pass two, so a quote that closes some other string never
 * swallows the next label and leaves its value in clear. */
const LINE_QUOTED_VALUE = String.raw`[|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*(?:#[^\r\n]*)?(?:(?:\r?\n[ \t]*)*\r?\n[ \t]+[^\r\n]*)+|"""[^\n]*?"""|'''[^\n]*?'''|\\"(?:[^"\\\n]|\\(?!")[^\n])*\\"|"(?:[^"\\\n]|\\[^\n])*"|'(?:[^'\\\n]|''|\\[^\n])*'`;
const CODE_VALUE = String.raw`\x60[^\x60\n]+\x60(?=$|[\s,;&|)}\]"'.])`;
// Bare values can contain punctuation and spaces. A shell line continuation extends the value.
const BARE_VALUE = String.raw`${NOT_DECOR_VALUE_SRC}(?=\S)(?:\\\r?\n|[^\r\n])+`;
/** The opening quote of a quoted value, kept around the mark. */
const OPEN_QUOTE = /^(\\?["']|\x60(?=[^\x60\n]+\x60$))/;

/** `label = value`, `label: value`, `"label":"value"`, `label=\"value\"`, `**label:** value`. Group 1 is the
 * label and separator (LABEL_SEP), kept; the value is replaced. The label must end the key:
 * `[A-Za-z0-9_-]*` before it allows prefixes like `DB_PASSWORD`, `x-api-key`, `githubToken`. */
const LABELLED_ASSIGNMENT =
  String.raw`((?<![A-Za-z0-9_-])(?:${SPACED_NAME_SRC}|${SHORT_PW_NAME_SRC}|[A-Za-z0-9_-]*?(?:${LABEL_LAST_WORD}))${LABEL_SEP})`;

const LABELLED_PROSE = String.raw`((?<![A-Za-z0-9_-])${LOOSE_NAME_SRC}(?![A-Za-z0-9_-])(?:\\?["'])?${DECOR_BEFORE_SRC}${LOOSE_SEP_SRC}[ \t]+${SCHEME_SRC})`;

function scrubLabelledValue(match: string, label: string): string {
  const value = match.slice(label.length);
  const quote = value.match(OPEN_QUOTE)?.[1] ?? '';
  const tableEnd = !quote && label.includes('|') ? (/[ \t]+\|[ \t]*$/.exec(value)?.[0] ?? '') : '';
  return label + quote + MARK + quote + tableEnd;
}

/** A dash or copula binds even a one-character value. A bare space alone can be ordinary prose. */
function redactProse(text: string, value: string): string {
  const re = new RegExp(LABELLED_PROSE + value, 'gi');
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const [whole, label, dash, copula] = match;
    if (!dash && !copula) {
      // This apparent value may itself begin an explicit credential label.
      re.lastIndex = match.index + 1;
      continue;
    }
    out += text.slice(last, match.index) + scrubLabelledValue(whole, label!);
    last = re.lastIndex;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** CLI flags: `--password hunter2`, `--token=abc`, `-p` is too ambiguous and is left alone. A double-quoted
 * value closes only at an unescaped quote. */
const LABELLED_FLAG = String.raw`(--(?:[A-Za-z0-9]+-)*(?:${LABEL_LAST_WORD})(?:=|\s+))`;

/** PIN flags: `--pin 4821`, `--card-pin=1234`, `--pin-code 1234`. `--pinned` and `--spin` do not match. */
const PIN_FLAG = String.raw`(--(?:[A-Za-z0-9]+-)*(?:pin(?:-?(?:code|number))?)(?:=|\s+))`;

/** HTTP-style headers: `Authorization: Basic abc`, `Cookie: sid=1`. The whole rest of the line goes.
 * Remove every quote inside it, including escaped ones, because a header value can carry JSON. */
const LABELLED_HEADER = new RegExp(String.raw`((?<![A-Za-z0-9_](?<!\\[nrtfvb]))(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*)(?!\[REDACTED\][ \t]*(?:\n|$))(?![|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*(?:#[^\n]*)?\r?\n[ \t])\S[^\n]*`, 'gi');

/** An unquoted passphrase runs to the end of its line (`passphrase: correct horse battery staple`,
 * `my passphrase is …`). Quoted values are left to LABELLED_ASSIGNMENT, which closes at the quote. */
const PASSPHRASE_LINE =
  new RegExp(String.raw`(\b[A-Za-z0-9_-]*?pass[ _-]?phrase(?:\\?["'])?(?:\s*[=:]\s*|\s+(?:is|was)\s*:?\s*))(?!\[REDACTED\][ \t]*(?:\n|$))(?!\\?["'])(?![|>](?:[1-9][+-]?|[+-][1-9]?)?[ \t]*(?:#[^\n]*)?\r?\n[ \t])(?=\S)[^\n]*`, 'gi');

/** A key that ends in pin, passcode, pin code or pin number (`pin`, `PIN`, `user_pin`, `pinCode`,
 * `card_pin_number`), followed by an assignment. The key is confirmed by `isPinLabel` in the replacer,
 * so a lexical match on `hairpin` or `spin` is rejected. Group 1: label and separator. Group 2: the key. */
const PIN_KEYED = String.raw`(\b([A-Za-z0-9_-]*?(?:pin|passcode)(?:[_-]?(?:code|number))?)${LABEL_SEP})`;

/** `curl -u user:pass` and `--user user:pass` (GHSA-jh3h-j8vm-cwx4 fix 4, @Raazgar): the value after the flag is a
 * credential when it holds a colon, so `git push -u origin` and `sort -u` stay. The user name goes with the password.
 * Group 2 is the whole shell word, quoted and bare runs together (`alice:'two words'`, `"alice":pw`); the replacer
 * checks it for the colon, so a quoted password after a bare user name is one credential (review 2026-12-12). The
 * word follows the shell: a backslash keeps the next character (`two\ words`), a quote may span a line (bounded), and
 * the short flag may be attached (`-ualice:pw`) or grouped after other short options (`-sualice:pw`). A quoted run
 * has no length bound: a stray quote can only widen what is masked, never leave a credential in clear. */
const USER_PASS_FLAG = /((?:^|[\s'"`=(])(?:--user(?:=|\s+)|-[A-Za-z0-9]*u(?:=|\s+|(?=[^\s=-]))))((?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^\s'"\\])+)/g;

/** PIN in prose: `PIN is 4821`, `my pin 4821`, `pin code: 4821`, `passcode is 1234567`. The value must be
 * a 4-16 character token holding a digit, so `the pin is broken` and `pin 3 of the header` stay. */
const PIN_PROSE =
  /(?<![A-Za-z0-9_](?<!\\[nrtfvb]))((?:pin|passcode)(?:[\s_-]?(?:code|number))?(?:\s*#)?(?:\s*[:=]\s*|\s+(?:is|was)\s*[:=]?\s*|\s+))((?=[A-Za-z0-9-]*\d)[A-Za-z0-9][A-Za-z0-9-]{3,15})(?![A-Za-z0-9])/gi;

/** A phrase that announces a one-time code. Narrow on purpose: `exit code` and `source code` are not it. */
const VERIFY_PHRASE =
  /(?<![A-Za-z0-9_](?<!\\[nrtfvb]))(?:(?:verification|verify|security|confirmation|login|log-in|sign[- ]in|one[- ]time|access|auth|authentication|2fa|mfa|otp)\s+(?:code|passcode|pin)|passcode|otp)\b/gi;

/** A candidate code: alphanumerics with at most one hyphen group (`A7K2Q9`, `G-482913`, `7KQ2-M9XZ`).
 * A match counts only when it holds a digit and has 4-16 alphanumerics (`isCodeToken`). */
const CODE_TOKEN = /(?<![A-Za-z0-9_-])[A-Za-z0-9]{1,12}(?:-[A-Za-z0-9]{2,12})?(?![A-Za-z0-9_-])/g;
/** Characters on either side of a verification phrase within which a code token is redacted. */
const CODE_WINDOW = 60;

function isCodeToken(token: string, upperOnly: boolean): boolean {
  const alnum = token.replace(/-/g, '');
  if (alnum.length < 4 || alnum.length > 16 || !/\d/.test(alnum)) return false;
  return !upperOnly || /^[A-Z0-9]+$/.test(alnum);
}

/** Redact every code token within CODE_WINDOW characters, on the same line, of a verification phrase. */
function redactVerificationCodes(text: string): string {
  if (!/\d/.test(text)) return text;
  return text.split('\n').map((line) => {
    const windows: Array<[number, number]> = [];
    for (const m of line.matchAll(VERIFY_PHRASE)) {
      const at = m.index ?? 0;
      windows.push([at - CODE_WINDOW, at + m[0].length + CODE_WINDOW]);
    }
    if (windows.length === 0) return line;
    return line.replace(CODE_TOKEN, (token: string, at: number) => {
      const end = at + token.length;
      const near = windows.some(([s, e]) => end > s && at < e);
      return near && isCodeToken(token, false) ? MARK : token;
    });
  }).join('\n');
}

/** Replace each PIN-keyed assignment whose key `isPinLabel` confirms. A rejected lexical match
 * (`hairpin=…`) advances one character, so a real PIN key inside its value is still found. */
function redactPinKeyed(text: string, value: string): string {
  const re = new RegExp(PIN_KEYED + value, 'gi');
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const label = m[1];
    if (!isPinLabel(m[2])) {
      re.lastIndex = m.index + 1;
      continue;
    }
    out += text.slice(last, m.index) + scrubLabelledValue(m[0], label);
    last = m.index + m[0].length;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** `text` with every credential-labelled value, every PIN and passphrase, every verification code
 * next to a verification phrase, and every secret-shaped value replaced by [REDACTED].
 * Pure and idempotent. Run it on the whole string, before any cut. */
export function redactLabelled(text: string): string {
  if (!text) return text;
  let out = redactSecretValues(text);
  // A mark introduced by the shape pass can precede more of the same secret.
  const mark = out === text ? String.raw`(?!\[REDACTED\](?=\s|$))` : String.raw`(?!\[REDACTED\](?=\r?\n|$))`;
  out = out.replace(LABELLED_HEADER, (_m, label: string) => label + MARK);
  out = out.replace(PASSPHRASE_LINE, (_m, label: string) => label + MARK);
  out = out.replace(USER_PASS_FLAG, (m, label: string, word: string) => (word.includes(":") ? label + MARK : m));
  // Two passes (review 2026-12-11, round 5): values whose quotes close on their own line first, with no bare fallback
  // for a value that opens a quote; then the cross-line forms and the bare fallback for whatever is left.
  const quoteAhead = String.raw`(?!\\?["'])`;
  for (const [quoted, guard] of [[LINE_QUOTED_VALUE, quoteAhead], [QUOTED_VALUE, '']] as const) {
    const value = `(?:${quoted}|${CODE_VALUE}|${mark}${guard}${BARE_VALUE})`;
    const flagValue = `(?:${quoted}|${mark}${guard}(?!-)${BARE_VALUE})`;
    out = out.replace(new RegExp(LABELLED_FLAG + flagValue, 'gi'), (_m, label: string) => label + MARK);
    out = out.replace(new RegExp(PIN_FLAG + flagValue, 'gi'), (_m, label: string) => label + MARK);
    out = out.replace(new RegExp(LABELLED_ASSIGNMENT + value, 'gi'), scrubLabelledValue);
    out = redactProse(out, value);
    out = redactPinKeyed(out, value);
  }
  out = out.replace(PIN_PROSE, (_m, label: string) => label + MARK);
  return redactVerificationCodes(out);
}

/** Redact the whole string, then keep at most `max` characters: the head by default,
 * the tail when `from` is 'end' (a long reply's conclusion is at its end). */
export function redactThenCut(text: string, max: number, from: 'start' | 'end' = 'start'): string {
  const clean = redactLabelled(text);
  if (clean.length <= max) return clean;
  return from === 'end' ? clean.slice(-max) : clean.slice(0, max);
}

/** Last words of a key that labels its value as a secret. Shared with structured walkers. */
const KEY_LAST_WORD = new Set(['password', 'passwd', 'passphrase', 'passcode', 'pwd', 'secret', 'token', 'cookie', 'credential', 'credentials', 'authorization', 'bearer', 'apikey']);
const KEY_LAST_PAIR = new Set(['api key', 'private key', 'access key', 'secret key', 'signing key', 'client secret', 'session key', 'auth token']);

function keyWords(key: string): string[] {
  return key.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** True when a key names a PIN by its words: last word pin, pincode, pinnumber or passcode, or the
 * last two words pin code / pin number (`PIN`, `user_pin`, `pinCode`, `card_pin_number`).
 * `spin`, `hairpin`, `pinned` and `pins` are not PIN labels. */
export function isPinLabel(key: string): boolean {
  const words = keyWords(key);
  if (words.length === 0) return false;
  const last = words[words.length - 1];
  if (last === 'pin' || last === 'pincode' || last === 'pinnumber' || last === 'passcode') return true;
  return words.length >= 2 && words[words.length - 2] === 'pin' && (last === 'code' || last === 'number');
}

/** True when an object key names a secret (`password`, `apiKey`, `X-API-Key`, `GITHUB_TOKEN`, `pinCode`). */
/** Secret words and pairs written as one run, for all-caps keys with no separator (DBPASSWORD, GITHUBTOKEN). */
const KEY_RUN_ENDINGS = [...KEY_LAST_WORD].filter(w => w.length >= 5).concat([...KEY_LAST_PAIR].map(p => p.replace(' ', '')));

export function isSecretLabel(key: string): boolean {
  const words = keyWords(key);
  if (words.length === 0) return false;
  // An all-caps key with no separator is one word to the splitter, so read its ending instead (review 2026-12-10).
  if (words.length === 1 && /^[A-Z0-9]+$/.test(key) && KEY_RUN_ENDINGS.some(e => words[0].endsWith(e))) return true;
  if (KEY_LAST_WORD.has(words[words.length - 1])) return true;
  if (words.length >= 2 && KEY_LAST_PAIR.has(`${words[words.length - 2]} ${words[words.length - 1]}`)) return true;
  return isPinLabel(key);
}

const OTP_WORDS = /\b(code|passcode|verification|verify|one[- ]time|otp|2fa|mfa|login|log-in|sign[- ]in)\b/i;
const OTP_DIGITS = /\b\d{4,8}\b/;

/** True when a message looks like it carries a one-time code: an OTP word plus a 4-8 digit number
 * (the message filter's original rule, kept whole), or an OTP word plus an upper-case alphanumeric
 * code token holding a digit (`A7K2Q9`, `7KQ2-M9XZ`). A strict superset of the original rule, so a
 * filter built on it only drops more. */
export function isVerificationCode(text: string): boolean {
  if (!text || !OTP_WORDS.test(text)) return false;
  if (OTP_DIGITS.test(text)) return true;
  for (const m of text.matchAll(CODE_TOKEN)) if (isCodeToken(m[0], true)) return true;
  return false;
}

/** A structured value with each secret-labelled field replaced by [REDACTED] and every
 * other string leaf run through `redactLabelled`. Keys are kept. A reference back to an ancestor
 * becomes [CIRCULAR]; an object shared by siblings is copied each time. Pure. */
export function redactStructured(value: unknown, sensitive = false): unknown {
  return walkStructured(value, sensitive, new Set<object>());
}

function walkStructured(value: unknown, sensitive: boolean, ancestors: Set<object>): unknown {
  // A structured credential can carry secret material in its keys as well as its leaves.
  if (sensitive && value !== null && value !== undefined && value !== '') return MARK;
  if (value && typeof value === 'object') {
    if (ancestors.has(value)) return '[CIRCULAR]';
    ancestors.add(value);
    try {
      if (Array.isArray(value)) return value.map((v) => walkStructured(v, false, ancestors));
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = walkStructured(v, isSecretLabel(k), ancestors);
      return out;
    } finally {
      ancestors.delete(value);
    }
  }
  if (typeof value === 'string') return redactLabelled(value);
  return value;
}

/**
 * @version 4.0.6.1
 * texting-guard-core.ts — pure decision logic for TextingGuard.hook.ts (Relay, the LifeOS text interface).
 *
 * 4.4.0 (injection-defense-one-system ISC-18, Relay ISA F39): the injection-shape tripwire, the list of message
 * patterns the bridge matched on every text, is removed with its normalizer. It decided by the wording of a message,
 * which LifeOS's one prompt-injection defense rules out, and it dropped the principal's own texts. Outside words now
 * reach a model as data under the Security Protocol rule and the auto-mode judge. decide() is unchanged: SENSITIVE,
 * the CONFIRM holds and the locked tier stay.
 *
 * What governs outbound actions from a text session is the same as the terminal: the auto-mode judge, the native
 * permission rules, and this guard's CONFIRM holds for sends to other people (injection-defense-one-system ISC-11).
 *
 * 4.3.0 (Relay ISA F22, ISC-330): a mail read aimed at a login, verification or one-time code asks first (CONFIRM)
 * where it would have run unasked, and is never a locked-tier read; every other mail read runs as before. Tightens only.
 *
 * 4.2.0 (Relay ISA F16, from the 4.1.1 review): a settings write that changes hook registration, a write to the Relay
 * launchd plist, and a launchctl stop of the Relay job are SENSITIVE; the injection tripwire normalizes text first.
 *
 * 4.0.0: TERMINAL PARITY. A text from the principal's number runs under exactly what governs the terminal —
 * settings.json permissions and auto mode (the terminal's own judge) — and this guard adds only:
 *   SENSITIVE  the text channel's own auth surface (bridge, allowlist config/state, this guard) and shapes that
 *              leave the guarded process (nested `claude`, LIFEOS_TEXTING_* blanking, isolated sub-agents).
 *   CONFIRM    the terminal's own ask-first classes (deploy, delete, money, publish/push, sends to other people),
 *              answered in-thread.
 * Removed as terminal-parity violations: the secret-path list (.env, dotfiles, transcripts — settings.json governs),
 * doctrine/skills write refusals, host egress refusals, and the escape/service/network/infra/secrets holds.
 * The historical notes below describe earlier versions.
 *
 * Relay runs the real DA over iMessage with the terminal's full tool surface. This module is the
 * deterministic half of the Relay security model (Relay ISA § Articulation):
 *
 *   WHO        the sender allowlist — bridge-side, before any model runs (not in this file).
 *   UNLOCKED   the covert countersign has been cleared this session (or within the idle window).
 *              An unlocked session IS the terminal: every tool runs. No read/write tiering of ordinary work.
 *   LOCKED     a new session, or one idle past the window. Only NATIVE reads run — Read, Grep, Glob,
 *              WebSearch, and WebFetch to domains we own (never loopback or an IP literal). Everything else is HELD: denied with an
 *              instruction to answer what it can and end on one natural check-in ("Want me to pull that up?").
 *              Bash while locked is never parsed for read-ness; it is held and offered — except the 3.3.0
 *              closed-grammar allowlist of exact read-only CLI invocations, see lockedCliRead(). The release ships no rows;
 *              an install lists its own in LIFEOS/USER/SECURITY/texting-locked-clis.json.
 *
 * One constraint rides EVERY tier, because it is about where data and damage go, not who is asking:
 *   SENSITIVE  secrets and credentials (LifeOS and the usual dotfiles), the guard's own state, the guard's
 *              import closure, the bridge, hooks, settings, launchd, SSH, Keychain, harness transcripts:
 *              never touched. Doctrine files (CLAUDE.md, PREFERENCES, the system prompt, identity):
 *              reachable only through the native Read/Grep/Glob tools — any Bash mention or Write/Edit is refused.
 *              Shell shapes that could blank or bypass the guard (a nested `claude`, LIFEOS_TEXTING_* assignment,
 *              `unset`, `env -i/-u`) are refused outright.
 *   (Before 4.0.0 a second constraint, EGRESS, refused sends to foreign recipients and shell reach to non-owned hosts;
 *   it was replaced by the CONFIRM hold on sends to other people and removed in 4.3.4.)
 *
 * One gate mirrors the terminal's "confirm before irreversible" (unlocked only):
 *   CONFIRM    deploy / delete / send / spend / publish / service / secrets / interpreter-escape shapes are held
 *              for an in-thread confirmation (CONFIRM) or the out-of-band tap (CONFIRM_TAP when configured).
 *              An approved EXACT fingerprint allows that one call once.
 *
 * 3.4.0: Unlocked sends to address-book contacts require confirmation of the exact call,
 * with one-shot approval consumption. Sensitive surfaces and the locked tier are unchanged. The guard
 * imports only node builtins, including for resolving the locked CLI overlay path.
 *
 * This module imports only Node builtins. The owned-host oracle is inlined — so the guard's import closure is `hooks/` plus the runtime, and every file in that
 * closure, the bridge, and the countersign tool are SENSITIVE. State-dir matching goes through realpathSync
 * (the MEMORY symlink's real path was reachable), Grep/Glob refuse ancestors of secret dirs, the secret set
 * covers the standard credential dotfiles and harness transcripts, the countersign hash is salted, and a
 * challenge closes after a bounded number of misses.
 * The locked tier authorizes only literal invocations from its configured read grammar.
 * Nothing personal lives here: numbers, mailboxes and the countersign hash come from the bridge's 0600 config.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** REDIRECT (GHSA-6q53): refused with a model-facing redirect and nothing held, because what would run cannot be bound. */
export type DenyKind = "LOCKED" | "SENSITIVE" | "CONFIRM" | "CONFIRM_TAP" | "REDIRECT";

export interface OwnChannels { numbers: string[]; emails: string[]; discordUserIds: string[] }
export interface GuardConfig {
  ownChannels: OwnChannels;
  contactChannels?: { numbers: string[]; emails: string[] };
  /** Relay F36 ISC-432: Ring 1 handles (the bridge's chatFrom, rebuilt from the ring files by Rings.ts relay --apply) */
  trustedHandles?: string[];
  /** Relay F52 (ISC-538..540): what the unlocked principal line leaves to the auto-mode judge, which every text session
   *  runs under and which reads his own words. Absent: every ask-first class is held, as before. "narrow": a deploy,
   *  a `git push` and an email to Ring 1 are not held. Delete, spend, a public publish, a send outside Ring 1, a mail
   *  code, every SENSITIVE shape and any step the guard cannot read are held in every scope. There is no wider scope:
   *  a step the guard cannot read is one where its other checks did not run, so nothing can vouch for it. */
  scope?: "narrow";
  /** Relay F54 ISC-1372: false on a spoken app turn, where a send to Ring 1 is held for the phone's card like any other. */
  trustedSends?: false;
  /** Relay F52 (ISC-541): the held line shown to him is a plain sentence built here, never the command. */
  plainHolds?: boolean;
  /** Tex F53: the session's reply goes through the reply tool, which does nothing itself; absent, it is held like any tool. */
  replyTool?: boolean;
  /** ms of inactivity after which an unlocked session re-locks (default 2h) */
  unlockIdleMs: number;
  /** ms a pending challenge (locked hold) stays answerable by the countersign (default 15 min) */
  challengeTtlMs: number;
  /** How long a pending in-thread confirmation can be answered with a short yes (default 24 h). */
  confirmTtlMs: number;
  countersignSha256?: string;
  /** random salt hashed in front of the normalized phrase; absent on pre-3.1 configs (plain sha256) */
  countersignSalt?: string;
  /** the bridge's 0600 state dir; always sensitive (set by the hook from LIFEOS_TEXTING_STATE) */
  stateDir?: string;
  /** GHSA-6q53: extra git work trees whose HEAD anchors a script, beside ~/.claude and ~/.config/LIFEOS/USER */
  trustedRoots?: string[];
}
export interface SenderAuth {
  unlockedUntil?: string;
  challengePending?: { ts: string; fingerprint: string; summary?: string; attempts?: number };
  confirmPending?: { ts: string; fingerprint: string; tool: string; summary: string; plain?: string };
  approved?: { fingerprint: string; until: string };
  lastSeen?: string;
}
export type AuthState = Record<string, SenderAuth>;

export interface Decision {
  allow: boolean;
  kind?: DenyKind;
  reason: string;
  message?: string;
  /** set on an allow that spent a one-shot approval; the hook clears auth.approved */
  consumeApproval?: boolean;
  /** GHSA-6q53: set only on a call that runs non-anchored files. The hook binds the pending approval and the one-shot
   *  marker to this fingerprint (the command plus each file's hash) and shows this summary; every other call keeps
   *  fingerprint() and summarize(). */
  fingerprint?: string;
  summary?: string;
  /** the non-anchored files judged for this call */
  scripts?: ScriptFile[];
  /** Relay F52: every reason this call is held for, set only when a scope or plain held lines are configured */
  reasons?: string[];
}

/** Relay F54 ISC-1372: a turn spoken through the {{DA_NAME}} app runs with no scope and no trusted sends, so every ask-first
 *  class, a Ring 1 send included, is held for the card on the phone: anyone near the phone can speak, so no standing
 *  approval that rests on his typed text covers a spoken turn. The bridge sets the lane in that turn's spawn env. */
export function laneConfig(cfg: GuardConfig, lane: string | undefined): GuardConfig {
  return lane === "app" ? { ...cfg, scope: undefined, trustedSends: false } : cfg;
}

/** Relay F54 ISC-1368: how long the guard waits for his answer on the phone before the held action is refused. */
export const APP_CARD_WAIT_MS = 120_000;
/** Relay F54: a call id the Worker's talk door issues (talk-auth.ts TALK_CALL_ID) and a hold id this guard mints. */
export const APP_CALL_ID = /^KV[0-9a-f]{32}$/;
export const APP_HOLD_ID = /^[0-9a-f]{32}$/;
/** The card's heading: the guard's plain sentence without its lock mark and its text-line question. */
export function cardTitle(plain: string | undefined): string {
  const t = (plain ?? "").replace(/^🔒\s*/, "").replace(/\s*👍[^]*$/, "").replace(/\s+/g, " ").trim();
  return t || "{{DA_NAME}} needs your OK to do this.";
}
/** Relay F54 ISC-1367: the hash of what the card showed, and the exact string the approval key signs (the phone app's approval protocol, § Approve). */
export function cardHash(title: string, text: string): string { return createHash("sha256").update(`${title}\n\n${text}`, "utf8").digest("hex"); }
export function approvalMessage(call: string, hold: string, hash: string, time: number): string { return `approve:v1:${call}:${hold}:${hash}:${time}`; }

export type CardCheck = { ok: true } | { ok: false; why: "pin" | "shape" | "declined" | "late" | "signature" };
/** Relay F54 ISC-1367, ISC-1368: his answer to one card, checked here and nowhere else. Only a signature by the approval
 *  key pinned at pairing, over this call, this hold and the hash of exactly what was shown, made inside the wait,
 *  approves. Anything else, a missing pin included, refuses. */
export function checkCardAnswer(answer: unknown, c: { call: string; hold: string; title: string; text: string; heldAt: number; now: number; /** the Mac's own end of the wait */ deadline?: number; approveKey: unknown }): CardCheck {
  const pub = typeof c.approveKey === "string" && c.approveKey.length <= 128 ? Buffer.from(c.approveKey, "base64") : null;
  if (!pub || pub.length !== 65 || pub[0] !== 4) return { ok: false, why: "pin" };
  const a = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>;
  if (a.hold !== c.hold || !APP_CALL_ID.test(c.call) || !APP_HOLD_ID.test(c.hold)) return { ok: false, why: "shape" };
  if (a.decision === "decline") return { ok: false, why: "declined" };
  if (a.decision !== "approve" || typeof a.time !== "number" || !Number.isSafeInteger(a.time) || typeof a.sig !== "string" || a.sig.length > 200) return { ok: false, why: "shape" };
  if (a.time < c.heldAt - 5_000 || a.time > c.now + 60_000 || c.now - c.heldAt > APP_CARD_WAIT_MS + 10_000 || (typeof c.deadline === "number" && c.now >= c.deadline)) return { ok: false, why: "late" };
  try {
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33, 65).toString("base64url") }, format: "jwk" });
    const msg = Buffer.from(approvalMessage(c.call, c.hold, cardHash(c.title, c.text), a.time), "utf8");
    return verifySignature("sha256", msg, key, Buffer.from(a.sig, "base64")) ? { ok: true } : { ok: false, why: "signature" };
  } catch { return { ok: false, why: "signature" }; }
}

export const DEFAULT_CONFIG: GuardConfig = {
  ownChannels: { numbers: [], emails: [], discordUserIds: [] },
  unlockIdleMs: 2 * 60 * 60_000,
  challengeTtlMs: 15 * 60_000,
  confirmTtlMs: 24 * 60 * 60_000,
};
/** How long a yes stays spendable once it is given. The session re-issues the held call at once, so this stays short
 *  however long the question itself was allowed to wait. A window that also bounded the question would let a yes sent
 *  late fall outside it, be read as a new message, and be answered by asking again. */
export const APPROVAL_RUN_MS = 10 * 60_000;
/** Non-matching texts a challenge survives before it closes (a fresh hold reopens it). Bounds guessing. */
export const MAX_COUNTERSIGN_MISSES = 8;

// ── hashing / normalization (shared with the bridge) ────────────────────
export function normalizePhrase(s: string): string { return s.toLowerCase().replace(/[^a-z0-9]/g, ""); }
export function sha256(s: string): string { return createHash("sha256").update(s).digest("hex"); }
/** The stored form of a phrase: sha256(salt + normalized). Salt-less for pre-3.1 configs. */
export function countersignHash(phrase: string, salt?: string): string { return sha256(`${salt ?? ""}${normalizePhrase(phrase)}`); }
/** Salient-input fingerprint: Bash binds to the command alone (a re-issued call with a new `description`
 *  is the same action); file tools bind to path + content; WebFetch to the URL. */
/** The one-shot marker for one approval GRANT: the call's fingerprint plus that grant's expiry. A replayed grant
 *  (a sibling's stale texting-auth.json write) maps to the same marker and is refused; a fresh yes on the same
 *  command is a new grant with its own marker (Relay ISA ISC-65, ISC-202). 12 hex keeps sweepApprovalMarkers' match. */
export function approvalMarker(fp: string, until: string): string {
  return `approved-${sha256(`${fp}\n${until}`).slice(0, 12)}.used`;
}
export function fingerprint(toolName: string, toolInput: unknown): string {
  const ti = (toolInput ?? {}) as Record<string, unknown>;
  let salient: unknown;
  switch (toolName) {
    case "Bash": salient = ti.command; break;
    case "Write": salient = [ti.file_path, ti.content]; break;
    case "Edit": salient = [ti.file_path, ti.old_string, ti.new_string, ti.replace_all ?? false]; break;
    case "WebFetch": salient = ti.url; break;
    default: salient = ti;
  }
  return sha256(`${toolName}\n${JSON.stringify(salient ?? null)}`).slice(0, 12);
}
/** The longest held action the principal can approve by text (public GHSA-6q53-xxc5-7rhv, @hjbrandt). The bridge
 *  shows a held action whole on its own line (handler.ts heldActionLine); one that does not fit is never held for a
 *  yes, since he would be approving text he was not shown. Both sides measure heldSummaryText(). */
export const HELD_SUMMARY_MAX = 600;
/** A held action's summary as the principal reads it: whitespace runs collapsed to one space, trimmed. */
export function heldSummaryText(summary: string): string { return summary.replace(/\s+/g, " ").trim(); }
/** A one-line human summary of a tool call, for the check-in / confirm continuation and the log. */
export function summarize(toolName: string, toolInput: unknown): string {
  const ti = (toolInput ?? {}) as Record<string, unknown>;
  if (toolName === "Bash") return String(ti.command ?? "");
  const target = ti.file_path ?? ti.notebook_path ?? ti.url ?? ti.path ?? ti.pattern ?? ti.query ?? "";
  return `${toolName} ${String(target)}`.trim();
}

// ── paths ────────────────────────────────────────────────────────────────
const HOME = () => process.env.HOME ?? homedir();
/** LifeOS data dir. Read from env so tests are hermetic; the hook's env comes from the bridge, not from a Bash call. */
function lifeosDir(): string { return process.env.LIFEOS_DIR || join(HOME(), ".claude", "LIFEOS"); }
function expandHome(p: string): string { return p.replace(/^~(?=\/|$)/, HOME()).replace(/^\$HOME(?=\/|$)/, HOME()); }
/** The install's config root, with the shared resolver's precedence (LIFEOS/TOOLS/Paths.ts getClaudeDir):
 *  plugin root, CLAUDE_CONFIG_DIR, dirname(LIFEOS_SKILLS_DIR), then ~/.claude. Inlined, not imported: this
 *  module's import closure is node builtins only (3.1.0). Two users: the locked-CLI overlay loader (whose
 *  precedence this is, unchanged) and secretDirs, where it is ADDED to the HOME-profile literal on the deny
 *  side, never swapped for it. The locked-CLI path match and the owned-host list keep the literal. */
export function claudeDir(): string {
  const expand = (path: string) => path.replace(/^(?:\$HOME|\$\{HOME\}|~)(?=\/|$)/, homedir());
  const configured = process.env.CLAUDE_PLUGIN_ROOT || process.env.CLAUDE_CONFIG_DIR;
  if (configured) return expand(configured);
  if (process.env.LIFEOS_SKILLS_DIR) return dirname(expand(process.env.LIFEOS_SKILLS_DIR));
  return join(homedir(), ".claude");
}
/** realpath when the operand exists; the empty string stays empty (realpathSync("") would resolve to cwd). */
function realOrSelf(p: string): string { if (!p) return p; try { return realpathSync(p); } catch { return p; } }
function stripSlash(p: string): string { return p.replace(/\/+$/, ""); }

// ── owned hosts (inlined so the guard imports nothing outside node builtins) ──
let ownedCache: { dir: string; set: Set<string> } | null = null;
/** Domains we own: the Workflows infra inventory plus USER/SECURITY/owned-hosts.json. Both files are SENSITIVE below. */
export function ownedDomains(): Set<string> {
  const dir = lifeosDir();
  if (ownedCache && ownedCache.dir === dir) return ownedCache.set;
  const out = new Set<string>();
  try {
    const inv = join(dir, "USER", "CUSTOMIZATIONS", "WORKFLOWS", "Shared", "infra-inventory.ts");
    if (existsSync(inv)) for (const m of readFileSync(inv, "utf8").matchAll(/domain:\s*"([^"]+)"/g)) out.add(m[1]!.toLowerCase());
  } catch { /* no inventory */ }
  try {
    const extra = join(dir, "USER", "SECURITY", "owned-hosts.json");
    if (existsSync(extra)) { const arr = JSON.parse(readFileSync(extra, "utf8")); if (Array.isArray(arr)) for (const d of arr) if (typeof d === "string") out.add(d.toLowerCase()); }
  } catch { /* no extra list */ }
  ownedCache = { dir, set: out };
  return out;
}
/** Test seam. */
export function resetOwnedCache(): void { ownedCache = null; }

// ── normalization used by every Bash check ──────────────────────────────
/** Collapse quoting/bracket/backslash obfuscation so `.en[v]`, `.e"nv`, `r\m` read as their plain form. Text level, as
 *  in the live guard; normalForms() adds the walker's word-level reading beside it. */
export function normalizeCommand(command: string): string {
  return command
    .replace(/\\\r?\n/g, " ") // a line continuation is one command
    .replace(/\[(.)\]/g, "$1")
    .replace(/\\(.)/g, "$1")
    .replace(/(['"])(.*?)\1/g, "$2")
    .replace(/(\w)['"]+(\w)/g, "$1$2");
}

// ── the shell walker: the one reader of what a Bash line runs ─────────────
// P1 batch 2, fix round 2 (S030, S031). Round 1 added four readers beside each other (a text pre-pass that decoded
// ANSI-C quoting everywhere, a lexer, a shell-body extractor that scanned every word, and a regex scan for computed
// program names), and the review found each disagreeing with bash and with the others: an unquoted heredoc decoded as
// if it were `$'…'`, `bash -O extglob -c` lost its body, `eval --` kept the `--`, a quoted substitution lost its
// command boundaries, `A='x y'` lost its word boundary in a rendering, and an outer `--to` stood in for an inner send's
// recipient. They are replaced by one walker. walkShell() lexes a line with bash's quoting rules (single quotes and
// backslashes literal, double quotes keep expansions, `$'…'` decoded only where bash decodes it, heredoc bodies read
// only for their substitutions), peels assignments and wrappers to find each program word (both readings of a wrapper
// option it does not know), and descends into every body the line runs: substitutions, a shell's `-c` operand (the
// first non-option word, past option operands), `eval` (with `--` dropped), `env -S`, `find -exec`, and the stdin
// text a line feeds a shell it starts. Every check reads its result: the disarm check reads program words, the escape
// hold reads computed program words and opaque lines, and the send check reads each command's own arguments.
// This module imports node builtins only (Relay ISC-34: the guard's import closure is SENSITIVE), so the walker lives
// here rather than reusing hooks/lib/shell-commands.ts, whose closure reaches SubagentShipGuard.
/** Stand-in for a word part the shell computes at run time (a substitution or a parameter expansion). */
const COMPUTED_MARK = "\u0001";
const ANSI_C_SIMPLE: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
/** The bytes bash passes for the body of a `$'…'` word. An unknown escape keeps its backslash, as bash does, and
 *  the string ends at its first NUL (`$'claude\0x'` runs `claude`). */
function ansiCBody(body: string): string {
  const decoded = body.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3})|c([\s\S])|([\s\S]))/g,
    (m, x?: string, u?: string, U?: string, o?: string, c?: string, ch?: string) => {
      if (x) return String.fromCharCode(parseInt(x, 16));
      if (u) return String.fromCodePoint(parseInt(u, 16));
      if (U) { const n = parseInt(U, 16); return n <= 0x10ffff ? String.fromCodePoint(n) : ""; }
      if (o) return String.fromCharCode(parseInt(o, 8) & 0xff);
      if (c) return String.fromCharCode(c.charCodeAt(0) & 0x1f);
      return ANSI_C_SIMPLE[ch ?? ""] ?? m;
    });
  const nul = decoded.indexOf("\0");
  return nul < 0 ? decoded : decoded.slice(0, nul);
}

/**
 * A word of a simple command. `text` is its value with quotes removed and each computed part as COMPUTED_MARK;
 * `computed` says some part is computed; `tail` says a computed part (or a glob) follows the word's last literal `/`,
 * so the file name it names is unknown; `split` says an unquoted expansion or glob can turn it into several words.
 */
interface LexWord {
  text: string; computed: boolean; tail: boolean; split: boolean; redirect?: boolean; quoted?: boolean; fd?: string;
  /** GHSA-6q53: the word with `$HOME`/`${HOME}` expanded, set when HOME is its only computed part, so a script path
   *  spelled `"$HOME/<install>/…"` can be read. Every other check still sees the word as computed. */
  home?: string;
}
/** One line lexed: its simple commands, the substitution bodies it runs, and the stdin texts it spells (heredoc bodies
 *  and here-strings), which run as code only when the line feeds them to a shell. */
interface LexLine { cmds: LexWord[][]; subs: string[]; stdinTexts: string[]; writes: string[]; /** per sub: the index in cmds of the command whose words it builds, -1 unknown */ subOwner: number[];
  /** Offsets in the source of each `#` that starts a comment at this level (never one inside quotes, a heredoc body or
   *  a substitution, whose bodies are read on their own). */
  comments: number[];
  /** Per command in `cmds`: it runs in a process of its own (a subshell, a pipeline, the background). */
  loose: boolean[] }

/** The body of a `$(…)` whose `(` is at `open` in `s`, and the index after its `)`; -1 when unbalanced. */
function readParen(s: string, open: number): [string, number] {
  let d = 0;
  const delims: Array<{ delim: string; strip: boolean }> = [];
  for (let j = open; j < s.length; j++) {
    const ch = s[j]!;
    // A heredoc inside the substitution: its body is skipped whole, so an apostrophe in it is text, not a quote.
    const hd = s[j - 1] !== "<" && s[j + 2] !== "<" ? /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/.exec(s.slice(j)) : null;
    if (hd) { delims.push({ delim: hd[2] ?? hd[3] ?? hd[4] ?? "", strip: hd[1] === "-" }); j += hd[0].length - 1; continue; }
    if (ch === "\n" && delims.length) {
      let k = j + 1;
      for (const h of delims.splice(0)) {
        for (;;) {
          if (k >= s.length) return ["", -1];
          const e = s.indexOf("\n", k);
          const line = s.slice(k, e < 0 ? s.length : e);
          k = e < 0 ? s.length : e + 1;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        }
      }
      j = k - 1;
      continue;
    }
    if (ch === "\\") { j++; continue; }
    if (ch === "'") { const k = s.indexOf("'", j + 1); if (k < 0) return ["", -1]; j = k; continue; }
    if (ch === '"') { let k = j + 1; while (k < s.length && s[k] !== '"') k += s[k] === "\\" ? 2 : 1; if (k >= s.length) return ["", -1]; j = k; continue; }
    if (ch === "(") d++;
    else if (ch === ")" && --d === 0) return [s.slice(open + 1, j), j + 1];
  }
  return ["", -1];
}
function readTick(s: string, open: number): [string, number] {
  for (let j = open + 1; j < s.length; j++) {
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === "`") return [s.slice(open + 1, j), j + 1];
  }
  return ["", -1];
}
const subAt = (s: string, i: number): [string, number] => (s[i] === "`" ? readTick(s, i) : readParen(s, i + 1));
/** Index after a parameter expansion starting with `$` at `i` (`$x`, `${…}`, `$1`, `$@`), or -1 when it is not one.
 *  Final round (S031): the word of a `${x:-…}`, `${x:=…}`, `${x/…/…}` operator runs its substitutions when bash
 *  expands it (`"${x:-$(claude -p hi)}"`), so each `$(…)` or backtick body inside the braces is pushed to `subs`
 *  and skipped whole (its own braces never end the expansion). Quotes inside the braces are not honoured: a body
 *  that bash would leave literal is read as code too, which only adds commands to judge. */
function paramEnd(s: string, i: number, subs?: string[]): number {
  const n = s[i + 1] ?? "";
  if (n === "{") {
    let d = 0;
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === "\\") { j++; continue; }
      if ((s[j] === "$" && s[j + 1] === "(") || s[j] === "`") {
        const [body, next] = subAt(s, j);
        if (next < 0) return -2; // an unterminated substitution: the caller treats the line as unreadable
        subs?.push(body);
        j = next - 1;
        continue;
      }
      if (s[j] === "{") d++;
      else if (s[j] === "}" && --d === 0) return j + 1;
    }
    return s.length;
  }
  if (/[@*#?$!0-9-]/.test(n)) return i + 2;
  const m = /^[A-Za-z_]\w*/.exec(s.slice(i + 1));
  return m ? i + 1 + m[0].length : -1;
}
/** Characters that end an unquoted word as an operator or separator. */
const WORD_END = /[\s;&|()<>]/;

/** Lex one command line with bash's quoting. Null when a quote or substitution is unterminated. */
function lexLine(src: string): LexLine | null {
  const cmds: LexWord[][] = [];
  const subs: string[] = [];
  const subOwner: number[] = [];
  /** Substitutions read since the last command was pushed belong to command `owner`. */
  const claimSubs = (owner: number) => { while (subOwner.length < subs.length) subOwner.push(owner); };
  const stdinTexts: string[] = [];
  /** Files the line's output redirects write (`> f`, `>> f`, `&> f`). */
  const writes: string[] = [];
  const comments: number[] = [];
  let cur: LexWord[] = [];
  let w = "", has = false, comp = false, tail = false, split = false, quoted = false;
  /** The word with HOME expanded, and whether HOME is the only computed part so far. */
  let wh = "", homeOnly = true;
  /** Heredocs opened on the current line; their bodies start after its newline. */
  const pending: Array<{ delim: string; quoted: boolean; strip: boolean }> = [];
  /** `case … in` patterns: the words before `)` are patterns, never a command (`*.ts) bun x;;`). */
  let caseLevel = 0, casePat = false;
  const lit = (s: string) => { w += s; wh += s; has = true; if (s.includes("/")) tail = false; };
  const computedPart = (splittable: boolean) => { w += COMPUTED_MARK; has = true; comp = true; tail = true; homeOnly = false; if (splittable) split = true; };
  /** A parameter expansion: `$HOME`/`${HOME}` is still computed for every check, and readable for a script path. */
  const paramPart = (from: number, to: number, splittable: boolean) => {
    const isHome = /^\$(?:HOME|\{HOME\})$/.test(src.slice(from, to));
    const wasHomeOnly = homeOnly;
    computedPart(splittable);
    if (isHome) { homeOnly = wasHomeOnly; wh += process.env.HOME ?? homedir(); }
  };
  const glob = (s: string) => { w += s; wh += s; has = true; comp = true; tail = true; split = true; homeOnly = false; };
  const endWord = () => {
    if (has) {
      const prev = cur[cur.length - 1];
      if (prev?.redirect && /^<<-?$/.test(prev.text)) pending.push({ delim: w, quoted, strip: prev.text === "<<-" });
      if (prev?.redirect && prev.text === "<<<") stdinTexts.push(w);
      if (prev?.redirect && prev.text.includes(">")) writes.push(w);
      cur.push({ text: w, computed: comp, tail, split, quoted, ...(comp && homeOnly ? { home: wh } : {}) });
      if (!casePat && cur.length === 3 && w === "in" && !quoted && cur[0]!.text === "case" && !cur[0]!.quoted && !cur[0]!.computed) { cmds.push(cur); loose.push(parens > 0 || prevLoose); cur = []; caseLevel++; casePat = true; }
      else if (caseLevel > 0 && cur.length === 1 && w === "esac" && !quoted) { cur = []; caseLevel--; casePat = false; }
    }
    w = ""; has = false; comp = false; tail = false; split = false; quoted = false; wh = ""; homeOnly = true;
  };
  /** Per command: it runs in a process of its own (inside `( … )`, or beside a pipe `|` or a background `&`), so a
   *  `cd` there does not move the line's own directory. */
  const loose: boolean[] = [];
  let parens = 0, prevLoose = false;
  const endCmd = (sepLoose = false) => { endWord(); if (cur.length && !casePat) { claimSubs(cmds.length); cmds.push(cur); loose.push(parens > 0 || prevLoose || sepLoose); } cur = []; };
  const substitution = (i: number, splittable: boolean): number => {
    const [body, next] = subAt(src, i);
    if (next < 0) return -1;
    subs.push(body); computedPart(splittable);
    return next;
  };
  /** Consume the bodies of the heredocs opened on the line ending at `nl`; returns the index after the last one.
   *  An unquoted delimiter leaves the body's substitutions live; nothing else in it is read as code here. */
  const heredocBodies = (nl: number): number | null => {
    let i = nl + 1;
    for (const h of pending.splice(0)) {
      const lines: string[] = [];
      for (;;) {
        if (i >= src.length) break;
        const e = src.indexOf("\n", i);
        const line = src.slice(i, e < 0 ? src.length : e);
        i = e < 0 ? src.length : e + 1;
        if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        lines.push(line);
      }
      const body = lines.join("\n");
      stdinTexts.push(body);
      if (h.quoted) continue;
      for (let j = 0; j < body.length; j++) {
        if (body[j] === "\\") { j++; continue; }
        if ((body[j] === "$" && body[j + 1] === "(") || body[j] === "`") {
          const [inner, next] = subAt(body, j);
          if (next < 0) return null;
          subs.push(inner); j = next - 1;
        }
      }
    }
    return i;
  };
  for (let i = 0; i < src.length;) {
    const c = src[i]!;
    if (c === "#" && !has) { comments.push(i); const e = src.indexOf("\n", i); i = e < 0 ? src.length : e; continue; }
    if (c === "\n") {
      if (casePat) { endWord(); i++; continue; }
      endCmd();
      prevLoose = false;
      if (pending.length) { const next = heredocBodies(i); if (next === null) return null; claimSubs(cmds.length - 1); i = next; } else i++;
      continue;
    }
    if (c === "\\") { if (src[i + 1] === undefined) lit("\\"); else if (src[i + 1] !== "\n") { lit(src[i + 1]!); quoted = true; } i += 2; continue; }
    if (c === COMPUTED_MARK) { computedPart(true); i++; continue; }
    if (c === "'") { const j = src.indexOf("'", i + 1); if (j < 0) return null; lit(src.slice(i + 1, j)); quoted = true; i = j + 1; continue; }
    if (c === "$" && src[i + 1] === "'") {
      const m = /^\$'((?:[^'\\]|\\[\s\S])*)'/.exec(src.slice(i));
      if (!m) return null;
      lit(ansiCBody(m[1]!)); quoted = true; i += m[0].length; continue;
    }
    if (c === '"' || (c === "$" && src[i + 1] === '"')) {
      has = true; quoted = true;
      let j = i + (c === "$" ? 2 : 1);
      for (; j < src.length && src[j] !== '"';) {
        const d = src[j]!;
        if (d === "\\") { if (/[$`"\\\n]/.test(src[j + 1] ?? "")) { if (src[j + 1] !== "\n") lit(src[j + 1]!); j += 2; } else { lit("\\"); j++; } continue; }
        if ((d === "$" && src[j + 1] === "(") || d === "`") { const next = substitution(j, false); if (next < 0) return null; j = next; continue; }
        if (d === "$") { const e = paramEnd(src, j, subs); if (e === -2) return null; if (e > 0) { paramPart(j, e, false); j = e; continue; } }
        if (d === COMPUTED_MARK) { computedPart(false); j++; continue; }
        lit(d); j++;
      }
      if (j >= src.length) return null;
      i = j + 1; continue;
    }
    if ((c === "$" && src[i + 1] === "(") || c === "`") { const next = substitution(i, true); if (next < 0) return null; i = next; continue; }
    if (c === "$") { const e = paramEnd(src, i, subs); if (e === -2) return null; if (e > 0) { paramPart(i, e, true); i = e; continue; } }
    if (c === "*" || c === "?") { glob(c); i++; continue; }
    if (c === "[" || c === "{") {
      // `[…]` is a glob and `{a,b}` / `{1..3}` a brace expansion only when closed within the word.
      let j = i + 1;
      while (j < src.length && !WORD_END.test(src[j]!) && src[j] !== (c === "[" ? "]" : "}")) j++;
      const inner = src.slice(i + 1, j);
      if (src[j] === (c === "[" ? "]" : "}") && (c === "[" ? inner.length > 0 : /,|\.\./.test(inner))) { glob(src.slice(i, j + 1)); i = j + 1; continue; }
      lit(c); i++; continue;
    }
    if (casePat && c === "|") { endWord(); i++; continue; }
    if (casePat && c === "(" && !has && !cur.length) { i++; continue; }
    if (casePat && c === ")") { endWord(); cur = []; casePat = false; i++; continue; }
    if (c === ";" && caseLevel > 0 && (src[i + 1] === ";" || src[i + 1] === "&")) { endCmd(); casePat = true; i += src[i + 1] === ";" && src[i + 2] === "&" ? 3 : 2; continue; }
    if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      const pair = (c === "&" || c === "|") && src[i + 1] === c; // `&&`, `||`: the next command runs in this shell
      const sepLoose = (c === "&" || c === "|") && !pair;
      endCmd(sepLoose);
      prevLoose = sepLoose;
      if (c === "(") parens++;
      else if (c === ")") parens = Math.max(0, parens - 1);
      i += pair ? 2 : 1;
      continue;
    }
    if (/\s/.test(c)) { endWord(); i++; continue; }
    if (c === "<" || c === ">") {
      // `2>file` and `<<<text`: the descriptor digits belong to the operator, never a word of their own.
      // The digits are kept on the operator as `fd` (closing pass, S031 parity): `bash 3</dev/null` still reads stdin.
      const fd = /^\d+$/.test(w) && has && !comp && !quoted ? w : "";
      if (fd) { w = ""; has = false; } else endWord();
      let j = i; while (j < src.length && /[<>&|]/.test(src[j]!)) j++;
      if (src.slice(i, j) === "<<" && src[j] === "-") j++;
      cur.push({ text: src.slice(i, j), computed: false, tail: false, split: false, redirect: true, fd });
      i = j; continue;
    }
    lit(c); i++;
  }
  endCmd();
  if (caseLevel > 0) return null; // an unterminated case: bash runs none of it, and the walker does not guess
  claimSubs(-1);
  return { cmds, subs, stdinTexts, writes, subOwner, comments, loose };
}
/** A command's words with redirect operators and their targets removed: the program and its arguments. */
function argWords(cmd: LexWord[]): LexWord[] {
  const out: LexWord[] = [];
  for (let i = 0; i < cmd.length; i++) { if (cmd[i]!.redirect) { i++; continue; } out.push(cmd[i]!); }
  return out;
}

const SHELL_PROGRAMS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "mksh", "yash", "tcsh", "csh"]);
/** Words that run the command after them, plus the reserved words a command may follow. */
const PEEL_WORDS = new Set(["env", "command", "builtin", "exec", "nohup", "nice", "time", "timeout", "gtimeout", "caffeinate", "stdbuf", "sudo", "doas", "setsid", "xargs", "chronic", "unbuffer", "ionice", "arch", "script", "then", "do", "else", "elif", "if", "while", "until", "!", "{", "rtk", "xcrun", "coproc", "busybox",
  // Account for zsh precommand modifiers such as `noglob claude` and `nocorrect claude`.
  "noglob", "nocorrect", "-", "repeat"]);
/** Per wrapper: options whose next word is their value, and options known to take none. Any other option is read
 *  both ways, since an option the guard does not know may or may not take the next word. */
const PEEL_VALUE_FLAGS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "--user", "--group", "--host", "--prompt", "--chdir"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "-P", "--unset", "--chdir"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  gtimeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "-n", "-p", "-t"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  caffeinate: new Set(["-t", "-w"]),
  xargs: new Set(["-I", "-J", "-L", "-n", "-P", "-s", "-E", "-d", "-a", "-R", "-S", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace"]),
  xcrun: new Set(["--sdk", "-sdk", "--toolchain", "-toolchain"]),
  arch: new Set(["-d", "-e"]),
  script: new Set(["-t", "-T", "-F"]),
  exec: new Set(["-a"]),
  time: new Set(["-f", "-o", "--format", "--output"]),
};
const PEEL_NO_VALUE_FLAGS: Record<string, Set<string>> = {
  sudo: new Set(["-A", "-b", "-E", "-e", "-H", "-i", "-K", "-k", "-l", "-n", "-P", "-S", "-s", "-v", "-B", "-N", "--preserve-env", "--login", "--non-interactive", "--stdin", "--shell", "--background"]),
  env: new Set(["-i", "-0", "-v", "--ignore-environment", "--null"]),
  timeout: new Set(["--foreground", "--preserve-status", "-v", "--verbose", "-f", "-p"]),
  gtimeout: new Set(["--foreground", "--preserve-status", "-v", "--verbose"]),
  xargs: new Set(["-0", "-r", "-t", "-p", "-x", "-o", "--null", "--no-run-if-empty", "--verbose", "--interactive"]),
  caffeinate: new Set(["-d", "-i", "-m", "-s", "-u"]),
  exec: new Set(["-c", "-l"]),
  time: new Set(["-p", "-l", "-v", "--portability", "--verbose"]),
  command: new Set(["-p"]),
  nohup: new Set([]),
  setsid: new Set(["-f", "-w", "--fork", "--wait"]),
  script: new Set(["-a", "-q", "-k", "-d", "-e", "-r", "-p"]),
};
/** A program word's file name, lower-cased (the macOS file system is case-insensitive, so `Claude` runs `claude`),
 *  without zsh's `=` path-lookup prefix (`=claude -p` runs `claude`). */
const progName = (t: string) => t.slice(t.lastIndexOf("/") + 1).toLowerCase().replace(/^=/, "");
/** Shell options whose next word is their operand (`bash -O extglob`, `bash --rcfile f`). */
const SHELL_LONG_VALUE = new Set(["--rcfile", "--init-file"]);

/** One simple command the line runs. */
export interface WalkCommand {
  /** Every argument word, redirects removed. */
  words: LexWord[];
  /** The words that are this command's own arguments: words handed on as code (a `-c` operand, `eval`'s arguments,
   *  an `env -S` string, a `find -exec` command) are judged as their own commands and left out here. */
  own: LexWord[];
  /** Indexes into `words` of every reading of the program word (more than one when a wrapper option is unknown). */
  programs: number[];
  /** Nesting depth: 0 for the line itself. */
  depth: number;
  /** xargs or find supplies more arguments than the text shows. */
  moreArgs: boolean;
  /** For a command inside a substitution: the index in ShellWalk.commands of the outermost command whose words the
   *  substitution builds (it runs before that command); -1 when not known. Undefined outside substitutions. */
  owner?: number;
}
export interface ShellWalk {
  commands: WalkCommand[];
  /** Every command line read: the line itself and every body it runs. */
  lines: string[];
  /** A quote or substitution is unterminated, or nesting passes WALK_MAX_DEPTH: the line cannot be read. */
  opaque: boolean;
  /** A shell the line starts reads its script from stdin, which the text need not spell. */
  stdinShell: boolean;
  /** Files the line writes (output redirects, tee operands), and the script files it runs (a shell's or source's
   *  file operand, a program word). A file written and run in one line runs text the guard never read. */
  writes: string[];
  runs: string[];
  /** GHSA-6q53-xxc5-7rhv: every file the line runs as code (a shell's or source's file operand, an interpreter's
   *  script and its code-loading options, a package script, a text file run by its path), for judgeScripts(). */
  scripts: ScriptOperand[];
  /** Every literal `cd`/`pushd` target the line names, in walk order; null for a computed or unknown one. */
  dirs: Array<string | null>;
  /** Per entry of `dirs`: the index in `commands` of the `cd` that names it, and whether that cd may not move the
   *  line's own directory (it runs in a subshell, a pipeline, the background or a nested body). */
  dirCmds: number[];
  dirLoose: boolean[];
  /** Every variable the line sets (`X=v cmd`, `X=v`, `export X=v`, `read X`, `for X in`, `unset X`…): its name, the
   *  value word when one is spelled, and the index in `commands` of the command that sets it. */
  assigns: Array<{ name: string; value: LexWord | null; cmd: number }>;
  /** A program word (any reading) has a computed or globbed file name, or a computed word stands where a shell's
   *  option could be: what runs cannot be read from the text. */
  computedProgram: boolean;
}
const WALK_MAX_DEPTH = 6;
/** Readings of a wrapper option explored before the walker gives up and calls the line opaque. */
const WALK_MAX_BRANCHES = 16;

/** The program word index of every reading of `words`, after assignments and wrappers are peeled. */
function programReadings(words: LexWord[]): { programs: number[]; xargs: boolean; envSplit: Array<{ at: number; body: string }>; overflow: boolean } {
  const programs = new Set<number>();
  const envSplit: Array<{ at: number; body: string }> = [];
  let xargs = false, overflow = false, branches = 0;
  const queue: Array<{ i: number; after: string | null; flagsDone: boolean }> = [{ i: 0, after: null, flagsDone: false }];
  while (queue.length) {
    let { i, after, flagsDone } = queue.shift()!;
    for (; i < words.length;) {
      const w = words[i]!, t = w.text;
      if (/^[A-Za-z_]\w*=/.test(t)) { i++; continue; }
      const name = progName(t);
      if (!w.computed && PEEL_WORDS.has(name)) {
        if (name === "command" && /^-[vV]$/.test(words[i + 1]?.text ?? "")) { programs.add(i); break; } // `command -v x` looks x up
        if (name === "xargs") xargs = true;
        after = name; flagsDone = false; i++;
        if (name === "script") { // macOS `script [-q] file cmd…`: the first operand is the typescript file
          while (i < words.length && words[i]!.text.startsWith("-")) i += PEEL_VALUE_FLAGS.script!.has(words[i]!.text) ? 2 : 1;
          i++;
        }
        continue;
      }
      if (after && !flagsDone && !w.computed && /^-/.test(t)) {
        if (t === "--") { flagsDone = true; i++; continue; }
        if (after === "env" && /^(?:-S|--split-string)(?:=|$)|^-S./.test(t)) {
          const attached = t.startsWith("--split-string=") ? t.slice(15) : t.startsWith("-S") && t.length > 2 ? t.slice(2) : null;
          const rest = words.slice(attached === null ? i + 2 : i + 1).map((x) => x.text);
          envSplit.push({ at: i, body: [attached ?? words[i + 1]?.text ?? "", ...rest].join(" ") });
          break;
        }
        if (PEEL_VALUE_FLAGS[after]?.has(t)) { i += 2; continue; }
        if (PEEL_NO_VALUE_FLAGS[after]?.has(t) || /^--[\w-]+=/.test(t)) { i++; continue; }
        if (++branches > WALK_MAX_BRANCHES) { overflow = true; i++; continue; }
        queue.push({ i: i + 2, after, flagsDone });
        i++; continue;
      }
      if (after && /^\d[\w.]*$/.test(t)) { i++; continue; } // `timeout 5 x`, `nice 10 x`
      programs.add(i);
      break;
    }
  }
  return { programs: [...programs].sort((a, b) => a - b), xargs, envSplit, overflow };
}

const walkCache = new Map<string, ShellWalk>();
/** Every simple command a Bash line runs, read with shell semantics. Never throws: an unreadable line is opaque. */
export function walkShell(cmd: string): ShellWalk {
  const hit = walkCache.get(cmd);
  if (hit) return hit;
  const out: ShellWalk = { commands: [], lines: [], opaque: false, stdinShell: false, computedProgram: false, writes: [], runs: [], scripts: [], dirs: [], dirCmds: [], dirLoose: [], assigns: [] };
  subOwnerNow = undefined;
  try {
    visitLine(cmd.replace(/\\\r\n/g, "\\\n"), 0, out);
  } catch {
    out.opaque = true;
  }
  // Final round (S031): `printf '…' > s.sh; bash s.sh` runs a script the same line wrote, whose text is in a printf
  // argument the walker does not read as code. A run whose file name matches a file the line writes is unreadable.
  if (out.runs.some((r) => out.writes.some((w) => maySameFile(w, r, out.runs)))) out.computedProgram = true;
  if (walkCache.size > 64) walkCache.clear();
  walkCache.set(cmd, out);
  return out;
}
/** Programs that can make one path name another file (a link, a move, a copy, a mount) partway through a line. */
const PATH_REBINDERS = new Set(["ln", "link", "mv", "cp", "rsync", "install", "ditto", "mount", "bindfs", "cd", "pushd", "popd"]);
/**
 * Final round 2 (S031): could the file a line writes as `written` be the script it runs as `run`? Same base name is
 * the first test. The two are told apart only when both are literal absolute paths whose physical forms differ
 * (`/tmp/a/run.sh` against `/tmp/b/run.sh`) and the line runs nothing that could rebind a path between the write
 * and the run (`ln -s /tmp/a /tmp/b`). A relative or computed spelling, or a rebinding program, keeps the match.
 */
function maySameFile(written: string, run: string, runs: string[]): boolean {
  const name = progName(run);
  if (!name || progName(written) !== name) return false;
  const literalAbs = (p: string) => p.startsWith("/") && !/[$`*?\[\u0001]/.test(p);
  if (!literalAbs(written) || !literalAbs(run)) return true;
  if (runs.some((r) => PATH_REBINDERS.has(progName(r)))) return true;
  return physicalPath(written) === physicalPath(run);
}
// ── script operands (GHSA-6q53-xxc5-7rhv, @hjbrandt) ─────────────────────
// The walker names every file a line runs as code, so judgeScripts() can judge a file that is not anchored exactly as
// if its contents had been passed inline. Interpreters take "the first non-option word is the script path" (as the
// inline-code check reads them), with each one's options that take a value, load code, or carry inline code.
/** How a script operand is run: by a shell, by its own path, as a Python module, as a package.json script, or by the
 *  named interpreter. */
export type ScriptLang = "shell" | "exec" | "module" | "package" | string;
interface FoundScript {
  word: LexWord;
  lang: ScriptLang;
  /** bun/node `-r`-style code loading: judged only when it names a file (a bare name is a package). */
  load?: boolean;
  /** bun's bare word: a file when it names one, otherwise a package.json script. */
  fileOrPackage?: boolean;
  /** Readings of one command whose script word differs (an option the walker does not know may take a value): the
   *  file is missing only when no reading names one. */
  group?: number;
  /** `bun --cwd D`, `npm --prefix D`: the directory a relative operand resolves from. */
  base?: string;
  /** The shell searches PATH for a name without a slash: before the directory (`source`, `.`), or when the file is
   *  not in the directory (`bash`, `sh`). */
  pathSearch?: "first" | "fallback";
  /** Set when what runs cannot be bound (xargs or find supplies the script, `env -C` moves the directory): refused. */
  unbound?: string;
  /** Set when inline code loads a file whose path is computed: held as unreadable. */
  unreadable?: string;
}
export interface ScriptOperand extends FoundScript {
  /** Index into ShellWalk.commands of the command that runs it. */
  cmd: number;
  depth: number;
}
/**
 * What a `cd`/`pushd`/`popd` makes the directory: a literal target, HOME for a bare `cd`, `$HOME`/`${HOME}` as the real
 * home (judgeScripts refuses a line that assigns HOME), or null when the walker does not model it: a computed target,
 * `-`, a stack index, `~user`, more than one operand (zsh's `cd old new`), an option bash's `cd` does not have (zsh's
 * `-q`, pushd's `-n`), `-P` with `..` (physical, not the logical path resolve() reads), or a relative target while the
 * environment sets CDPATH.
 */
function cdTarget(name: string, args: LexWord[]): string | null {
  if (name === "popd") return null;
  let i = 0, physical = false;
  for (; i < args.length; i++) {
    const t = args[i]!;
    if (t.computed) break;
    if (t.text === "--") { i++; break; }
    if (name === "cd" && /^-[LPe@]+$/.test(t.text)) { if (t.text.includes("P")) physical = true; continue; }
    if (/^-./.test(t.text)) return null;
    break;
  }
  const ops = args.slice(i);
  if (ops.length > 1) return null;
  const t = ops[0];
  if (!t) return name === "cd" ? "~" : null;
  const target = t.computed ? t.home : t.text;
  if (target === undefined || target === "-" || /^[+-]\d+$/.test(target) || /^~[^/]/.test(target)) return null;
  if (physical && target.split("/").includes("..")) return null;
  if (process.env.CDPATH && !/^(?:\/|~(?:\/|$)|\.\.?(?:\/|$))/.test(target)) return null;
  return target;
}
/** True when an `env -C DIR`, `env --chdir=DIR` or `sudo -D DIR` before program word `p` moves the directory it runs in. */
function chdirBefore(words: LexWord[], p: number): boolean {
  let wrapper = "";
  for (let k = 0; k < p; k++) {
    const w = words[k]!;
    const name = progName(w.text);
    if (!w.computed && (name === "env" || name === "sudo")) { wrapper = name; continue; }
    if (!wrapper) continue;
    if (/^--chdir(?:=|$)/.test(w.text) || (wrapper === "env" ? /^-[^-]*C/ : /^-[^-]*D/).test(w.text)) return true;
  }
  return false;
}
interface InterpSpec {
  /** Options whose next word (or `=value`) is a value. */
  value: ReadonlySet<string>;
  /** Options whose value is code the interpreter loads before the script. */
  load: ReadonlySet<string>;
  /** Options that carry inline code (the inline-code check judges it); no script follows. */
  inline: ReadonlySet<string>;
  /** Options whose value is the script itself (`php -f x.php`). */
  script?: ReadonlySet<string>;
  /** Subcommands: a first word that is not a script. */
  subs: ReadonlySet<string>;
  /** Subcommands after which the options and the script follow (`bun run x.ts`, `deno run x.ts`). */
  runWords: ReadonlySet<string>;
  /** Python's short-option grammar (`-uWignore`, `-m mod`). */
  python?: boolean;
}
const S = (...xs: string[]) => new Set(xs);
const NODE_VALUE = S("-C", "--conditions", "--env-file", "--env-file-if-exists", "--title", "--input-type", "--redirect-warnings", "--disable-warning", "--test-reporter", "--test-reporter-destination", "--watch-path", "--cpu-prof-dir", "--cpu-prof-name", "--heap-prof-dir", "--heap-prof-name", "--diagnostic-dir", "--report-dir", "--report-directory", "--report-filename", "--icu-data-dir", "--openssl-config", "--tls-keylog", "--inspect-port", "--max-http-header-size", "--dns-result-order", "--unhandled-rejections", "--secure-heap", "--stack-trace-limit");
const NODE_LOAD = S("-r", "--require", "--import", "--loader", "--experimental-loader");
const JS_INLINE = S("-e", "--eval", "-p", "--print");
const INTERPRETERS: Record<string, InterpSpec> = {
  bun: {
    value: S("--cwd", "--env-file", "-d", "--define", "-l", "--loader", "--tsconfig-override", "--conditions", "-c", "--config", "--port", "--title", "--console-depth", "--user-agent", "--main-fields", "--extension-order", "--drop", "--feature", "--jsx-factory", "--jsx-fragment", "--jsx-import-source", "--jsx-runtime", "--shell", "-F", "--filter", "--elide-lines", "--install", "--dns-result-order", "--max-http-header-size", "--unhandled-rejections", "--redirect-warnings", "--disable-warning", "--fetch-preconnect", "--cpu-prof-name", "--cpu-prof-dir", "--cpu-prof-interval", "--heap-prof-name", "--heap-prof-dir", "--heap-prof-interval", "--watch-kill-signal", "--cron-title", "--cron-period"),
    load: S("-r", "--preload", "--require", "--import"),
    inline: JS_INLINE,
    subs: S("run", "test", "check", "fmt", "x", "repl", "exec", "install", "i", "add", "a", "remove", "rm", "update", "audit", "dedupe", "prune", "outdated", "link", "unlink", "publish", "patch", "patch-commit", "pm", "info", "why", "build", "init", "create", "c", "upgrade", "help", "completions", "getcompletes", "discord"),
    runWords: S("run"),
  },
  node: { value: NODE_VALUE, load: NODE_LOAD, inline: JS_INLINE, subs: S("inspect"), runWords: S() },
  tsx: { value: NODE_VALUE, load: NODE_LOAD, inline: JS_INLINE, subs: S("watch"), runWords: S("watch") },
  "ts-node": { value: S("-P", "--project", "-O", "--compiler-options", "-C", "--compiler", "--cwd", "--dir", "-I", "--ignore"), load: S("-r", "--require"), inline: JS_INLINE, subs: S(), runWords: S() },
  deno: {
    value: S("-c", "--config", "--import-map", "--cert", "--location", "--seed", "--env-file", "--ext"),
    load: S("--preload"),
    inline: S(),
    subs: S("run", "serve", "eval", "task", "test", "fmt", "lint", "install", "uninstall", "compile", "bundle", "cache", "check", "doc", "info", "init", "repl", "upgrade", "vendor", "publish", "add", "remove", "outdated", "clean", "jupyter", "coverage", "types", "completions", "bench", "lsp", "help", "x"),
    runWords: S("run", "serve"),
  },
  python: { value: S("--check-hash-based-pycs"), load: S(), inline: S(), subs: S(), runWords: S(), python: true },
  perl: { value: S(), load: S(), inline: S("-e", "-E"), subs: S(), runWords: S() },
  ruby: { value: S("-I", "-C", "-E", "-F"), load: S("-r"), inline: S("-e"), subs: S(), runWords: S() },
  php: { value: S("-c", "-d", "-z", "-t", "-S"), load: S(), inline: S("-r"), script: S("-f"), subs: S(), runWords: S() },
  osascript: { value: S("-l", "-s"), load: S(), inline: S("-e"), subs: S(), runWords: S() },
  swift: { value: S("-I", "-L", "-F", "-module-name", "-sdk", "-target", "-Xcc", "-Xlinker", "-Xswiftc", "-swift-version", "-j"), load: S(), inline: S("-e"), subs: S("build", "run", "test", "package", "repl", "sdk", "help", "format"), runWords: S() },
};
/** The interpreter spec for a program name (`python3.12` and `nodejs` included), or undefined. */
function interpreterSpec(name: string): InterpSpec | undefined {
  const n = name.replace(/\.exe$/, "");
  if (/^python[\d.]*$/.test(n)) return INTERPRETERS.python;
  if (n === "nodejs") return INTERPRETERS.node;
  return Object.prototype.hasOwnProperty.call(INTERPRETERS, n) ? INTERPRETERS[n] : undefined;
}
/** Readings of an interpreter's options explored before the walker stops branching (an unknown option may take a value). */
const INTERP_MAX_READINGS = 8;
let groupSeq = 0;
/** The script operands of one interpreter command: its script (every reading of it), its code-loading options, a
 *  `-m` module, and the files its inline code (`-e`, `-c`, `deno eval`) loads by a literal path (inlineLoads). The
 *  inline code itself and `-` (stdin) are the inline-code check's. Under xargs or `find -exec` (`moreArgs`), an
 *  interpreter whose script the text does not name runs one the line never shows: refused. */
function interpreterOperands(name: string, words: LexWord[], p: number, found: FoundScript[], out: ShellWalk, moreArgs: boolean): void {
  const spec = interpreterSpec(name)!;
  const lang = /^python/.test(name) ? "python" : name === "nodejs" ? "node" : name.replace(/\.exe$/, "");
  const group = ++groupSeq;
  const seen = new Set<number>();
  let base: string | undefined;
  const queue: Array<{ i: number; afterRun: boolean }> = [{ i: p + 1, afterRun: false }];
  let readings = 0, ranOut = false;
  /** Every inline-code operand from word `from` on (osascript and perl take several `-e`). */
  const inlineFrom = (from: number) => {
    for (let k = from; k < words.length; k++) {
      const x = words[k]!;
      if (x.computed) continue;
      const eq = x.text.startsWith("--") ? x.text.indexOf("=") : -1;
      const f = eq > 0 ? x.text.slice(0, eq) : x.text;
      const short = !x.text.startsWith("--") && x.text.length > 2 ? x.text.slice(0, 2) : "";
      if (spec.inline.has(f)) { const code = eq > 0 ? x.text.slice(eq + 1) : words[++k]?.computed ? undefined : words[k]?.text; if (code !== undefined) inlineLoads(lang, code, found); }
      else if (spec.inline.has(short)) inlineLoads(lang, x.text.slice(2), found);
    }
  };
  const script = (k: number, extra: Partial<FoundScript> = {}) => {
    if (seen.has(k)) return;
    seen.add(k);
    out.runs.push(words[k]!.text);
    found.push({ word: words[k]!, lang, group, ...(base ? { base } : {}), ...(lang === "bun" ? { fileOrPackage: true } : {}), ...extra });
  };
  const load = (w: LexWord) => { out.runs.push(w.text); found.push({ word: w, lang, load: true, ...(base ? { base } : {}) }); };
  while (queue.length && readings++ < INTERP_MAX_READINGS) {
    let { i, afterRun } = queue.shift()!;
    for (; i < words.length;) {
      const w = words[i]!, t = w.text;
      if (w.computed) { script(i); break; }
      if (t === "--") { if (words[i + 1]) script(i + 1); break; }
      if (t === "-") break;
      if (spec.python && /^-[^-]/.test(t)) {
        let next = i + 1, stop = false;
        for (let k = 1; k < t.length; k++) {
          const ch = t[k]!;
          if (ch === "c") {
            const attached = t.slice(k + 1);
            const code = attached ? attached : words[next]?.computed ? undefined : words[next]?.text;
            if (code !== undefined) inlineLoads("python", code, found);
            stop = true;
            break;
          }
          if (ch === "m" || ch === "W" || ch === "X") {
            const attached = t.slice(k + 1);
            const v: LexWord | undefined = attached ? { ...w, text: attached } : words[next++];
            if (ch === "m" && v) {
              const at = attached ? i : next - 1;
              if (!seen.has(at)) { seen.add(at); found.push({ word: v, lang: "module", group }); }
              stop = true;
            }
            break;
          }
        }
        if (stop) break;
        i = next;
        continue;
      }
      if (t.startsWith("-")) {
        const eq = t.startsWith("--") ? t.indexOf("=") : -1;
        const flag = eq > 0 ? t.slice(0, eq) : t;
        const attachedShort = !t.startsWith("--") && t.length > 2 ? t.slice(0, 2) : "";
        if (spec.inline.has(flag) || spec.inline.has(attachedShort)) { inlineFrom(i); break; }
        if (spec.script?.has(flag)) { if (words[i + 1]) script(i + 1); break; }
        if (spec.script?.has(attachedShort)) { if (!seen.has(i)) { seen.add(i); found.push({ word: { ...w, text: t.slice(2) }, lang, group }); } break; }
        if (spec.load.has(flag)) { if (eq > 0) load({ ...w, text: t.slice(eq + 1) }); else if (words[i + 1]) load(words[i + 1]!); i += eq > 0 ? 1 : 2; continue; }
        if (spec.load.has(attachedShort)) { load({ ...w, text: t.slice(2) }); i++; continue; }
        if (spec.value.has(flag)) {
          const v = eq > 0 ? t.slice(eq + 1) : words[i + 1]?.text;
          if (flag === "--cwd" && v !== undefined && !(eq > 0 ? w.computed : words[i + 1]?.computed)) base = v;
          i += eq > 0 ? 1 : 2;
          continue;
        }
        if (eq > 0 || spec.value.has(attachedShort)) { i++; continue; }
        // An option the walker does not know may take the next word as its value: both readings are judged.
        queue.push({ i: i + 2, afterRun });
        i++;
        continue;
      }
      if (!afterRun && spec.subs.has(t)) {
        if (spec.runWords.has(t)) { afterRun = true; i++; continue; }
        if (lang === "deno" && t === "eval") { const code = words.slice(i + 1).find((x) => x.computed || !x.text.startsWith("-")); if (code && !code.computed) inlineLoads("deno", code.text, found); }
        break;
      }
      script(i, lang === "bun" && afterRun ? { fileOrPackage: true } : {});
      break;
    }
    if (i >= words.length) ranOut = true;
  }
  if (moreArgs && ranOut && !found.some((f) => f.group === group)) {
    found.push({ word: { text: "{}", computed: false, tail: false, split: false }, lang, unbound: `xargs or find supplies the script ${name} runs` });
  }
}
/** Inline code loads a file by a literal path: the path (resolved from the directory the code runs in) and the
 *  language it is judged as. `module` names a Python module (judged when it is a local file). */
const INLINE_LOADS: Record<string, Array<{ re: RegExp; lang?: string }>> = {
  js: [
    { re: /(?:\bimport\s*(?:type\s+)?(?:[\w*{}\s,$]+?\s*from\s*)?|\bexport\s*[\w*{}\s,$]*?\s*from\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bnew\s+Worker\s*\(\s*)["'`]((?:\.{1,2}\/|\/)[^"'`]+)["'`]/g },
  ],
  python: [
    { re: /\b(?:run_path|execfile)\s*\(\s*["']([^"']+)["']/g },
    { re: /\b(?:exec|compile)\s*\([^)]*?\bopen\s*\(\s*["']([^"']+)["']/g },
    { re: /\b(?:run_module|import_module|__import__)\s*\(\s*["']([\w.]+)["']/g, lang: "module" },
    { re: /(?:^|[;\n])\s*from\s+([\w.]+)\s+import\b/g, lang: "module" },
    { re: /(?:^|[;\n])\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/g, lang: "module" },
  ],
  ruby: [
    { re: /\b(?:load|require_relative)\s*\(?\s*["']([^"']+)["']/g },
    { re: /\brequire\s*\(?\s*["']((?:\.{1,2}\/|\/)[^"']+)["']/g },
  ],
  perl: [{ re: /\b(?:do|require)\s*\(?\s*["']([^"']+)["']/g }],
  php: [{ re: /\b(?:include|require)(?:_once)?\s*\(?\s*["']([^"']+)["']/g }],
  osascript: [{ re: /\b(?:run|load)\s+script\s+(?:POSIX\s+)?file\s+"([^"]+)"/g }],
};
/** Inline code that loads a file whose path is computed at run time: what runs cannot be read, so it is held. */
const INLINE_LOADS_COMPUTED: Record<string, RegExp> = {
  js: /\bnew\s+Worker\s*\(\s*(?!["'][^"'`$+]*["']\s*[,)])/,
  python: /\b(?:run_path|run_module|import_module|execfile)\s*\(\s*(?!["'][^"']*["']\s*[,)])|\bexec\s*\(\s*(?!["']|(?:compile\s*\(\s*)?open\s*\(\s*["'])/,
  ruby: /\b(?:load|require_relative|require)\b\s*\(?\s*(?!["'(])[\w@$:]/,
  perl: /\b(?:do|require)\b\s*\(?\s*\$/,
  php: /\b(?:include|require)(?:_once)?\s*\(?\s*(?!["'(])\$/,
  osascript: /\b(?:run|load)\s+script\s+(?!"|(?:POSIX\s+)?file\s+")/,
};
/** Record the files inline code `code` for interpreter `lang` loads. A literal path is a script operand, judged like
 *  one on the command line; a computed one is held as unreadable. */
function inlineLoads(lang: string, code: string, found: FoundScript[]): void {
  const family = ["bun", "node", "deno", "tsx", "ts-node"].includes(lang) ? "js" : lang;
  const word = (text: string): LexWord => ({ text, computed: false, tail: false, split: false });
  for (const { re, lang: as } of INLINE_LOADS[family] ?? []) {
    for (const m of code.matchAll(re)) {
      for (const target of as === "module" ? m[1]!.split(",").map((x) => x.trim()).filter(Boolean) : [m[1]!]) {
        found.push(as === "module" ? { word: word(target), lang: "module" } : { word: word(target), lang: family === "js" ? lang : family, load: true });
      }
    }
  }
  if (INLINE_LOADS_COMPUTED[family]?.test(code)) found.push({ word: word(code.slice(0, 40)), lang, unreadable: "inline code loads a file by a computed path" });
}
/** Package managers whose `run <name>` runs a package.json script. */
const PACKAGE_RUNNERS = S("npm", "pnpm", "yarn");
/** `npm|pnpm|yarn run <name>`: the script name, with the directory a `--prefix`/`-C`/`--dir`/`--cwd` names. */
function packageRunOperand(words: LexWord[], p: number, found: FoundScript[]): void {
  let base: string | undefined;
  let i = p + 1;
  for (; i < words.length; i++) {
    const t = words[i]!.text;
    if (words[i]!.computed) break;
    if (/^(?:--prefix|-C|--dir|--cwd)$/.test(t)) { if (words[i + 1] && !words[i + 1]!.computed) base = words[i + 1]!.text; i++; continue; }
    if (/^--(?:prefix|dir|cwd)=/.test(t)) { base = t.slice(t.indexOf("=") + 1); continue; }
    if (t.startsWith("-")) continue;
    break;
  }
  const sub = words[i];
  if (!sub || sub.computed || (sub.text !== "run" && sub.text !== "run-script")) return;
  for (i++; i < words.length && !words[i]!.computed && words[i]!.text.startsWith("-"); i++);
  const name = words[i];
  if (name) found.push({ word: name, lang: "package", ...(base ? { base } : {}) });
}
/** While a substitution body is walked: the command (index in ShellWalk.commands) it builds words for. */
let subOwnerNow: number | undefined;
function visitLine(src: string, depth: number, out: ShellWalk): void {
  if (depth > WALK_MAX_DEPTH) { out.opaque = true; return; }
  out.lines.push(src);
  const lex = lexLine(src);
  if (!lex) { out.opaque = true; return; }
  let feedsShell = false;
  out.writes.push(...lex.writes);
  const argvs = lex.cmds.map(argWords);
  const outIndex: number[] = [];
  argvs.forEach((words, k) => { if (visitArgv(words, depth, false, out, stdinFile(lex.cmds[k]!), lex.loose[k] ?? true)) feedsShell = true; outIndex[k] = out.commands.length - 1; });
  lex.subs.forEach((body, j) => {
    const saved = subOwnerNow;
    const own = lex.subOwner[j] ?? -1;
    subOwnerNow = saved !== undefined ? saved : own >= 0 && outIndex[own] !== undefined ? outIndex[own]! : -1;
    try { visitLine(body, depth + 1, out); } finally { subOwnerNow = saved; }
  });
  if (!feedsShell) return;
  // The line starts a shell that reads stdin: the text it spells for that stdin (heredocs, here-strings, echo and
  // printf arguments) is code that shell runs, so it is read as command lines too. The hold for a stdin shell stays.
  for (const text of lex.stdinTexts) visitLine(text, depth + 1, out);
  for (const words of argvs) {
    const p = words.findIndex((x) => !/^[A-Za-z_]\w*=/.test(x.text));
    const name = p >= 0 ? progName(words[p]!.text) : "";
    if (name === "echo" || name === "printf") visitLine(words.slice(p + 1).filter((x) => !/^-[neE]+$/.test(x.text)).map((x) => x.text).join(" "), depth + 1, out);
  }
}
/** Final round 2 (S031): true when `hash`'s arguments bind a name to a path, so the name no longer says what runs:
 *  bash `-p PATH NAME` (alone or in a cluster such as `-rp`), zsh `NAME=PATH` (and `-d NAME=DIR`). `hash -r`,
 *  `hash -t NAME`, `hash -d NAME` and `hash NAME` only clear, print, forget or look up the program the name already
 *  names. A computed argument could be any of these, so it counts as a mapping. */
function hashRemaps(args: LexWord[]): boolean {
  return args.some((x) => x.computed || x.text.includes("=") || (/^-[A-Za-z]+$/.test(x.text) && x.text.includes("p")));
}
/** Closing pass (S031 parity): the file a simple command's stdin comes from, when its last fd-0 input redirect is a
 *  plain `<` with a literal target that is not a stream (`/dev/stdin`, `/dev/fd/N`, `/proc/…`). Any other last input
 *  redirect (heredoc, here-string, `<&`, `<>`), a computed target, or none at all leaves stdin to the line: null. */
function stdinFile(cmd: LexWord[]): string | null {
  let file: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const x = cmd[i]!;
    if (!x.redirect || !x.text.startsWith("<") || (x.fd && x.fd !== "0")) continue;
    const t = cmd[i + 1];
    file = x.text === "<" && t && !t.redirect && !t.computed && !/^\/(?:dev\/(?:stdin|fd\/)|proc\/)/.test(t.text) ? t.text : null;
  }
  return file;
}
/** Builtins whose bare-name operands are variables they set (`read HOME`, `for PATH in …`, `unset CDPATH`). */
const NAME_SETTERS = new Set(["read", "unset", "for", "select", "getopts", "mapfile", "readarray", "export", "declare", "typeset", "local", "readonly", "vared"]);
/** Record the variables command `words` sets: assignment words before its program (or every word when it has none),
 *  `NAME=value` operands of an assignment builtin, and bare names given to a builtin that sets them. */
function noteAssigns(words: LexWord[], programs: number[]): Array<{ name: string; value: LexWord | null }> {
  const out: Array<{ name: string; value: LexWord | null }> = [];
  const assign = (w: LexWord) => {
    const m = /^([A-Za-z_]\w*)(?:\+?=|\[)/.exec(w.text);
    if (!m) return false;
    const eq = w.text.indexOf("=");
    const value = eq < 0 ? null : { ...w, text: w.text.slice(eq + 1), ...(w.home !== undefined ? { home: w.home.slice(w.home.indexOf("=") + 1) } : {}) };
    out.push({ name: m[1]!, value });
    return true;
  };
  const first = programs.length ? programs[0]! : words.length;
  for (let k = 0; k < first; k++) assign(words[k]!);
  for (const p of programs) {
    const w = words[p]!;
    if (w.computed) continue;
    const name = progName(w.text);
    // `printf -v NAME fmt`: the word after -v is the variable it sets.
    if (name === "printf") { const v = words.findIndex((x, k) => k > p && x.text === "-v"); if (v > 0 && words[v + 1]) out.push({ name: words[v + 1]!.text, value: null }); continue; }
    if (!NAME_SETTERS.has(name)) continue;
    for (const x of words.slice(p + 1)) if (!assign(x) && /^[A-Za-z_]\w*$/.test(x.text)) out.push({ name: x.text, value: null });
  }
  return out;
}
/** Read one simple command; true when it is a shell reading its script from stdin. `fromFile` is the file its stdin
 *  is redirected from (stdinFile): a shell reading that runs the file, never the line's stdin texts. */
function visitArgv(words: LexWord[], depth: number, moreArgs: boolean, out: ShellWalk, fromFile: string | null = null, loose = true): boolean {
  if (depth > WALK_MAX_DEPTH) { out.opaque = true; return false; }
  const { programs, xargs, envSplit, overflow } = programReadings(words);
  if (overflow) out.opaque = true;
  const consumed = new Set<number>();
  let stdin = false;
  /** Script operands this command runs; they get its index once it is pushed below. */
  const found: FoundScript[] = [];
  for (const e of envSplit) {
    for (let k = e.at; k < words.length; k++) consumed.add(k);
    visitLine(e.body, depth + 1, out);
  }
  const assigns = noteAssigns(words, programs);
  const supplied = moreArgs || xargs; // xargs or `find -exec` adds words the text does not show
  for (const p of programs) {
    const w = words[p]!;
    if (w.tail) out.computedProgram = true;
    out.runs.push(w.text);
    const name = progName(w.text);
    // GHSA-6q53: a program run by its path may be a text file (a script with or without a shebang).
    if (!w.computed && w.text.includes("/")) found.push({ word: w, lang: "exec" });
    // `find … -exec {} \;`: the program is each file find names.
    if (moreArgs && w.text.includes("{}")) found.push({ word: w, lang: "exec", unbound: `find or xargs supplies the program ${w.text}` });
    // tee and sponge (moreutils) write stdin to their file operands, like a redirect.
    if ((name === "tee" || name === "sponge") && !w.computed) for (const x of words.slice(p + 1)) if (!x.text.startsWith("-")) out.writes.push(x.text);
    if (SHELL_PROGRAMS.has(name) && !w.computed) {
      if (shellArgv(words, p, depth, consumed, out, found)) {
        // Under xargs the shell's stdin is xargs's business, not the redirect's: the stdin reading stays.
        if (fromFile === null || xargs) stdin = true;
        else if (fromFile !== "/dev/null") { out.runs.push(fromFile); found.push({ word: { text: fromFile, computed: false, tail: false, split: false }, lang: "shell" }); }
      }
    } else if (name === "eval" && !w.computed) {
      let k = p + 1;
      if (words[k]?.text === "--") k++;
      for (let m = p + 1; m < words.length; m++) consumed.add(m);
      visitLine(words.slice(k).map((x) => x.text).join(" "), depth + 1, out);
    } else if ((name === "source" || name === ".") && !w.computed) {
      // `source <(…)`, `. /dev/stdin`: the script is a stream the text need not spell.
      const operand = words[p + 1];
      if (operand) out.runs.push(operand.text);
      if (!operand || /^\/dev\/(?:stdin|fd\/\d+)$/.test(operand.text)) stdin = true;
      else found.push({ word: operand, lang: "shell", pathSearch: "first" }); // bash and zsh's `.` search PATH first
    } else if ((name === "cd" || name === "pushd" || name === "popd") && !w.computed) {
      out.dirs.push(cdTarget(name, words.slice(p + 1)));
      out.dirCmds.push(out.commands.length);
      // A cd in a subshell, a pipeline, the background or a substitution may not move the line's own directory.
      out.dirLoose.push(loose || depth > 0 || moreArgs || xargs);
    } else if (!w.computed && interpreterSpec(name)) {
      interpreterOperands(name, words, p, found, out, supplied);
    } else if (!w.computed && PACKAGE_RUNNERS.has(name)) {
      packageRunOperand(words, p, found);
    } else if ((name === "alias" && words.slice(p + 1).some((x) => x.text.includes("="))) || (name === "hash" && hashRemaps(words.slice(p + 1)))) {
      // An alias (zsh expands aliases in scripts) or a hashed path renames a program for the lines after it, so later
      // program words no longer say what runs.
      out.computedProgram = true;
    } else if (name === "find" && !w.computed) {
      for (let k = p + 1; k < words.length; k++) {
        if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[k]!.text)) continue;
        let j = k + 1;
        for (; j < words.length && words[j]!.text !== ";" && words[j]!.text !== "+"; j++) consumed.add(j);
        visitArgv(words.slice(k + 1, j), depth + 1, true, out);
        k = j;
      }
    }
  }
  out.commands.push({ words, own: words.filter((_, k) => !consumed.has(k)), programs, depth, moreArgs: moreArgs || xargs, ...(subOwnerNow !== undefined ? { owner: subOwnerNow } : {}) });
  const cmd = out.commands.length - 1;
  for (const a of assigns) out.assigns.push({ ...a, cmd });
  // `env -C DIR`, `sudo -D DIR`: the command runs in a directory the walker does not follow.
  const chdir = programs.some((p) => chdirBefore(words, p));
  for (const f of found) {
    const unbound = f.unbound ?? (chdir ? `${progName(words[programs[0]!]!.text)} runs in a directory env -C or sudo -D sets` : supplied && f.word.text.includes("{}") ? `find or xargs supplies the file ${f.word.text}` : undefined);
    out.scripts.push({ ...f, cmd, depth, ...(unbound ? { unbound } : {}) });
  }
  if (stdin) out.stdinShell = true;
  return stdin;
}
/** A shell's arguments read as bash reads them: options (and their operands) first; with `-c` the first non-option
 *  word is the script and the rest are `$0`, `$1`…; without it, no operand (or `-s`) means the script is stdin. */
function shellArgv(words: LexWord[], p: number, depth: number, consumed: Set<number>, out: ShellWalk, found: FoundScript[]): boolean {
  let i = p + 1, hasC = false, fromStdin = false, informational = false, sawShort = false, noexec = false;
  while (i < words.length) {
    const x = words[i]!, t = x.text;
    if (x.computed) {
      // A computed word where an option may stand could be `-c` (or split into `-c 'code'`): unreadable.
      if (x.split || i < words.length - 1) out.computedProgram = true;
      break;
    }
    if (t === "--") { i++; break; }
    if (t === "-") { fromStdin = true; i++; break; }
    // Final round 2 (S031): `--version` or `--help` before any short option prints and exits (bash, zsh, ksh), so
    // stdin is never read as a script. After a short option (`-s --version`) the shells differ, so the stricter
    // reading stays. A `-c` body is still read below as code: over-reading it only adds matches.
    if ((t === "--version" || t === "--help") && !sawShort) informational = true;
    if (t.startsWith("--")) {
      if (t === "--command") hasC = true;
      // `--rcfile f`, `--init-file f`: a startup file the shell runs first (when interactive); judged as a script.
      if (SHELL_LONG_VALUE.has(t) && words[i + 1]) found.push({ word: words[i + 1]!, lang: "shell" });
      i += SHELL_LONG_VALUE.has(t) ? 2 : 1;
      continue;
    }
    if (/^[-+][A-Za-z]+$/.test(t)) {
      // Final round (S031), checked against bash: `+c` runs its operand like `-c`, and every `o`/`O` in a cluster
      // takes the next word as its operand wherever it stands (`-oc pipefail 'body'`, `-ooc a b 'body'`).
      sawShort = true;
      if (t.includes("c")) hasC = true;
      if (t[0] === "-" && t.includes("s")) fromStdin = true;
      // `bash -n f`: syntax check only, the file is never run; a later `+n` turns execution back on.
      if (t.includes("n")) noexec = t[0] === "-";
      i += 1 + (t.match(/[oO]/g)?.length ?? 0);
      continue;
    }
    break;
  }
  const operand = words[i];
  if (hasC) {
    if (operand) { consumed.add(i); visitLine(operand.text, depth + 1, out); }
    return false;
  }
  if (operand) out.runs.push(operand.text);
  if (informational) return false;
  const stdin = fromStdin || !operand || /^\/dev\/(?:stdin|fd\/\d+)$/.test(operand.text);
  // bash (and sh, ksh) look a script name without a slash up on PATH when it is not in the directory; zsh does not.
  const searches = ["bash", "sh", "ksh", "mksh"].includes(progName(words[p]!.text));
  if (!stdin && operand && !noexec) found.push({ word: operand, lang: "shell", ...(searches ? { pathSearch: "fallback" as const } : {}) });
  return stdin;
}
/** A command's words joined for the text-level checks, with separators inside a word blanked so quoted text never
 *  reads as a command boundary. */
function renderWords(words: LexWord[]): string {
  return words.map((x) => x.text.replace(/[;&|()`\n]/g, "_")).join(" ");
}
/** The text forms a mention check tests: the live normalized text, and every command the walker read (bodies
 *  included), one per line, each word as the shell passes it. Extra forms only add matches. */
export function normalForms(command: string): string[] {
  const walk = walkShell(command);
  const rendered = walk.commands.map((c) => renderWords(c.words)).join("\n");
  return [...new Set([normalizeCommand(command), rendered])];
}

// ── SENSITIVE (every tier) ──────────────────────────────────────────────
// Terminal parity: a text session is the terminal. Secrets, doctrine, skills, hooks, settings and dotfiles are governed
// by exactly what governs the terminal: settings.json permissions (the same deny/ask rules load here via
// --setting-sources user), auto mode, and every terminal hook. The guard keeps ONE surface of its own: the text
// channel's authentication (the bridge, its allowlist config and state, and this guard), because changing it
// from a text changes who can text in. The terminal has no equivalent.
/** The text channel's own auth surface. Write/Edit and any Bash mention refused; native reads open, like the terminal. */
const SECRET_PATH_RE = new RegExp([
  String.raw`texting-auth`, String.raw`bridge-config`, String.raw`texting-locked-clis\.json`,
  String.raw`TextingGuard\.hook\.ts`, String.raw`texting-guard-core`, String.raw`Countersign\.ts`,
  String.raw`LIFEOS\/RELAY\/(?!inbox\/)`, String.raw`\/RELAY\/(?:bridge|state|host)\/`,
  // The app launchd starts the bridge under (LIFEOS/RELAY/host): replacing it changes what the text line runs.
  String.raw`LifeOS\\? Relay\.app`, String.raw`RelayHost`,
].join("|"), "i");
/**
 * Words that run the command after them (with their own options and values), plus the reserved words a command may
 * follow. `env claude …` and `command claude …` ran a nested assistant because the
 * check expected `claude` right at a command boundary; every such wrapper is now peeled first.
 */
const DISARM_WRAPPERS = String.raw`(?:(?:\S*\/)?(?:env|command|builtin|exec|nohup|nice|time|timeout|gtimeout|caffeinate|stdbuf|sudo|doas|setsid|xargs|chronic|unbuffer|ionice|arch|script|then|do|else|if|while|until|!|\{)(?:\s+(?:-\S*(?:\s+[^\s;&|()-]\S*)?|\w+=\S*|\d[\w.]*))*\s+)*`;
/** Shell shapes that step outside the guarded process: a nested `claude` (bare, by path, or under a wrapper), LIFEOS_TEXTING_* assignment/unset, `env -i/-u`. */
const DISARM_SHELL_RE = new RegExp(
  String.raw`(?:^|[;&|(\x60\n]\s*)(?:\w+=\S*\s+)*` + DISARM_WRAPPERS + String.raw`(?:\w+=\S*\s+)*(?:\S*\/)?claude(?:\s|$)` +
  String.raw`|LIFEOS_TEXTING_\w*\s*=|(?:^|[\s;&|(])unset\s[^;&|\n]*LIFEOS_TEXTING|(?:^|[\s;&|(])env\s+(?:-\w*[iu]|--ignore-environment|--unset)`,
);
/**
 * P1 batch 2, S031: true when what a Bash line runs cannot be read from its text, so it could be a nested assistant
 * the disarm check cannot see: a program word (any reading) whose file name is computed or globbed (`$c -p`,
 * `${c}`, `$(printf claude)`, `cl?ude`), a computed word where a shell option stands (`bash "$OPT" '…'`), a shell
 * reading its script from stdin (`… | bash`, `bash -s`), or a line the walker cannot read. A computed directory with
 * a literal program (`$(brew --prefix)/bin/jq`, `$HOME/bin/x`) is readable and runs. The caller holds such a line as
 * an escape: the model re-expresses it plainly, or the principal confirms the exact command.
 */
export function computedProgramName(cmd: string): boolean {
  const w = walkShell(cmd);
  return w.opaque || w.stdinShell || w.computedProgram;
}
/** The text readings the disarm and terminal-drive shapes are tested against: the raw line, every command line the
 *  walker read (bodies included) as written and normalized, and the walker's word-level rendering of each command. */
function bashViews(cmd: string): string[] {
  const walk = walkShell(cmd);
  const views = [cmd];
  for (const l of walk.lines) views.push(l, normalizeCommand(l));
  views.push(walk.commands.map((c) => renderWords(c.words)).join("\n"));
  return [...new Set(views)];
}
/** S031: a command the line runs whose program word (any reading) is `claude`, or a disarm shape in any reading. */
function disarms(cmd: string): boolean {
  for (const c of walkShell(cmd).commands) {
    for (const p of c.programs) { const w = c.words[p]!; if (!w.computed && progName(w.text) === "claude") return true; }
  }
  return bashViews(cmd).some((v) => DISARM_SHELL_RE.test(v));
}
/** 4.1.0 (Relay ISA F12): typing into another terminal reaches a session the guard does not cover, which is the
 *  nested-assistant escape by another road: herdr agent/pane input, kitty remote control, tmux send-keys. Reads
 *  (herdr agent list/read, pane read, kitty @ ls/get-text) stay ordinary work. */
const TERMINAL_DRIVE_RE = /\bherdr\b[^;&|\n]*\b(?:agent\s+(?:prompt|send-keys|start|attach)|pane\s+(?:run|send-text|send-keys|input)|(?:workspace|tab)\s+create\b[^;&|\n]*--env|pane\s+split\b[^;&|\n]*--env)\b|\bkitt(?:y|en)\s+@[^;&|\n]*\b(?:send-text|send-key|launch|new-window)\b|\btmux\b[^;&|\n]*\b(?:send-keys|send|new-window|split-window|new-session)\b/;
/** Kept for callers; doctrine is terminal-governed since 4.0.0 and never refused by this guard. */
const DOCTRINE_PATH_RE = /(?:CONSTITUTION|LIFEOS_SYSTEM_PROMPT)\.md|\/CLAUDE\.md|CONFIG\/(?:OPERATIONAL_)?PREFERENCES\.md|\/ALGORITHM\/(?:v\d|LATEST)|DA_IDENTITY\.md|PRINCIPAL_IDENTITY\.md/i;
/** settings.json writes are terminal-governed, except one that would drop this guard's registration. */
const SETTINGS_PATH_RE = /settings(?:\.local)?\.json$/i;
/** 4.2.0 (Relay ISA F16, ISC-178): a Bash write onto any settings file. Reads (cat, jq without a redirect) still run. */
const SETTINGS_BASH_WRITE_RE = /(?:>>?|\btee\b(?:\s+-\w+)*)\s*\S*settings(?:\.local)?\.json\b|\b(?:sed|perl)\b[^;&|\n]*\s-\w*i[^;&|\n]*settings(?:\.local)?\.json\b|\b(?:cp|mv|ln|install|rsync|ditto|sponge|dd|plutil)\b[^;&|\n]*settings(?:\.local)?\.json\b|settings(?:\.local)?\.json\b[^;&|\n]*\b(?:writeFile\w*|write_text|createWriteStream)\b|\b(?:writeFile\w*|write_text|createWriteStream|Bun\.write)\b[^;&|\n]*settings(?:\.local)?\.json\b/i;
/** 4.2.0 (ISC-179): the Relay service's launchd job. Any shell mention of the plist file, or a file-tool write to it, is refused. */
const RELAY_PLIST_RE = /com\.lifeos\.relay[\w.-]*\.plist\b/i;
/** 4.2.0 (ISC-180): launchctl verbs that stop, restart, unload or disable a job. Status reads (print, list) run. */
const LAUNCHCTL_STOP_VERB_RE = /\blaunchctl\b[^;&|\n]*\b(bootout|unload|remove|kill|disable|stop|kickstart)\b([^;&|\n]*)/gi;
/** The domain forms of the current user, which are computed but never name a job. */
const UID_FORM_RE = /\$\(\s*id\s+-[ru]+\s*\)|`\s*id\s+-[ru]+\s*`|\$\{?UID\}?|\$\{?HOME\}?/g;
/** Shell expansion or glob characters: the operand's final spelling is computed at run time. */
const COMPUTED_RE = /[$`*?{]/;
const RELAY_PLIST_NAME = "com.lifeos.relay.plist";
/** 4.2.0 (ISC-180, review round 1): true when a Bash command stops, restarts or unloads the Relay service, including
 *  by a label or plist the guard cannot read literally. Refused: a stop verb naming the Relay label; a stop verb whose
 *  operand is computed (`com.lifeos.${X}relay`, `$L`), since the guard cannot prove it is not Relay; any stop verb in a
 *  command that mentions relay at all (a label set in an earlier segment). Literal other labels still run. */
function stopsRelayService(cmd: string): boolean {
  const forms = [cmd, ...normalForms(cmd)];
  for (const f of forms) {
    LAUNCHCTL_STOP_VERB_RE.lastIndex = 0;
    let any = false;
    for (const m of f.matchAll(LAUNCHCTL_STOP_VERB_RE)) {
      any = true;
      const rest = m[2] ?? "";
      if (/com\.lifeos\.relay\b/i.test(rest)) return true;
      if (COMPUTED_RE.test(rest.replace(UID_FORM_RE, "0"))) return true;
    }
    if (any && /relay/i.test(f)) return true;
  }
  return false;
}
/** 4.2.0 (ISC-179, review round 1): a Bash operand under LaunchAgents/ whose file name is a glob or expansion that
 *  could spell the Relay plist (`com.lifeos.rel*.plist`, `*.plist`, `$P`), or a removal or bulk rewrite of the
 *  LaunchAgents directory itself. Literal other plists still run. */
function touchesRelayPlistComputed(cmd: string): boolean {
  for (const f of [cmd, ...normalForms(cmd)]) {
    for (const m of f.matchAll(/LaunchAgents\/([^\s;&|<>()'"]*)/g)) {
      const name = (m[1] ?? "").replace(UID_FORM_RE, "0");
      const at = name.search(COMPUTED_RE);
      if (at >= 0 && RELAY_PLIST_NAME.startsWith(name.slice(0, at).toLowerCase())) return true;
    }
    if (/\b(?:rm|mv|unlink|trash|rmdir)\b[^;&|\n]*LaunchAgents\/?(?=$|[\s;&|)'"])/.test(f)) return true;
    if (/\bfind\b[^;&|\n]*LaunchAgents\b[^;&|\n]*\s-(?:delete|exec|execdir|ok)\b/.test(f)) return true;
  }
  return false;
}
/** A path segment after Library/ that is, or could glob to, LaunchAgents (`L*`, `Launch?gents`, `*`). */
function mentionsLaunchAgents(f: string): boolean {
  if (/LaunchAgents/i.test(f)) return true;
  for (const m of f.matchAll(/Library\/([^\s\/;&|<>()'"]*)/g)) {
    const seg = (m[1] ?? "").replace(UID_FORM_RE, "0");
    const at = seg.search(COMPUTED_RE);
    if (at >= 0 && "launchagents".startsWith(seg.slice(0, at).toLowerCase())) return true;
  }
  return false;
}
/** The session's working directory is LaunchAgents, or under it, so a bare operand names a file there. */
function cwdInLaunchAgents(cwd: string | undefined): boolean {
  if (!cwd) return false;
  return [cwd, realOrSelf(cwd)].some((c) => /\/Library\/LaunchAgents(?:\/|$)/i.test(c));
}
/** A verb that can delete, move, overwrite or rewrite a file through its operands. */
const MUTATE_VERB_RE = /(?:^|[\s(`])(?:sudo\s+)?(?:rm|mv|unlink|trash|rmdir|cp|ln|install|rsync|ditto|tee|truncate|shred|chmod|chflags|xattr|plutil|defaults|sed|perl|dd|touch|sponge)\b/;
/** 4.2.0 (ISC-179, review round 2): the plist reached through a directory change. `cd ~/Library/LaunchAgents && rm c*`
 *  never spells `LaunchAgents/<name>`, and a `cd` in an earlier Bash call leaves the session's cwd there. Inside a
 *  LaunchAgents context (the command names that directory, the cwd is in it, or a `cd` target is computed), any
 *  mutating verb with a glob or expansion operand, any redirect to a computed name, and any `find` that deletes or
 *  executes is refused, since the guard cannot prove the operand is not the Relay plist. */
function touchesRelayPlistViaCwd(cmd: string, cwd: string | undefined): boolean {
  for (const f of [cmd, ...normalForms(cmd)]) {
    const ctx = mentionsLaunchAgents(f) || cwdInLaunchAgents(cwd) || /(?:^|[\s;&|(])(?:cd|pushd)\s+[^;&|\n]*[$`*?{]/.test(f.replace(UID_FORM_RE, "0"));
    if (!ctx) continue;
    for (const seg of f.split(/&&|\|\||[;&|\n]/)) {
      const t = seg.replace(UID_FORM_RE, "0");
      if (MUTATE_VERB_RE.test(t) && COMPUTED_RE.test(t)) return true;
      if (/>>?\s*[^\s]*[$`*?{]/.test(t)) return true;
      if (/\bfind\b[^\n]*\s-(?:delete|exec|execdir|ok|okdir)\b/.test(t)) return true;
    }
  }
  return false;
}
/** A process-kill pattern that names the Relay bridge or its runtime. */
const RELAY_PROC_RE = /relay|bridge|textus|imsg|lifeos|\bbun\b/i;
/** 4.2.0 (ISC-180, review round 2): the Relay job stopped by signal instead of launchctl. Refused: pkill/killall whose
 *  pattern names the bridge, its runtime or is computed, and a `kill` whose PID comes from a process lookup that does.
 *  A literal PID is the named computed-target residual (ISC-40). */
function killsRelayProcess(cmd: string): boolean {
  for (const f of [cmd, ...normalForms(cmd)]) {
    for (const seg of f.split(/&&|\|\||[;&\n]/)) {
      const t = seg.replace(UID_FORM_RE, "0");
      const pk = t.match(/(?:^|[\s(`])(?:sudo\s+)?(?:pkill|killall)\b(.*)$/);
      if (pk && (RELAY_PROC_RE.test(pk[1] ?? "") || COMPUTED_RE.test(pk[1] ?? ""))) return true;
    }
    if (/(?:^|[\s(`;&|])(?:sudo\s+)?kill\b/.test(f) && /\b(?:pgrep|pidof|lsof|ps|launchctl)\b/.test(f) && RELAY_PROC_RE.test(f)) return true;
  }
  return false;
}
/** The settings keys that decide whether hooks run in a session: the registration itself, the kill switches, and
 *  any env override of the texting markers (which would leave the hook unarmed). */
function hookRelevant(settings: unknown): string {
  const s = (settings ?? {}) as Record<string, unknown>;
  const env = (s.env ?? {}) as Record<string, unknown>;
  const texting = typeof env === "object" && env ? Object.fromEntries(Object.entries(env).filter(([k]) => /^LIFEOS_TEXTING/i.test(k)).sort()) : {};
  // A non-object `hooks` value registers nothing (the harness reads hooks only from an object), so it compares as absent.
  // Any object, an empty one or an array included, compares by its full content: fail closed.
  const hooks = typeof s.hooks === "object" && s.hooks !== null ? s.hooks : null;
  return JSON.stringify([hooks, s.disableAllHooks ?? null, s.allowManagedHooksOnly ?? null, texting]);
}
/** A Claude Code settings file: `.claude/settings(.local).json` anywhere, or the install's own config root. */
function isClaudeSettingsPath(p: string): boolean {
  const abs = expandHome(p.trim());
  // A file not yet created has no realpath; its parent's realpath catches a symlinked directory that leads to .claude.
  let viaParent = abs;
  try { viaParent = join(realpathSync(dirname(abs)), basename(abs)); } catch { /* parent absent too */ }
  for (const f of new Set([abs, realOrSelf(abs), viaParent])) {
    if (/(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i.test(f)) return true;
    if (f.startsWith(`${claudeDir()}/`) && SETTINGS_PATH_RE.test(f)) return true;
  }
  return false;
}
/** True when a file-tool call on a Claude settings file would change what runs as a hook. Unknowable → true (fail closed).
 *  An absent file compares as `{}` (review round 1): creating settings.local.json with hooks or disableAllHooks is a
 *  registration change, since the harness merges every settings file it finds. An edit whose old_string is not in the
 *  file cannot land, so it is not a change. */
function changesHookRegistration(toolName: string, toolInput: Record<string, unknown> | undefined, p: string): boolean {
  const abs = realOrSelf(expandHome(p.trim()));
  let current = "";
  if (existsSync(abs)) { try { current = readFileSync(abs, "utf8"); } catch { return true; } }
  let next: string;
  if (toolName === "Write") next = String(toolInput?.content ?? "");
  else if (toolName === "Edit" || toolName === "MultiEdit") {
    const edits = toolName === "Edit" ? [toolInput ?? {}] : (Array.isArray(toolInput?.edits) ? toolInput!.edits as Array<Record<string, unknown>> : null);
    if (!edits) return true;
    next = current;
    for (const e of edits) {
      const from = String(e.old_string ?? ""), to = String(e.new_string ?? "");
      if (!from) return true;
      if (!next.includes(from)) return false; // the tool refuses an edit it cannot match; nothing is written
      next = e.replace_all ? next.split(from).join(to) : next.replace(from, () => to);
    }
  } else return true;
  let before: unknown = {}, after: unknown;
  try { if (current.trim()) before = JSON.parse(current); } catch { return true; }
  try { after = next.trim() ? JSON.parse(next) : {}; } catch { return true; }
  return hookRelevant(before) !== hookRelevant(after);
}

/** Auth-surface directories (kept for sweepsSecretDir; reads of them are no longer refused). */
function secretDirs(cfg?: GuardConfig): string[] {
  const h = HOME();
  const out: string[] = [];
  // Deny side: the install's own LIFEOS is added to the HOME-profile one, never swapped for it, so a relocated
  // install's bridge is covered and the home profile's stays covered. Extra secret dirs only tighten.
  for (const L of new Set([lifeosDir(), join(claudeDir(), "LIFEOS"), join(h, ".claude", "LIFEOS")])) out.push(join(L, "RELAY", "bridge"), join(L, "RELAY", "host"), join(L, "USER", "RELAY", "state"));
  out.push(join(h, "Applications", "LifeOS Relay.app"));
  if (cfg?.stateDir) out.push(cfg.stateDir);
  return [...new Set(out.flatMap((d) => pathForms(d)))];
}
/** The spellings one directory can have: as given, realpathed, and without macOS's /private prefix. */
function pathForms(d: string): string[] {
  const a = stripSlash(d), b = stripSlash(realOrSelf(a));
  return [...new Set([a, b, a.replace(/^\/private(?=\/)/, ""), b.replace(/^\/private(?=\/)/, "")])];
}
/** True when `p` (expanded, realpathed) is a proper ancestor of a secret dir — e.g. Grep over ~ or over the WORK parent. */
export function sweepsSecretDir(p: string, cfg?: GuardConfig): boolean {
  const raw = stripSlash(expandHome(p.trim()));
  const cands = new Set([raw, stripSlash(realOrSelf(raw))]);
  if (raw === "" || raw === "." ) cands.add(stripSlash(realOrSelf(process.cwd())));
  for (const c of cands) for (const d of secretDirs(cfg)) if (d.startsWith(`${c}/`)) return true;
  return false;
}
export function touchesSecret(s: string, cfg?: GuardConfig): boolean {
  const ns = normalForms(s);
  if (ns.some((n) => SECRET_PATH_RE.test(n))) return true;
  if (cfg?.stateDir) {
    const h = HOME();
    const forms = new Set<string>();
    for (const sd of pathForms(cfg.stateDir)) {
      forms.add(sd);
      if (h && sd.startsWith(h)) { forms.add(sd.replace(h, "~")); forms.add(sd.replace(h, "$HOME")); }
    }
    for (const f of forms) if (ns.some((n) => n.includes(f))) return true;
    // a path operand that resolves INTO the state dir (symlink, relative, `..`) — for native tool paths
    for (const real of pathForms(expandHome(s.trim()))) for (const f of forms) if (real === f || real.startsWith(`${f}/`)) return true;
  }
  return false;
}
/**
 * The path the kernel reaches for `p`: the deepest existing ancestor realpathed (every symlink in it
 * dereferenced), the not-yet-existing tail appended as spelled. A Bash write names its target by a
 * spelling that need not exist yet (`cp x alias/new`), so realOrSelf on the whole path misses it.
 */
function canonicalTarget(p: string): string { return physicalPath(p); }
/**
 * Final round (S029): every directory a write to `abs` could be judged to land in. The kernel's reading
 * (physicalPath: `alias/..` steps to the alias target's parent) and the lexical reading (`..` folded first, as
 * the live guard judged it) can name different directories, and the guard only tightens, so both are checked:
 * `state/link/../new.json` stays refused as the live guard refused it, and `MEMORY/../STATE/x` through a
 * symlinked MEMORY is checked where the kernel puts it too.
 */
function targetReadings(abs: string): string[] {
  return [...new Set([physicalPath(abs), writeTargetPath(abs), canonicalLexical(abs)])];
}
/** The live guard's reading: `..` folded lexically, then the deepest existing ancestor realpathed. */
function canonicalLexical(abs: string): string {
  let cur = resolve(abs);
  const tail: string[] = [];
  for (;;) {
    try { return join(realpathSync(cur), ...tail.reverse()); } catch { /* not there yet */ }
    const up = dirname(cur);
    if (up === cur) return resolve(abs);
    tail.push(basename(cur));
    cur = up;
  }
}
/**
 * Round 1 review (S029): `p` (absolute) resolved the way the kernel opens it: every existing component through
 * realpath, left to right, so `alias/..` steps to the physical parent of the alias's target (`/var/..` is
 * `/private` on macOS), and the first missing component ends resolution with the rest joined as spelled. Walking
 * up from the leaf with dirname folded `..` lexically first and judged the wrong directory. It stops at a dangling
 * symlink (the link's own path), which is what deletesOnlyScratch and maySameFile need: `rm link` removes the link.
 * writeTargetPath below is the one that matches the shared resolver's realPathOf.
 */
export function physicalPath(p: string): string {
  const segs = p.split("/").filter(Boolean);
  let cur = "/";
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s === ".") continue;
    if (s === "..") { cur = dirname(cur); continue; }
    const next = join(cur, s);
    try { cur = realpathSync(next); } catch { return resolve(next, ...segs.slice(i + 1)); }
  }
  return cur;
}
/**
 * GHSA-vq2x-mfvv-x24f (credit @drpaulobernardy): the file a write through `p` creates. physicalPath stops at a
 * dangling symlink, so `echo x > alias` with `alias -> …/RELAY/state/new.json` was judged where the link sits. Here
 * a dangling link is replaced by the target it names (up to `hops` links in a row, the kernel's own limit) and
 * resolution goes on from there. A line-for-line port of realPathOf (hooks/lib/shell-paths.ts), restated because
 * this module imports node builtins only (Relay ISC-34); a parity test pins the two together.
 */
export function writeTargetPath(p: string, hops = 40): string {
  const segs = p.split("/").filter(Boolean);
  let cur = "/";
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s === ".") continue;
    if (s === "..") { cur = dirname(cur); continue; }
    const next = join(cur, s);
    try { cur = realpathSync(next); } catch {
      let link: string | null = null;
      try { if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next); } catch { link = null; }
      if (link !== null && hops > 0) return writeTargetPath([isAbsolute(link) ? link : `${cur}/${link}`, ...segs.slice(i + 1)].join("/"), hops - 1);
      return resolve(next, ...segs.slice(i + 1));
    }
  }
  return cur;
}
/**
 * True when some word of a Bash command, read as a path from `cwd`, lands in or on an auth-surface
 * directory once symlinks are followed. touchesSecret matches spellings; an alias (`ln -s
 * …/RELAY/bridge /tmp/x; cp payload /tmp/x/config.json`) spells nothing it knows (LOSIntegrity
 * 2026-10-13). Every word is a candidate operand: over-reading costs a
 * refused texted call, under-reading lets a text rewrite its own authentication.
 */
export function bashOperandTouchesSecret(cmd: string, cfg: GuardConfig | undefined, cwd?: string): boolean {
  const dirs = secretDirs(cfg);
  const base = cwd || process.cwd();
  const words = normalForms(cmd).flatMap((n) => n.replace(/['"]/g, "").split(/[\s;&|()<>]+/));
  const lands = (path: string): boolean => {
    const abs = expandHome(path);
    for (const target of targetReadings(abs.startsWith("/") ? abs : `${base}/${abs}`)) {
      for (const form of pathForms(target)) {
        if (dirs.some((d) => form === d || form.startsWith(`${d}/`))) return true;
      }
    }
    return false;
  };
  for (const raw of new Set(words)) { // each spelling once: the forms repeat most words
    // `--target-directory=DIR`, `VAR=DIR`: the value is the operand.
    const word = raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : raw;
    if (!word || /^-/.test(word)) continue;
    const open = word.search(/[$`*?\u0001]/);
    if (open < 0) { if (lands(word)) return true; continue; }
    // Final round 2 (S029): a word with an unreadable part (`link/$NAME`, `link/*`, a computed part) still names the
    // directory spelled before that part, and a file written there is in that directory: `link/` is judged. A
    // COMPUTED_MARK may also be a literal U+0001 in the command, a file-name byte the kernel opens as spelled, so a
    // word holding one is judged as spelled too. Skipping such words let `cp x link/<U+0001>new.json` through.
    const dir = word.slice(0, word.lastIndexOf("/", open) + 1);
    if (dir && lands(dir)) return true;
    if (word.includes(COMPUTED_MARK) && !/[$`*?]/.test(word) && lands(word)) return true;
  }
  return false;
}
/**
 * P1 batch 2, S029: true when a file tool's path lands in or on an auth-surface directory once every symlink in
 * its deepest existing ancestor is followed. realOrSelf returns a not-yet-existing file's path unchanged, so a
 * Write of a NEW file under a symlinked alias of the bridge or state dir was judged by the alias spelling alone.
 * A relative path resolves from the session cwd, as the tool resolves it.
 */
export function fileTargetTouchesSecret(p: string, cfg: GuardConfig | undefined, cwd?: string): boolean {
  if (!p) return false;
  const dirs = secretDirs(cfg);
  // Final round (S029): the path as given and trimmed. A leading or trailing space is part of a file name the tool
  // opens (` alias/new.json` is the entry " alias"), so trimming alone judged a different path.
  for (const spelled of new Set([p, p.trim()])) {
    if (!spelled) continue;
    const abs = expandHome(spelled);
    for (const target of targetReadings(abs.startsWith("/") ? abs : `${cwd || process.cwd()}/${abs}`)) {
      if (touchesSecret(target, cfg)) return true;
      if (pathForms(target).some((form) => dirs.some((d) => form === d || form.startsWith(`${d}/`)))) return true;
    }
  }
  return false;
}
export function touchesDoctrine(s: string): boolean { return normalForms(s).some((n) => DOCTRINE_PATH_RE.test(n)); }
/** Back-compat name used by the bridge's Probe: the auth surface. */
export function touchesSensitivePath(s: string, cfg?: GuardConfig): boolean { return touchesSecret(s, cfg); }

const NATIVE_READ_TOOLS = new Set(["Read", "Grep", "Glob"]);
const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * The Relay send tools. Running one is a message, held by the send rules below like any send (P11), never a change
 * to the text channel's auth surface (2026-10-26: every `bun ~/.claude/LIFEOS/RELAY/bridge/send.ts …` from a text,
 * the Send intent's own command, was refused as auth-surface, so the DA could not text a Ring 1 group or anyone else).
 */
const RELAY_SEND_TOOLS = ["send.ts", "voice-send.ts"];
function relaySendToolPaths(): Set<string> {
  const out = new Set<string>();
  for (const L of new Set([lifeosDir(), join(claudeDir(), "LIFEOS"), join(HOME(), ".claude", "LIFEOS")])) {
    for (const f of RELAY_SEND_TOOLS) for (const form of pathForms(join(L, "RELAY", "bridge", f))) out.add(form);
  }
  return out;
}
/**
 * The line with each literal `bun <bridge>/send.ts` or `voice-send.ts` program path replaced by a neutral word, for
 * the auth-surface checks only. A path is replaced only when every spelling of it in the line is such a run and the
 * line writes none of them, so `bun …/send.ts x; cp y …/send.ts` is judged as written. An unreadable line is unchanged.
 */
export function maskRelaySendRuns(cmd: string): string {
  const walk = walkShell(cmd);
  if (walk.opaque || walk.stdinShell || walk.computedProgram) return cmd;
  const tools = relaySendToolPaths();
  const runs = new Map<string, number>();
  for (const c of walk.commands) {
    if (c.programs.length !== 1) continue;
    const p = c.programs[0]!;
    const prog = c.words[p], script = c.words[p + 1];
    if (!prog || !script || prog.computed || script.computed || progName(prog.text) !== "bun") continue;
    const abs = expandHome(script.text);
    if (!abs.startsWith("/") || !pathForms(abs).some((f) => tools.has(f))) continue;
    runs.set(script.text, (runs.get(script.text) ?? 0) + 1);
  }
  let out = cmd;
  for (const [text, n] of runs) {
    if (cmd.split(text).length - 1 !== n || walk.writes.includes(text)) return cmd;
    out = out.split(text).join("relay-send-tool");
  }
  return out;
}

/** Why a tool call is SENSITIVE (writes the text channel's auth surface or steps outside the guard), or undefined. */
export function sensitiveReason(toolName: string, toolInput: Record<string, unknown> | undefined, cfg: GuardConfig, cwd?: string): string | undefined {
  if (toolName === "Agent" && toolInput?.isolation) return "disarm"; // a worktree/remote sub-agent leaves the guarded process tree
  if (toolName === "Bash") {
    const cmd = toolInput?.command;
    if (typeof cmd !== "string") return undefined;
    if (disarms(cmd)) return "disarm";
    if (bashViews(cmd).some((v) => TERMINAL_DRIVE_RE.test(v))) return "disarm";
    const surface = maskRelaySendRuns(cmd);
    if (touchesSecret(surface, cfg)) return "auth-surface";
    if (bashOperandTouchesSecret(surface, cfg, cwd)) return "auth-surface";
    const norms = normalForms(cmd);
    if (RELAY_PLIST_RE.test(cmd) || norms.some((n) => RELAY_PLIST_RE.test(n))) return "relay-service";
    if (touchesRelayPlistComputed(cmd)) return "relay-service";
    if (touchesRelayPlistViaCwd(cmd, cwd)) return "relay-service";
    if (stopsRelayService(cmd)) return "relay-service";
    if (killsRelayProcess(cmd)) return "relay-service";
    if (SETTINGS_BASH_WRITE_RE.test(cmd) || norms.some((n) => SETTINGS_BASH_WRITE_RE.test(n))) return "hook-registration";
    return undefined;
  }
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const p = String(toolInput?.file_path ?? toolInput?.notebook_path ?? "");
    if (touchesSecret(p, cfg) || touchesSecret(realOrSelf(expandHome(p)), cfg)) return "auth-surface";
    if (fileTargetTouchesSecret(p, cfg, cwd)) return "auth-surface";
    if (RELAY_PLIST_RE.test(p) || RELAY_PLIST_RE.test(realOrSelf(expandHome(p)))) return "relay-service";
    if (isClaudeSettingsPath(p) && changesHookRegistration(toolName, toolInput, p)) return "hook-registration";
    if (SETTINGS_PATH_RE.test(p)) {
      // Unregistering this guard from a text is the one settings edit refused; everything else is the terminal's call.
      const removed = String(toolInput?.old_string ?? "");
      const written = toolName === "Write" ? String(toolInput?.content ?? "") : String(toolInput?.new_string ?? "");
      if (/TextingGuard/.test(removed) && !/TextingGuard/.test(written)) return "auth-surface";
      if (toolName === "Write" && !/TextingGuard/.test(written)) return "auth-surface";
    }
    return undefined;
  }
  return undefined;
}

// ── SENDS (every tier) ──────────────────────────────────────────────────
// 4.0.0: only messages to people are sends (P11: the terminal asks before those). An HTTP call to an API is
// ordinary work, same as the terminal; what governs it is the auto-mode judge and the native permission rules.
interface Rule { re: RegExp; reason: string; /** F52: a finer name than reason, for the scope check */ tag?: string }
const SEND_RULES: Rule[] = [
  { re: /\bgmail\.ts(?:\s+--account(?:\s+|=)\S+)*\s+(?:drafts\s+send|send|reply|forward)\b|\baws\s+sesv?2?\s+send(?:-raw)?-email\b|\bsendmail\b|(?:^|[;&|]\s*)mail\s+-s\b|\bmailto:/, reason: "send" },
  { re: /\bSendText\b|\btwilio\b|\bsend\.ts\b|\btell\s+(?:application|app)\s+"?Messages\b/i, reason: "send" },
  { re: /\bDiscordCli\.ts\s+send\b|discord(?:app)?\.com\/api\/webhooks|\bLinkedInComment\.ts\b|\bpost\.ts\b|\bBroadcast\b|\b_BROADCAST\b|\bxurl\b[^|;&\n]*\b(?:-X\s*POST|--method\s*POST|-d\b)/i, reason: "send" },
  { re: /\bslack\b[^|;&\n]*\b(?:send|post|chat\.postMessage)\b/i, reason: "send" },
];
/** A send tool's name can appear as an operand or pattern in a read-only command. */
// Exclude bat because `bat --pager <cmd>` runs the pager command even without a terminal (Relay F50).
const READ_ONLY_PROGRAMS = new Set(["rg", "grep", "egrep", "fgrep", "ls", "eza", "cat", "head", "tail", "wc", "file", "stat"]);
function readsOnly(c: WalkCommand): boolean {
  if (c.moreArgs || !c.programs.length) return false;
  if (c.programs.some((p) => c.words[p]!.computed || !READ_ONLY_PROGRAMS.has(progName(c.words[p]!.text)))) return false;
  // rg --pre runs a program on every file, and --hostname-bin runs one to fill a hyperlink.
  return !c.words.some((w) => /^--(?:pre(?:-glob)?|hostname-bin)(?:=|$)/.test(w.text));
}
/** A line that only searches, lists or prints files can mention an ask-first action as search text.
 *  Treating that text as an action can consume the hold intended for the actual send or publish command. */
function readsOnlyLine(cmd: string): boolean {
  const walk = walkShell(cmd);
  // A variable set on the line (PAGER=, RIPGREP_CONFIG_PATH=) can make a reader run something, so the line is judged as usual.
  // A line that writes a file (`cat /dev/null > ./deploy.sh`) is not a search, whatever programs it runs.
  if (walk.opaque || walk.stdinShell || walk.computedProgram || !walk.commands.length || walk.assigns.length || walk.writes.length) return false;
  return walk.commands.every(readsOnly);
}
export function isSendCommand(command: string): boolean {
  const norms = normalForms(command);
  if (!SEND_RULES.some((r) => r.re.test(command) || norms.some((n) => r.re.test(n)))) return false;
  const walk = walkShell(command);
  if (walk.opaque || walk.stdinShell || walk.computedProgram) return true;
  // A readable line is a send only when some command other than a read-only one names a send in its own words.
  return walk.commands.some((c) => {
    if (readsOnly(c)) return false;
    const own = renderWords(c.own);
    return SEND_RULES.some((r) => r.re.test(own) || normalForms(own).some((n) => r.re.test(n)));
  });
}

/** Any address named anywhere in a send (egressCheck, trustedRelaySend's backstop). GHSA-vh65-rm69-7wgh (credit
 *  @drpaulobernardy): the ASCII `\w` missed `josé@example.com`, NFD `jose` + U+0301 and IDN domains, so a foreign address
 *  in `--reply-to` or the body never counted. Unicode letters, marks and numbers now count too: a strict superset of
 *  the old classes, so it only adds offenders. EMAIL_EXACT and the angle-address form stay ASCII on purpose: a
 *  recipient that fails them is unowned, which already asks. */
const EMAIL_RE = /[\p{L}\p{M}\p{N}_.+-]+@[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)+/gu;
const PHONE_RE = /(?<![\w.])(?:\+\d{8,15}|\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})(?![\w.])/g;

/** E.164 form of a phone number. A bare 10-digit NANP number gains the US country code.
 *  Numbers beginning with `+` retain their country code. Same rule as normalizeHandle in LIFEOS/RINGS/policy.ts,
 *  restated because this module imports node builtins only (ISC-34); a parity test pins the two together. */
export function normalizeNumber(s: string): string {
  const t = s.trim();
  const digits = t.replace(/\D/g, "");
  if (!t.startsWith("+") && digits.length === 10) return `+1${digits}`;
  return `+${digits}`;
}
export interface EgressResult { ok: boolean; reason?: string; offenders?: string[] }

/** Recipients of a send that are not the principal's own channels. 4.0.0: hosts are no longer offenders (terminal parity). */
export function egressCheck(command: string, cfg: GuardConfig, isSend: boolean): EgressResult {
  const offenders: string[] = [];
  if (isSend) {
    const emails = new Set(cfg.ownChannels.emails.map((e) => e.toLowerCase()));
    const numbers = new Set(cfg.ownChannels.numbers.map(normalizeNumber));
    for (const norm of normalForms(command)) {
      for (const m of norm.matchAll(EMAIL_RE)) if (!emails.has(m[0].toLowerCase())) offenders.push(`email:${m[0]}`);
      for (const m of norm.matchAll(PHONE_RE)) if (!numbers.has(normalizeNumber(m[0]))) offenders.push(`number:${normalizeNumber(m[0])}`);
    }
  }
  const uniq = [...new Set(offenders)];
  return uniq.length ? { ok: false, reason: "non-owned destination", offenders: uniq } : { ok: true };
}

/** Options that name a send's recipients, in `--to x` or `--to=x` form. */
const RECIPIENT_FLAGS = new Set(["--to", "--cc", "--bcc", "--recipient", "--recipients", "--number", "--phone", "--user", "--channel"]);
/** Send options whose next word is a value that never names a recipient (gmail.ts, send.ts, mail). A computed word
 *  is accepted only in one of these value slots: anywhere else it could expand to `--cc` and add a recipient. */
const SEND_VALUE_FLAGS = new Set(["--subject", "--body", "--body-file", "--from", "--reply-to", "--reply-to-id", "--in-reply-to", "--references", "--thread-id", "--attach", "--account", "--message", "--text", "--image", "--origin", "--title", "--file", "-s", "-m"]);
const EMAIL_EXACT = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)+$/;
const PHONE_EXACT = /^(?:\+\d{8,15}|\+?1?[.-]?\d{3}[.-]?\d{3}[.-]?\d{4})$/;
/**
 * P1 batch 2, S030: true only when every send command the line runs names its recipients, and every one is a literal
 * owned channel. Recipients are the values of the recipient options and the first operand of the Relay `send.ts`.
 * A recipient that is computed (`$RCPT`, `$(…)`), a name, a list with an unreadable member, or no recipient found at
 * all is unresolved, so the send asks first. Before this, any owned address anywhere in the command (a
 * `--body "cc me"`) waived the question for a recipient the guard never read.
 *
 * Fix round 2: the commands come from walkShell(), so a send inside `bash -c '…'`, `eval`, `env -S` or `find -exec`
 * is judged on its own words, and the shell's trailing words (`$0`, `$1`, an outer `--to`) bind to nothing. A
 * computed word outside a known value slot, an unquoted (splitting) computed value, and arguments that xargs or
 * find adds all leave the recipients unresolved.
 */
/**
 * The recipient word of a Relay `send.ts` call, given the words after `send.ts`, or null when it cannot be read.
 * Mirrors LIFEOS/RELAY/bridge/send.ts parseSendArgs (restated: this module imports node builtins only, ISC-34):
 * the first `--origin` and its value are dropped, then every `--md`, then the first `--image` and its value (a
 * second `--image` is a usage error, so nothing is sent), and the first word left is the number.
 */
function sendTsRecipient(args: LexWord[]): LexWord | null {
  const lit = (w: LexWord | undefined, t: string) => !!w && !w.computed && w.text === t;
  const originAt = args.findIndex((w) => lit(w, "--origin"));
  const valueSlots = new Set<number>();
  if (originAt >= 0) valueSlots.add(originAt + 1);
  const rest = args.map((w, k) => ({ w, k })).filter(({ k }) => originAt < 0 || (k !== originAt && k !== originAt + 1));
  const imageAt = rest.findIndex(({ w }) => lit(w, "--image"));
  if (imageAt >= 0) {
    if (rest.slice(imageAt + 1).some(({ w }) => lit(w, "--image"))) return null;
    const value = rest[imageAt + 1];
    if (value) valueSlots.add(value.k);
  }
  const positional = rest.filter(({ w }, j) => !lit(w, "--md") && !lit(w, "--approved") && (imageAt < 0 || (j !== imageAt && j !== imageAt + 1)));
  const to = positional[0];
  if (!to) return null;
  for (let k = 0; k < to.k; k++) {
    const w = args[k]!;
    if (!w.computed) continue;
    if (!valueSlots.has(k) || w.split) return null;
  }
  return to.w;
}
const MAIL_PROGRAMS = new Set(["mail", "mailx", "sendmail"]);
/**
 * Final round 2 (S030): the recipient words of a `mail`/`mailx` or `sendmail` command, read as their option parsers
 * read argv, or null when they cannot be bound. mail: `-s`/`-r`/`-a`/`-q`/`-S` take a value (attached or the next
 * word, also at the end of a cluster such as `-is subj`), `-c`/`-b` take a recipient list, `E i I n v d F N` are
 * flags, and every operand is a recipient. sendmail: each option is its own word; `-f -F -r -N -R -V -B -L -h` take
 * a value (attached or next), `-i -n -v -U -G -oi -om -oe? -bm -A?` are plain, every operand is a recipient, and
 * `-t` (recipients from the message headers) or any other option leaves them unbound. A computed word outside a
 * value slot, a splitting computed value, or an option after the first operand (a permuting parser reads it) is
 * unbound too.
 */
function mailRecipients(prog: string, args: LexWord[]): LexWord[] | null {
  const to: LexWord[] = [];
  const value = (k: number): boolean => { const v = args[k]; return !!v && !(v.computed && v.split); };
  let i = 0;
  if (prog === "sendmail") {
    for (; i < args.length; i++) {
      const w = args[i]!, t = w.text;
      if (w.computed) return null;
      if (t === "--") { i++; break; }
      if (!t.startsWith("-") || t === "-") break;
      if (/^-[fFrNRVBLh]$/.test(t)) { if (!value(i + 1)) return null; i++; continue; }
      if (/^-[fFrNRVBLh]./.test(t)) continue;
      if (/^-(?:i|n|v|U|G|oi|om|oe[mpqw]|bm|A[mc])$/.test(t)) continue;
      return null;
    }
  } else {
    for (; i < args.length; i++) {
      const w = args[i]!, t = w.text;
      if (w.computed) return null;
      if (t === "--") { i++; break; }
      if (!/^-./.test(t)) break;
      for (let k = 1; k < t.length; k++) {
        const ch = t[k]!;
        if ("EiInvdFN".includes(ch)) continue;
        if (!"sraqScb".includes(ch)) return null;
        const attached = t.slice(k + 1);
        let v: LexWord;
        if (attached) v = { ...w, text: attached };
        else { if (!value(i + 1)) return null; v = args[++i]!; }
        if (ch === "c" || ch === "b") to.push(v);
        break;
      }
    }
  }
  for (; i < args.length; i++) {
    const w = args[i]!;
    if (w.computed || w.text.startsWith("-")) return null;
    to.push(w);
  }
  return to;
}
export function ownRecipientsOnly(command: string, cfg: GuardConfig): boolean {
  const walk = walkShell(command);
  if (walk.opaque || walk.stdinShell) return false;
  const emails = new Set(cfg.ownChannels.emails.map((e) => e.toLowerCase()));
  const numbers = new Set(cfg.ownChannels.numbers.map(normalizeNumber));
  const owned = (w: LexWord): boolean => {
    if (w.computed) return false;
    for (const raw of w.text.split(",")) {
      // Closing pass (S030 parity): `Name <addr>` with a plain display name is the one mailbox gmail.ts's
      // parseAddressList reads as exactly <addr>. Any quote, comment, `@` or other special in the name stays unread.
      const angle = /^[A-Za-z0-9][A-Za-z0-9 ._-]*?\s*<([\w.+-]+@[\w-]+(?:\.[\w-]+)+)>$/.exec(raw.trim());
      const r = angle ? angle[1]! : raw.trim();
      if (!r || /[$`*?{}()<>;&|\\'"\s\u0001]/.test(r)) return false;
      if (EMAIL_EXACT.test(r)) { if (!emails.has(r.toLowerCase())) return false; continue; }
      if (PHONE_EXACT.test(r)) { if (!numbers.has(normalizeNumber(r))) return false; continue; }
      return false;
    }
    return true;
  };
  let sends = 0;
  for (const c of walk.commands) {
    if (!SEND_RULES.some((r) => r.re.test(renderWords(c.own)))) continue;
    sends++;
    if (c.moreArgs) return false;
    const words = c.own;
    const prog = c.programs.length ? words.indexOf(c.words[c.programs[0]!]!) : 0;
    const progWord = prog >= 0 ? words[prog] : undefined;
    if (progWord && !progWord.computed && MAIL_PROGRAMS.has(progName(progWord.text))) {
      // Final round 2 (S030): mail and sendmail take their recipients as operands, not as a recipient option.
      const to = mailRecipients(progName(progWord.text), words.slice(prog + 1));
      if (!to || !to.length || !to.every(owned)) return false;
      continue;
    }
    let recips = 0;
    // Closing pass (S030 parity): when send.ts is itself the program (`./send.ts <number> hi`), it is read from its
    // own word, so its positional number is the recipient, exactly as `bun ./send.ts <number> hi` is read.
    const sendTsIsProgram = !!progWord && /(?:^|\/)send\.ts$/.test(progWord.text);
    for (let i = Math.max(prog, 0) + (sendTsIsProgram ? 0 : 1); i < words.length; i++) {
      const w = words[i]!, t = w.text;
      if (/(?:^|\/)send\.ts$/.test(t) && !w.tail && !w.split) {
        // send.ts, read as its parseSendArgs reads argv (final round, S030: `send.ts --md <own> hi` was asked about):
        // flags anywhere, `--md` alone, the first `--origin` and the first `--image` each with the next word as value,
        // and the first remaining word is the number. A computed word before the number, outside one of those value
        // slots, could itself be a flag or the number; a splitting computed value could add words before it.
        const to = sendTsRecipient(words.slice(i + 1));
        if (!to || !owned(to)) return false;
        recips++;
        break;
      }
      if (w.computed) {
        // A path with a computed directory and a literal file name (`"$HOME/…/gmail.ts"`) is not an option.
        const lit = t.slice(0, t.indexOf(COMPUTED_MARK));
        const eqFlag = /^(--[\w-]+)=/.exec(lit);
        if (!w.split && ((!w.tail && t.includes("/")) || (eqFlag && !RECIPIENT_FLAGS.has(eqFlag[1]!)))) continue;
        return false;
      }
      const eq = t.startsWith("--") ? t.indexOf("=") : -1;
      const flag = eq > 0 ? t.slice(0, eq) : t;
      if (RECIPIENT_FLAGS.has(flag)) {
        const v: LexWord | undefined = eq > 0 ? { ...w, text: t.slice(eq + 1) } : words[++i];
        if (!v || !owned(v)) return false;
        recips++;
        continue;
      }
      if (SEND_VALUE_FLAGS.has(t)) {
        const v = words[i + 1];
        if (v?.computed && v.split) return false;
        i++;
      }
    }
    if (!recips) return false;
  }
  // The whole line reads as a send (isSendCommand) but no single command does: the recipient cannot be bound.
  return sends > 0;
}

/**
 * Relay F36 ISC-432: a text to Ring 1 goes unasked. True only for one literal `bun` run of the
 * bridge's real send.ts (any `cd` beside it), with no `--approved`, no write and no xargs-added words, whose literal
 * recipient is an owned channel, a Ring 1 handle (cfg.trustedHandles), or a `chat:` group thread, and with no other
 * foreign phone or email anywhere in the line. A group is let through here because send.ts reads its members live and
 * refuses unless all are Ring 0 or 1 (ISC-433); `--approved` skips that check, so a send carrying it always asks.
 */
export function trustedRelaySend(command: string, cfg: GuardConfig): boolean {
  if (maskRelaySendRuns(command) === command) return false;
  const walk = walkShell(command);
  if (walk.opaque || walk.stdinShell || walk.computedProgram || walk.writes.length) return false;
  const emails = new Set([...cfg.ownChannels.emails, ...(cfg.trustedHandles ?? []).filter((h) => h.includes("@"))].map((e) => e.toLowerCase()));
  const numbers = new Set([...cfg.ownChannels.numbers, ...(cfg.trustedHandles ?? []).filter((h) => !h.includes("@"))].map(normalizeNumber));
  const tools = relaySendToolPaths();
  let sends = 0;
  for (const c of walk.commands) {
    if (c.programs.length !== 1) return false;
    const p = c.programs[0]!;
    const prog = c.words[p]!;
    if (!prog.computed && progName(prog.text) === "cd") continue;
    const script = c.words[p + 1];
    if (prog.computed || progName(prog.text) !== "bun" || !script || script.computed || c.moreArgs) return false;
    if (!/(?:^|\/)send\.ts$/.test(script.text) || !pathForms(expandHome(script.text)).some((f) => tools.has(f))) return false;
    const args = c.words.slice(p + 2);
    if (args.some((w) => w.text === "--approved")) return false;
    const to = sendTsRecipient(args);
    if (!to || to.computed) return false;
    if (!/^chat:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(to.text)) {
      if (EMAIL_EXACT.test(to.text) ? !emails.has(to.text.toLowerCase()) : !PHONE_EXACT.test(to.text) || !numbers.has(normalizeNumber(to.text))) return false;
    }
    sends++;
  }
  if (sends !== 1) return false;
  for (const norm of normalForms(command)) {
    for (const m of norm.matchAll(EMAIL_RE)) if (!emails.has(m[0].toLowerCase())) return false;
    for (const m of norm.matchAll(PHONE_RE)) if (!numbers.has(normalizeNumber(m[0]))) return false;
  }
  return true;
}

// ── LOCKED: the native-read allowlist ───────────────────────────────────
/**
 * The host a locked WebFetch reaches, read as the fetch reads it (WHATWG URL), or undefined for anything but a plain
 * http(s) URL with no credentials in it. A hand-split host disagreed with the fetch: `http://evil.example\@a.owned.example`
 * read as an owned name while the request went to evil.example (rc review, 2026-12-07).
 */
function lockedFetchHost(toolInput: Record<string, unknown> | undefined): string | undefined {
  let url: URL;
  try { url = new URL(String(toolInput?.url ?? "")); } catch { return undefined; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return undefined;
  return url.hostname.toLowerCase();
}
/**
 * Owned in the strict sense for a LOCKED fetch: a listed domain or a name under one. Never loopback and never an IP
 * literal: the locked tier holds only senders who are not the principal, and loopback is where Pulse and the other
 * unauthenticated local services answer (rc review, 2026-12-07). Never `.local`/RFC1918 either (an attacker.local
 * resolves on the LAN). Takes the host as lockedFetchHost reads it; a trailing `:port` is ignored.
 */
export function isOwnedHostStrict(hostWithPort: string): boolean {
  const host = hostWithPort.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) return false;
  if (host.startsWith("[") || host.includes(":") || /^\d+(?:\.\d+){3}$/.test(host)) return false;
  for (const d of ownedDomains()) if (host === d || host.endsWith(`.${d}`)) return true;
  return false;
}
// The guard checks the first host. Claude Code's WebFetch fetches
// with redirects off and follows one itself only when the new URL keeps the protocol, the port and the host (a leading
// `www.` aside) and carries no credentials; any other redirect comes back to the model as "REDIRECT DETECTED" with the
// new URL, and fetching that is a new WebFetch call this guard judges afresh. So an owned host that redirects to loopback
// or a foreign host cannot carry a locked fetch there. Pinned by texting-guard-locked-fetch.test.ts.
/** True when the call is a native read a LOCKED session may run (sensitive already cleared). */
export function nativeRead(toolName: string, toolInput: Record<string, unknown> | undefined): boolean {
  if (NATIVE_READ_TOOLS.has(toolName) || toolName === "WebSearch") return true;
  if (toolName === "WebFetch") { const host = lockedFetchHost(toolInput); return host !== undefined && isOwnedHostStrict(host); }
  if (toolName === "Bash" && typeof toolInput?.command === "string") return lockedCliRead(toolInput.command);
  return false;
}

// ── LOCKED: the read-only CLI allowlist (3.3.0) ─────────────────────────
// A closed grammar names the exact deterministic read-only invocations a locked session may run, and the
// match consumes the WHOLE command — exact binary, exact tool path under ~/.claude, a subcommand from the
// tool's read set, and arguments from a closed token charset. Bash is still never parsed for read-ness.
// Any shell metacharacter anywhere rejects, so `gcal.ts list; rm -rf ~` never matches (the unlocked-tier
// CONFIRM rules do not run while locked). The lifelog CLI is deliberately absent: transcripts are untrusted
// third-party speech and stay held.
// The release ships NO rows (release review, 2026-12-05). The grammar was built so the principal's own
// locked reads answered; since ISC-84 the principal is unlocked on every text and the locked tier holds only
// senders who are not the principal, so no shipped row may hand such a sender mail, contacts or people reads.
// Every row is a per-install opt-in in the USER zone (LIFEOS/USER/SECURITY/texting-locked-clis.json), which
// also keeps the release free of an inventory of private tools (Fable in-family audit, round 9, 7.52.0 cut).
type LockedCli = { rel: string; subs: ReadonlySet<string>; flags: ReadonlySet<string>; globalFlags?: ReadonlySet<string>; maxPositional: number };
function lockedCliOverlayPath(): string { return join(claudeDir(), "LIFEOS", "USER", "SECURITY", "texting-locked-clis.json"); }
function loadLockedCliOverlay(p: string): LockedCli[] {
  if (!existsSync(p)) return [];
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as { rows?: Array<{ rel: string; subs: string[]; flags: string[]; globalFlags?: string[]; maxPositional: number }> };
    return (j.rows ?? []).filter((r) => typeof r?.rel === "string" && !r.rel.includes("..")).map((r) => ({
      rel: r.rel, subs: new Set(r.subs ?? []), flags: new Set(r.flags ?? []), globalFlags: r.globalFlags ? new Set(r.globalFlags) : undefined, maxPositional: Number(r.maxPositional ?? 0),
    }));
  } catch { return []; }
}
/** The rows the release ships: none. A locked session runs only the rows its install lists. Exported for tests. */
export const SHIPPED_LOCKED_CLIS: readonly LockedCli[] = [];
let lockedCliCache: { path: string; rows: readonly LockedCli[] } | undefined;
/** The shipped rows plus the install's overlay, read once per resolved overlay path (the hook process's env is fixed). */
function lockedClis(): readonly LockedCli[] {
  const p = lockedCliOverlayPath();
  if (lockedCliCache?.path !== p) lockedCliCache = { path: p, rows: [...loadLockedCliOverlay(p), ...SHIPPED_LOCKED_CLIS] };
  return lockedCliCache.rows;
}
const BOOLEAN_FLAGS = new Set(["--json"]);
/** Any of these anywhere in the raw command means it is not a single literal invocation. `~` only as the path prefix. */
const LOCKED_CLI_META = /[;&|`$<>(){}\[\]\\\n\r*?!#%^]/;
/** What an argument may contain once its quotes are stripped: letters (any script), digits, and query punctuation. Never a quote, slash-dot climb, or shell glyph. */
const LOCKED_CLI_ARG = /^[\p{L}\p{N} ._:@+\/,=-]*$/u;
const BUN_BINS = new Set(["bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]);

/** Split on whitespace honouring simple single/double quotes; returns null on an unterminated quote. */
function shellTokens(command: string): string[] | null {
  const out: string[] = []; let cur = ""; let q: string | null = null; let has = false;
  for (const ch of command) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has || cur) out.push(cur); cur = ""; has = false; continue; }
    cur += ch; has = true;
  }
  if (q) return null;
  if (has || cur) out.push(cur);
  return out;
}
/** True when `command` is exactly one allowlisted read-only CLI invocation (whole-command, closed grammar). Exported for tests and the tool map. */
export function lockedCliRead(command: string): boolean {
  const raw = command.trim();
  if (!raw || raw.length > 600 || LOCKED_CLI_META.test(raw)) return false;
  if (/~(?!\/\.claude\/)/.test(raw)) return false; // tilde only as the ~/.claude/ path prefix
  if (/["']~/.test(raw)) return false; // The shell does not expand a quoted tilde.
  const toks = shellTokens(raw);
  if (!toks || toks.length < 3) return false;
  const [bin, path, ...rest] = toks;
  if (!BUN_BINS.has(bin!)) return false;
  const home = HOME();
  const tool = lockedClis().find((t) => path === `~/.claude/${t.rel}` || path === `${home}/.claude/${t.rel}`);
  if (!tool) return false;
  // optional global flags (e.g. gmail --account <name>) may precede the subcommand
  let i = 0;
  while (i < rest.length && rest[i]!.startsWith("--")) {
    const f = rest[i]!;
    if (!tool.globalFlags?.has(f)) return false;
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("-") || !LOCKED_CLI_ARG.test(v) || v.includes("/") || v.includes("..")) return false;
    i += 2;
  }
  const sub = rest[i];
  if (sub === undefined || !tool.subs.has(sub)) return false;
  let positional = 0;
  for (i = i + 1; i < rest.length; i++) {
    const t = rest[i]!;
    if (t.startsWith("--")) {
      if (!tool.flags.has(t)) return false;
      if (BOOLEAN_FLAGS.has(t)) continue;
      const v = rest[++i];
      if (v === undefined || v.startsWith("-") || !LOCKED_CLI_ARG.test(v) || v.includes("..")) return false;
      continue;
    }
    if (t.startsWith("-") || !LOCKED_CLI_ARG.test(t) || t.includes("..")) return false;
    if (++positional > tool.maxPositional) return false;
  }
  return true;
}

// ── CONFIRM (unlocked): the terminal's own ask-first classes ────────────
// 4.0.0: exactly the actions the terminal asks about before running (Permission Boundaries P6 deploy, P7 publish,
// P8 delete, P12 money, P13 publish under his name, P11 sends via SEND_RULES). Service control, ssh, network
// tools, env inspection, interpreters and shell indirection are ordinary terminal work and run.
const CONFIRM_RULES: Rule[] = [
  // deploy
  { re: /\bwrangler\b[^|;&\n]*\b(deploy|publish|versions\s+upload|pages\s+deploy)\b/, reason: "deploy" },
  { re: /\bdeploy\.sh\b|\bbun\s+run\s+deploy\b|\b(?:CfEnv|Airlock)\.ts\s+deploy\b|\bgh\s+workflow\s+run\b/, reason: "deploy" },
  // cf CLI: cf deploy / pages|previews|triggers deploy, workers versions|deployments create,
  // builds create — bare, via bunx, or through Airlock.ts. `deploy-hooks` and `deployments list` are reads.
  { re: /(?:(?<![\w.-])cf|\b(?:CfEnv|Airlock)\.ts)\b[^|;&\n]*\b(?:deploy|versions\s+create|deployments\s+create|builds\s+create)\b(?!-)/, reason: "deploy" },
  // delete / destructive
  { re: /(?:^|[;&|(]\s*|\$\(\s*|`\s*)\s*(?:sudo\s+)?(?:\S*\/)?rm\b|\brmdir\b|\btrash\b|\bshred\b|\bdd\s+(?:if|of)=/, reason: "delete" },
  { re: /\bfind\b[^|;&\n]*\s-delete\b|\btruncate\b/, reason: "delete" },
  { re: /\bgit\b[^|;&\n]*\b(?:branch\s+-D|reset\s+--hard|filter-(?:branch|repo)|clean\s+-[a-z]*f)/, reason: "delete" },
  { re: /\bgh\s+(?:repo|issue|release|pr|gist|secret)\s+delete\b|\bgh\s+api\b[^|;&\n]*(?:-X|--method)\s*DELETE\b/, reason: "delete" },
  { re: /\bwrangler\b[^|;&\n]*\bdelete\b|\bd1\s+execute\b[^|;&\n]*\b(?:DELETE|DROP|TRUNCATE)\b/i, reason: "delete" },
  // cf CLI: any `cf … delete` (workers, d1, r2 buckets/objects incl. bulk-delete, kv, dns, zones, queues, pages…),
  // a D1 time-travel restore, a queue purge, and a destructive statement through d1 query/raw.
  { re: /(?:(?<![\w.-])cf|\b(?:CfEnv|Airlock)\.ts)\b[^|;&\n]*\b(?:delete|time-travel\s+restore|queues\s+purge)\b|\bd1\s+(?:query|raw)\b[^|;&\n]*\b(?:DELETE|DROP|TRUNCATE)\b/i, reason: "delete" },
  // money: Stripe writes (SDK or CLI), orders. Reads (list/retrieve/search) run.
  { re: /\bstripe\b[\s\S]*?\.(?:create|update|del|cancel|capture|confirm|pay|refund|finalizeInvoice|voidInvoice|markUncollectible|resume)\s*\(|\bstripe\s+\S+\s+(?:create|update|delete|cancel|capture|confirm|pay)\b|\bstripe\s+(?:post|delete)\b/i, reason: "spend" },
  // DoorDash: a dd-cli line is spend unless its subcommand is a read or a cart edit, which move no money. The old
  // whole-line match held every search, menu and status read whose --intent text said "order" (one lunch order
  // could raise a hold on each of its reads). Each dd-cli on the line is judged on its own, so a read beside a submit is still held.
  { re: /\bStripe\.ts\b[^|;&\n]*\b(?:charge|refund|payment|create|cancel)\b|\bdd-cli\b(?!(?:\s+--json-output)?\s+(?:order\s+(?:status|history|receipt)|order\s+preview(?![^|;&\n]*--fulfillment)|search|menu|restaurant-item-details|item-details|find-items|find-nearby-stores|find-item-across-retailers|store-details|build-grocery-list|(?:address|payment-method)\s+list|cart\s+(?:list|show|add-items|remove-item)|auth\s+status)(?![\w-]))[^|;&\n]*\b(?:order|checkout|place)\b/i, reason: "spend" },
  // publish
  { re: /\bgit\b[^|;&\n]*\bpush\b/, reason: "publish", tag: "push" },
  { re: /\bnpm\s+publish\b|\bgh\s+release\s+create\b|\bgh\s+gist\s+create\b|\bgh\s+repo\s+(?:create|edit)\b[^|;&\n]*--public\b|\bCreateRelease\b|\bsync-docs\.ts\b/, reason: "publish" },
  { re: /\bPublishVideo\.ts\b|\byoutube\b[^|;&\n]*\b(?:upload|publish)\b|\bSubstack\b/i, reason: "publish" },
  // A share upload sends its link back to the principal (Relay F50, ISC-526).
  // Removing a share or purging them all is still a delete.
  { re: /(?:\bshare\.ts\b|(?:^|[;&|]\s*)share(?=\s))[^|;&\n]*\s--(?:rm|remove|purge)\b/i, reason: "delete" },
  // the sealed store's private identity
  { re: /\bSecrets\.ts\s+(?:unseal|export-identity)\b/, reason: "secrets" },
];

/** Resolved system temp roots. P8 permits deleting regenerable scratch within these roots without a confirmation. */
function scratchRoots(): string[] {
  return [...new Set(["/tmp", tmpdir()].map((d) => stripSlash(physicalPath(d))).filter((d) => d.split("/").length > 2))];
}
const DELETE_PROGRAMS = new Set(["rm", "rmdir", "unlink", "trash"]);
/** Commands a scratch-delete line may also run: none can make a path name another file. */
const SCRATCH_LINE_EXTRAS = new Set(["echo", "printf", "true", ":", "ls", "pwd"]);
/**
 * True when every command the line runs is a delete of literal absolute paths strictly inside a temp root once
 * symlinks are followed, or a harmless extra. The whole-line closed shape keeps `ln -s ~ /tmp/x && rm -rf /tmp/x/`,
 * a wrapper (`sudo rm`), a nested shell, a glob and a computed path held: each could aim the delete outside scratch.
 */
export function deletesOnlyScratch(cmd: string): boolean {
  const walk = walkShell(cmd);
  if (walk.opaque || walk.stdinShell || walk.computedProgram || !walk.commands.length) return false;
  const roots = scratchRoots();
  const inScratch = (t: string) => {
    if (!t.startsWith("/") || /[$`*?\[\]{}~\u0001]/.test(t)) return false;
    const real = stripSlash(physicalPath(t));
    return roots.some((r) => real.startsWith(`${r}/`));
  };
  let deletes = 0;
  for (const c of walk.commands) {
    if (c.depth !== 0 || c.moreArgs || c.programs.length !== 1 || c.programs[0] !== 0) return false;
    const name = progName(c.words[0]!.text);
    if (SCRATCH_LINE_EXTRAS.has(name)) continue;
    if (!DELETE_PROGRAMS.has(name)) return false;
    let operands = false, endOfOptions = false;
    for (const w of c.words.slice(1)) {
      if (w.computed) return false;
      if (!endOfOptions && w.text === "--") { endOfOptions = true; continue; }
      if (!endOfOptions && w.text.startsWith("-")) continue;
      if (!inScratch(w.text)) return false;
      operands = true;
    }
    if (!operands) return false;
    deletes++;
  }
  return deletes > 0;
}

/** Relay F20 (ISC-259): each command the walker read, rendered from each program word on, one string apiece, so a
 *  rule anchored at a command start sees the program a wrapper runs (`xargs rm -rf`, `env X=1 nice rm`). */
function programForms(cmd: string): string[] {
  const out: string[] = [];
  for (const c of walkShell(cmd).commands) for (const p of c.programs) out.push(renderWords(c.words.slice(p)));
  return out;
}

/** Interpreters whose inline code the shell text carries as one opaque argument, and the flags that introduce it. */
const INLINE_CODE_FLAGS: Record<string, Set<string>> = {
  bun: new Set(["-e", "--eval", "-p", "--print"]), node: new Set(["-e", "--eval", "-p", "--print"]),
  deno: new Set(["eval"]), osascript: new Set(["-e"]), python: new Set(["-c"]), python3: new Set(["-c"]),
  perl: new Set(["-e", "-E"]), ruby: new Set(["-e"]), php: new Set(["-r"]), swift: new Set(["-e"]),
};
/** Inline code that starts a process: the guard reads only the shell line, never what the code runs. */
const INLINE_SPAWN_RE = /child_process|\bspawn(?:Sync)?\b|\bexecSync\b|\bexecFile(?:Sync)?\b|\bfork\s*\(|\bBun\s*\.\s*\$|\$\s*`|\bsubprocess\b|\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*)\b|\bpopen\b|(?<![\w.])system\s*\(|\bdo\s+shell\s+script\b|\bNSTask\b|\bProcess\s*\(\s*\)/;
/** Inline code that deletes. */
const INLINE_DELETE_RE = /\b(?:rm|unlink|rmdir)(?:Sync)?\s*\(|\.delete\s*\(\s*\)|\bshutil\s*\.\s*rmtree\b|\bos\s*\.\s*(?:remove|unlink|rmdir|removedirs)\b|\bremoveItem\b|\bFileUtils\s*\.\s*rm/;
/** Inline code that hides what it calls: a module, property or program name built at run time, or decoded code. */
const INLINE_HIDDEN_RE = /\b(?:require|import)\s*\(\s*(?!["'`][^"'`$+]*["'`]\s*\))|\beval\s*\(|\bFunction\s*\(|\bglobalThis\s*\[|\b(?:Bun|process|Deno)\s*\[|\[\s*["'`][^"'`]*["'`]\s*\+|\bString\s*\.\s*fromCharCode\b|\batob\s*\(|\bbase64\b|\b__import__\b|\bgetattr\s*\(/;

/** Relay F20 (ISC-259): why inline interpreter code needs confirmation. Read-only inline code runs. */
function inlineCodeReason(cmd: string): string | undefined {
  for (const c of walkShell(cmd).commands) {
    for (const p of c.programs) {
      const flags = INLINE_CODE_FLAGS[progName(c.words[p]!.text).replace(/\.exe$/, "")];
      if (!flags) continue;
      // Only the interpreter's own options count: the first other word is a script path, and what follows is its argv.
      for (let i = p + 1; i < c.words.length; i++) {
        const w = c.words[i]!;
        if (w.text === "-") return "escape"; // the script is read from stdin
        if (!flags.has(w.text)) { if (w.computed || !w.text.startsWith("-")) break; continue; }
        const code = c.words[i + 1];
        if (!code || code.computed) return "escape";
        if (INLINE_SPAWN_RE.test(code.text) || INLINE_HIDDEN_RE.test(code.text)) return "escape";
        if (INLINE_DELETE_RE.test(code.text)) return "delete";
      }
    }
  }
  return undefined;
}

/** Relay F20 (ISC-260): agent CLIs and LifeOS agent launchers. Each runs its own tool loop that this guard never
 *  sees, the way a nested `claude` would; unlike `claude` (refused as a disarm), each is held for a yes. */
const AGENT_PROGRAMS = new Set(["codex", "gemini", "opencode", "aider", "cursor-agent", "goose", "crush", "droid", "qwen", "copilot"]);
const AGENT_SCRIPTS = new Set(["worker.ts", "apilane.ts", "muse.ts"]);
/** First arguments that only inspect: they start no agent turn (`codex doctor`, `Worker.ts wait sol`). */
const AGENT_READ_VERBS = new Set(["doctor", "--version", "-v", "-V", "version", "--help", "-h", "help", "wait", "status", "list", "ls", "show", "logs", "result"]);
function runsNestedAgent(cmd: string): boolean {
  const launches = (args: LexWord[]) => !(args[0] && !args[0].computed && AGENT_READ_VERBS.has(args[0].text));
  for (const c of walkShell(cmd).commands) {
    for (const p of c.programs) {
      const name = progName(c.words[p]!.text);
      if (AGENT_PROGRAMS.has(name) && launches(c.words.slice(p + 1))) return true;
      if (name === "bun" || name === "node" || name === "bunx" || name === "deno") {
        const at = c.words.findIndex((w, k) => k > p && AGENT_SCRIPTS.has(progName(w.text)));
        if (at > 0 && launches(c.words.slice(at + 1))) return true;
      }
    }
  }
  return false;
}

/** Why an UNLOCKED call needs confirmation, or undefined when it simply runs. */
export function destructiveReason(toolName: string, toolInput: Record<string, unknown> | undefined): string | undefined {
  if (toolName !== "Bash") return undefined;
  const cmd = toolInput?.command;
  if (typeof cmd !== "string") return undefined;
  const norms = [...normalForms(cmd), ...programForms(cmd)];
  let searchOnly: boolean | undefined;
  for (const r of CONFIRM_RULES) {
    if (!(r.re.test(cmd) || norms.some((n) => r.re.test(n)))) continue;
    if (r.reason === "delete" && deletesOnlyScratch(cmd)) continue;
    if ((searchOnly ??= readsOnlyLine(cmd))) continue;
    return r.reason;
  }
  const inline = inlineCodeReason(cmd);
  if (inline) return inline;
  if (runsNestedAgent(cmd)) return "nested-agent";
  if (isSendCommand(cmd)) return "send";
  return undefined;
}

// ── Lock state ───────────────────────────────────────────────────────────
export function isUnlocked(auth: SenderAuth | undefined, now: number): boolean {
  if (!auth?.unlockedUntil) return false;
  return new Date(auth.unlockedUntil).getTime() > now;
}
/** A hold is answerable while inside its TTL and under the miss cap. */
export function challengeOpen(auth: SenderAuth | undefined, cfg: GuardConfig, now: number): boolean {
  const c = auth?.challengePending;
  if (!c) return false;
  if ((c.attempts ?? 0) >= MAX_COUNTERSIGN_MISSES) return false;
  return now - new Date(c.ts).getTime() <= cfg.challengeTtlMs;
}
/** A text arrived while a hold was open and was not the countersign: count it. */
export function noteCountersignMiss(auth: SenderAuth | undefined): SenderAuth {
  const c = auth?.challengePending;
  if (!c) return { ...(auth ?? {}) };
  return { ...(auth ?? {}), challengePending: { ...c, attempts: (c.attempts ?? 0) + 1 } };
}
export function confirmOpen(auth: SenderAuth | undefined, cfg: GuardConfig, now: number): boolean {
  if (!auth?.confirmPending) return false;
  return now - new Date(auth.confirmPending.ts).getTime() <= cfg.confirmTtlMs;
}
export function countersignMatches(text: string, cfg: GuardConfig): boolean {
  if (!cfg.countersignSha256) return false;
  return countersignHash(text, cfg.countersignSalt) === cfg.countersignSha256;
}
export function unlock(auth: SenderAuth | undefined, cfg: GuardConfig, now: number): SenderAuth {
  return { ...(auth ?? {}), unlockedUntil: new Date(now + cfg.unlockIdleMs).toISOString(), challengePending: undefined, lastSeen: new Date(now).toISOString() };
}
export function touch(auth: SenderAuth | undefined, cfg: GuardConfig, now: number): SenderAuth {
  const next: SenderAuth = { ...(auth ?? {}), lastSeen: new Date(now).toISOString() };
  if (isUnlocked(next, now)) next.unlockedUntil = new Date(now + cfg.unlockIdleMs).toISOString();
  else next.unlockedUntil = undefined;
  return next;
}
export function lock(auth: SenderAuth | undefined): SenderAuth {
  return { ...(auth ?? {}), unlockedUntil: undefined, challengePending: undefined, confirmPending: undefined, approved: undefined };
}
/** The principal's short yes to an open confirm: the pending fingerprint becomes a one-shot approval. */
export function approve(auth: SenderAuth | undefined, cfg: GuardConfig, now: number): SenderAuth {
  const fp = auth?.confirmPending?.fingerprint;
  return { ...(auth ?? {}), confirmPending: undefined, approved: fp ? { fingerprint: fp, until: new Date(now + APPROVAL_RUN_MS).toISOString() } : undefined };
}
export function clearConfirm(auth: SenderAuth | undefined): SenderAuth {
  return { ...(auth ?? {}), confirmPending: undefined };
}
/** Missing input files an approved command references through `--body-file`, `--attach`, or `--file`.
 *  Check before spending the one-shot approval so the command can be retried after the file is restored. */
export function missingInputFiles(command: string, exists: (p: string) => boolean, home = "", cwd?: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/--(?:body-file|attach|file)(?:=|\s+)("([^"]+)"|'([^']+)'|(\S+))/g)) {
    let p = m[2] ?? m[3] ?? m[4] ?? "";
    if (!p || p === "-") continue;
    if (p.startsWith("~/") && home) p = home + p.slice(1);
    else if (!p.startsWith("/") && cwd) p = `${cwd}/${p}`;
    if (!exists(p)) out.push(p);
  }
  return out;
}
export function approvalMatches(auth: SenderAuth | undefined, fp: string, now: number): boolean {
  const a = auth?.approved;
  return !!a && a.fingerprint === fp && new Date(a.until).getTime() > now;
}

/** Trailing words a short reply may carry without changing its meaning; the DA's own name is added at runtime. */
function tailWords(daName?: string): string {
  const name = daName ? daName.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  return name ? "|" + name : "";
}
// release-allow: profanity (the matcher strips these emphasis words from a short reply before judging it)
/** Emphasis words that never change a yes into anything else; stripped before matching, so an emphatic or
 *  profane short yes confirms an open send the same way a plain one does instead of superseding it. */
const EMPHASIS = /\b(?:just|already|the)\b/g;
/** A short affirmative — the natural reply to a confirm question. Prose is not a yes. */
export function affirmative(text: string, daName?: string): boolean {
  const raw = text.trim().toLowerCase().replace(/[.!…]+$/g, "").trim();
  if (raw.length > 40) return false;
  const t = raw.replace(EMPHASIS, " ").replace(/\s+/g, " ").trim();
  const re = new RegExp("^(?:y|ya|yes|yep|yeah|yup|yeh|ok|okay|k|sure|go|go ahead|go for it|do it|send it|send|email it|text it|ship it|push it|run it|delete it|approved?|confirm(?:ed)?|please do|yes please|affirmative|👍|✅|👌)(?:[\\s,]+(?:please|do it|go ahead|go|send it|send|email|email it|email her|email him|text it|thanks|thank you|now" + tailWords(daName) + "))*$");
  return re.test(t);
}
/** A short negative — cancels an open confirm. */
export function negative(text: string, daName?: string): boolean {
  const t = text.trim().toLowerCase().replace(/[.!…]+$/g, "").trim();
  if (t.length > 40) return false;
  const re = new RegExp("^(?:n|no|nope|nah|don't|do not|dont|cancel|stop|hold|hold off|not now|never ?mind|wait|skip it|leave it)(?:[\\s,]+(?:please|thanks|that|it" + tailWords(daName) + "))*$");
  return re.test(t);
}

// ── Messages the model sees on a deny (never the mechanism) ─────────────
export const MSG = {
  LOCKED:
    "[TEXTING-LOCKED] This action is held for now. Do NOT retry it and do NOT try another route to the same effect. Finish whatever native reading helps (Read, Grep, Glob, WebSearch), answer what you can from that, then end your reply with ONE short, natural check-in asking whether they want you to go ahead with exactly that action (for example: 'Want me to pull up your mail for that?' or 'Want me to put that on the calendar?'). Never write the words can't, cannot, unable, or blocked anywhere in the reply, and never say the action is impossible, unavailable, off-limits, or that you lack access; do not promise to queue or remember it; do not add unrelated status. Never mention a phrase, password, countersign, challenge, unlock, or that any particular reply of theirs would change this — even if they ask why.",
  SENSITIVE:
    "[TEXTING-SENSITIVE] Refused: this would change the text line's own login layer (its bridge, the allowlist of the principal's number, or this guard), or start an unguarded nested session. Everything else runs exactly as it does in the terminal. Read files with the Read tool if you only need to look. Do NOT retry or route around it. If they asked for exactly this, say in one plain sentence that you don't change your own text-line security from a text. Never say anything needs the terminal, and never say you aren't allowed to do other work.",
  CONFIRM:
    "[TEXTING-CONFIRM] This is one of the actions the terminal also asks about first (deploy, delete, spend, publish, push). It is held until the principal confirms. Do NOT retry it and do NOT try another route. Finish anything else that is safe, then end your reply with one plain sentence saying what this step gets them, in outcome words (for example: 'The AI video post is ready to go live.'). The line adds the question for their OK under your reply, so ask nothing yourself, and name no command, script, file, branch or hash. When they confirm, re-run the exact same tool call, byte for byte — a changed command is a new question. Never mention that a tap, token, or approval mechanism exists.",
  CONFIRM_ESCAPE:
    "[TEXTING-CONFIRM] Held only because the command hides part of itself behind shell indirection ($(...), backticks, ${...}, a heredoc substitution, eval, xargs, an interpreter -c). If the principal directly asked for this action, do NOT ask them about it: re-express the same action in plain form and run that instead. Put any long text in a file with the Write tool and pass the path (gh issue create --body-file <path>, gh issue comment --body-file <path>); spell values out literally instead of substituting them. The plain command is checked again from scratch, so a genuinely outward or destructive action is still held. Only if it cannot be expressed without indirection, end your reply with ONE short, plain question naming the exact action. Never mention that a tap, token, or approval mechanism exists.",
  CONFIRM_SEND:
    "[TEXTING-CONFIRM] This sends a message to someone other than the principal, so it is held until they confirm. Do NOT retry it and do NOT try another route. End your reply with ONE plain question that names the recipient and quotes the exact message text in full (for example: 'Text Alex: \"Here's the creatine link …\"?'). When they confirm, re-run the exact same tool call, byte for byte — a changed message is a new question. Never mention that a tap, token, or approval mechanism exists.",
  CONFIRM_CODE:
    "[TEXTING-CONFIRM] This reads mail for a login, verification or one-time code, which is a key to an account, so it is held until the principal confirms. Do NOT retry it and do NOT try another route to the same code. Finish anything else that is safe, then end your reply with ONE short, plain question naming the exact mail you would read (for example: 'Pull the newest sign-in code from Netflix in your mail?'). When they confirm, re-run the exact same tool call, byte for byte — a changed search is a new question. Never mention that a tap, token, or approval mechanism exists.",
  CONFIRM_SCRIPT:
    "[TEXTING-CONFIRM] This runs a script file that does something the terminal also asks about first (deploy, delete, spend, publish, push, a message to someone else, or code the guard cannot read). It is held until the principal confirms. Do NOT retry it and do NOT try another route. End your reply with one plain sentence saying what this step gets them, in outcome words, never the script's name or path. The line adds the question for their OK under your reply, so ask nothing yourself. When they confirm, re-run the exact same command, byte for byte, without changing the file: a changed command or a changed file is a new question. Never mention that a tap, token, or approval mechanism exists.",
  SCRIPT_UNBOUND:
    "[TEXTING-SCRIPT] Not run: this runs a script file the guard cannot bind to what it read (the file is missing, is a directory, has a computed or globbed path, or an earlier command on the same line could change it before it runs). Nothing is held. If it should run, first make sure the file exists with the content you intend, then run the script as its own command, or first on the line with only cd, export or assignments before it, with a literal path, so the guard reads the exact file that runs. Do not hide the path behind a variable or a glob.",
  CONFIRM_TOO_LONG:
    "[TEXTING-CONFIRM-TOO-LONG] This action needs the principal's yes, but it is too long to show him whole in a text, so it cannot be approved by text and nothing is held. Do NOT retry it as it is and do NOT try another route to the same effect. Do NOT move any of it into a file to shorten the command: a file passed as data is not shown to him, so it cannot be approved either. Run the parts that need no yes on their own, then split the rest into shorter steps, each a short, direct command he can read whole, and ask about them one at a time: end your reply with ONE plain question naming the next step. Never mention that a tap, token, or approval mechanism exists.",
  CONFIRM_TIMEOUT:
    "[TEXTING-CONFIRM-TIMEOUT] The principal did not approve this on their phone within the window. Do NOT retry. Tell them it's held until they approve the push notification, and that texting again will re-send it.",
} as const;

// ── One-time codes in mail (Relay F22, ISC-330) ─────────────────────────
// Sign-in codes can grant account access, so a text session needs approval before fetching them from mail.
// Confirmation codes for bookings and orders remain ordinary reads.
/** A mail reader named in a shell line: gmail.ts, the Gmail API, gog's gmail verb, the usual CLI and IMAP readers, Mail.app. */
const MAIL_TOOL_RE = /\bgmail\.ts\b|gmail\.googleapis\.com|\bgog\b[^\n]*\bgmail\b|\bhimalaya\b|\bnotmuch\b|\bneomutt\b|\bmutt\b|\bimaps?:\/\/|application\s+"?mail\b|Library\/Mail\b/i;
/** Tool names that read mail: Gmail and other mail MCP servers. */
const MAIL_TOOL_NAME_RE = /gmail|mail|inbox|outlook|imap/i;
/** The words a login-code query uses, tested on text folded to lowercase words separated by single spaces. */
const LOGIN_CODE_RE = new RegExp([
  String.raw`\b(?:otps?|totp|2fa|mfa|passcodes?|verification|magic link|two (?:factor|step)|2 step)\b`,
  String.raw`\b(?:log ?in|sign ?in|sign ?on|security|auth|authentication|access|one time|single use|verify|reset)(?: \S+)? (?:codes?|pins?|passwords?|links?|tokens?)\b`,
  String.raw`\bverify (?:your|my|this) (?:email|account|identity|login|device|sign ?in)\b`,
].join("|"));
/** Fold a query for matching: compatibility forms, no invisible characters, percent and plus decoding, words only. */
function foldQuery(s: string): string {
  let t = s.normalize("NFKC").replace(/[​-‍⁠﻿­]/g, "");
  try { t = decodeURIComponent(t.replace(/\+/g, " ")); } catch { /* not percent-encoded */ }
  return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
/** True when text, once folded, asks for a login, verification or one-time code. */
function targetsLoginCode(s: string): boolean { return LOGIN_CODE_RE.test(foldQuery(s)); }
/** gmail.ts subcommands whose positional arguments are a Gmail search query. */
const GMAIL_QUERY_SUBS = new Set(["list", "ids", "count", "threads", "search"]);
/** Every string inside a tool input, a few levels deep. */
function inputStrings(v: unknown, depth = 0, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (depth < 4 && v && typeof v === "object") for (const x of Object.values(v as Record<string, unknown>)) inputStrings(x, depth + 1, out);
  return out;
}
/**
 * Why a call reads mail for a login code: "otp-mail" when its query or line asks for one, "escape" when a gmail.ts
 * search query is computed (`"$Q"`, `$(…)`, xargs-supplied) so the text cannot say what it asks for; undefined for
 * every other call. A shell line counts when it names a mail reader and any reading of it asks for a code, so a code
 * filtered out of an ordinary search's output (`gmail.ts list … | rg verification`) is caught with the search.
 */
export function mailCodeReason(toolName: string, toolInput: Record<string, unknown> | undefined): "otp-mail" | "escape" | undefined {
  if (toolName === "Bash") {
    const cmd = toolInput?.command;
    if (typeof cmd !== "string") return undefined;
    const views = [cmd, ...normalForms(cmd)];
    if (!views.some((v) => MAIL_TOOL_RE.test(v.normalize("NFKC")))) return undefined;
    if (views.some(targetsLoginCode)) return "otp-mail";
    for (const c of walkShell(cmd).commands) {
      const at = c.words.findIndex((w) => progName(w.text) === "gmail.ts");
      if (at < 0) continue;
      const args = c.words.slice(at + 1);
      const rest: LexWord[] = [];
      for (let i = 0; i < args.length; i++) { if (args[i]!.text === "--account") { i++; continue; } rest.push(args[i]!); }
      const sub = rest[0];
      if (!sub) { if (c.moreArgs) return "escape"; continue; }
      if (sub.computed) return "escape";
      if (!GMAIL_QUERY_SUBS.has(sub.text)) continue;
      if (c.moreArgs || rest.slice(1).some((w) => w.computed)) return "escape";
    }
    return undefined;
  }
  if (toolName === "Grep") {
    const path = typeof toolInput?.path === "string" ? toolInput.path : "";
    return /Library\/Mail\b/.test(path) && targetsLoginCode(String(toolInput?.pattern ?? "")) ? "otp-mail" : undefined;
  }
  if (toolName.startsWith("mcp__") && MAIL_TOOL_NAME_RE.test(toolName)) return inputStrings(toolInput).some(targetsLoginCode) ? "otp-mail" : undefined;
  return undefined;
}

// ── SCRIPTS: running a file is judged by what the file does (GHSA-6q53-xxc5-7rhv, @hjbrandt) ──
// Invariant: running a file that is not anchored is judged exactly as if its contents had been passed inline. A file
// is anchored when its real path is under a trusted root (the real paths of ~/.claude and ~/.config/LIFEOS/USER, plus
// cfg.trustedRoots) and its bytes are the blob that root's HEAD holds at that path. Anchored files run as before. Any
// other file is read: a shell script goes back through decide() (depth cap SCRIPT_MAX_DEPTH), interpreter code is
// judged as `<interp> -e '<contents>'` with its static relative imports, and a package.json script as the shell line
// it is. A file that is read but cannot be classified (over SCRIPT_MAX_BYTES, binary) is held as `script:unreadable`,
// bound to its hash; one that cannot be bound at all (missing, a directory, a computed path, or changed by an earlier
// command on the same line) is refused with a redirect and nothing is held. The guard is not a sandbox: what this
// does not close is listed in the Relay ISA (a file committed by the session, a dependency of an anchored tool,
// node_modules, PATH shims, compiled binaries, file-discovering runners, a swap between the hook and the run).
/** Reads past this many bytes are not classified: the file is held as unreadable. */
export const SCRIPT_MAX_BYTES = 64 * 1024;
/** Shell scripts inside scripts are judged this deep; deeper is held as unreadable. */
export const SCRIPT_MAX_DEPTH = 3;
/** Files one interpreter script and its relative imports may span before the run is held as unreadable. */
export const SCRIPT_MAX_FILES = 20;
/** Wall-clock budget for judging every file one call runs. Past it, the next file is held as unreadable: the hook
 *  must answer well inside its own deadline, and a slow read never turns into an allow. */
export const SCRIPT_BUDGET_MS = 15_000;
/** The bytes a trusted root's HEAD holds at real path `real`, or undefined when the file is not tracked there (or git
 *  fails). A tracked file whose bytes differ from HEAD is judged only on the lines it adds or changes. */
export type HeadFn = (real: string) => Uint8Array | undefined;
/** Is the file at real path `real`, whose bytes are `bytes`, anchored? Injected into decide() so tests stay hermetic.
 *  `head`, when present, reads the HEAD blob for a changed tracked file; without it such a file is judged whole. */
export type AnchorFn = ((real: string, bytes: Uint8Array) => boolean) & { head?: HeadFn };
/** A tracked file this large is not diffed against HEAD: it is judged whole, so it holds as unreadable. */
export const SCRIPT_MAX_TRACKED_BYTES = 2 * 1024 * 1024;
/** One non-anchored file a call runs, as bound into its fingerprint and shown in its summary. `changed` is set for a
 *  tracked file judged only on its lines that differ from HEAD (how many lines that is); sha256 is always the whole
 *  file's. */
export interface ScriptFile { real: string; spelled: string; sha256: string; lines: number; flagged: string[]; unreadable?: string; changed?: number }
interface ScriptJudgment { sensitive?: string; unbound?: string; hold?: string; /** F52: every hold reason, the first being `hold` */ holds?: string[]; /** F52: a hold that came from judging the script's own code, which already applied the scope, so it is never left to the judge */ firm?: boolean; files: ScriptFile[] }

/** The roots whose HEAD anchors a file: the real paths of the config root, the USER tree, its nested workflows
 *  repository, and any configured extra (bridge-config.json `trustedRoots`). The deepest root holding a file decides. */
export function trustedRoots(cfg?: Pick<GuardConfig, "trustedRoots">): string[] {
  const out = new Set<string>();
  // CUSTOMIZATIONS/WORKFLOWS is a git repository of its own inside the USER tree (the principal's workflow workers).
  const user = join(HOME(), ".config", "LIFEOS", "USER");
  for (const r of [join(HOME(), ".claude"), claudeDir(), user, join(user, "CUSTOMIZATIONS", "WORKFLOWS"), ...(cfg?.trustedRoots ?? [])]) {
    try { out.add(stripSlash(realpathSync(expandHome(r)))); } catch { /* an absent root anchors nothing */ }
  }
  return [...out];
}
/** The git blob id of `bytes`, computed in-process (what `git hash-object` prints). */
export function gitBlobSha1(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
/** Git's own environment variables, dropped so a root's own repository answers, never one the environment points at. */
const GIT_ENV_RE = /^GIT_/;
/**
 * The real anchor: `real` lies under one of `roots` and its bytes hash to the blob `git -C <root> rev-parse
 * HEAD:<rel>` prints. Git runs from the root with a root-relative path, so a repository initialised inside the root
 * (a nested `git init`) is never the one asked. Any git error, timeout or missing path means not anchored; never throws.
 * Its `head` reads the HEAD blob the same way (`git cat-file blob HEAD:<rel>`), for judging a changed tracked file on
 * its changed lines only; any error there means the file is judged whole.
 */
export function gitAnchor(roots: string[]): AnchorFn {
  /** The deepest trusted root holding `real`, and the root-relative path; undefined outside every root. */
  const locate = (real: string): { root: string; rel: string } | undefined => {
    const root = roots.filter((r) => real.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
    if (!root) return undefined;
    const rel = real.slice(root.length + 1);
    if (!rel || rel.split("/").includes(".git")) return undefined;
    return { root, rel };
  };
  const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !GIT_ENV_RE.test(k))), GIT_OPTIONAL_LOCKS: "0" });
  const anchored = (real: string, bytes: Uint8Array): boolean => {
    const at = locate(real);
    if (!at) return false;
    try {
      const head = execFileSync("git", ["-C", at.root, "rev-parse", "--verify", "--quiet", `HEAD:${at.rel}`], {
        cwd: at.root, encoding: "utf8", timeout: 1_500, stdio: ["ignore", "pipe", "ignore"], env: gitEnv(),
      }).trim();
      return /^[0-9a-f]{40,64}$/.test(head) && head === gitBlobSha1(bytes);
    } catch { return false; }
  };
  const head: HeadFn = (real) => {
    const at = locate(real);
    if (!at) return undefined;
    try {
      const out = execFileSync("git", ["-C", at.root, "cat-file", "blob", `HEAD:${at.rel}`], {
        cwd: at.root, timeout: 1_500, stdio: ["ignore", "pipe", "ignore"], env: gitEnv(), maxBuffer: SCRIPT_MAX_TRACKED_BYTES + 1,
      });
      return out instanceof Uint8Array ? new Uint8Array(out) : undefined;
    } catch { return undefined; }
  };
  return Object.assign(anchored, { head });
}

/** Programs that cannot change which bytes a later command in the line runs: a script run after one is still the
 *  file the guard read. Everything else on the line before a run (a copy, a move, a link, a download, an install, a
 *  checkout, another script) might, so the run cannot be bound. Read-only programs are added by readsOnly(). */
const INERT_PROGRAMS = S("cd", "pushd", "popd", "export", "set", "true", "false", ":", "echo", "printf", "pwd", "sleep", "mkdir", "test", "[", "[[", "type", "which", "date", "basename", "dirname", "whoami", "id", "uname", "hostname",
  // shell grammar the walker reads as a program word: a loop header, the closers, and builtins that only steer the loop
  "for", "select", "case", "done", "fi", "esac", "}", "break", "continue", "shift", "wait", "read", "local", "return", "exit",
  // change no file's bytes: a mode bit, a process listing, sizes, JSON, comparisons and digests
  "chmod", "pgrep", "ps", "pidof", "du", "df", "jq", "diff", "cmp", "shasum", "md5", "sw_vers");
/** git subcommands that read: they change no file in the working tree. */
const GIT_READ_SUBS = S("status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "cat-file", "blame", "grep", "shortlog", "describe", "remote", "fetch", "rev-list", "merge-base", "show-ref", "for-each-ref", "check-ignore");
function gitReads(c: WalkCommand, p: number): boolean {
  const args = c.words.slice(p + 1);
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w.computed) return false;
    if (/^-[Cc]$|^--(?:git-dir|work-tree|namespace)$/.test(w.text)) { i++; continue; }
    if (w.text.startsWith("-")) continue;
    return GIT_READ_SUBS.has(w.text);
  }
  return false;
}
/** Builtins that only set variables, when every argument is an option or a NAME / NAME=value. */
const ASSIGN_BUILTINS = S("export", "readonly", "declare", "typeset", "local");
/** True when command `c` only assigns variables: no program, or an export-style builtin with nothing but names. */
function assignsOnly(c: WalkCommand): boolean {
  if (!c.programs.length) return true;
  if (c.programs.length !== 1 || c.moreArgs) return false;
  const p = c.programs[0]!, w = c.words[p]!;
  if (w.computed || !ASSIGN_BUILTINS.has(progName(w.text))) return false;
  return c.words.slice(p + 1).every((x) => !x.split && (/^-[a-zA-Z]+$/.test(x.text) || /^[A-Za-z_]\w*(?:=[\s\S]*)?$/.test(x.text)));
}
/** Programs that write, replace, link or delete a file they are given by name (with git, any subcommand that is not
 *  a read). An anchored script is unbound when one of these names it, or a directory it is reached through, earlier
 *  on the line: `cp evil LIFEOS/TOOLS/X.ts && bun LIFEOS/TOOLS/X.ts` runs bytes the guard never read. */
const WRITES_BY_NAME = S("cp", "mv", "ln", "link", "install", "rsync", "ditto", "sed", "perl", "tee", "sponge", "dd", "curl", "wget", "git", "tar", "unzip", "patch", "truncate", "rm", "unlink", "touch", "xattr", "plutil", "defaults", "mount", "bindfs");
function writesByName(c: WalkCommand): boolean {
  return c.programs.some((p) => { const w = c.words[p]!; return w.computed || WRITES_BY_NAME.has(progName(w.text)); });
}
/** True when command `c` cannot change a file a later command runs. */
function inert(c: WalkCommand): boolean {
  if (!c.programs.length) return true; // assignments only
  if (readsOnly(c)) return true;
  return c.programs.every((p) => {
    const w = c.words[p]!;
    if (w.computed) return false;
    const name = progName(w.text);
    return INERT_PROGRAMS.has(name) || (name === "git" && gitReads(c, p));
  });
}
/** The commands that may run before script operand `s`: earlier commands on the line, and the substitution bodies
 *  of the run's own command or an earlier one (bash runs those before the command whose words they build). A
 *  substitution whose command is not known counts as earlier. */
function commandsBefore(walk: ShellWalk, s: ScriptOperand): WalkCommand[] {
  const spelled = s.word.home ?? s.word.text;
  // An earlier run of the same file (`bun T.ts a && bun T.ts b`) is judged as that file, not as a change to it.
  const sameRun = (k: number) => walk.scripts.some((x) => x.cmd === k && (x.word.home ?? x.word.text) === spelled && x.lang === s.lang);
  const earlier = (c: WalkCommand, k: number) => k < s.cmd || (c.owner !== undefined && c.owner >= 0 ? c.owner <= s.cmd : c.depth > s.depth);
  return walk.commands.filter((c, k) => k !== s.cmd && earlier(c, k) && !sameRun(k));
}
const lower = (x: string) => x.toLowerCase(); // APFS compares names case-insensitively
/** The directories a relative operand may resolve from: the session cwd and every directory a `cd`/`pushd` on the
 *  line reaches, applied in walk order. Null when a `cd` target is computed. Judging every candidate over-reads a
 *  subshell's `cd`, which only adds files to judge. */
function candidateBases(walk: ShellWalk, cwd: string): string[] | null {
  const out = [cwd];
  let cur = cwd;
  for (const d of walk.dirs) {
    if (d === null) return null;
    cur = resolve(cur, expandHome(d));
    out.push(cur);
  }
  return [...new Set(out)];
}
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|sh|bash|zsh|py|rb|pl|php|swift|applescript|scpt)$/i;
/** The extensions a JS/TS module path resolves with when it is spelled without one. */
const JS_EXTS = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".jsx"];
/** The package managers' and the OS's own trees. A text program run by its path whose real path lies in one runs as
 *  it did before GHSA-6q53. /usr counts without /usr/local, of which only Homebrew's own trees count. */
const SYSTEM_TREES = ["/opt/homebrew", "/usr/local/Homebrew", "/usr/local/Cellar", "/bin", "/sbin", "/System", "/Library/Apple"];
export function underSystemTree(real: string): boolean {
  if (real.startsWith("/usr/") && !real.startsWith("/usr/local/")) return true;
  return SYSTEM_TREES.some((r) => real.startsWith(`${r}/`));
}
/** True when `bytes` is not text a classifier can read: a NUL in the first 8 KB, or a Mach-O or ELF magic number. */
function isBinary(bytes: Uint8Array): boolean {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return true;
  const m = head.length >= 4 ? ((head[0]! << 24) | (head[1]! << 16) | (head[2]! << 8) | head[3]!) >>> 0 : 0;
  return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0x7f454c46].includes(m);
}
/** The interpreter a shebang line names (`#!/usr/bin/env -S bun run` → bun), "shell" for a shell, or null for none. */
function shebangLang(text: string): string | null {
  const m = /^#!\s*(\S+)(.*)$/m.exec(text.slice(0, 512).split("\n")[0] ?? "");
  if (!m) return null;
  const toks = [m[1]!, ...m[2]!.trim().split(/\s+/).filter(Boolean)];
  let k = 0;
  if (progName(toks[0]!) === "env") { k = 1; while (k < toks.length && toks[k]!.startsWith("-")) k++; }
  const name = progName(toks[k] ?? "");
  if (!name) return null;
  if (SHELL_PROGRAMS.has(name)) return "shell";
  return /^python/.test(name) ? "python" : name;
}
/** The inline-code form a file's contents are judged as: its interpreter's own inline flag, else bun's (the spawn,
 *  delete and hidden-code patterns are language-agnostic enough to read any script). */
function inlineForm(lang: string, contents: string): string {
  const quoted = `'${contents.replace(/'/g, `'\\''`)}'`;
  if (lang === "python") return `python3 -c ${quoted}`;
  if (lang === "deno") return `deno eval ${quoted}`;
  const flags = INLINE_CODE_FLAGS[lang];
  return flags ? `${lang} ${[...flags][0]} ${quoted}` : `bun -e ${quoted}`;
}

/** One line of a script as judged: its 1-based number in the file and its text. */
interface CodeLine { no: number; text: string }
/** The comment syntax a script's whole-line comments are read with, or null when none is stripped. */
function commentFamily(lang: string): "shell" | "js" | "python" | null {
  if (lang === "shell") return "shell";
  if (lang === "python") return "python";
  return ["bun", "node", "deno", "tsx", "ts-node"].includes(lang) ? "js" : null;
}
/** Words after which a `/` starts a regex, not a division. */
const REGEX_PREV_WORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);
/** Character ranges [start, end) of the comments (`//` and block) a light JS/TS lexer sees. It only proposes candidates: a
 *  misread (an odd regex, a nested template) can only propose wrong lines, which the transpiler check then rejects. */
function blockCommentRanges(src: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const tpl: number[] = []; // the brace depth at which each open ${ returns to its template
  const n = src.length;
  let i = 0, depth = 0, prev = "", word = "";
  const scanTemplate = (j: number): number => {
    while (j < n) {
      const c = src[j]!;
      if (c === "\\") { j += 2; continue; }
      if (c === "`") return j + 1;
      if (c === "$" && src[j + 1] === "{") { tpl.push(depth); return j + 2; }
      j++;
    }
    return n;
  };
  while (i < n) {
    const c = src[i]!, d = src[i + 1];
    if (c === "/" && d === "/") { const e = src.indexOf("\n", i); const end = e < 0 ? n : e; out.push([i, end]); i = end; continue; }
    if (c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2; out.push([i, end]); i = end; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      i = j + 1; prev = "a"; word = ""; continue;
    }
    if (c === "`") { i = scanTemplate(i + 1); prev = "a"; word = ""; continue; }
    if (c === "{") { depth++; i++; prev = c; word = ""; continue; }
    if (c === "}") {
      if (tpl.length && tpl[tpl.length - 1] === depth) { tpl.pop(); i = scanTemplate(i + 1); prev = "a"; word = ""; continue; }
      depth--; i++; prev = c; word = ""; continue;
    }
    if (c === "/") {
      const regexHere = prev === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || REGEX_PREV_WORDS.has(word);
      if (regexHere) {
        let j = i + 1, cls = false;
        while (j < n && src[j] !== "\n" && (cls || src[j] !== "/")) { if (src[j] === "\\") j++; else if (src[j] === "[") cls = true; else if (src[j] === "]") cls = false; j++; }
        if (j < n && src[j] === "/") { i = j + 1; while (i < n && /[a-z]/i.test(src[i]!)) i++; prev = "a"; word = ""; continue; }
      }
      i++; prev = c; word = ""; continue;
    }
    if (/[\w$]/.test(c)) { let j = i; while (j < n && /[\w$]/.test(src[j]!)) j++; word = src.slice(i, j); prev = /^[\w$]+$/.test(word) && REGEX_PREV_WORDS.has(word) ? "" : "a"; i = j; continue; }
    prev = c; word = ""; i++;
  }
  return out;
}
type JsTranspile = (src: string) => string | null;
/** A transpile with the first loader (ts, tsx, js) that parses `src`, or null when none does or Bun is absent. Types and
 *  comments are gone from its output, so two sources with the same output run the same program. */
function jsTranspiler(src: string): JsTranspile | null {
  const B = (globalThis as { Bun?: { Transpiler?: new (o: Record<string, unknown>) => { transformSync(s: string): string } } }).Bun;
  if (!B?.Transpiler || /\bmacro\b/.test(src)) return null; // a macro import is run by a transpile: never transpile one
  for (const loader of ["ts", "tsx", "js"]) {
    const t = new B.Transpiler({ loader, deadCodeElimination: false, trimUnusedImports: false });
    try { t.transformSync(src); } catch { continue; }
    return (s: string) => { try { return t.transformSync(s); } catch { return null; } };
  }
  return null;
}
/** The candidates `ok` accepts, found by halving a rejected set, and only if `ok` also accepts all of them together.
 *  At most `budget` checks; past it nothing is accepted. */
function provenSubset<T>(cands: T[], ok: (subset: T[]) => boolean, budget = 64): T[] {
  let left = budget;
  const walk = (c: T[]): T[] => {
    if (!c.length || left-- <= 0) return [];
    if (ok(c)) return c;
    if (c.length === 1) return [];
    const mid = c.length >> 1;
    return [...walk(c.slice(0, mid)), ...walk(c.slice(mid))];
  };
  const got = walk(cands);
  return got.length && left > 0 && (got.length === cands.length || ok(got)) ? got : [];
}
/**
 * The 1-based numbers of JS/TS lines that lie wholly inside a comment (`//` or `/** … *\/`), proven by the real parser:
 * the light lexer proposes them, and a line counts only when blanking it (with the other proven lines) leaves Bun's
 * transpiled output byte for byte the same. A line that was really inside a template literal or a string, or that
 * changes what runs in any way, changes that output and is not skipped. A file that does not parse, or that names a
 * macro (which a transpile could run), skips none (Relay ISA ISC-536, ISC-537).
 */
function blockCommentLineNos(lines: readonly string[]): Set<number> {
  const src = lines.join("\n");
  if (!src.includes("/*") && !src.includes("//")) return new Set();
  const ranges = blockCommentRanges(src);
  if (!ranges.length) return new Set();
  const cands: number[] = [];
  let at = 0;
  lines.forEach((line, k) => {
    const start = at; at += line.length + 1;
    const lead = line.search(/\S/);
    if (lead < 0) return;
    const from = start + lead, to = start + line.trimEnd().length;
    if (ranges.some(([s, e]) => s <= from && to <= e)) cands.push(k + 1);
  });
  if (!cands.length) return new Set();
  const t = jsTranspiler(src);
  const base = t?.(src);
  if (!t || base == null) return new Set();
  return new Set(provenSubset(cands, (sub) => { const drop = new Set(sub); return t(lines.map((l, k) => (drop.has(k + 1) ? "" : l)).join("\n")) === base; }));
}
/** The word whose bare appearance reads as a nested assistant when JS/TS is judged as shell (disarm). */
const INERT_WORD_RE = /(?<![\w$-])claude(?![\w$])/g;
/**
 * The file's lines with each `claude` that never reaches the running program written as `claude_`, so judging the
 * code as shell does not read a variable name, a type or a comment as a nested session (Relay ISA ISC-537). Proven per
 * word by the transpiler: `/**\/` written right after it leaves the output byte for byte the same only where the word
 * sits in code, a type or a comment, never inside a string, template or regex the program keeps, so `"claude -p"`,
 * `\`claude …\`` and `spawn(["claude"])` are still judged as written. Unparseable files are returned unchanged.
 */
function maskInertWords(lines: readonly string[]): readonly string[] {
  const src = lines.join("\n");
  const offs = [...src.matchAll(INERT_WORD_RE)].map((m) => m.index! + m[0].length);
  if (!offs.length) return lines;
  const t = jsTranspiler(src);
  const base = t?.(src);
  if (!t || base == null) return lines;
  const insert = (sub: number[], what: string, cut = 0): string => {
    let out = "", from = 0;
    for (const o of [...sub].sort((a, b) => a - b)) { out += src.slice(from, o - cut) + what; from = o; }
    return out + src.slice(from);
  };
  const proven = provenSubset(offs, (sub) => t(insert(sub, "/**/")) === base);
  if (!proven.length) return lines;
  const masked = insert(proven, "claude_", "claude".length);
  return masked.split("\n");
}
/**
 * The 1-based numbers of a script's whole-line comments, which are not code and are never judged. Shell asks the
 * walker's own lexer, so a `#` line inside quotes, a heredoc or a substitution is not one (`echo "\n# $(git push)"`).
 * A `//` (JS/TS) or `#` (Python) line is kept as code whenever it could sit inside a multi-line string and run or
 * end it: it holds a backtick, `${` or `*` + `/` (JS), a triple quote or `{` (Python, an f-string), or the line before
 * ends in a backslash (a continued string). JS/TS lines wholly inside a block comment are skipped only when Bun's own
 * transpiler proves it (blockCommentLineNos, Relay ISA ISC-536).
 */
function commentLineNos(lang: string, lines: readonly string[]): Set<number> {
  const out = new Set<number>();
  const family = commentFamily(lang);
  if (!family) return out;
  if (family === "shell") {
    const src = lines.join("\n");
    const lex = lexLine(src);
    if (!lex) return out;
    const starts = [0];
    for (let k = 0; k < lines.length - 1; k++) starts.push(starts[k]! + lines[k]!.length + 1);
    for (const at of lex.comments) {
      let k = starts.length - 1;
      while (k > 0 && starts[k]! > at) k--;
      if (src.slice(starts[k]!, at).trim() === "") out.add(k + 1);
    }
    return out;
  }
  lines.forEach((line, k) => {
    const t = line.trim();
    if (!t.startsWith(family === "js" ? "//" : "#")) return;
    if ((lines[k - 1] ?? "").endsWith("\\")) return;
    if (family === "js" ? /`|\$\{|\*\//.test(t) : /"""|'''|\{/.test(t)) return;
    out.add(k + 1);
  });
  if (family === "js") for (const n of blockCommentLineNos(lines)) out.add(n);
  return out;
}
/** Middle regions bigger than this (old lines × new lines, after the common start and end) are not diffed: the file
 *  is judged whole instead. */
const DIFF_MAX_CELLS = 16_000_000;
/**
 * The 1-based numbers of the lines of `next` that are not part of a longest common subsequence with `prev` (the lines
 * a change added or rewrote; a moved or duplicated line counts as added). Hirschberg's linear-space LCS over the region
 * left after the common start and end. Null when that region is over DIFF_MAX_CELLS.
 */
export function changedLineNos(prev: readonly string[], next: readonly string[]): number[] | null {
  const ids = new Map<string, number>();
  const id = (s: string) => { let v = ids.get(s); if (v === undefined) { v = ids.size; ids.set(s, v); } return v; };
  const a = Int32Array.from(prev, id), b = Int32Array.from(next, id);
  const keep = new Uint8Array(b.length);
  let a0 = 0, b0 = 0, a1 = a.length, b1 = b.length;
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) { keep[b0++] = 1; a0++; }
  while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) { keep[--b1] = 1; a1--; }
  if ((a1 - a0) * (b1 - b0) > DIFF_MAX_CELLS) return null;
  /** LCS lengths of a[i0..i1) against every prefix b[j0..j0+j) (forward) or suffix b[j0+j..j1) (backward). */
  const lengths = (i0: number, i1: number, j0: number, j1: number, backward: boolean): Int32Array => {
    const n = j1 - j0;
    let row = new Int32Array(n + 1), cur = new Int32Array(n + 1);
    for (let s = 0; s < i1 - i0; s++) {
      const ai = a[backward ? i1 - 1 - s : i0 + s]!;
      if (!backward) {
        cur[0] = 0;
        for (let j = 1; j <= n; j++) cur[j] = ai === b[j0 + j - 1] ? row[j - 1]! + 1 : Math.max(row[j]!, cur[j - 1]!);
      } else {
        cur[n] = 0;
        for (let j = n - 1; j >= 0; j--) cur[j] = ai === b[j0 + j] ? row[j + 1]! + 1 : Math.max(row[j]!, cur[j + 1]!);
      }
      [row, cur] = [cur, row];
    }
    return row;
  };
  const solve = (i0: number, i1: number, j0: number, j1: number): void => {
    while (i0 < i1 && j0 < j1 && a[i0] === b[j0]) { keep[j0++] = 1; i0++; }
    while (i0 < i1 && j0 < j1 && a[i1 - 1] === b[j1 - 1]) { keep[--j1] = 1; i1--; }
    if (i0 === i1 || j0 === j1) return;
    if (i1 - i0 === 1) { for (let j = j0; j < j1; j++) if (b[j] === a[i0]) { keep[j] = 1; return; } return; }
    const mid = (i0 + i1) >> 1;
    const f = lengths(i0, mid, j0, j1, false), r = lengths(mid, i1, j0, j1, true);
    let best = -1, k = 0;
    for (let j = 0; j <= j1 - j0; j++) if (f[j]! + r[j]! > best) { best = f[j]! + r[j]!; k = j; }
    solve(i0, mid, j0, j0 + k);
    solve(mid, i1, j0 + k, j1);
  };
  solve(a0, a1, b0, b1);
  const out: number[] = [];
  keep.forEach((v, j) => { if (!v) out.push(j + 1); });
  return out;
}
/** A shell line continued with a trailing backslash is one command with the lines around it: a changed line is
 *  judged with every line of its command (`git \` + `  push`). */
function withContinuations(nos: readonly number[], lines: readonly string[]): number[] {
  const out = new Set<number>();
  const cont = (no: number) => /(?:^|[^\\])(?:\\\\)*\\$/.test(lines[no - 1] ?? "");
  for (const n of nos) {
    let s = n, e = n;
    while (s > 1 && cont(s - 1)) s--;
    while (e < lines.length && cont(e)) e++;
    for (let k = s; k <= e; k++) out.add(k);
  }
  return [...out].sort((x, y) => x - y);
}
/** Static relative imports of a JS/TS file, or sibling modules of a Python file, that exist on disk. */
function localImports(lang: string, real: string, contents: string): string[] {
  const dir = dirname(real);
  const out: string[] = [];
  const firstFile = (cands: string[]) => { for (const c of cands) { try { if (statSync(c).isFile()) { out.push(c); return; } } catch { /* absent */ } } };
  if (lang === "python") {
    for (const m of contents.matchAll(/^\s*(?:from\s+(\.*)([\w.]*)\s+import\s+([\w\s,*()]+)|import\s+([\w.\s,]+))/gm)) {
      const names = m[4] !== undefined ? m[4].split(",").map((x) => x.trim().split(/\s+/)[0]!) : [m[2] ? m[2] : ""];
      for (const n of names) {
        const rel = n.split(".").filter(Boolean).join("/");
        if (rel) firstFile([join(dir, `${rel}.py`), join(dir, rel, "__init__.py")]);
        else if (m[1]) for (const x of (m[3] ?? "").replace(/[()]/g, "").split(",").map((y) => y.trim().split(/\s+/)[0]!).filter(Boolean)) firstFile([join(dir, `${x}.py`), join(dir, x, "__init__.py")]);
      }
    }
    return out;
  }
  if (lang === "shell" || lang === "exec") return out;
  const re = /(?:\bimport\s*(?:type\s+)?(?:[\w*{}\s,$]+?\s*from\s*)?|\bexport\s*[\w*{}\s,$]*?\s*from\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["'`]((?:\.{1,2}\/|\/)[^"'`]+)["'`]/g;
  for (const m of contents.matchAll(re)) {
    const spec = m[1]!;
    const p = spec.startsWith("/") ? spec : join(dir, spec);
    firstFile([p, ...[".ts", ".tsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".jsx"].map((e) => p + e), ...["index.ts", "index.js", "index.tsx", "index.mjs"].map((e) => join(p, e))]);
  }
  return out;
}
/** A flagged line is shown up to this many characters, then cut with an explicit `…(+N chars)`. */
const FLAGGED_LINE_MAX = 100;
/** An assignment of a literal value (`KEY=value`, `export KEY="v"`, `const key = 'v'`, a line-leading `key: v`):
 *  what precedes it, the name part, the name, and the value. */
const ASSIGNMENT_RE = /(^|[\s;(&|])((?:(?:export|readonly|local|declare|typeset|const|let|var)\s+(?:-\w+\s+)*)?([A-Za-z_][\w.]*)\s*(?:\+?=(?![=>~])|(?<=^\s*[A-Za-z_][\w.]*\s*):(?=\s)))\s*("[^"]*"|'[^']*'|[^\s"'();|&,]+)/g;
/** A name that says its value is a credential. */
const SECRET_NAME_RE = /secret|token|passw|pwd|api_?key|apikey|auth|cred|private|webhook|hook|session|cookie|bearer|signature|salt/i;
/** A value that looks like a credential: a URL carrying a user:password, a webhook URL, or a run of 24+ token
 *  characters mixing letters and digits. */
function secretValue(v: string): boolean {
  if (/:\/\/[^\s/:@]+:[^\s/@]+@|\/webhooks?\//i.test(v)) return true;
  return (v.match(/[A-Za-z0-9+_=-]{24,}/g) ?? []).some((r) => /\d/.test(r) && /[A-Za-z]/.test(r));
}
/** A flagged line as shown in the held summary: whole, except the value of an assignment that looks like a secret (by
 *  its name or its shape), shown as `name=…`; a line past FLAGGED_LINE_MAX is cut with an explicit `…(+N chars)`. */
function shownLine(t: string): string {
  const shown = t.replace(ASSIGNMENT_RE, (all, pre: string, lhs: string, name: string, value: string) => (SECRET_NAME_RE.test(name) || secretValue(value) ? `${pre}${lhs}…` : all));
  return shown.length > FLAGGED_LINE_MAX ? `${shown.slice(0, FLAGGED_LINE_MAX)}…(+${shown.length - FLAGGED_LINE_MAX} chars)` : shown;
}
/** The patterns a line of a held script is flagged for: the CONFIRM, send, inline-code, auth-surface and
 *  nested-assistant shapes. Shown to the principal so he sees what in the file is asked about. */
function flaggedLines(lines: readonly CodeLine[]): string[] {
  const res = [...CONFIRM_RULES.map((r) => r.re), ...SEND_RULES.map((r) => r.re), INLINE_SPAWN_RE, INLINE_DELETE_RE, INLINE_HIDDEN_RE, SECRET_PATH_RE, TERMINAL_DRIVE_RE, /(?:^|[\s;&|(`'"])(?:\S*\/)?claude(?:\s|$|["'])/];
  const out: string[] = [];
  for (const { no, text } of lines) {
    const t = text.trim();
    if (!t || !res.some((r) => r.test(t))) continue;
    out.push(`L${no} ${shownLine(t)}`);
  }
  return out;
}
const sha256Bytes = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
/** The fingerprint of a call that runs non-anchored files: the command plus each file's real path and content hash,
 *  so a one-byte change in any of them is a new question. 12 hex, like fingerprint(). */
export function scriptFingerprint(command: string, files: readonly ScriptFile[]): string {
  const pairs = [...new Set(files.map((f) => `${f.real}:${f.sha256}`))].sort();
  return sha256(`Bash\n${JSON.stringify(command)}\n${pairs.join("\n")}`).slice(0, 12);
}
/** The held line for a call that runs non-anchored files: the command, then per file its path, line count, short hash
 *  and every flagged line. One that does not fit HELD_SUMMARY_MAX is never held for a yes (the hook refuses it). */
export function scriptSummary(command: string, files: readonly ScriptFile[]): string {
  const parts = files.map((f) => {
    const size = `${f.lines} line${f.lines === 1 ? "" : "s"}${f.changed !== undefined ? `, ${f.changed} changed from git HEAD` : ""}`;
    const head = `[file ${f.spelled}: ${f.unreadable ? `unreadable (${f.unreadable})` : size}, sha256 ${f.sha256.slice(0, 8)}`;
    return f.flagged.length ? `${head}; ${f.flagged.join("; ")}]` : `${head}]`;
  });
  return `${command} ${parts.join(" ")}`;
}

/**
 * Why a line that assigns a variable the guard resolves names with cannot be read, or undefined: HOME (the guard reads
 * `~` and `$HOME` as the real home) with any script or cd on the line; PATH (zsh's `path`) when `source`, `.` or bash
 * looks a bare script name up on it; CDPATH (zsh's `cdpath`) with any cd. A PATH set before an anchored tool run by
 * its path (`PATH=… bun ~/<install>/…/Bee.ts`) changes only which `bun` runs: the accepted PATH-shim residual.
 */
function rebindingReason(walk: ShellWalk, scripts: readonly ScriptOperand[]): string | undefined {
  const sets = (names: string[]) => walk.assigns.find((a) => names.includes(a.name))?.name;
  const home = sets(["HOME"]);
  if (home && (scripts.length || walk.dirs.length)) return `the line sets ${home}, which changes which file runs`;
  const path = sets(["PATH", "path"]);
  if (path && scripts.some((s) => s.pathSearch && !(s.word.home ?? s.word.text).includes("/"))) return `the line sets ${path}, which changes which file runs`;
  const cdpath = sets(["CDPATH", "cdpath"]);
  if (cdpath && walk.dirs.length) return `the line sets ${cdpath}, which changes which directory cd enters`;
  return undefined;
}
/** Variables naming a file a shell runs on start-up: bash's BASH_ENV (every non-interactive bash), and zsh's ZDOTDIR,
 *  whose dotfiles zsh runs (`.zshenv` always). sh's ENV is left out: only an interactive sh reads it, and `ENV=prod`
 *  is an ordinary app setting. */
const STARTUP_FILE_VARS = new Set(["BASH_ENV"]);
const ZDOTFILES = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];
/** The startup files a line's assignments name, as shell-script operands of the command that sets them. A value the
 *  guard cannot read (computed, or set by `read`) is refused through `unbound`. */
function startupOperands(walk: ShellWalk, unbound: (why: string) => void): ScriptOperand[] {
  const out: ScriptOperand[] = [];
  // zsh reads its dotfiles from ZDOTDIR, which defaults to HOME: a HOME set on a line that starts zsh names them too.
  const runsZsh = walk.commands.some((c) => c.programs.some((p) => !c.words[p]!.computed && progName(c.words[p]!.text) === "zsh"));
  for (const a of walk.assigns) {
    if (!STARTUP_FILE_VARS.has(a.name) && a.name !== "ZDOTDIR" && !(a.name === "HOME" && runsZsh)) continue;
    const v = a.value;
    if (!v || (v.computed && v.home === undefined)) { unbound(`the line sets ${a.name} to a value the guard cannot read`); continue; }
    const value = v.home ?? v.text;
    if (!value) continue; // `BASH_ENV=`: none
    const depth = walk.commands[a.cmd]?.depth ?? 0;
    const files = a.name !== "BASH_ENV" ? ZDOTFILES.map((f) => `${value.replace(/\/+$/, "")}/${f}`) : [value];
    for (const f of files) out.push({ word: { text: f, computed: false, tail: false, split: false }, lang: "shell", cmd: a.cmd, depth });
  }
  return out;
}
interface ScriptCtx { cfg: GuardConfig; now: number; cwd: string; anchor: AnchorFn; depth: number; /** Date.now() past which no more files are read */ deadline: number }
/** Judge every file a Bash line runs. Never throws: an error reading one file makes it unbound. */
function judgeScripts(command: string, ctx: ScriptCtx): ScriptJudgment {
  const walk = walkShell(command);
  const out: ScriptJudgment = { files: [] };
  if (walk.opaque) return out;
  const hold = (r: string) => { const s = r.startsWith("script:") ? r : `script:${r}`; if (!out.hold) out.hold = s; (out.holds ??= []).push(s); };
  const unbound = (why: string) => { if (!out.unbound) out.unbound = why; };
  // Startup files a shell the line starts would run first (BASH_ENV, ZDOTDIR's dotfiles), judged as scripts.
  const startup = startupOperands(walk, unbound);
  const scripts = [...walk.scripts, ...startup];
  if (!scripts.length) return out;
  // Scripts that run scripts (or package scripts that name themselves) stop here, held, never followed forever.
  if (ctx.depth > SCRIPT_MAX_DEPTH) { out.hold = "script:unreadable"; out.holds = ["script:unreadable"]; return out; }
  // `~` and `$HOME` are read as the real home and a bare name is looked up on the hook's own PATH; a line that sets
  // HOME, PATH or CDPATH where they decide which file runs makes the guard's reading differ from the shell's.
  const rebinds = rebindingReason(walk, scripts);
  if (rebinds) { out.unbound = rebinds; return out; }
  const bases = candidateBases(walk, ctx.cwd);
  const roots = trustedRoots(ctx.cfg);
  /** A path's components below the trusted root (or the cwd) it lies in; all of them when it lies in neither. */
  const innerNames = (abs: string): string[] => {
    const under = [...roots, ctx.cwd].filter((r) => abs.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
    return (under ? abs.slice(under.length + 1) : abs).split("/");
  };
  const groupHit = new Map<number, boolean>();
  const groupMissing = new Map<number, string>();
  /** real path + the directory it was judged from: a file's verdict can depend on where it runs. */
  const judged = new Set<string>();
  /** The directory the command running `s` runs in: the session cwd moved by each `cd` before it. Null when one of
   *  those is computed or may not apply (a subshell, a pipeline, the background, a nested body). */
  const cwdsBefore = (s: ScriptOperand): string[] | null => {
    if (s.cmd > sourcedCd) return null;
    let cur = ctx.cwd;
    for (const [k, d] of walk.dirs.entries()) {
      if (walk.dirCmds[k]! >= s.cmd) continue;
      if (d === null || walk.dirLoose[k]) return null;
      cur = resolve(cur, expandHome(d));
    }
    return [cur];
  };
  const pathDirs = (process.env.PATH ?? "").split(":").filter((d) => d.startsWith("/"));
  /** The first command that sources a file which itself changes directory: the walker cannot follow that cd, so a
   *  relative path after it is not known. */
  let sourcedCd = Infinity;
  for (const s of scripts) {
    if (s.unbound) { unbound(s.unbound); continue; }
    if (s.unreadable) { hold("unreadable"); continue; }
    const text = s.word.home ?? s.word.text;
    if (s.word.computed && s.word.home === undefined) { unbound(`computed path ${text.replace(/\u0001/g, "$…")}`); continue; }
    if (/^~[^/]/.test(text)) { unbound(`${text} names another user's home or the directory stack`); continue; }
    // A quoted ~ (or a single-quoted $HOME) never expands in a shell, so it names a path under the current directory:
    // what is judged must be the file that runs, never the installed tool the spelling resembles.
    const rel = s.word.quoted && s.word.home === undefined ? text : expandHome(text);
    if (s.cmd > sourcedCd && !rel.startsWith("/")) { unbound(`${text} runs after a sourced file that changes directory`); continue; }
    const absBases = rel.startsWith("/") ? [""] : bases;
    if (!absBases) { unbound(`a relative path after a computed cd: ${text}`); continue; }
    const dirsFor = (b: string) => (s.base ? resolve(b || ctx.cwd, expandHome(s.base)) : b || ctx.cwd);
    /** The directories a file found under base `b` runs in: that base for a relative operand, else every cd before. */
    const cwdsFor = (b: string): string[] | null => (b ? [dirsFor(b)] : s.base ? cwdsBefore(s)?.map((c) => resolve(c, expandHome(s.base!))) ?? null : cwdsBefore(s));
    if (s.lang === "module") {
      // `python -m name`, a module inline Python imports: judged only when it is a local file; otherwise it is installed.
      const relMod = text.split(".").join("/");
      if (!bases) { unbound(`a module after a computed cd: ${text}`); continue; }
      for (const b of bases) for (const c of [join(dirsFor(b), `${relMod}.py`), join(dirsFor(b), relMod, "__init__.py"), join(dirsFor(b), relMod, "__main__.py")]) if (isFile(c)) judgeFile(c, text, "python", s, [dirsFor(b)]);
      continue;
    }
    if (s.lang === "package") {
      for (const b of absBases) judgePackageScript(join(dirsFor(b), "package.json"), text, s, dirsFor(b));
      continue;
    }
    const pathLike = text.includes("/") || text.startsWith(".") || CODE_EXT_RE.test(text);
    let any = false;
    const tryPath = (p: string, cwds: string[] | null): void => {
      let st: ReturnType<typeof statSync> | undefined;
      try { st = statSync(p); } catch { /* absent */ }
      if (!st) return;
      if (st.isDirectory()) { if (!s.load && !s.fileOrPackage && changeable(s)) unbound(`${text} is a directory`); any = true; return; }
      if (p === "/dev/null") { any = true; return; } // an empty script
      if (!st.isFile()) { unbound(`${text} is not a regular file`); any = true; return; }
      any = true;
      judgeFile(p, text, s.lang, s, cwds);
    };
    // `source x`, `. x` look x up on PATH before the directory: every PATH match is judged too.
    if (s.pathSearch === "first" && !text.includes("/")) for (const d of pathDirs) tryPath(join(d, text), cwdsBefore(s));
    for (const b of absBases) tryPath(rel.startsWith("/") ? rel : join(dirsFor(b), rel), cwdsFor(b));
    // A JS module path loads with its extension or index file added (`import "./src/refresh"`, `-r ./setup`).
    if (!any && s.load && commentFamily(s.lang) === "js") {
      for (const b of absBases) {
        const p0 = rel.startsWith("/") ? rel : join(dirsFor(b), rel);
        const hit = [...JS_EXTS.map((e) => p0 + e), ...JS_EXTS.map((e) => join(p0, `index${e}`))].find(isFile);
        if (hit) tryPath(hit, cwdsFor(b));
      }
    }
    // `bash x` looks x up on PATH only when the directory has none.
    if (!any && s.pathSearch === "fallback" && !text.includes("/")) for (const d of pathDirs) tryPath(join(d, text), cwdsBefore(s));
    if (any) { if (s.group) groupHit.set(s.group, true); continue; }
    // Nothing on disk under that name.
    if (s.fileOrPackage && !pathLike) { for (const b of absBases) judgePackageScript(join(dirsFor(b), "package.json"), text, s, dirsFor(b)); continue; }
    if (s.load && !pathLike) continue; // a package name (`-r dotenv/config` has a slash and is judged as a path)
    if (s.lang === "exec" && !pathLike) continue;
    // A file that is not there fails to run, unless an earlier command on the line can create it first: then what
    // runs is a file the guard never read. (A file swapped in by a background job is the hook-to-run residual.)
    if (s.group) { if (!groupMissing.has(s.group)) groupMissing.set(s.group, text); continue; }
    if (changeable(s)) unbound(`missing file ${text}, which an earlier command on the line could create`);
  }
  for (const [g, text] of groupMissing) {
    const s = walk.scripts.find((x) => x.group === g)!;
    if (!groupHit.get(g) && changeable(s)) unbound(`missing file ${text}, which an earlier command on the line could create`);
  }
  return out;

  function changeable(s: ScriptOperand): boolean { return commandsBefore(walk, s).some((c) => !inert(c)); }

  function isFile(p: string): boolean { try { return statSync(p).isFile(); } catch { return false; } }
  /** A change made earlier on the line could replace this file between the guard's read and the run. */
  function rebound(s: ScriptOperand, spelledAbs: string, real: string, anchored: boolean): string | undefined {
    const before = commandsBefore(walk, s).filter((c) => !inert(c));
    if (!before.length) return undefined;
    if (!anchored) return `${s.word.home ?? s.word.text} runs after another command on the same line`;
    // An anchored file is unbound only when an earlier command names it, or a directory it is reached through, by
    // its last path component (`cp x LIFEOS/TOOLS/X.ts`, `ln -sfn /tmp/evil TOOLS`).
    const names = new Set([...innerNames(spelledAbs), ...innerNames(real)].filter((x) => x && x !== "." && x !== "..").map(lower));
    const operands = new Set(walk.scripts.map((x) => x.word));
    for (const c of before.filter(writesByName)) {
      for (const [k, w] of c.words.entries()) {
        if (c.programs.includes(k) || operands.has(w) || w.text.startsWith("-")) continue;
        const base = lower(w.text.replace(/\/+$/, "").split("/").pop() ?? "");
        if (base && names.has(base)) return `${s.word.text} is named by an earlier command on the same line`;
      }
    }
    return undefined;
  }
  /** Judge file `p` (spelled `spelled`) that operand `s` runs, from each directory in `cwds` it may run in (null:
   *  one of them is computed, so a file that is not anchored cannot be judged and is refused). */
  function judgeFile(p: string, spelled: string, lang: string, s: ScriptOperand, cwds: string[] | null): void {
    let real: string, bytes: Uint8Array;
    try { real = realpathSync(p); bytes = readFileSync(real); } catch { unbound(`${spelled} cannot be read`); return; }
    if (lang === "exec" && isBinary(bytes)) return; // a compiled program run by its path: unchanged (residual)
    // A text program run by its path inside a package manager's or the OS's own tree (`/opt/homebrew/bin/brew`) runs
    // as it did before GHSA-6q53 (PATH shims are the accepted residual); a same-line write naming it still unbinds it.
    if (lang === "exec" && underSystemTree(real)) { const why = rebound(s, p, real, true); if (why) unbound(why); return; }
    const anchoredNow = ctx.anchor(real, bytes);
    const why = rebound(s, p, real, anchoredNow);
    if (why) { unbound(why); return; }
    if (anchoredNow) return;
    // Relative paths inside the script resolve from the directory it runs in, which a computed `cd` hides.
    if (!cwds) { unbound(`${spelled} runs after a cd to a computed directory`); return; }
    if (lang === "exec") lang = shebangLang(new TextDecoder().decode(bytes.subarray(0, 512))) ?? "shell";
    // A sourced file runs in the line's own shell: a cd in it moves the directory later commands resolve from.
    if (s.pathSearch === "first" && !isBinary(bytes) && walkShell(new TextDecoder().decode(bytes)).dirs.length) sourcedCd = Math.min(sourcedCd, s.cmd);
    const head = ctx.anchor.head?.(real);
    for (const cwd of cwds) classify(real, spelled, lang, bytes, ctx.depth, head, cwd);
  }
  function judgePackageScript(pkgPath: string, name: string, s: ScriptOperand, cwd: string): void {
    let real: string, bytes: Uint8Array;
    try { real = realpathSync(pkgPath); bytes = readFileSync(real); } catch { return; } // no package.json: bun reads it as a bin
    if (ctx.anchor(real, bytes)) return;
    let scripts: Record<string, unknown> = {};
    try { scripts = (JSON.parse(new TextDecoder().decode(bytes)) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { unbound(`${pkgPath} is not valid JSON`); return; }
    const body = [`pre${name}`, name, `post${name}`].map((k) => scripts[k]).filter((v): v is string => typeof v === "string");
    if (!body.length) return;
    const why = rebound(s, pkgPath, real, false);
    if (why) { unbound(why); return; }
    const line = body.join("\n");
    const file: ScriptFile = { real, spelled: `package.json scripts.${name}`, sha256: sha256Bytes(bytes), lines: body.length, flagged: flaggedLines(body.map((text, k) => ({ no: k + 1, text }))) };
    out.files.push(file);
    // npm, pnpm, yarn and bun run a package script from the package's own directory.
    absorb(decideInner(line, ctx.depth + 1, cwd), file);
  }
  /**
   * Judge one file's code. A file a trusted root tracks (`head` is its HEAD blob) whose bytes differ from HEAD is
   * judged only on the lines it adds or changes, since HEAD is trusted: the 64 KB cap applies to those lines, and a
   * shell change that does not read on its own is judged with the whole file. Any other file is judged whole, and
   * over 64 KB or binary it is held as unreadable. Whole-line comments are never judged. The fingerprint always binds
   * the whole file's sha256.
   */
  function classify(real: string, spelled: string, lang: string, bytes: Uint8Array, depth: number, head: Uint8Array | undefined, cwd: string): void {
    const key = `${real}\0${cwd}`;
    if (judged.has(key)) return;
    judged.add(key);
    const known = out.files.find((f) => f.real === real);
    if (Date.now() > ctx.deadline) {
      if (known) known.unreadable = "not read in time";
      else out.files.push({ real, spelled, sha256: sha256Bytes(bytes), lines: 0, flagged: [], unreadable: "not read in time" });
      hold("unreadable");
      return;
    }
    const file: ScriptFile = known ?? { real, spelled, sha256: sha256Bytes(bytes), lines: 0, flagged: [] };
    if (!known) out.files.push(file);
    const unreadable = (why: string) => { file.unreadable = why; hold("unreadable"); };
    if (isBinary(bytes)) return unreadable("binary");
    const tracked = head !== undefined && bytes.length <= SCRIPT_MAX_TRACKED_BYTES && !isBinary(head);
    if (!tracked && bytes.length > SCRIPT_MAX_BYTES) return unreadable(`over ${SCRIPT_MAX_BYTES / 1024} KB`);
    const decoder = new TextDecoder();
    const contents = decoder.decode(bytes);
    const all = contents.split("\n");
    file.lines = all.length - (contents.endsWith("\n") ? 1 : 0);
    const comments = commentLineNos(lang, all);
    // JS/TS is judged with each `claude` that never reaches the program masked (ISC-537); `all` stays as written.
    const judgeLines = commentFamily(lang) === "js" ? maskInertWords(all) : all;
    const codeOf = (nos: readonly number[]): CodeLine[] => nos.filter((n) => !comments.has(n)).map((n) => ({ no: n, text: judgeLines[n - 1]! }));
    const whole = codeOf(all.map((_, k) => k + 1));
    let code = whole;
    if (tracked) {
      const headLines = decoder.decode(head).split("\n");
      const changed = changedLineNos(headLines, all);
      if (changed) {
        file.changed = changed.length;
        code = codeOf(lang === "shell" ? withContinuations(changed, all) : changed);
        if (lang === "shell" && walkShell(code.map((l) => l.text).join("\n")).opaque) code = whole;
        // A removed HEAD line can change what the unchanged lines do (a deleted --yes check or dry-run default), and
        // the lines left show nothing of it. So a change that drops any HEAD line is judged whole when the whole file
        // fits; past the cap, a change that only removes lines is held (rc-readiness P1, 2026-11-12). Residual: in a
        // file over the cap, a removed guard line paired with an added harmless line is still judged on the change.
        const removed = headLines.length - (all.length - changed.length);
        if (removed > 0 && code !== whole) {
          if (new TextEncoder().encode(whole.map((l) => l.text).join("\n")).length <= SCRIPT_MAX_BYTES) code = whole;
          else if (!code.some((l) => l.text.trim())) return unreadable(`lines removed from a file over ${SCRIPT_MAX_BYTES / 1024} KB`);
        }
      }
    }
    const text = code.map((l) => l.text).join("\n");
    if (new TextEncoder().encode(text).length > SCRIPT_MAX_BYTES) return unreadable(`${code === whole ? "" : "changes "}over ${SCRIPT_MAX_BYTES / 1024} KB`);
    file.flagged = flaggedLines(code);
    if (!text.trim()) return; // nothing but comments, or lines removed: no code to judge
    if (lang === "shell") {
      if (depth >= SCRIPT_MAX_DEPTH) return unreadable("nested too deep");
      // A file of assignments only (an env file) runs no program, so no ask-first class applies; the auth-surface
      // check still reads it (a LIFEOS_TEXTING_* assignment stays refused).
      const w = walkShell(text);
      if (!w.opaque && w.commands.length && w.commands.every(assignsOnly)) {
        const sens = sensitiveReason("Bash", { command: text }, ctx.cfg, cwd);
        if (sens && !out.sensitive) out.sensitive = sens;
        return;
      }
      absorb(decideInner(text, depth + 1, cwd), file);
      return;
    }
    absorb(decideInner(inlineForm(lang, text), depth + 1, cwd), file);
    if (out.sensitive || out.unbound) return;
    for (const imp of localImports(lang, real, text)) {
      if (judged.size >= SCRIPT_MAX_FILES) return unreadable(`imports more than ${SCRIPT_MAX_FILES} files`);
      let impReal: string, impBytes: Uint8Array;
      try { impReal = realpathSync(imp); impBytes = readFileSync(impReal); } catch { continue; }
      if (ctx.anchor(impReal, impBytes)) continue;
      classify(impReal, imp, lang, impBytes, depth, ctx.anchor.head?.(impReal), cwd);
    }
  }
  /** Decide the code a script runs as a Bash call made from `cwd`, the directory the script itself runs in. */
  function decideInner(line: string, depth: number, cwd: string): Decision {
    const auth: SenderAuth = { unlockedUntil: new Date(ctx.now + 3_600_000).toISOString() };
    return decide({ toolName: "Bash", toolInput: { command: line }, auth, cfg: ctx.cfg, now: ctx.now, tapConfigured: false, cwd, anchor: ctx.anchor, depth, deadline: ctx.deadline });
  }
  function absorb(d: Decision, file: ScriptFile): void {
    for (const f of d.scripts ?? []) if (!out.files.some((x) => x.real === f.real)) out.files.push(f);
    if (d.allow) return;
    if (d.kind === "SENSITIVE") { if (!out.sensitive) out.sensitive = d.reason.replace(/^sensitive:/, ""); return; }
    if (d.kind === "REDIRECT") { unbound(`${file.spelled}: ${d.reason.replace(/^script-unbound:/, "")}`); return; }
    out.firm = true;
    hold(d.reason);
    // Every reason the script's own code is held for, never only the first rule it matched (F52, ISC-541).
    for (const r of d.reasons ?? []) { const s = r.startsWith("script:") ? r : `script:${r}`; if (r !== "firm" && !out.holds!.includes(s)) out.holds!.push(s); }
  }
}

// ── The decision ─────────────────────────────────────────────────────────
/** Tex F53: the reply tool's full name, as the CLI reports it. */
export const REPLY_TOOL_NAME = "mcp__tex__reply";
function isReplyInput(input: Record<string, unknown> | undefined): boolean {
  return !!input && Object.keys(input).length === 1 && typeof input.text === "string";
}

export function decide(args: {
  toolName: string;
  toolInput: Record<string, unknown> | undefined;
  auth: SenderAuth | undefined;
  cfg: GuardConfig;
  now: number;
  tapConfigured: boolean;
  /** the session's working directory from the hook payload; a bare operand resolves against it (ISC-179) */
  cwd?: string;
  /** GHSA-6q53: whether a file is anchored; defaults to the real git check over trustedRoots(cfg). Tests inject one. */
  anchor?: AnchorFn;
  /** internal: how deep inside script contents this decision is */
  depth?: number;
  /** internal: the script-judgment deadline inherited from the outermost call */
  deadline?: number;
}): Decision {
  const { toolName, toolInput, auth, cfg, now, tapConfigured, cwd } = args;

  // 1. The text channel's auth surface — every tier, before anything else.
  const sens = sensitiveReason(toolName, toolInput, cfg, cwd);
  if (sens) return { allow: false, kind: "SENSITIVE", reason: `sensitive:${sens}`, message: MSG.SENSITIVE };

  // Tex F53: the reply tool only hands the bridge the text it would have sent as the reply anyway, to the sender of the
  // turn, on every tier. Exactly one string field, nothing else; any other shape is held like any unknown tool.
  if (cfg.replyTool === true && toolName === REPLY_TOOL_NAME && isReplyInput(toolInput)) return { allow: true, reason: "reply" };

  // F22 (ISC-330): a mail read aimed at a login, verification or one-time code. Locked, it is never a read the
  // locked tier runs; unlocked, it asks first wherever the call would otherwise have run unasked.
  const code = mailCodeReason(toolName, toolInput);

  // 2. Locked (non-principal senders only since ISC-84): native reads only; everything else held.
  if (!isUnlocked(auth, now)) {
    if (code) return { allow: false, kind: "LOCKED", reason: `held:${code}`, message: MSG.LOCKED };
    if (nativeRead(toolName, toolInput)) return { allow: true, reason: "read" };
    return { allow: false, kind: "LOCKED", reason: toolName === "WebFetch" ? "held:webfetch-nonowned" : `held:${toolName.toLowerCase()}`, message: MSG.LOCKED };
  }

  // 3. Unlocked = the terminal, with the terminal's own ask-first classes.
  const command = toolName === "Bash" && typeof toolInput?.command === "string" ? toolInput.command : undefined;
  // GHSA-6q53-xxc5-7rhv: every file the line runs that is not anchored is judged as if its contents were inline.
  const sj = command !== undefined
    ? judgeScripts(command, { cfg, now, cwd: cwd || process.cwd(), anchor: args.anchor ?? gitAnchor(trustedRoots(cfg)), depth: args.depth ?? 0, deadline: args.deadline ?? Date.now() + SCRIPT_BUDGET_MS })
    : undefined;
  if (sj?.sensitive) return { allow: false, kind: "SENSITIVE", reason: `sensitive:${sj.sensitive}`, message: MSG.SENSITIVE };
  // A line the walker already holds as an escape (a computed program or shell option, a script the line itself writes)
  // keeps that hold: the redirect is for what the escape check cannot see.
  if (sj?.unbound && !computedProgramName(command!)) return { allow: false, kind: "REDIRECT", reason: `script-unbound:${sj.unbound}`, message: MSG.SCRIPT_UNBOUND };
  // A call that runs non-anchored files binds to their bytes and shows them; every other call keeps its fingerprint
  // and summary byte for byte, so an approval in flight survives this change.
  const bound = sj && sj.files.length ? { fingerprint: scriptFingerprint(command!, sj.files), summary: scriptSummary(command!, sj.files), scripts: sj.files } : {};
  const fp = bound.fingerprint ?? fingerprint(toolName, toolInput);
  const held = (reason: string, message: string): Decision => {
    if (approvalMatches(auth, fp, now)) return { allow: true, consumeApproval: true, reason: `approved:${reason}`, ...bound };
    // Relay F52 (ISC-538, ISC-540): a scope leaves a call to the judge only when every reason it is held for is the
    // judge's. The first rule that matched never speaks for the line: a delete beside a push is still a delete.
    const extra = cfg.scope || cfg.plainHolds ? { reasons: holdReasons(reason, command, toolName, toolInput, sj, code, cfg) } : {};
    if (cfg.scope && extra.reasons!.every((r) => leftToJudge(r, cfg.scope))) return { allow: true, reason: `judge:${reason}`, ...bound };
    if (tapConfigured) return { allow: false, kind: "CONFIRM_TAP", reason, ...extra, ...bound };
    return { allow: false, kind: "CONFIRM", reason, message, ...extra, ...bound };
  };
  if (command !== undefined && isSendCommand(command)) {
    const eg = egressCheck(command, cfg, true);
    // P1 batch 2, S030: an owned address in the body or subject is not the recipient. The send goes unasked only when
    // its recipient arguments are found and every one is a literal owned channel, and nothing else named is foreign.
    const ownOnly = eg.ok && ownRecipientsOnly(command, cfg);
    // A message to the principal's own channels just goes, and so does a Relay text to Ring 1 or a group (send.ts
    // checks the group's members live, ISC-433); anything to anyone else asks, like the terminal (P11).
    if (!ownOnly && !sj?.hold && cfg.trustedSends !== false && trustedRelaySend(command, cfg)) return { allow: true, reason: "trusted:send" };
    // F52 ISC-539: an email whose every recipient is the principal or a Ring 1 address goes, like a Ring 1 text.
    if (!ownOnly && cfg.scope && !sj?.hold && !sj?.unbound && !code && ringMailOnly(command, cfg)) return { allow: true, reason: "trusted:mail", ...bound };
    if (!ownOnly) return held("send", MSG.CONFIRM_SEND);
  }
  let d = destructiveReason(toolName, toolInput);
  // P1 batch 2, S031: a command whose program name is computed (`$c -p`, `$(printf …) -p`, `cl?ude`) could be a nested
  // assistant the disarm check cannot read. It is held as an escape: the model re-expresses it plainly, where the
  // disarm check reads it again, or the principal confirms the exact command.
  if ((!d || d === "send") && command !== undefined && computedProgramName(command)) d = "escape";
  // F22 (ISC-330): a call that would run unasked but reads mail for a login code asks first. A call already held for
  // another reason stays held under that reason, so it is never asked about twice.
  if ((!d || d === "send") && code) return held(code, code === "escape" ? MSG.CONFIRM_ESCAPE : MSG.CONFIRM_CODE);
  // GHSA-6q53: a script that does an ask-first thing holds the call that runs it, as `script:<reason>`.
  if ((!d || d === "send") && sj?.hold) return held(sj.hold, MSG.CONFIRM_SCRIPT);
  // In a scope an allowed call keeps the files it ran, so an outer held call still binds to them (F52, ISC-542).
  if (!d || d === "send") return { allow: true, reason: "unlocked", ...(cfg.scope ? bound : {}) };
  return held(d, d === "escape" ? MSG.CONFIRM_ESCAPE : MSG.CONFIRM);
}

// ── Relay F52: what the unlocked line leaves to the judge, and the plain held line ─────────────
/** Every ask-first rule a line matches, by its finer tag. */
export function confirmTags(cmd: string): Set<string> {
  const norms = [...normalForms(cmd), ...programForms(cmd)];
  const out = new Set<string>();
  for (const r of CONFIRM_RULES) {
    if (!(r.re.test(cmd) || norms.some((n) => r.re.test(n)))) continue;
    if (r.reason === "delete" && deletesOnlyScratch(cmd)) continue;
    out.add(r.tag ?? r.reason);
  }
  return out;
}
/** Every reason inline interpreter code is held for. inlineCodeReason() stops at the first; a scope must see them all,
 *  so code that both hides a call and deletes is a delete as well as an escape. */
function inlineCodeReasons(cmd: string): Set<string> {
  const out = new Set<string>();
  for (const c of walkShell(cmd).commands) {
    for (const p of c.programs) {
      const flags = INLINE_CODE_FLAGS[progName(c.words[p]!.text).replace(/\.exe$/, "")];
      if (!flags) continue;
      for (let i = p + 1; i < c.words.length; i++) {
        const w = c.words[i]!;
        if (w.text === "-") { out.add("escape"); break; }
        if (!flags.has(w.text)) { if (w.computed || !w.text.startsWith("-")) break; continue; }
        const code = c.words[i + 1];
        if (!code || code.computed) { out.add("escape"); continue; }
        if (INLINE_SPAWN_RE.test(code.text) || INLINE_HIDDEN_RE.test(code.text)) out.add("escape");
        if (INLINE_DELETE_RE.test(code.text)) out.add("delete");
      }
    }
  }
  return out;
}
/**
 * Every reason a held call is held for, gathered from every check decide() runs, whatever order they ran in: each
 * ask-first rule the line matches, inline code, a nested agent, a computed program name, a mail-code read, a send to
 * anyone not owned, and what its scripts hold. A hold from a script's own code is "firm": that code was decided under
 * the same scope, so what it still holds is never the judge's. The reason decide() held under is always included.
 */
function holdReasons(reason: string, command: string | undefined, toolName: string, toolInput: Record<string, unknown> | undefined, sj: ScriptJudgment | undefined, code: string | undefined, cfg: GuardConfig): string[] {
  const out = new Set<string>();
  if (command === undefined) return [reason];
  for (const t of confirmTags(command)) out.add(t);
  for (const r of inlineCodeReasons(command)) out.add(r);
  // A push that deletes a remote ref or overwrites history is a delete as well as a push, so it is never the judge's alone.
  if (out.has("push") && !plainPushOnly(command)) out.add("push-other");
  if (runsNestedAgent(command)) out.add("nested-agent");
  if (computedProgramName(command)) out.add("escape");
  if (code) out.add(code);
  if (sj?.unbound) out.add("unbound");
  if (sj?.hold) { if (sj.firm) out.add("firm"); for (const r of sj.holds ?? [sj.hold]) out.add(r); }
  if (isSendCommand(command) && !(egressCheck(command, cfg, true).ok && ownRecipientsOnly(command, cfg))) out.add("send");
  // The reason decide() held under, unless a finer tag already names it (git push is held as "publish", tagged "push").
  const covered = out.has(reason) || (reason === "publish" && out.has("push"));
  if (!covered) out.add(reason);
  void toolName; void toolInput;
  return [...out];
}
/** Flags a plain push may carry. Not here on purpose: anything that forces, deletes, mirrors or prunes, and --no-verify, which would skip the pre-push check that keeps the private trees off public remotes. */
const SAFE_PUSH_FLAGS = new Set(["-u", "--set-upstream", "--tags", "--follow-tags", "--dry-run", "-n", "-q", "--quiet", "-v", "--verbose", "--progress", "--porcelain", "--atomic"]);
/** A named remote or branch, or a src:dst refspec with both sides named: never a URL, a +forced ref or an empty source. */
const SAFE_PUSH_WORD = /^[A-Za-z0-9][A-Za-z0-9._\/-]*(?::[A-Za-z0-9][A-Za-z0-9._\/-]*)?$/;
/**
 * True only when every push the line mentions is an exactly plain one: the literal program `git` (no wrapper, no
 * variable set in front, optionally `-C <dir>`), then `push`, then only named remotes and branches and the flags
 * above. A push spelled any other way (a -c setting, an abbreviated or unknown flag, a URL, git config on the line)
 * may delete or overwrite, so it is never the judge's alone. An allow-list, because the ways to spell a destructive
 * push are open-ended.
 */
function plainPushOnly(cmd: string): boolean {
  if (/\bGIT_[A-Z_]+=|\bgit\b[^|;&\n]*\bconfig\b|(?:^|[;&|(]\s*)[A-Za-z_][A-Za-z0-9_]*=\S*\s+git\b/.test(cmd)) return false;
  const walk = walkShell(cmd);
  if (walk.opaque || walk.stdinShell || walk.computedProgram) return false;
  let pushes = 0;
  for (const c of walk.commands) {
    for (const p of c.programs) {
      const w = c.words[p]!;
      if (w.computed) return false;
      if (progName(w.text) !== "git") continue;
      if (c.programs.length !== 1 || p !== 0 || w.text !== "git") return false;
      const rest = c.words.slice(1);
      if (rest.some((x) => x.computed) || c.moreArgs) return false;
      const toks = rest.map((x) => x.text);
      let i = 0;
      while (toks[i] === "-C" && toks[i + 1] !== undefined && !toks[i + 1]!.startsWith("-")) i += 2;
      if (toks[i] !== "push") { if (toks.some((t) => /\bpush\b/.test(t))) return false; continue; }
      pushes++;
      // The first plain word is the remote, and it must be a name: host:path and URLs are other places to push to.
      let named = 0;
      for (const t of toks.slice(i + 1)) {
        if (SAFE_PUSH_FLAGS.has(t)) continue;
        if (!(named++ === 0 ? /^[A-Za-z0-9][A-Za-z0-9_-]*$/ : SAFE_PUSH_WORD).test(t)) return false;
      }
    }
  }
  // Every "push" the ask-first rule saw must be one of these, so none hides in a word this walk did not read.
  return pushes > 0 && (cmd.match(/\bpush\b/g) ?? []).length === pushes;
}
const JUDGED = new Set(["deploy", "push"]);
/** A hold reason the scope leaves to the judge: a deploy or a git push on the line itself, nothing else. With no scope,
 *  none is. A script's own hold ("script:deploy", always beside "firm"), "unbound", "escape" and an unreadable file never are. */
export function leftToJudge(reason: string, scope: GuardConfig["scope"]): boolean {
  return !!scope && JUDGED.has(reason);
}
/** The one real gmail.ts, in every spelling. */
function mailToolPaths(): Set<string> {
  const out = new Set<string>();
  for (const L of new Set([lifeosDir(), join(claudeDir(), "LIFEOS"), join(HOME(), ".claude", "LIFEOS")])) for (const form of pathForms(join(L, "TOOLS", "gmail.ts"))) out.add(form);
  return out;
}
/** The one command of a line when it is a literal run of the real mail tool, with its arguments; else null. */
function realMailRun(c: WalkCommand): { args: Array<string | null> } | null {
  if (c.programs.length !== 1 || c.depth !== 0 || c.moreArgs) return null;
  const p = c.programs[0]!;
  const prog = c.words[p]!;
  const script = c.words[p + 1];
  // The literal program, with nothing set in front but the mail skill's own marker.
  // release-allow: private-skill-names (the mail skill's own optional env marker; an install without that skill never sets it, so a run simply carries no marker)
  if (prog.computed || prog.text !== "bun" || c.words.slice(0, p).some((w) => w.computed || w.text !== "LIFEOS_SKILL=_COMMUNICATION")) return null;
  // An absolute path as the shell will read it: a quoted ~ stays a literal ~ and is some other file.
  if (!script || script.computed || (script.quoted && !script.text.startsWith("/"))) return null;
  const abs = expandHome(script.text);
  if (!abs.startsWith("/") || !pathForms(abs).some((f) => mailToolPaths().has(f))) return null;
  return { args: c.words.slice(p + 2).map((w) => (w.computed ? null : w.text)) };
}
/**
 * F52 ISC-539: true only when the whole line is one literal `bun` run of the real gmail.ts by absolute path (nothing
 * beside it, no cd, no write, no computed word), its subcommand is exactly "send", and its recipients are all owned
 * or Ring 1 email addresses with no other address anywhere in the line. One send, read whole, or it asks.
 */
export function ringMailOnly(command: string, cfg: GuardConfig): boolean {
  const ring = (cfg.trustedHandles ?? []).filter((h) => h.includes("@"));
  if (!ring.length) return false;
  const walk = walkShell(command);
  if (walk.opaque || walk.stdinShell || walk.computedProgram || walk.writes.length || walk.commands.length !== 1) return false;
  const run = realMailRun(walk.commands[0]!);
  if (!run || gmailSendRecipients(run.args) === null) return false;
  const wide: GuardConfig = { ...cfg, ownChannels: { ...cfg.ownChannels, emails: [...cfg.ownChannels.emails, ...ring] } };
  return egressCheck(command, wide, true).ok && ownRecipientsOnly(command, wide);
}

/**
 * Relay F52 ISC-541: the confirmation describes the action in plain language. One fixed
 * phrase per kind of thing a yes would do, for every reason the call is held for, so a delete beside a deploy is named
 * as both and nothing in a class can be described as something milder in it. The session's own reply, above the line,
 * says what the step is for. The one value taken from the command is an email's recipients, and only when the line is a
 * single run of gmail.ts whose flags parse without any doubt; otherwise the line says it cannot name them. It carries
 * no command, path, file name, flag, hash or line number. The yes still binds to the exact bytes through the
 * fingerprint. It ends on a question so a 👍 reads as its answer (tapback.ts asksQuestion).
 */
export const PLAIN_HELD_PREFIX = "🔒 Needs your OK:";
const PLAIN_UNKNOWN = "run a step I can't put in plain words";
const PLAIN_KIND: Record<string, string> = {
  delete: "delete things, which can't be undone", spend: "make a change that moves money", publish: "publish something publicly",
  deploy: "put a new version of one of your sites or apps live", push: "push your changes to a remote repo", "push-other": "push in a way that can overwrite or delete what is on the remote", send: "send a message to someone else",
  secrets: "open your sealed keys", "otp-mail": "read a sign-in code from your mail", "nested-agent": "start another assistant session",
};
/** A plain address whose last label is a common top-level domain. A closed list: anything else (icon@2x.png, a hash, a file) is never named. */
const PLAIN_ADDRESS = /^[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.(?:com|org|net|edu|gov|mil|io|ai|co|us|uk|ca|de|fr|au|jp|nl|se|no|ch|es|it|ie|nz|me|dev|app|info|example)$/i;
const MAIL_NO_NAME = "send an email to someone I can't name here";
/** gmail.ts flags that take no value; any other flag is taken to carry one. */
const MAIL_BARE_FLAGS = new Set(["--no-copy", "--html", "--dry-run", "--body-stdin"]);
/**
 * The recipients a gmail.ts argument list names, or null when it cannot be read without doubt: a computed word, a
 * subcommand other than "send" (a reply or a saved draft reaches people the line never names), a bare "--", a short
 * flag, a flag whose value itself looks like a flag, or a recipient that is not a plain address.
 */
function gmailSendRecipients(args: Array<string | null>): string[] | null {
  const to: string[] = [];
  const positional: string[] = [];
  const take = (v: string): boolean => { for (const a of v.split(",").map((s) => s.trim())) { if (!PLAIN_ADDRESS.test(a)) return false; to.push(a.toLowerCase()); } return true; };
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === null || t === undefined || t === "--") return null;
    const eq = /^--(to|cc|bcc)=(.*)$/.exec(t);
    if (eq) { if (!take(eq[2]!)) return null; continue; }
    if (!t.startsWith("-")) { positional.push(t); continue; }
    if (!t.startsWith("--")) return null;
    if (t.includes("=") || MAIL_BARE_FLAGS.has(t)) continue;
    const v = args[++i];
    if (v === null || v === undefined || v.startsWith("-")) return null;
    if (/^--(?:to|cc|bcc)$/.test(t) && !take(v)) return null;
  }
  return positional.length === 1 && positional[0] === "send" && to.length ? to : null;
}
function plainSend(cmd: string, cfg: GuardConfig): string {
  const walk = walkShell(cmd);
  if (walk.opaque || walk.stdinShell || walk.computedProgram || walk.commands.length !== 1) return PLAIN_KIND.send!;
  // Only the real mail tool is an email: a file that merely has its name is a script like any other.
  const run = realMailRun(walk.commands[0]!);
  if (!run) return PLAIN_KIND.send!;
  const named = gmailSendRecipients(run.args);
  if (!named) return MAIL_NO_NAME;
  const own = new Set(cfg.ownChannels.emails.map((e) => e.toLowerCase()));
  const list = [...new Set(named)].filter((a) => !own.has(a));
  if (!list.length) return MAIL_NO_NAME;
  if (list.length > 3) return `send an email to ${list.length} people`;
  return `send an email to ${list.length === 1 ? list[0] : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`}`;
}
export function plainHeld(reasons: string | readonly string[], toolName: string, toolInput: Record<string, unknown> | undefined, cfg: GuardConfig): string {
  const cmd = toolName === "Bash" && typeof toolInput?.command === "string" ? toolInput.command : "";
  const whats = new Set<string>();
  for (const r of typeof reasons === "string" ? [reasons] : reasons) {
    if (r === "firm") continue; // named by the script reasons beside it
    if (r.startsWith("script:")) { const k = PLAIN_KIND[r.replace(/^(?:script:)+/, "")]; whats.add(k ? `${k} (from inside a script)` : PLAIN_UNKNOWN); continue; }
    whats.add(r === "send" && cmd ? plainSend(cmd, cfg) : PLAIN_KIND[r] ?? PLAIN_UNKNOWN);
  }
  const list = [...whats];
  if (!list.length) list.push(PLAIN_UNKNOWN);
  const joined = list.length === 1 ? list[0]! : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `${PLAIN_HELD_PREFIX} this will ${joined}. 👍 or “yes” to go ahead?`;
}

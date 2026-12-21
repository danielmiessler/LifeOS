/**
 * SendGate — the check that lives inside every send and publish tool (assay-everywhere ISC-11, ISC-31, ISC-32; Design.md §6).
 *
 * Nothing leaves this machine under the principal's name, or to another person, without a passing proof of the exact bytes
 * being sent. The check is a library call made by the tool immediately before its network call, so it holds whoever runs
 * the tool: an interactive session, a launchd job, an employee agent, a daemon. A hook cannot promise that; a tool can.
 *
 * THREAT MODEL, stated once: the real security boundary is the uid. The agent runs as the same user as this code, so
 * anything it can read or write, this gate cannot hide. The guard is a DETERRENT (a PreToolUse path guard, signed tokens,
 * session binding) plus a DETECTOR (an append-only mint log that auditOverrides cross-checks against the output ledger,
 * a critical Vigil event on any mismatch). Admission never depends on state the agent can write without detection:
 * a stored receipt is never trusted to admit (the code tier always runs on the exact bytes), and an override token is an
 * HMAC under a Keychain key. A text guard cannot see `bun -e` or a script file that writes the state dir; the HMAC and the
 * tripwire are what cover that.
 *
 * What sendGate does with `{ channel, destination, body, attachments }`:
 *   1. Hashes the exact bytes (the body, and each attachment separately) and stores a content-addressed copy under the
 *      proof dir (0600), so what is proofed is byte-for-byte what is transmitted.
 *   2. ALWAYS runs Proof's code tier in-process, at the send's own destination, on those exact bytes (about 0.1 s). No
 *      judge runs inside a gate: the judge function handed to Proof throws, so any model check reads unavailable. A stored
 *      receipt is never an admission: it may only add an earned-judge no (a non-code fail finding) and can never lower a
 *      code fail. A tool that sets `toPrincipal` (every recipient is the principal's own address or line) proofs at
 *      hand-off, where the principal's own home path only flags; a real secret still fails there.
 *   3. A code fail, an earned no, or an unavailable measurement is `ok:false`; unearned flags are `ok:true` and returned
 *      for the caller to print.
 *   4. Fails CLOSED. Any exception inside the gate is `ok:false` ("send gate errored, nothing sent") plus a Vigil event that
 *      carries the channel, the kind and a sha prefix, never the body, an address or a path.
 *   5. A blocked send writes a pending record to the SendGate state dir (outside the USER repo, 0700/0600). Only the
 *      principal's own prompt, in the session that hit the block, can turn a pending record into a one-use, 15-minute,
 *      HMAC-signed override token bound to channel + destination (hooks/SendOverride.hook.ts, maintainer-side, not shipped); every mint is logged to an (maintainer-side; not in the public release)
 *      append-only mint log; auditOverrides() proves each `overridden` ledger line has a matching mint. The PreToolUse guard
 *      denies the agent any Bash/Write/Edit that touches the state dir. Headless callers cannot override, and a headless
 *      block is a high Vigil event.
 *
 * After the caller transmits successfully it calls recordSent / recordSentAll (or uses gatedTransmit, which does both),
 * which writes one OutputLedger line per item: sha256, bytes and a redacted target class, never content or an address.
 *
 * Doc: LIFEOS/DOCUMENTATION/Assay/AssaySystem.md § Sends and publishes.
 *
 * @version 1.0.1.0
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { invariant } from "../Invariant.ts";
import { getClaudeDir, getLifeosDir } from "../Paths.ts";
import { receiptDir, receiptHeadSha, receiptId, receiptsBySha, SHA_LOOKUP_MAX_FILES, mayPresentSha, type ProofFinding, type ProofReceipt } from "./ProofReceipt.ts";
import { identifyingShape, ledgerDir, readOutputLinesChecked, recordOutput, type OutputDecision, type OutputKind } from "./OutputLedger.ts";
import { outputKind } from "./ProofKinds.ts";
import { loadVigilEmit } from "./VigilOptional.ts";
import { deadShortLinks, describeDead, shortLinkHost, type DeadLink } from "./ShortLinks.ts";

export type SendDestination = "send" | "publish";
/** The destination a proof ran at: a send's own, or "handoff" for a message addressed only to the principal. */
type ProofDestination = SendDestination | "handoff";
export type GateKind = OutputKind;

export type GateInput = {
  /** A plain token naming the tool: gmail, x, discord, broadcast, imessage, omny. */
  channel: string;
  destination: SendDestination;
  /** The exact bytes the tool will transmit (for an email: the canonical text with the subject in it). */
  body: string | Uint8Array;
  kind?: GateKind;
  /** A redacted class for the ledger ("email", "x", "discord", "slack", "imessage"), never an address. */
  recipientClass?: string;
  /** Absolute paths of files transmitted beside the body; each is hashed and proofed on its own. */
  attachments?: string[];
  /**
   * True when every recipient is the principal's own address or line: a message to the principal is a hand-off, not an
   * outward send. The proof then runs at destination "handoff" (the principal's own home path only flags; a real secret
   * still fails) and a hand-off receipt admits it. The caller decides this from config, never from the message text.
   */
  toPrincipal?: boolean;
  /**
   * The prose we wrote inside `body`, for the voice check: an email's text without its headers and quoted reply, an
   * article without its title line. Defaults to the whole body. The tool computes it from the same fields it sends.
   */
  voiceText?: string;
};

export type GateItem = { role: "body" | "attachment"; sha256: string; receipt_id: string; file: string; decision: "allowed" | "allowed-labelled" | "overridden" };
export type GateOk = { ok: true; receipt_id: string; sha256: string; reason: string; flags: ProofFinding[]; /** ISC-24: some admitted item had no ideal-state check pass; the send is labelled, never "proofed". */ unmeasured?: boolean; overridden: boolean; items: GateItem[]; channel: string; destination: ProofDestination; kind: GateKind; target: string };
export type GateBlocked = { ok: false; reason: string; findings: ProofFinding[]; sha256: string | null; proofCommand: string | null; file: string | null };
export type GateResult = GateOk | GateBlocked;

export type GateDeps = {
  /** SendGate state (pending records, tokens, override log). Default ~/.local/state/lifeos/sendgate or LIFEOS_SENDGATE_DIR. */
  stateDir?: string;
  /** Where the exact bytes proofed live. Default ~/.local/state/lifeos/send-proof or LIFEOS_SENDGATE_PROOF_DIR. */
  proofDir?: string;
  /** Output ledger dir; LIFEOS_OUTPUT_LEDGER_DIR also redirects it. */
  ledgerDir?: string;
  /** Vigil emitter; the default is LIFEOS/VIGIL/Emit.ts. */
  emit?: (event: Record<string, unknown>) => void;
  now?: () => Date;
  /** Treat the caller as headless (no override honored). Default: LIFEOS_NOTIFICATION_CHANNEL === "headless". */
  headless?: boolean;
  /** Session id stamped on pending records (default CLAUDE_SESSION_ID). */
  sessionId?: string;
  /** HMAC key for override tokens and mint records. Test seam only: the default is the macOS Keychain item or the Linux Secret Service entry. */
  mintKey?: string;
  /** Test seam: the platform whose keystore mintKey uses (default process.platform). No environment override exists. */
  platform?: NodeJS.Platform;
  /** Test seam: the secret-tool binary the Linux branch runs (default: resolveSecretTool(), never PATH). No environment override exists. */
  secretToolBin?: string;
  /** Where the override-minting hook would be installed. Default: the hooks directory of the Claude home. */
  hooksDir?: string;
  /** Test seam: replaces the voice-audit lookup (voiceAuditFor), as runProofFn replaces the code tier. */
  voiceAuditFn?: (text: string) => VoiceAudit | null;
  /** Seam for the short-link check: the dead links a text names, as a sentence each. Default asks the host (ShortLinks.ts). */
  shortLinkCheckFn?: (text: string) => Promise<string | null>;
  /** Test seam: replaces Proof's runProof. */
  runProofFn?: (o: { artifact: string; destination: ProofDestination; judgeManyFn: () => Promise<never> }) => Promise<unknown>;
};

export const TOKEN_TTL_MS = 15 * 60_000;
export const PENDING_MAX_AGE_MS = 60 * 60_000;
const HEX64 = /^[0-9a-f]{64}$/;
const CHANNEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TARGET_CLASS = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const SEND_DESTS: readonly string[] = ["send", "publish"];

export function sendGateStateDir(deps: Pick<GateDeps, "stateDir"> = {}): string {
  if (deps.stateDir) return deps.stateDir;
  if (process.env.LIFEOS_SENDGATE_DIR) return process.env.LIFEOS_SENDGATE_DIR;
  // Under `bun test` with no override the state is a per-process temp dir, so a test can never write the real one.
  if (process.env.NODE_ENV === "test") return join(tmpdir(), `lifeos-sendgate-test-${process.pid}`);
  return join(homedir(), ".local", "state", "lifeos", "sendgate");
}
export function sendGateProofDir(deps: Pick<GateDeps, "proofDir"> = {}): string {
  if (deps.proofDir) return deps.proofDir;
  if (process.env.LIFEOS_SENDGATE_PROOF_DIR) return process.env.LIFEOS_SENDGATE_PROOF_DIR;
  if (process.env.NODE_ENV === "test") return join(tmpdir(), `lifeos-send-proof-test-${process.pid}`);
  return join(homedir(), ".local", "state", "lifeos", "send-proof");
}

const sha256 = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
function privateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}
function writePrivate(file: string, data: string | Uint8Array): void {
  writeFileSync(file, data, { mode: 0o600 });
  chmodSync(file, 0o600);
}
const isHeadless = (deps: GateDeps): boolean => deps.headless ?? process.env.LIFEOS_NOTIFICATION_CHANNEL === "headless";

// ── Vigil (never throws, never carries a body, an address or a path) ──────────

function vigil(kind: GateKind | "n/a", channel: string, shaPrefix: string, what: string, deps: GateDeps, severity: "high" | "critical" = "high"): void {
  try {
    const now = (deps.now ?? (() => new Date()))();
    const safeChannel = CHANNEL.test(channel) ? channel : "unknown";
    const event = {
      id: randomUUID(), source: "sendgate", ts: now.toISOString(), kind: "security", severity,
      title: what.slice(0, 120),
      summary: `channel=${safeChannel} kind=${kind} sha=${shaPrefix}`,
      ref: null, url: null, privacy_class: "public",
      dedup_key: `sendgate:${what.replace(/[^a-z]+/gi, "-").toLowerCase().slice(0, 40)}:${safeChannel}:${shaPrefix}:${Math.floor(now.getTime() / 3_600_000)}`,
    };
    if (deps.emit) { deps.emit(event); return; }
    try { loadVigilEmit()?.(event as never); } catch { /* the outbox is best effort */ }
  } catch { /* a monitoring failure never changes the gate's answer */ }
}

// ── Pending records and override tokens ───────────────────────────────────────

export type PendingRecord = { id: string; sha: string; shas: string[]; channel: string; destination: SendDestination; reason: string; ts: string; session_id?: string };
export type OverrideToken = { pending_id: string; shas: string[]; channel: string; destination: SendDestination; session_id: string; minted_at: string; expires_at: string; hmac: string };

const pendingDir = (deps: GateDeps) => join(sendGateStateDir(deps), "pending");
const tokenDir = (deps: GateDeps) => join(sendGateStateDir(deps), "tokens");
export const MINT_KEY_SERVICE = "lifeos-sendgate-mint";
const MINT_LOG = "mints.jsonl";

// Read both Claude Code session variables so a block binds to its session and approval can release it.
const sessionIdOf = (deps: GateDeps): string => deps.sessionId ?? (process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || "");

/** Where the system secret-tool may live. Searched in this order; PATH is never consulted. */
export const SECRET_TOOL_CANDIDATES: readonly string[] = ["/usr/bin/secret-tool", "/bin/secret-tool", "/usr/local/bin/secret-tool", "/run/current-system/sw/bin/secret-tool"];

/**
 * The first candidate that exists, is a regular file owned by uid 0 and is not group- or world-writable, else null. A
 * user-owned binary is refused: a key held in the Secret Service is only as private as the program asked to read it.
 */
export function resolveSecretTool(candidates: readonly string[] = SECRET_TOOL_CANDIDATES): string | null {
  for (const c of candidates) {
    try {
      const st = statSync(c);
      if (st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0) return c;
    } catch { /* absent: try the next */ }
  }
  return null;
}

const MINT_LOCK = "mint-key.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 2_000;
const sleepMs = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Linux: the key lives in the Secret Service (libsecret) under service MINT_KEY_SERVICE, account lifeos. */
function mintKeyLinux(deps: GateDeps, create: boolean): string | null {
  const bin = deps.secretToolBin ?? resolveSecretTool();
  if (!bin) return null;
  // Three-way read: a key, ABSENT (exit 1, no signal, nothing on stdout or stderr), or UNREADABLE (a timeout, stderr
  // text, any other status, a short or malformed value). Only a proven absence may lead to a store: a failed read must
  // never replace a valid key, which would silently void every grant and ratification signed under it.
  type Read = { key: string } | "absent" | "unreadable";
  const lookup = (): Read => {
    try {
      const out = execFileSync(bin, ["lookup", "service", MINT_KEY_SERVICE, "account", "lifeos"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 }).trim();
      return out.length >= 16 ? { key: out } : "unreadable";
    } catch (e) {
      const x = e as { status?: number | null; signal?: string | null; stdout?: unknown; stderr?: unknown };
      const empty = (v: unknown): boolean => v === undefined || v === null || String(v).length === 0;
      return x.status === 1 && !x.signal && empty(x.stdout) && empty(x.stderr) ? "absent" : "unreadable";
    }
  };
  const read = (): string | null => { const r = lookup(); return typeof r === "object" ? r.key : null; };
  const first = lookup();
  if (typeof first === "object") return first.key;
  if (!create || first === "unreadable") return null;
  // Create under an exclusive lock so two first mints cannot store two keys.
  const lock = join(privateDir(sendGateStateDir(deps)), MINT_LOCK);
  let fd: number | null = null;
  for (let attempt = 0; attempt < 2 && fd === null; attempt++) {
    try { fd = openSync(lock, "wx", 0o600); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return read();
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS; } catch { /* vanished: retry */ }
      if (stale) { try { unlinkSync(lock); } catch { /* another process removed it */ } continue; }
      // Someone else is creating the key: wait for what they store.
      const until = Date.now() + LOCK_WAIT_MS;
      for (;;) {
        const k = read();
        if (k || Date.now() >= until) return k;
        sleepMs(50);
      }
    }
  }
  if (fd === null) return read();
  try {
    const again = lookup(); // re-read inside the lock: a racing creator may have finished first
    if (typeof again === "object") return again.key;
    if (again === "unreadable") return null;
    try { execFileSync(bin, ["store", "--label=LifeOS send gate mint key", "service", MINT_KEY_SERVICE, "account", "lifeos"], { input: randomBytes(32).toString("hex"), stdio: ["pipe", "ignore", "ignore"], timeout: 5000 }); } catch { /* locked keyring or denied: the read below decides */ }
    return read();
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
    try { unlinkSync(lock); } catch { /* gone */ }
  }
}

/**
 * The HMAC key lives in the macOS login Keychain or, on Linux, the Secret Service; both entries are named MINT_KEY_SERVICE.
 * `create` makes it on the first mint; the consume side never creates one (no key means no token can verify, so nothing
 * is admitted). Tests inject `deps.mintKey`. No environment override exists: a key an agent could set for one command
 * would let it sign its own token.
 */
export function mintKey(deps: GateDeps = {}, create = false): string | null {
  if (deps.mintKey !== undefined) return deps.mintKey.length >= 8 ? deps.mintKey : null;
  if ((deps.platform ?? process.platform) === "linux") return mintKeyLinux(deps, create);
  const read = (): string | null => {
    try { const k = execFileSync("security", ["find-generic-password", "-s", MINT_KEY_SERVICE, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim(); return k.length >= 16 ? k : null; } catch { return null; }
  };
  const have = read();
  if (have || !create) return have;
  try { execFileSync("security", ["add-generic-password", "-a", "lifeos", "-s", MINT_KEY_SERVICE, "-w", randomBytes(32).toString("hex")], { stdio: ["ignore", "ignore", "ignore"], timeout: 5000 }); } catch { /* raced or denied: read below decides */ }
  return read();
}

type Signed = Pick<OverrideToken, "pending_id" | "shas" | "channel" | "destination" | "session_id" | "minted_at" | "expires_at">;
/** HMAC-SHA256 over (pending_id, shas, channel, destination, session_id, minted_at, expires_at), hex. */
export function signToken(t: Signed, key: string): string {
  return createHmac("sha256", key).update(JSON.stringify([t.pending_id, t.shas, t.channel, t.destination, t.session_id, t.minted_at, t.expires_at])).digest("hex");
}
function hmacOk(t: Signed & { hmac?: unknown }, key: string): boolean {
  if (typeof t.hmac !== "string" || !HEX64.test(t.hmac)) return false;
  if (!Array.isArray(t.shas) || typeof t.pending_id !== "string" || typeof t.channel !== "string" || typeof t.destination !== "string" || typeof t.session_id !== "string" || typeof t.minted_at !== "string" || typeof t.expires_at !== "string") return false;
  const want = Buffer.from(signToken(t, key), "hex"), got = Buffer.from(t.hmac, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

function writePending(rec: PendingRecord, deps: GateDeps): void {
  invariant(HEX64.test(rec.sha) && rec.shas.length > 0 && rec.shas.every((s) => HEX64.test(s)), "a pending send record names sha256 hashes");
  invariant(CHANNEL.test(rec.channel) && SEND_DESTS.includes(rec.destination), "a pending send record names a channel token and a send destination");
  invariant(rec.reason.length > 0 && rec.reason.length <= 500, "a pending send record carries a bounded reason");
  const dir = privateDir(pendingDir(deps));
  writePrivate(join(dir, `${rec.id}.json`), JSON.stringify(rec));
  // Old records are noise; the dir stays small.
  const cutoff = Date.parse(rec.ts) - 24 * 3_600_000;
  for (const f of readdirSync(dir)) { try { if (statSync(join(dir, f)).mtimeMs < cutoff) unlinkSync(join(dir, f)); } catch { /* raced */ } }
}

/** Pending records, newest first. */
export function listPending(deps: GateDeps = {}): PendingRecord[] {
  const dir = pendingDir(deps);
  if (!existsSync(dir)) return [];
  const out: PendingRecord[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as PendingRecord;
      if (r && typeof r.id === "string" && Array.isArray(r.shas) && r.shas.every((s) => HEX64.test(s)) && Number.isFinite(Date.parse(r.ts))) out.push(r);
    } catch { /* unreadable record: ignored */ }
  }
  return out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

/**
 * A send tool run from Bash has no session id, so its block is written with none and no override could ever release it.
 * The PostToolUse side of that Bash call knows the session: it passes the call's output, and every pending record with no
 * session whose `Block <sha8>` line appears in that output, written in the last ten minutes, is stamped with the
 * session. Matching on the printed sha prefix ties the record to the exact call that printed it.
 */
export function stampPendingSession(output: string, sessionId: string, deps: GateDeps = {}, now = Date.now()): number {
  if (!sessionId || !output.includes("Block ")) return 0;
  const shown = new Set([...output.matchAll(/\bBlock ([0-9a-f]{8})\b/g)].map((m) => m[1]!));
  if (shown.size === 0) return 0;
  let n = 0;
  for (const r of listPending(deps)) {
    if (r.session_id || !shown.has(r.sha.slice(0, 8)) || now - Date.parse(r.ts) > 600_000) continue;
    invariant(sessionId.length <= 200, "a session id is bounded");
    writePrivate(join(privateDir(pendingDir(deps)), `${r.id}.json`), JSON.stringify({ ...r, session_id: sessionId }));
    n++;
  }
  return n;
}

/** True when a token was ever minted for this pending record (live or used): one override per block. */
export function tokenExists(pendingId: string, deps: GateDeps = {}): boolean {
  const dir = tokenDir(deps);
  return existsSync(join(dir, `${pendingId}.json`)) || existsSync(join(dir, `${pendingId}.used`));
}

/**
 * Mint the one-use, 15-minute, HMAC-signed token for a pending record, and append one line to the mint log. Called only
 * by the principal-prompt hook. Returns null when a token already exists for the record or no key can be had.
 */
export function mintToken(rec: PendingRecord, deps: GateDeps = {}): OverrideToken | null {
  if (tokenExists(rec.id, deps)) return null;
  const key = mintKey(deps, true);
  if (!key) return null;
  const now = (deps.now ?? (() => new Date()))();
  const base: Signed = { pending_id: rec.id, shas: rec.shas, channel: rec.channel, destination: rec.destination, session_id: rec.session_id ?? "", minted_at: now.toISOString(), expires_at: new Date(now.getTime() + TOKEN_TTL_MS).toISOString() };
  invariant(base.shas.length > 0 && base.shas.every((s) => HEX64.test(s)), "a token names sha256 hashes");
  invariant(CHANNEL.test(base.channel) && SEND_DESTS.includes(base.destination), "a token binds a channel token and a send destination");
  invariant(Date.parse(base.expires_at) - Date.parse(base.minted_at) === TOKEN_TTL_MS, "a token lives exactly 15 minutes");
  const token: OverrideToken = { ...base, hmac: signToken(base, key) };
  const dir = privateDir(tokenDir(deps));
  writePrivate(join(dir, `${rec.id}.json`), JSON.stringify(token));
  // The tripwire's other half: every legitimate mint leaves one append-only line the ledger audit can match.
  const logDir = privateDir(sendGateStateDir(deps));
  appendFileSync(join(logDir, MINT_LOG), JSON.stringify({ ...token }) + "\n", { mode: 0o600 });
  chmodSync(join(logDir, MINT_LOG), 0o600);
  return token;
}

/**
 * A live, correctly signed token covering every sha and bound to this channel + destination, consumed atomically
 * (rename) so a token admits exactly one send. A token whose HMAC does not verify is never consumed and never admits.
 */
function consumeToken(shas: string[], channel: string, destination: SendDestination, deps: GateDeps): OverrideToken | null {
  const dir = tokenDir(deps);
  if (!existsSync(dir)) return null;
  const key = mintKey(deps, false);
  if (!key) return null;
  const now = (deps.now ?? (() => new Date()))().getTime();
  const session = sessionIdOf(deps);
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    let t: OverrideToken;
    try { t = JSON.parse(readFileSync(join(dir, f), "utf8")) as OverrideToken; } catch { continue; }
    if (!t || !Array.isArray(t.shas) || !(Date.parse(t.expires_at) > now)) continue;
    if (!hmacOk(t, key)) continue;
    if (t.channel !== channel || t.destination !== destination) continue;
    if (!shas.every((s) => t.shas.includes(s))) continue;
    // Session binding: a token minted for one session never releases a send from another, and a consumer with no
    // session id at all admits nothing.
    if (!session || t.session_id !== session) continue;
    try { renameSync(join(dir, f), join(dir, f.replace(/\.json$/, ".used"))); } catch { continue; } // another caller won it
    return t;
  }
  return null;
}

// ── Voice audits: anything written in our voice comes from the writing system ──
//
// Text that leaves through a send or publish tool (a post, an email, a Discord message, an article, a video description)
// speaks in the principal's voice or the DA's. Its text must have been through the
// Writing skill's voice check (VoiceJudge.ts --short), whose blind AI-writing audit records a passing verdict here for the
// exact text it read. The gate never runs that judge (no judge inside a gate, assay-everywhere ISC-15); it only reads the
// record, and a missing record is one more reason to hold the post, which the principal's own override can release.
// The record can only add a requirement: the code tier still runs on the exact bytes and a passing audit never softens it.
// (post-voice-check ISA ISC-4: without it, a social post can go out without the writing system ever reading it.)

/**
 * Every channel is a voice channel unless it is named here: anything written as the principal is checked. A send
 * tool added later is held without opting in. The exempt channels never carry the principal's
 * voice: texts go out on the DA's own line as the DA, and an upstream GitHub report is labelled as the DA's and is
 * mostly a patch. A message addressed only to the principal is a hand-off and is never held.
 */
export const VOICE_EXEMPT: ReadonlySet<string> = new Set(["imessage", "github"]);
/** True when a send on this channel must carry a passing voice audit. */
export const isVoiceChannel = (channel: string): boolean => !VOICE_EXEMPT.has(channel.toLowerCase());
/** Voice channels whose text is a short post, checked with `--short` (reference posts beside the blind audit); the rest use `--blind`. */
const POST_CHANNELS: ReadonlySet<string> = new Set(["x", "twitter", "linkedin", "bluesky", "instagram", "threads"]);
/**
 * The record a LinkedIn post needs: the voice check run with --linkedin, whose casual-register check decides beside the
 * blind audit (post-voice-check ISA ISC-12): a post can pass the blind audit and still read as a press release.
 */
export const CASUAL_CHECK = "voicejudge-casual/1";
export const CASUAL_CHANNELS: ReadonlySet<string> = new Set(["linkedin"]);
export const VOICE_AUDIT_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
export type VoiceAudit = { ts: string; sha256: string; canon: string; passed: boolean; ai_probability: number; model: string; check: string; sig?: string };
/** A post shorter than this many words is admitted only by an audit of exactly its text, never as part of a longer one. */
export const VOICE_PART_MIN_WORDS = 8;

/**
 * The comparable form of post text: no URLs, no markdown or platform escapes, whitespace collapsed, a trailing ellipsis
 * dropped, Unicode compatibility forms folded. A platform's formatting (LinkedIn's bold letters and escapes, a truncation)
 * never makes audited text read as new text. Pure.
 */
export function canonPostText(text: string): string {
  // NFKC folds the Unicode bold and italic letters LinkedIn styling uses back to plain letters.
  return text.normalize("NFKC")
    // A markdown link reads as its label, so a draft with [label](url), the [LABEL] form and the label alone compare equal.
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[\\*_#>`~\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:\.\.\.|…)$/, "")
    .trim();
}

function voiceAuditFile(deps: Pick<GateDeps, "stateDir"> = {}): string {
  return join(sendGateStateDir(deps), "voice-audits.jsonl");
}

/** The row's signature under the Keychain mint key: a row typed into the file by hand never verifies. */
function voiceSig(r: Omit<VoiceAudit, "sig">, key: string): string {
  return createHmac("sha256", key).update(JSON.stringify([r.ts, r.sha256, r.passed, r.ai_probability, r.model, r.check])).digest("hex");
}

/**
 * True when `part` is all of `whole`, or a run of at least VOICE_PART_MIN_WORDS words inside it that starts on a word
 * boundary and ends on one, except that a run from the very start may end mid-word (a platform's length truncation). Pure.
 */
export function coversPart(whole: string, part: string): boolean {
  if (whole === part) return true;
  if (part.split(" ").length < VOICE_PART_MIN_WORDS) return false;
  for (let i = whole.indexOf(part); i !== -1; i = whole.indexOf(part, i + 1)) {
    const before = i === 0 ? " " : whole[i - 1]!;
    const after = i + part.length >= whole.length ? " " : whole[i + part.length]!;
    if (/[\s]/.test(before) && (i === 0 || /[\s.,;:!?)"'…]/.test(after))) return true;
  }
  return false;
}

/** Records one voice-audit verdict for the exact text it read. Called by the Writing skill's voice check, never by a gate. */
export function recordVoiceAudit(text: string, v: { passed: boolean; ai_probability: number; model: string; check: string }, deps: Pick<GateDeps, "stateDir" | "now" | "mintKey"> = {}): VoiceAudit {
  const canon = canonPostText(text);
  invariant(canon.length > 0, "a voice audit reads some text");
  invariant(Number.isFinite(v.ai_probability) && v.ai_probability >= 0 && v.ai_probability <= 1, "ai_probability is 0..1");
  const base = { ts: (deps.now ?? (() => new Date()))().toISOString(), sha256: sha256(canon), canon, passed: v.passed, ai_probability: v.ai_probability, model: v.model, check: v.check };
  const key = mintKey(deps as GateDeps, true);
  invariant(key !== null, "a voice audit is signed with the send gate key");
  const row: VoiceAudit = { ...base, sig: voiceSig(base, key) };
  privateDir(sendGateStateDir(deps));
  const file = voiceAuditFile(deps);
  appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  return row;
}

/**
 * The voice audit that decides this post text, from signed rows of the last 14 days. A failing audit of exactly this
 * text decides first, so re-running the check never erases a fail: the text has to change. Otherwise the newest passing
 * audit that covers it (coversPart: the whole text, or a run of at least VOICE_PART_MIN_WORDS whole words inside it).
 * With `check`, only a passing audit of that check admits the text; a failing audit of any check still decides first.
 */
export function voiceAuditFor(text: string, deps: Pick<GateDeps, "stateDir" | "now" | "mintKey"> = {}, check?: string): VoiceAudit | null {
  const canon = canonPostText(text);
  if (!canon) return null;
  const file = voiceAuditFile(deps);
  if (!existsSync(file)) return null;
  const key = mintKey(deps as GateDeps);
  if (key === null) return null;
  const now = (deps.now ?? (() => new Date()))().getTime();
  const sha = sha256(canon);
  let fail: VoiceAudit | null = null;
  let pass: VoiceAudit | null = null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let r: VoiceAudit;
    try { r = JSON.parse(line) as VoiceAudit; } catch { continue; }
    if (typeof r.canon !== "string" || typeof r.ts !== "string" || typeof r.passed !== "boolean" || typeof r.sig !== "string") continue;
    const at = Date.parse(r.ts);
    if (!Number.isFinite(at) || now - at > VOICE_AUDIT_MAX_AGE_MS || at > now + 60_000) continue;
    const { sig, ...unsigned } = r;
    const want = voiceSig(unsigned, key);
    if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) continue;
    if (r.sha256 !== sha256(r.canon)) continue;
    // Rows are compared in today's canonical form, so a row written before a canon change still matches its text.
    const rc = canonPostText(r.canon);
    if (!r.passed) { if ((r.sha256 === sha || rc === canon) && (!fail || r.ts >= fail.ts)) fail = r; continue; }
    if (check !== undefined && r.check !== check) continue;
    if (coversPart(rc, canon) && (!pass || r.ts >= pass.ts)) pass = r;
  }
  return fail ?? pass;
}

/**
 * The prose we wrote in a message body. Left out: the quoted original under an "On <date> <who> wrote:" line, a block
 * of ">" lines that ends the message (a reply's quote), and a forwarded message below its "Forwarded message" line.
 * A ">" line we wrote inside our own text stays in. Pure.
 */
export function authoredProse(body: string): string {
  const lines = body.split("\n");
  let end = lines.length;
  const cut = lines.findIndex((l) => /^On .{0,200}wrote:\s*$/.test(l) || /^-{5,}\s*Forwarded message\s*-{5,}\s*$/i.test(l.trim()));
  if (cut >= 0) end = cut;
  while (end > 0 && (/^\s*>/.test(lines[end - 1]!) || !lines[end - 1]!.trim())) end--;
  // A body that is nothing but ">" lines is all ours (a blockquote we wrote), never all someone else's.
  if (end === 0 && cut < 0) return body;
  return lines.slice(0, end).join("\n");
}

/**
 * The words of an HTML body: style and script blocks, a Gmail reply's quoted original and a forwarded message removed,
 * then tags dropped and the common entities decoded. Only for a body that IS HTML; plain text is never tag-stripped. Pure.
 */
export function htmlText(html: string): string {
  return html
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<div[^>]*class="[^"]*gmail_quote[\s\S]*$/i, " ")
    .replace(/<blockquote[^>]*gmail_quote[\s\S]*?<\/blockquote>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<\/?[a-zA-Z][^<>]*>/g, " ")
    .replace(/&rsquo;|&lsquo;/g, "'").replace(/&rdquo;|&ldquo;/g, "\"").replace(/&mdash;/g, "—").replace(/&ndash;/g, "–").replace(/&hellip;/g, "…")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&");
}

/** Why a voice-channel post or message is held, or null when the writing system has passed this text. Pure over the record. */
export function voiceHold(input: Pick<GateInput, "channel" | "destination" | "body" | "toPrincipal" | "voiceText" | "kind">, deps: Pick<GateDeps, "stateDir" | "now" | "voiceAuditFn" | "mintKey"> = {}): string | null {
  const channel = input.channel.toLowerCase();
  if (input.toPrincipal === true || !isVoiceChannel(channel)) return null;
  // Only written text has a voice: an image, audio or video body is checked by its own gates.
  if (input.kind && !["text", "page", "doc"].includes(input.kind)) return null;
  const whole = typeof input.body === "string" ? input.body : new TextDecoder().decode(input.body);
  // A tool's voiceText that reduces to nothing while the body has words is read as the whole body: never an empty pass.
  const text = input.voiceText !== undefined && canonPostText(input.voiceText) ? input.voiceText : whole;
  if (!canonPostText(text)) return null;
  const needs = CASUAL_CHANNELS.has(channel) ? CASUAL_CHECK : undefined;
  const found = deps.voiceAuditFn ? deps.voiceAuditFn(text) : voiceAuditFor(text, deps, needs);
  // A passing record of another check never admits a LinkedIn post; a failing record of any check still holds it.
  const a = found && found.passed && needs !== undefined && found.check !== needs ? null : found;
  if (!a) return `this text never went through the writing system's voice check${needs ? " for LinkedIn (the casual-register check)" : ""}: put exactly the text we wrote in a file and run bun skills/Writing/Tools/VoiceJudge.ts <file> ${POST_CHANNELS.has(channel) ? (needs ? "--short --linkedin" : "--short") : "--blind"}`;
  if (!a.passed && a.check === CASUAL_CHECK) return `the writing system's voice check failed this exact text (AI-written p=${a.ai_probability.toFixed(2)}; a LinkedIn post must also read as the principal talking casually); rewrite it the way the principal would say it out loud, never by adding feeling, then check the new text`;
  if (!a.passed) return `the writing system's voice check failed this exact text (reads as AI-written, p=${a.ai_probability.toFixed(2)}); cut or plainly restate the flagged lines, never add feeling, then check the new text`;
  return null;
}

// ── The gate ─────────────────────────────────────────────────────────────────

const KIND_EXT: Record<string, string> = { text: ".txt", page: ".html", doc: ".txt", image: ".png", audio: ".mp3", video: ".mp4", diff: ".txt" };

type Item = { role: "body" | "attachment"; bytes: Uint8Array; sha: string; file: string };

function toolHint(channel: string): string { return CHANNEL.test(channel) ? channel : "tool"; }

function blockedFindings(receipt: ProofReceipt | null): ProofFinding[] {
  return (receipt?.findings ?? []).filter((f) => f.severity === "fail" || f.severity === "unavailable");
}

/**
 * Every earned failure (a failed check from a tier that really ran, never the code tier) in ANY stored receipt that
 * describes exactly these bytes. Read before this send's own code-only receipt exists, so that receipt can neither
 * shadow an older earned failure in a newest-first lookup nor be mistaken for evidence itself. Read-only, bounded
 * by file count and time, never throws. A scan that cannot cover the whole store (too many files, out of time, the
 * directory or a receipt unreadable) says so with `complete: false`, and the gate refuses rather than admitting on a
 * partial look: a match it never read is not "no earned failure".
 */
export type EarnedScan = { findings: ProofFinding[]; complete: true } | { findings: ProofFinding[]; complete: false; why: string };
/** How long a send may spend reading the receipt store before it is held as incomplete. */
export const SEND_SCAN_BUDGET_MS = 8000;

export { receiptHeadSha };

export function earnedFailuresBySha(sha: string, dir: string = receiptDir(), budgetMs = 1000, maxFiles = SHA_LOOKUP_MAX_FILES, clock: () => number = () => performance.now()): EarnedScan {
  const scan = receiptsBySha(sha, { dir, budgetMs, maxFiles, now: clock });
  const findings = [...scan.receipts, ...scan.history].flatMap(({ receipt }) =>
    receipt.findings.filter((finding) => finding.severity === "fail" && finding.tier !== "code"));
  return scan.complete ? { findings, complete: true } : { findings, complete: false, why: scan.why };
}

async function proofItem(item: Item, destination: ProofDestination, deps: GateDeps): Promise<{ ok: true; receipt_id: string; flags: ProofFinding[]; reason: string; unmeasured: boolean } | { ok: false; reason: string; findings: ProofFinding[] }> {
  // B1: no admission by receipt. The code tier always runs, in-process, on the exact bytes at this send's destination.
  // A stored receipt is state the agent could have written (same uid), so it never admits and never softens a code fail.
  const run = deps.runProofFn ?? (async (o: { artifact: string; destination: ProofDestination; judgeManyFn: () => Promise<never> }) => {
    const { runProof } = await import("../../../skills/Assay/Tools/Proof.ts");
    return runProof(o as never);
  });
  // Earned failures are collected from the store BEFORE this send writes its own code-only receipt for the same bytes.
  // Scan without a file cap so older receipts can still contribute evidence.
  // With the store indexed this reads only the receipts for these bytes plus any unindexed ones (ISC-43).
  const priorScan = earnedFailuresBySha(item.sha, receiptDir(), SEND_SCAN_BUDGET_MS, Number.POSITIVE_INFINITY);
  if (!priorScan.complete) return { ok: false, reason: `the earned-failure check could not finish (${priorScan.why}), so the send is held`, findings: priorScan.findings };
  const priorEarned = priorScan.findings;
  // No judge runs inside a gate: a model check that is asked for reads unavailable, never a pass.
  await run({ artifact: item.file, destination, judgeManyFn: async () => { throw new Error("no judge runs inside a send gate"); } });
  const v = await mayPresentSha(item.file, item.sha);
  if (!v.ok) return { ok: false, reason: v.reason, findings: blockedFindings(v.receipt) };
  // A stored receipt (any destination) may only ADD earned findings: a non-code fail from a judge that really ran.
  const earned = priorEarned;
  if (earned.length > 0) return { ok: false, reason: `an earned check said no: ${[...new Set(earned.map((f) => f.check))].join(", ")}`, findings: earned };
  return { ok: true, receipt_id: receiptId(item.file), flags: v.flags, reason: v.reason, unmeasured: v.unmeasured === true };
}

function classTarget(input: GateInput): string {
  const r = (input.recipientClass ?? "").toLowerCase();
  if (TARGET_CLASS.test(r)) return r;
  const c = input.channel.toLowerCase();
  return TARGET_CLASS.test(c) ? c : "other";
}

function pruneProofDir(dir: string, nowMs: number): void {
  try { for (const f of readdirSync(dir)) { try { if (nowMs - statSync(join(dir, f)).mtimeMs > 24 * 3_600_000) unlinkSync(join(dir, f)); } catch { /* raced */ } } } catch { /* absent */ }
}

/** The proof command for a file, in the exact form the principal or the DA can run. */
export function proofCommand(file: string, destination: ProofDestination): string {
  return `bun skills/Assay/Tools/Proof.ts run --artifact ${file} --destination ${destination}`;
}

const TEXT_KINDS = new Set(["text", "page", "doc"]);
/** Why the text cannot go out because of its short links, or null. Binary kinds carry no links to check. */
async function shortLinkHold(input: GateInput, bytes: Uint8Array, kind: GateKind, deps: GateDeps): Promise<string | null> {
  if (!TEXT_KINDS.has(kind) && typeof input.body !== "string") return null;
  const text = typeof input.body === "string" ? input.body : new TextDecoder().decode(bytes);
  if (deps.shortLinkCheckFn) return deps.shortLinkCheckFn(text);
  try {
    const host = shortLinkHost();
    if (!host) return null;
    const dead: DeadLink[] = await deadShortLinks(text, { host });
    return dead.length ? `${dead.length} short link(s) do not resolve: ${describeDead(dead, host)}. Create each one first, then send again.` : null;
  } catch (e) {
    return `the short-link check could not run: ${(e as Error)?.message ?? e}`;
  }
}

export async function sendGate(input: GateInput, deps: GateDeps = {}): Promise<GateResult> {
  let shaPrefix = "none";
  let kind: GateKind = input.kind ?? "text";
  try {
    invariant(CHANNEL.test(input.channel), "a send names its channel as a plain token");
    invariant(SEND_DESTS.includes(input.destination), "a send gate destination is send or publish");
    invariant(input.toPrincipal === undefined || typeof input.toPrincipal === "boolean", "toPrincipal is a boolean the tool computed");
    const proofDest: ProofDestination = input.toPrincipal === true ? "handoff" : input.destination;
    const bodyBytes = typeof input.body === "string" ? new TextEncoder().encode(input.body) : input.body;
    kind = input.kind ?? "text";
    const proofDir = privateDir(sendGateProofDir(deps));
    pruneProofDir(proofDir, (deps.now ?? (() => new Date()))().getTime());

    const items: Item[] = [];
    // The proofed copy is keyed by sha AND a per-call id: two identical sends in flight each own their copy, so one's
    // recordSent/discardSent can never unlink the other's before it is recorded.
    const callId = randomUUID().slice(0, 8);
    const add = (role: Item["role"], bytes: Uint8Array, ext: string): Item => {
      const sha = sha256(bytes);
      const file = join(proofDir, `${sha}-${callId}-${items.length}${ext}`);
      invariant(HEX64.test(sha), "an item sha256 is 64 hex characters");
      writePrivate(file, bytes);
      invariant(statSync(file).size === bytes.length, "the proofed copy is the byte length of what will be sent");
      const it = { role, bytes, sha, file };
      items.push(it);
      return it;
    };
    const body = add("body", bodyBytes, KIND_EXT[kind] ?? ".txt");
    shaPrefix = body.sha.slice(0, 8);
    const missing: string[] = [];
    for (const a of input.attachments ?? []) {
      if (!isAbsolute(a) || !existsSync(a) || !statSync(a).isFile()) { missing.push(basename(a)); continue; }
      add("attachment", new Uint8Array(readFileSync(a)), extname(a).toLowerCase() || ".bin");
    }
    if (missing.length) {
      return writeBlock(input, items, `attachment not found: ${missing.join(", ")}`, [], deps);
    }

    const done: { item: Item; r: Awaited<ReturnType<typeof proofItem>> }[] = [];
    for (const item of items) done.push({ item, r: await proofItem(item, proofDest, deps) });
    // A post in our voice also needs the writing system's passing voice audit of this text (see voiceHold above).
    // Where no principal override exists (a public install ships without the minter), a hold could never be released,
    // so there the voice result is a printed flag instead.
    const voice = voiceHold(input, deps);
    const hold = voice && overrideMinterInstalled(deps) ? voice : null;
    if (voice && !hold && done[0]!.r.ok) (done[0]!.r as { flags: ProofFinding[] }).flags.push({ check: "voice-system", tier: "code", severity: "flag", message: voice });
    if (hold) {
      const vf: ProofFinding = { check: "voice-system", tier: "code", severity: "fail", message: hold };
      const r0 = done[0]!.r;
      done[0] = { item: done[0]!.item, r: r0.ok ? { ok: false, reason: hold, findings: [vf] } : { ok: false, reason: `${r0.reason}; and ${hold}`, findings: [...r0.findings, vf] } };
    }
    // Verify that outward short links redirect before sending. Hold the send if verification is unavailable.
    // Messages only to the principal are exempt.
    const dead = input.toPrincipal === true ? null : await shortLinkHold(input, body.bytes, kind, deps);
    if (dead) {
      const sf: ProofFinding = { check: "short-links", tier: "code", severity: "fail", message: dead };
      const r0 = done[0]!.r;
      done[0] = { item: done[0]!.item, r: r0.ok ? { ok: false, reason: dead, findings: [sf] } : { ok: false, reason: `${r0.reason}; and ${dead}`, findings: [...r0.findings, sf] } };
    }
    const failed = done.filter((d) => !d.r.ok);
    const flags = done.flatMap((d) => (d.r.ok ? d.r.flags : []));
    const unmeasured = done.some((d) => d.r.ok && d.r.unmeasured);

    if (failed.length === 0) {
      const gi: GateItem[] = done.map((d) => ({ role: d.item.role, sha256: d.item.sha, receipt_id: (d.r as { receipt_id: string }).receipt_id, file: d.item.file, decision: flags.length || unmeasured ? "allowed-labelled" : "allowed" }));
      return { ok: true, receipt_id: gi[0]!.receipt_id, sha256: body.sha, reason: (done[0]!.r as { reason: string }).reason, flags, ...(unmeasured ? { unmeasured } : {}), overridden: false, items: gi, channel: input.channel, destination: proofDest, kind, target: classTarget(input) };
    }

    // Blocked. The principal's override token (minted only by their own prompt) is the one way through.
    const failedShas = [...new Set(failed.map((d) => d.item.sha))];
    if (!isHeadless(deps) && consumeToken(failedShas, input.channel, input.destination, deps)) {
      logOverride(input, failedShas, deps);
      const gi: GateItem[] = done.map((d) => ({ role: d.item.role, sha256: d.item.sha, receipt_id: d.r.ok ? d.r.receipt_id : receiptId(d.item.file), file: d.item.file, decision: d.r.ok ? "allowed" : "overridden" }));
      return { ok: true, receipt_id: gi[0]!.receipt_id, sha256: body.sha, reason: "principal override", flags, overridden: true, items: gi, channel: input.channel, destination: proofDest, kind, target: classTarget(input) };
    }
    const first = failed[0]!;
    const why = (first.r as { reason: string }).reason;
    return writeBlock(input, items, why, failed.flatMap((d) => (d.r.ok ? [] : d.r.findings)), deps, failedShas, first.item.file);
  } catch (e) {
    vigil(kind, input.channel, shaPrefix, "Send gate errored, nothing sent", deps);
    return { ok: false, reason: `send gate errored, nothing sent (${e instanceof Error ? e.name : "error"})`, findings: [], sha256: null, proofCommand: null, file: null };
  }
}

function writeBlock(input: GateInput, items: Item[], reason: string, findings: ProofFinding[], deps: GateDeps, shas?: string[], file?: string): GateBlocked {
  const list = shas ?? [items[0]!.sha];
  const bodyFile = file ?? items[0]!.file;
  const now = (deps.now ?? (() => new Date()))();
  // S4: a headless block can never be overridden, so nobody is looking at it. Say so, content-free, at high severity.
  if (isHeadless(deps)) vigil(input.kind ?? "text", input.channel, list[0]!.slice(0, 8), "Headless send blocked, no override possible", deps);
  try {
    writePending({ id: `p_${now.getTime().toString(36)}_${randomUUID().slice(0, 8)}`, sha: list[0]!, shas: list, channel: input.channel, destination: input.destination, reason: reason.replace(/\s+/g, " ").slice(0, 400) || "blocked", ts: now.toISOString(), session_id: sessionIdOf(deps) }, deps);
  } catch (e) {
    if (e instanceof Error && e.name === "InvariantViolation") throw e;
    /* a state dir that cannot be written only means no override is possible */
  }
  recordBlockedSend(input, items.filter((it) => list.includes(it.sha)), reason, deps);
  return { ok: false, reason, findings, sha256: list[0]!, proofCommand: proofCommand(bodyFile, input.toPrincipal === true ? "handoff" : input.destination), file: bodyFile };
}

/**
 * One output line with decision "blocked" per blocked item, written from the proofed copy the gate already holds (the bytes
 * that would have gone out). The copy stays: the override and re-proof road reads it. Never throws and never changes the block.
 */
function recordBlockedSend(input: GateInput, blocked: Item[], reason: string, deps: GateDeps): void {
  for (const it of blocked) {
    try {
      const clip = `blocked by SendGate: ${reason.replace(/\s+/g, " ")}`.slice(0, 240);
      recordOutput({
        session_id: deps.sessionId === undefined
          ? (process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || "send-tool")
          : (deps.sessionId || "send-tool"),
        boundary: input.destination, channel: input.channel,
        kind: it.role === "body" ? (input.kind ?? "text") : ((outputKind(it.file) as OutputKind | null) ?? "text"), target: classTarget(input),
        artifact: it.file, receipt_id: null, decision: "blocked",
        reason: identifyingShape(clip) === null ? clip : "blocked by SendGate: the proof check failed",
        approved_sha256: null, now: (deps.now ?? (() => new Date()))(), dir: deps.ledgerDir,
      });
    } catch { /* a ledger error costs the line, never the block */ }
  }
}

function logOverride(input: GateInput, shas: string[], deps: GateDeps): void {
  try {
    const dir = privateDir(sendGateStateDir(deps));
    const now = (deps.now ?? (() => new Date()))();
    appendFileSync(join(dir, "overrides.jsonl"), JSON.stringify({ ts: now.toISOString(), channel: input.channel, destination: input.destination, shas: shas.map((s) => s.slice(0, 12)) }) + "\n", { mode: 0o600 });
    chmodSync(join(dir, "overrides.jsonl"), 0o600);
  } catch { /* the output line records the override too */ }
}

/** True when the principal-prompt hook that mints override tokens is present in this install's hooks directory. */
export function overrideMinterInstalled(deps: Pick<GateDeps, "hooksDir"> = {}): boolean {
  return existsSync(join(deps.hooksDir ?? join(getClaudeDir(), "hooks"), "SendOverride.hook.ts")); // private minter, not shipped: false on a public install
}

/** What a tool prints and exits non-zero with when the gate says no. Never contains the body. */
export function formatBlocked(g: GateBlocked, tool: string, deps: Pick<GateDeps, "hooksDir"> = {}): string {
  const lines = [`SEND BLOCKED (${toolHint(tool)}): ${g.reason}`];
  for (const f of g.findings.slice(0, 8)) lines.push(`  - ${f.check}: ${String(f.message).replace(/\s+/g, " ").slice(0, 160)}`);
  if (g.sha256) lines.push(`Block ${g.sha256.slice(0, 8)}`);
  if (g.file) lines.push(`Exact bytes checked: ${g.file}`);
  if (g.proofCommand) lines.push(`Clear it (fix the content, then the tool re-checks it): ${g.proofCommand}`);
  // The override path exists only where the hook that mints tokens is installed; a public install does not ship it.
  if (g.sha256 && overrideMinterInstalled(deps)) lines.push(`Only the principal can release it: ask him in plain words whether to send it anyway, naming Block ${g.sha256.slice(0, 8)}; his yes in this session releases it, then re-run the same command.`);
  lines.push("Nothing was sent.");
  return lines.join("\n");
}

// ── After the transmit ───────────────────────────────────────────────────────

export type SentMeta = { /** The exact proofed copy this item was admitted on (GateItem.file). Without it the copy is looked up by sha. */ file?: string; channel: string; destination: ProofDestination; sha256: string; receipt_id: string; decision: OutputDecision; reason: string; target?: string; kind?: GateKind; skill?: string | null; session_id?: string };

/** One output line for a transmitted item. Call only after the transmit returned. Never throws: the message is already gone. */
export function recordSent(m: SentMeta, deps: GateDeps = {}): { ok: true } | { ok: false; error: string } {
  try {
    invariant(HEX64.test(m.sha256), "recordSent needs a sha256 hex digest");
    const dir = sendGateProofDir(deps);
    let file: string | null = null;
    if (m.file) {
      // The caller's exact copy, only when it is a direct child of the proof dir and named for this sha.
      invariant(dirname(resolve(m.file)) === resolve(dir) && basename(m.file).startsWith(m.sha256), "the proofed copy is this item's own file in the proof dir");
      file = existsSync(m.file) ? m.file : null;
    } else {
      const f = existsSync(dir) ? readdirSync(dir).find((n) => n.startsWith(m.sha256)) : undefined;
      file = f ? join(dir, f) : null;
    }
    if (!file) {
      vigil(m.kind ?? "text", m.channel, m.sha256.slice(0, 8), "Output line not written: proofed copy missing", deps);
      return { ok: false, error: "proofed copy missing" };
    }
    const r = recordOutput({
      session_id: m.session_id === undefined
        ? (process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || "send-tool")
        : (m.session_id || "send-tool"),
      skill: m.skill ?? null,
      boundary: m.destination, channel: m.channel, kind: m.kind ?? (outputKind(file) as OutputKind | null) ?? "text", target: m.target ?? "other",
      artifact: file, receipt_id: m.receipt_id, decision: m.decision, reason: m.reason.slice(0, 200),
      approved_sha256: m.sha256, dir: deps.ledgerDir,
    });
    try { unlinkSync(file); } catch { /* pruned later */ }
    if (!r.ok) {
      vigil(m.kind ?? "text", m.channel, m.sha256.slice(0, 8), "Output line not written after a send", deps);
      return { ok: false, error: r.error };
    }
    if (r.mismatch) vigil(m.kind ?? "text", m.channel, m.sha256.slice(0, 8), "Sent bytes differ from proofed bytes", deps);
    return { ok: true };
  } catch (e) {
    // Deliberate exception to "never catch an InvariantViolation into a typed error": this runs AFTER the bytes were
    // transmitted, so a throw here could make a caller retry and send twice. The violation is loud instead (Vigil, above).
    vigil(m.kind ?? "text", m.channel, m.sha256.slice(0, 8), "Output line not written after a send", deps);
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * recordSent for every item the gate admitted. The body's line is first. Every result is checked: a failed item has already
 * emitted its own content-free Vigil event, and a batch with any failure emits one more naming the counts. Never throws.
 */
export function recordSentAll(g: GateOk, extra: { skill?: string | null } = {}, deps: GateDeps = {}): { ok: boolean; recorded: number; failed: number } {
  let recorded = 0, failed = 0;
  for (const it of g.items) {
    const r = recordSent({
      file: it.file, channel: g.channel, destination: g.destination, sha256: it.sha256, receipt_id: it.receipt_id,
      decision: it.decision,
      reason: g.overridden ? "principal override" : g.flags.length ? `proofed, ${g.flags.length} unearned flag(s) shown` : g.unmeasured ? "admitted unmeasured: no ideal-state check passed" : "proofed, no code fail",
      target: g.target, kind: it.role === "body" ? g.kind : undefined, skill: extra.skill,
    }, deps);
    if (r.ok) recorded++; else failed++;
  }
  if (failed > 0) vigil(g.kind, g.channel, g.sha256.slice(0, 8), `Output lines not written: ${failed} of ${g.items.length}`, deps);
  return { ok: failed === 0, recorded, failed };
}

/** Drop the proofed copies of a send that was admitted but failed to transmit. */
export function discardSent(g: GateOk): void {
  for (const it of g.items) { try { unlinkSync(it.file); } catch { /* gone */ } }
}

/**
 * The one call a send tool makes: gate, transmit, record. The transmit closure runs only after an `ok`, and the output
 * line is written only after it returned. A throw from the transmit discards the proofed copies and rethrows.
 */
export async function gatedTransmit<T>(input: GateInput, transmit: (g: GateOk) => Promise<T>, deps: GateDeps = {}, extra: { skill?: string | null } = {}): Promise<{ ok: true; gate: GateOk; result: T; recorded: boolean } | GateBlocked> {
  const g = await sendGate(input, deps);
  if (!g.ok) return g;
  let result: T;
  try { result = await transmit(g); } catch (e) { discardSent(g); throw e; }
  const rec = recordSentAll(g, extra, deps);
  return { ok: true, gate: g, result, recorded: rec.ok };
}

// ── Relay: messages to the principal's own line are notifications, not outward ─

const digits = (s: string): string => s.replace(/\D/g, "");

/** True only when `to` is exactly one of the principal's own numbers in the bridge's 0600 config. Unreadable config means not own. */
export function isOwnLine(to: string, deps: { configPath?: string; numbers?: string[] } = {}): boolean {
  try {
    const want = digits(to);
    if (want.length < 7) return false;
    let numbers = deps.numbers;
    if (!numbers) {
      const cfgPath = deps.configPath ?? join(getLifeosDir(), "USER", "RELAY", "state", "bridge-config.json");
      const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as { ownChannels?: { numbers?: string[] } };
      numbers = raw.ownChannels?.numbers ?? []; // only the principal's own numbers count; allowFrom is who may text in, not who is the principal
    }
    return numbers.some((n) => digits(String(n)) === want);
  } catch { return false; }
}

// ── The tripwire: every overridden ledger line must trace to a mint ──────────

export type AuditResult = { checked: number; unmatched: { sha: string; ts: string }[] };
const AUDIT_SKEW_MS = 5 * 60_000;

/**
 * Every output-ledger line whose decision is `overridden` must have a mint-log entry: a signed mint whose shas include the
 * line's sha, minted at or before the line, and not expired more than a small skew before it. A mint-log line whose HMAC
 * does not verify does not count. Any unmatched line emits one critical Vigil event (sha prefix only). Uid is the boundary:
 * an agent that can write the ledger and the mint log AND read the Keychain key can fake both; this detects the cheap forgeries.
 */
export function auditOverrides(deps: GateDeps = {}): AuditResult {
  const read = readOutputLinesChecked(deps.ledgerDir ?? ledgerDir());
  // A ledger the audit cannot read whole proves nothing: fail loud (the /ic caller records a scan error, exit 2), never "checked 0".
  if (read.errors.length > 0) {
    vigil("n/a", "ledger", "unread", `Override audit could not read the output ledger (${read.errors.length} error${read.errors.length === 1 ? "" : "s"})`, deps, "critical");
    throw new Error(`auditOverrides: the output ledger could not be read whole, so overrides cannot be verified: ${read.errors.slice(0, 3).join("; ")}`);
  }
  const lines = read.lines.filter((l) => l.decision === "overridden");
  const logFile = join(sendGateStateDir(deps), MINT_LOG);
  const mints: OverrideToken[] = [];
  const key = mintKey(deps, false);
  if (existsSync(logFile)) {
    for (const raw of readFileSync(logFile, "utf8").split("\n")) {
      if (!raw.trim()) continue;
      try { const t = JSON.parse(raw) as OverrideToken; if (key && hmacOk(t, key)) mints.push(t); } catch { /* a torn line matches nothing */ }
    }
  }
  const unmatched: AuditResult["unmatched"] = [];
  for (const l of lines) {
    const at = Date.parse(l.ts);
    const hit = mints.some((m) => m.shas.includes(l.sha256) && Date.parse(m.minted_at) - AUDIT_SKEW_MS <= at && at <= Date.parse(m.expires_at) + AUDIT_SKEW_MS);
    if (!hit) { unmatched.push({ sha: l.sha256, ts: l.ts }); vigil(l.kind, l.channel, l.sha256.slice(0, 8), "Override with no matching mint", deps, "critical"); }
  }
  return { checked: lines.length, unmatched };
}

// ── PreToolUse deny rule: the agent never touches the state dir ───────────────

function resolvedWithin(p: string, root: string): boolean {
  const real = (x: string): string => { try { return realpathSync(x); } catch { return resolve(x); } };
  // A path that does not exist yet is resolved through its deepest existing parent, so a symlinked component cannot hide it.
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) { tail.unshift(basename(cur)); cur = dirname(cur); }
  const target = join(real(cur), ...tail);
  const r = real(root);
  return target === r || target.startsWith(r + sep);
}

/** The state dirs a write must never reach: the SendGate state dir, by its configured and its default location. */
function protectedRoots(deps: GateDeps = {}): string[] {
  return [...new Set([sendGateStateDir(deps), join(homedir(), ".local", "state", "lifeos", "sendgate")])];
}

const STATE_DIRNAME = "sendgate";
const lc = (x: string): string => x.toLowerCase();
/** Lexical or realpath containment, case-insensitive (the default macOS volume ignores case). */
function within(p: string, root: string): boolean {
  if (resolvedWithin(p, root)) return true;
  const a = lc(normalize(resolve(p))), r = lc(normalize(resolve(root)));
  return a === r || a.startsWith(r + sep);
}

/** Expand ~, $HOME and ${HOME} wherever a path can start: at the start, after whitespace, quotes, =, : and other separators. */
function expandHome(t: string, home: string): string {
  return t.replace(/(^|[\s"'=:;|&(<>`,])~(?=\/|$|[\s"'])/g, (_m, pre: string) => pre + home).replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
}
/** Join adjacent quoted fragments ("send""gate", 'send'"gate") and drop escape backslashes. */
function unglue(t: string): string {
  let prev = "";
  let cur = t;
  while (prev !== cur) { prev = cur; cur = cur.replace(/(["'])(["'])/g, ""); }
  return cur.replace(/\\(?=\S)/g, "");
}

/**
 * True when a Write/Edit/MultiEdit target, or anything in a Bash command, resolves into the SendGate state dir.
 * Defends in layers, all text-level (a deterrent, not a boundary; uid is the boundary):
 *  - paths are home-expanded, normalised (. and ..), realpath-resolved and compared case-insensitively;
 *  - a Bash command is unglued first ("send""gate" becomes sendgate), then every token is resolved against the working
 *    directory, which follows each `cd`/`pushd` earlier in the same command;
 *  - a command naming the two SENDGATE env overrides, the state dir's literal location, or a path segment called sendgate
 *    after a variable or any prefix the tokenizer cannot resolve, is refused outright.
 * What text cannot see: `bun -e`, a script file, a glob, `$(printf ...)`. The HMAC on override tokens and the mint-log
 * tripwire (auditOverrides) are what cover those.
 */
export function touchesSendGateState(args: { paths?: string[]; command?: string }, deps: GateDeps = {}): boolean {
  const roots = protectedRoots(deps);
  const home = homedir();
  for (const p of args.paths ?? []) if (typeof p === "string" && p && roots.some((r) => within(expandHome(p, home), r))) return true;
  const cmd = args.command;
  if (typeof cmd !== "string" || !cmd) return false;
  const text = unglue(expandHome(cmd, home));
  if (/LIFEOS_SENDGATE_(?:PROOF_)?DIR/i.test(text)) return true;
  if (/\bsecurity\b[^\n]*lifeos-sendgate-mint/i.test(text)) return true;
  if (/\.local\/state\/lifeos\/sendgate(?![-\w])/i.test(text)) return true;
  if (roots.some((r) => lc(text).includes(lc(r)))) return true;
  if (/\/sendgate(?:\/|$|[\s;|&)])/i.test(text.replace(/["'`]/g, "").replace(/\/+/g, "/"))) return true;
  let cwd = process.cwd();
  const stripQ = (t: string): string => t.replace(/^["']+|["']+$/g, "");
  for (const seg of text.split(/&&|\|\||;|\n|\|/)) {
    const words = seg.trim().split(/\s+/).filter(Boolean);
    if ((words[0] === "cd" || words[0] === "pushd") && words[1] && !words[1].startsWith("-")) {
      const dest = stripQ(words[1]);
      if (!/[$`]/.test(dest)) cwd = resolve(cwd, dest);
      if (roots.some((r) => within(cwd, r))) return true;
      continue;
    }
    for (const raw of seg.split(/[\s"'`()<>=,:]+/)) {
      const tok = stripQ(raw);
      if (!tok || /[$*?\[{]/.test(tok)) continue;
      if (!(tok.includes("/") || tok === "." || tok === ".." || lc(tok) === STATE_DIRNAME)) continue;
      const abs = isAbsolute(tok) ? tok : resolve(cwd, tok);
      if (roots.some((r) => within(abs, r))) return true;
    }
  }
  return false;
}

/**
 * True when a Bash command reaches for the mint key or for the evidence that a prompt came from the principal: the
 * service name (also quote-split), a secret-tool lookup or search, a direct Secret Service client (D-Bus name, secretstorage),
 * the prompt-origin state dir, or the HookBridge call that writes it. A deterrent like touchesSendGateState, not a boundary:
 * uid is the boundary, and the HMAC and the mint log are what cover a script this text cannot read. Pure.
 */
export function touchesMintAuthority(command: string): boolean {
  if (typeof command !== "string" || !command) return false;
  const text = unglue(expandHome(command, homedir()));
  const bare = text.replace(/["'`]/g, ""); // a quote splitting a word (lifeos-send"gate"-mint, secret-to'o'l) joins when removed
  return MINT_AUTHORITY.some((re) => re.test(text) || re.test(bare));
}
const MINT_AUTHORITY: readonly RegExp[] = [
  new RegExp(MINT_KEY_SERVICE, "i"),
  /\bsecret-tool\b[^\n;|&]*\b(?:lookup|search)\b/i,
  /org\.freedesktop\.secrets\b|org\.freedesktop\.Secret\.|\bsecretstorage\b/i,
  /STATE\/+prompt-origin/i,
  /\bHookBridge(?:\.ts)?["']?\s+["']?prompt-origin(?![\w./-])/i,
];

/**
 * WaiverGrant — the principal's own "y" is the only thing that lets a deploy past a gate (predeploy-review ISA ISC-54/55/60,
 * and ratifications ISC-63).
 *
 * A gate that stops a deploy records a request for the exact state it refused (`requestGrant`) and prints its id as
 * `Waiver <sha8>` (or `Ratify <sha8>`). `hooks/GrantMint.hook.ts` (UserPromptSubmit, which only the principal's prompt
 * can satisfy: it needs a fresh prompt-origin record for the exact text) mints the HMAC-signed grant when the principal
 * answers that line (`mintGrant`). The gate then admits a waiver flag only with a live grant for that same state
 * (`consumeGrant`), so a reason string an agent types is never authority by itself.
 *
 * State lives in the send gate's protected dir (`<sendgate>/grants`): `hooks/SendGateGuard.hook.ts` (PreToolUse, via
 * SendGate.touchesSendGateState and touchesMintAuthority) refuses Bash and file-tool access to it, to the mint key and to
 * the prompt-origin evidence. Both hooks are registered in hooks/hooks.json, so the install writes them into settings
 * with the rest; without GrantMint registered no grant is ever minted. The HMAC key is the send gate's key (macOS Keychain, or the Linux Secret Service entry), which
 * an agent cannot set: a forged file never verifies.
 *
 * A waiver grant is one use and lives 15 minutes. A ratification does not expire and is never consumed: it binds one
 * ISA criterion to the exact text the principal approved, and a review reads it as long as that text stands.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../Invariant";
import { mintKey, sendGateStateDir, TOKEN_TTL_MS, PENDING_MAX_AGE_MS, type GateDeps } from "./SendGate";

export const GRANT_KINDS = ["waive-blockers", "past-round-cap", "allow-dirty", "release-record", "ratify", "no-fix-close", "waive-oneway"] as const;
export type GrantKind = (typeof GRANT_KINDS)[number];
/** What a grant is for, exactly: a waiver binds repo, scope, base, head; a ratification binds ISA path, criterion id and text. */
export type GrantSubject = Record<string, string>;
/** session: the Claude session that asked (CLAUDE_CODE_SESSION_ID), so a yes in one session never mints another session's request (ISC-103). */
export type GrantRequest = { id: string; sha: string; kind: GrantKind; subject: GrantSubject; summary: string; ts: string; session?: string };
export type Grant = { request_id: string; sha: string; kind: GrantKind; minted_at: string; expires_at: string | null; hmac: string };
export type GrantDeps = Pick<GateDeps, "stateDir" | "mintKey" | "now">;

const HEX64 = /^[0-9a-f]{64}$/;
const dir = (deps: GrantDeps, sub: "requests" | "grants") => join(sendGateStateDir(deps), "waivers", sub);
const nowOf = (deps: GrantDeps) => (deps.now ?? (() => new Date()))();

function privateDir(d: string): string {
  mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync(d, 0o700);
  return d;
}
function writePrivate(file: string, data: string): void {
  writeFileSync(file, data, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** The id a gate prints and a grant binds: sha256 over the kind and the subject's sorted fields. */
export function grantSha(kind: GrantKind, subject: GrantSubject): string {
  const fields = Object.keys(subject).sort().map((k) => [k, subject[k]]);
  return createHash("sha256").update(JSON.stringify([kind, fields])).digest("hex");
}

/** The line a gate prints so the principal can answer it. The hook matches its sha prefix in the last assistant message. */
export const grantLine = (kind: GrantKind, sha: string) => `${kind === "ratify" ? "Ratify" : "Waiver"} ${sha.slice(0, 8)}`;

/** Record (or refresh) the request for this exact subject and return its sha. Writing a request grants nothing. */
export function requestGrant(kind: GrantKind, subject: GrantSubject, summary: string, deps: GrantDeps = {}): string {
  invariant(GRANT_KINDS.includes(kind), `grant kind ${kind}`);
  invariant(Object.keys(subject).length > 0 && Object.values(subject).every((v) => typeof v === "string" && v.length > 0 && v.length <= 4000), "a grant request names a non-empty subject");
  const sha = grantSha(kind, subject);
  const d = privateDir(dir(deps, "requests"));
  const now = nowOf(deps);
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  const rec: GrantRequest = { id: sha.slice(0, 16), sha, kind, subject, summary: summary.slice(0, 300), ts: now.toISOString(), ...(session && SESSION_ID.test(session) ? { session } : {}) };
  writePrivate(join(d, `${rec.id}.json`), JSON.stringify(rec));
  const cutoff = now.getTime() - 7 * 24 * 3_600_000;
  for (const f of readdirSync(d)) { try { if (statSync(join(d, f)).mtimeMs < cutoff) unlinkSync(join(d, f)); } catch { /* raced */ } }
  return sha;
}

/** Requests, newest first. */
export function listRequests(deps: GrantDeps = {}): GrantRequest[] {
  const d = dir(deps, "requests");
  if (!existsSync(d)) return [];
  const out: GrantRequest[] = [];
  for (const f of readdirSync(d)) {
    if (!f.endsWith(".json")) continue;
    try {
      const r = JSON.parse(readFileSync(join(d, f), "utf8")) as GrantRequest;
      if (r && HEX64.test(r.sha) && GRANT_KINDS.includes(r.kind) && Number.isFinite(Date.parse(r.ts))) out.push(r);
    } catch { /* unreadable: ignored */ }
  }
  return out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

type Signed = Omit<Grant, "hmac">;
const sign = (g: Signed, key: string) => createHmac("sha256", key).update(JSON.stringify(["waiver-grant/1", g.request_id, g.sha, g.kind, g.minted_at, g.expires_at])).digest("hex");
function verified(g: Grant, key: string): boolean {
  if (typeof g.hmac !== "string" || !HEX64.test(g.hmac) || !HEX64.test(g.sha) || !GRANT_KINDS.includes(g.kind)) return false;
  const want = Buffer.from(sign(g, key), "hex"), got = Buffer.from(g.hmac, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}
const grantFile = (deps: GrantDeps, id: string) => join(dir(deps, "grants"), `${id}.json`);

/**
 * Mint the grant for a request. Called only from the principal-prompt hook. A request whose grant was used, or is still
 * live, returns null, so one "y" admits one deploy.
 */
export function mintGrant(req: GrantRequest, deps: GrantDeps = {}): Grant | null {
  if (existsSync(grantFile(deps, req.id).replace(/\.json$/, ".used"))) return null;
  if (existsSync(grantFile(deps, req.id))) {
    // A live grant is not minted twice; one that expired unused may be, so a slow answer is not a dead end.
    try { const g = JSON.parse(readFileSync(grantFile(deps, req.id), "utf8")) as Grant; if (g.expires_at === null || Date.parse(g.expires_at) > nowOf(deps).getTime()) return null; } catch { return null; }
  }
  const key = mintKey(deps, true);
  if (!key) return null;
  const now = nowOf(deps);
  invariant(req.id === req.sha.slice(0, 16) && grantSha(req.kind, req.subject) === req.sha, "a grant is minted for the request's own subject");
  const base: Signed = { request_id: req.id, sha: req.sha, kind: req.kind, minted_at: now.toISOString(), expires_at: req.kind === "ratify" ? null : new Date(now.getTime() + (req.kind === "waive-oneway" ? ONEWAY_TTL_MS : TOKEN_TTL_MS)).toISOString() };
  const grant: Grant = { ...base, hmac: sign(base, key) };
  writePrivate(join(privateDir(dir(deps, "grants")), `${req.id}.json`), JSON.stringify(grant));
  appendFileSync(join(privateDir(join(sendGateStateDir(deps), "waivers")), "mints.jsonl"), JSON.stringify({ ...grant, summary: req.summary }) + "\n", { mode: 0o600 });
  return grant;
}

/** A live, verified grant for exactly this subject, or null. Never consumes; ratifications are read this way. */
export function findGrant(kind: GrantKind, subject: GrantSubject, deps: GrantDeps = {}): Grant | null {
  const sha = grantSha(kind, subject);
  const f = grantFile(deps, sha.slice(0, 16));
  if (!existsSync(f)) return null;
  const key = mintKey(deps, false);
  if (!key) return null;
  let g: Grant;
  try { g = JSON.parse(readFileSync(f, "utf8")) as Grant; } catch { return null; }
  if (g.sha !== sha || g.kind !== kind || !verified(g, key)) return null;
  if (g.expires_at !== null && !(Date.parse(g.expires_at) > nowOf(deps).getTime())) return null;
  return g;
}

/** Take the one-use waiver grant for this subject (renamed to .used, so it admits one deploy), or null. */
export function consumeGrant(kind: Exclude<GrantKind, "ratify">, subject: GrantSubject, deps: GrantDeps = {}): Grant | null {
  const g = findGrant(kind, subject, deps);
  if (!g) return null;
  const f = grantFile(deps, g.request_id);
  try { renameSync(f, f.replace(/\.json$/, ".used")); } catch { return null; } // another caller won it
  return g;
}

// ── The ship approval (predeploy-review ISC-77..83) ─────────────────────────────────────────────────────────────────
// An explicit ship approval binds to the session, lasts SHIP_TTL_MS, and survives commits, so subsequent checks
// can reuse it. The approval comes from the operator's prompt and carries an HMAC. Irreversible findings still
// require their own handling (Review.ts oneWay).

export const SHIP_TTL_MS = 2 * 3_600_000;
/** A yes to an irreversible finding binds that finding's file and code, not a commit, and lives this long unspent (ISC-103). */
export const ONEWAY_TTL_MS = 2 * 3_600_000;
export type ShipApproval = { session: string; minted_at: string; expires_at: string; hmac: string };
const SESSION_ID = /^[\w-]{8,128}$/;
const shipFile = (deps: GrantDeps, session: string) => join(dir(deps, "grants"), `ship-${createHash("sha256").update(session).digest("hex").slice(0, 16)}.json`);
const signShip = (s: Omit<ShipApproval, "hmac">, key: string) => createHmac("sha256", key).update(JSON.stringify(["ship-approval/1", s.session, s.minted_at, s.expires_at])).digest("hex");

/** Mint (or renew) this session's ship approval. Called only from the principal-prompt hook. */
export function mintShip(session: string, deps: GrantDeps = {}): ShipApproval | null {
  if (!SESSION_ID.test(session)) return null;
  const key = mintKey(deps, true);
  if (!key) return null;
  const now = nowOf(deps);
  const base = { session, minted_at: now.toISOString(), expires_at: new Date(now.getTime() + SHIP_TTL_MS).toISOString() };
  const s: ShipApproval = { ...base, hmac: signShip(base, key) };
  invariant(Date.parse(s.expires_at) - Date.parse(s.minted_at) === SHIP_TTL_MS, "a ship approval lives exactly SHIP_TTL_MS");
  privateDir(dir(deps, "grants"));
  writePrivate(shipFile(deps, session), JSON.stringify(s));
  appendFileSync(join(privateDir(join(sendGateStateDir(deps), "waivers")), "mints.jsonl"), JSON.stringify({ kind: "ship", ...s }) + "\n", { mode: 0o600 });
  return s;
}

/** This session's live, verified ship approval, or null. A forged, expired, future-dated or other-session file is null. */
export function findShip(session: string | undefined, deps: GrantDeps = {}): ShipApproval | null {
  if (!session || !SESSION_ID.test(session)) return null;
  const f = shipFile(deps, session);
  if (!existsSync(f)) return null;
  const key = mintKey(deps, false);
  if (!key) return null;
  let s: ShipApproval;
  try { s = JSON.parse(readFileSync(f, "utf8")) as ShipApproval; } catch { return null; }
  if (s.session !== session || typeof s.hmac !== "string" || !HEX64.test(s.hmac)) return null;
  const want = Buffer.from(signShip({ session: s.session, minted_at: s.minted_at, expires_at: s.expires_at }, key), "hex"), got = Buffer.from(s.hmac, "hex");
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  const now = nowOf(deps).getTime(), minted = Date.parse(s.minted_at), expires = Date.parse(s.expires_at);
  if (!(minted <= now && now < expires) || expires - minted !== SHIP_TTL_MS) return null;
  return s;
}

/**
 * The prompt hook's half: every request whose line the last assistant message showed, younger than PENDING_MAX_AGE_MS,
 * that has no grant yet. `shown` is that message's text. A prompt that arrived between the request and the answer that
 * showed it (a stray "j") no longer voids it (ISC-103): the line in the message he is answering is what he saw.
 * A request bound to a session is answered only in that session; an unbound one must be newer than `previousPromptMs`.
 */
export function answerableRequests(shown: string, previousPromptMs: number | null, deps: GrantDeps = {}, session?: string): GrantRequest[] {
  const now = nowOf(deps).getTime();
  const text = shown.toLowerCase();
  return listRequests(deps).filter((r) => {
    const t = Date.parse(r.ts);
    if (now - t > PENDING_MAX_AGE_MS) return false;
    // A request another session made is never answered here: its line can only reach this message by being quoted.
    if (r.session && r.session !== session) return false;
    // A request with no session (an older or unbound caller) keeps the old rule: it must be newer than his previous prompt.
    if (!r.session && previousPromptMs !== null && !(t > previousPromptMs)) return false;
    return text.includes(grantLine(r.kind, r.sha).toLowerCase());
  });
}

// ── The principal-session marker (predeploy-review ISC-101) ──────────────────────────────────────────────────────────
// Minted (or renewed) on every prompt the principal types in a non-headless session, by the prompt hook only, HMAC-signed
// with the Keychain key. Review.ts reads it to send a disputed, reversible blocker to the second-lab appeal and to let the
// reviewer judge a reworded criterion, instead of asking him. It never ships dirty files or lifts the round cap: those stay
// on the ship approval.

export const PRESENCE_TTL_MS = 2 * 3_600_000;
export type PresenceMarker = { session: string; minted_at: string; expires_at: string; hmac: string };
const presenceFile = (deps: GrantDeps, session: string) => join(dir(deps, "grants"), `presence-${createHash("sha256").update(session).digest("hex").slice(0, 16)}.json`);
const signPresence = (s: Omit<PresenceMarker, "hmac">, key: string) => createHmac("sha256", key).update(JSON.stringify(["principal-session/1", s.session, s.minted_at, s.expires_at])).digest("hex");

/** Mint or renew this session's principal-session marker. Called only from the principal-prompt hook. */
export function mintPresence(session: string, deps: GrantDeps = {}): PresenceMarker | null {
  if (!SESSION_ID.test(session)) return null;
  const key = mintKey(deps, true);
  if (!key) return null;
  const now = nowOf(deps);
  const base = { session, minted_at: now.toISOString(), expires_at: new Date(now.getTime() + PRESENCE_TTL_MS).toISOString() };
  const s: PresenceMarker = { ...base, hmac: signPresence(base, key) };
  invariant(Date.parse(s.expires_at) - Date.parse(s.minted_at) === PRESENCE_TTL_MS, "a principal-session marker lives exactly PRESENCE_TTL_MS");
  privateDir(dir(deps, "grants"));
  writePrivate(presenceFile(deps, session), JSON.stringify(s));
  appendFileSync(join(privateDir(join(sendGateStateDir(deps), "waivers")), "mints.jsonl"), JSON.stringify({ kind: "presence", ...s }) + "\n", { mode: 0o600 });
  return s;
}

/** This session's live, verified principal-session marker, or null. A forged, expired, future-dated or other-session file is null. */
export function findPresence(session: string | undefined, deps: GrantDeps = {}): PresenceMarker | null {
  if (!session || !SESSION_ID.test(session)) return null;
  const f = presenceFile(deps, session);
  if (!existsSync(f)) return null;
  const key = mintKey(deps, false);
  if (!key) return null;
  let s: PresenceMarker;
  try { s = JSON.parse(readFileSync(f, "utf8")) as PresenceMarker; } catch { return null; }
  if (s.session !== session || typeof s.hmac !== "string" || !HEX64.test(s.hmac)) return null;
  const want = Buffer.from(signPresence({ session: s.session, minted_at: s.minted_at, expires_at: s.expires_at }, key), "hex"), got = Buffer.from(s.hmac, "hex");
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  const now = nowOf(deps).getTime(), minted = Date.parse(s.minted_at), expires = Date.parse(s.expires_at);
  if (!(minted <= now && now < expires) || expires - minted !== PRESENCE_TTL_MS) return null;
  return s;
}


#!/usr/bin/env bun
/**
 * @version 2.0.8.0
 * TextingGuard.hook.ts — PreToolUse security boundary for Relay (the LifeOS text interface).
 *
 * In-thread confirmation is the default. Set `approve.trustNotificationServer: true` in bridge-config.json
 * to let the notification server authorize a held tool call on its own, with or without a phone tap.
 * Tap approval also requires `approve.enabled`, ACL-protected topics and LIFEOS_TEXTING_NTFY_TOKEN.
 * Push, poll and the phone's Approve action carry that access token.
 *
 * Active ONLY when the spawning bridge set LIFEOS_TEXTING_SESSION (the sender)
 * and LIFEOS_TEXTING_STATE (the bridge's 0600 state dir). Terminal sessions pay
 * one env lookup and exit 0.
 *
 * Inside a texting session it is the boundary the principal ratified for Relay
 * (Relay ISA § Articulation, 2026-09-04), so it is FAIL-CLOSED: any internal
 * error denies. Decisions come from hooks/lib/texting-guard-core.ts (pure,
 * tested); this file does I/O:
 *
 *   SENSITIVE   → denies (secrets, guard state, hooks, settings, launchd, ssh, keychain; doctrine writes)
 *   LOCKED      → records the pending challenge for the bridge, denies with the
 *                 check-in instruction (the model never learns the mechanism)
 *   CONFIRM     → records the pending confirm (exact fingerprint + the command), denies
 *                 with the ask-in-thread instruction; the bridge turns the principal's
 *                 next short yes into a one-shot approval the next decide() honours
 *   CONFIRM_TAP → pushes a single-use approval to the principal's phone over ntfy,
 *                 polls for the token, allows on tap, denies on timeout
 *   REDIRECT    → denies with a redirect and holds nothing: a script the guard cannot bind
 *                 to what it read (GHSA-6q53-xxc5-7rhv)
 *   A held action too long to show whole (over HELD_SUMMARY_MAX) is never held for a yes.
 *
 * Personal values (numbers, mailboxes, countersign hash, topics) come from the
 * bridge config in LIFEOS_TEXTING_STATE and from env the bridge sets — none
 * live in this file. Every decision is appended to <state>/guard.log (0600).
 *
 * EXIT CODES: 0 = allow, 2 = deny (message on stderr goes to the model).
 */
const sender = process.env.LIFEOS_TEXTING_SESSION;
const stateDir = process.env.LIFEOS_TEXTING_STATE;
if (!sender && !stateDir) process.exit(0);
// 2.4.0 (Relay ISA F16, ISC-183): only the bridge arms a text session, and it always sets both. One without the
// other is a half-armed or tampered environment, never a terminal session, so it denies instead of allowing.
if (!sender || !stateDir) {
  process.stderr.write("[TEXTING-GUARD] The text-session guard is half-configured and refused this action. Do not retry; tell the principal the text line needs fixing.");
  process.exit(2);
}
// 4.3.0: the bridge registers this hook itself, with --relay, on every text session (session.ts GUARD_SETTINGS) and
// marks the session owned. Any other registration (a leftover harness entry) stands down so one call never runs the
// guard twice, which would spend a one-shot yes and deny the approved call.
if (process.env.LIFEOS_TEXTING_GUARD_OWNED === "1" && !process.argv.slice(2).includes("--relay")) process.exit(0);

// Everything below is loaded INSIDE the fail-closed boundary: a static import that throws would exit 1,
// which the harness treats as non-blocking (the tool call proceeds).
process.on("uncaughtException", failClosed);
process.on("unhandledRejection", failClosed);
function failClosed(): never {
  log("fail_closed");
  process.stderr.write("[TEXTING-GUARD] The text-session guard hit an internal error and refused this action. Do not retry; tell the principal this one needs a terminal session for now.");
  process.exit(2);
}
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const { randomBytes } = await import("node:crypto");
const { homedir } = await import("node:os");
const { APP_CALL_ID, APP_CARD_WAIT_MS, DEFAULT_CONFIG, HELD_SUMMARY_MAX, MSG, approvalMarker, cardTitle, checkCardAnswer, decide, fingerprint, heldSummaryText, laneConfig, missingInputFiles, plainHeld, summarize } = await import("./lib/texting-guard-core.ts");
type AuthState = import("./lib/texting-guard-core.ts").AuthState;
type GuardConfig = import("./lib/texting-guard-core.ts").GuardConfig;
// Keep the guard's dependencies confined to hooks/lib and Node built-ins.
/** PreToolUse hook timeout registered in settings (seconds); a tap wait must finish well inside it, since a
 *  timed-out command hook is non-blocking (the action would proceed). */
const HOOK_TIMEOUT_MS = 300_000;
/** 2.4.0 (ISC-184): the absolute deadline for this whole process, stdin, sleeps and network included. It sits well
 *  inside the registered timeout so a slow run denies itself before the harness could let the call through. */
const HOOK_DEADLINE_CAP_MS = 270_000;
/** LIFEOS_TEXTING_DEADLINE_MS can only SHORTEN the deadline (a test seam that runs the real watchdog): an earlier
 *  deadline means an earlier deny, never a later allow. Absent, non-numeric or non-positive keeps the cap. A text
 *  session cannot set it: a LIFEOS_TEXTING_* assignment is SENSITIVE and settings env changes to it are refused. */
const HOOK_DEADLINE_MS = (() => {
  const n = Number(process.env.LIFEOS_TEXTING_DEADLINE_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(HOOK_DEADLINE_CAP_MS, Math.floor(n)) : HOOK_DEADLINE_CAP_MS;
})();
const DEADLINE_AT = Date.now() + HOOK_DEADLINE_MS;
setTimeout(() => {
  log("deadline_deny");
  process.stderr.write("[TEXTING-GUARD] The text-session guard ran out of time and refused this action. Do not retry; tell the principal it timed out.");
  process.exit(2);
}, HOOK_DEADLINE_MS);
/** Poll interval bounds (ms): a configured value outside them is clamped, never trusted to fit the window. */
const POLL_MIN_MS = 500, POLL_MAX_MS = 10_000;

const CONFIG_PATH = join(stateDir, "bridge-config.json");
const AUTH_PATH = join(stateDir, "texting-auth.json");
/** Relay F54 ISC-1367, ISC-1368: an app turn's held action waits here for his tap on Approve on the phone. The bridge carries
 *  each hold to the phone and writes his answer; this process checks it against the pin `deploy.ts talk-approve` wrote. */
const CARD_HOLDS = join(stateDir, "talk-holds");
const CARD_ANSWERS = join(stateDir, "talk-answers");
const APPROVE_PIN = join(stateDir, "talk-approve-key.json");
const CARD_MSG = {
  declined: "[TEXTING-CONFIRM-CARD] He did not approve this on his phone (he chose not now, or the card ran out), so it did not run. Do NOT retry it and do NOT try another way. Tell him in one short spoken sentence that you didn't do it and that he can ask again.",
  nopin: "[TEXTING-CONFIRM-CARD] This needs his OK on his phone, and his phone is not set up to approve things yet (it needs pairing once more), so it did not run. Do NOT retry it and do NOT try another way. Tell him that in one short spoken sentence.",
  refused: "[TEXTING-CONFIRM-CARD] His phone's answer could not be verified, so this did not run. Do NOT retry it and do NOT try another way. Tell him in one short spoken sentence that it didn't go through and that he can ask again.",
  changed: "[TEXTING-CONFIRM-CARD] What this step would run changed while he was approving it, so it did not run. Do NOT retry it. Tell him in one short spoken sentence that it didn't go through and that he can ask again.",
};
type CardResult = "ok" | "declined" | "nopin" | "refused";
/** Relay F54 ISC-1368: the hold exists only while this process waits; nothing is stored that could be approved later. */
async function requestCard(title: string, text: string): Promise<CardResult> {
  const call = process.env.LIFEOS_TEXTING_CALL ?? "";
  let approveKey: unknown;
  try { approveKey = (JSON.parse(readFileSync(APPROVE_PIN, "utf8")) as { approveKey?: unknown }).approveKey; } catch { approveKey = undefined; }
  if (typeof approveKey !== "string") { log("card_no_pin"); return "nopin"; }
  if (!APP_CALL_ID.test(call)) { log("card_no_call"); return "refused"; }
  const hold = randomBytes(16).toString("hex");
  const heldAt = Date.now();
  const until = Math.min(heldAt + APP_CARD_WAIT_MS, DEADLINE_AT - 10_000);
  const holdFile = join(CARD_HOLDS, `${hold}.json`), answerFile = join(CARD_ANSWERS, `${hold}.json`);
  mkdirSync(CARD_HOLDS, { recursive: true, mode: 0o700 });
  mkdirSync(CARD_ANSWERS, { recursive: true, mode: 0o700 });
  writeFileSync(holdFile, JSON.stringify({ hold, call, title, text, expires_at: until }), { flag: "wx", mode: 0o600 });
  log("card_held", { hold });
  try {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.max(0, Math.min(300, until - Date.now()))));
      if (!existsSync(answerFile)) continue;
      let answer: unknown;
      try { answer = JSON.parse(readFileSync(answerFile, "utf8")); } catch { log("card_refused", { hold, why: "unreadable" }); return "refused"; }
      // Sol audit 2026-12-12: the pin is read again (a revoke or re-pair mid-wait voids the answer), and the Mac's own
      // deadline is checked after the read, so an answer that lands late never runs.
      let pinNow: unknown;
      try { pinNow = (JSON.parse(readFileSync(APPROVE_PIN, "utf8")) as { approveKey?: unknown }).approveKey; } catch { pinNow = undefined; }
      if (pinNow !== approveKey) { log("card_refused", { hold, why: "pin-changed" }); return "refused"; }
      const r = checkCardAnswer(answer, { call, hold, title, text, heldAt, now: Date.now(), deadline: until, approveKey });
      if (r.ok) { log("card_approved", { hold }); return "ok"; }
      log(r.why === "declined" ? "card_declined" : "card_refused", { hold, why: r.why });
      return r.why === "declined" ? "declined" : "refused";
    }
    log("card_timeout", { hold });
    return "declined";
  } finally {
    rmSync(holdFile, { force: true });
    rmSync(answerFile, { force: true });
  }
}
function log(event: string, data: Record<string, unknown> = {}) {
  try {
    // Load builtins here so import failures can use the same private log path.
    const fs: typeof import("node:fs") = require("node:fs");
    const path = require("node:path").join(stateDir, "guard.log");
    fs.mkdirSync(stateDir!, { recursive: true, mode: 0o700 });
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW;
    let fd = fs.openSync(path, flags, 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      if (fs.fstatSync(fd).size > 5 * 1024 * 1024) {
        fs.renameSync(path, path + ".1");
        const next = fs.openSync(path, flags, 0o600);
        fs.closeSync(fd);
        fd = next;
        fs.fchmodSync(fd, 0o600);
      }
      fs.appendFileSync(fd, JSON.stringify({ ts: new Date().toISOString(), event, sender, ...data }) + "\n");
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* logging never changes the decision */ }
}
function deny(message: string, extra: Record<string, unknown> = {}): never {
  log("deny", extra);
  process.stderr.write(message);
  process.exit(2);
}

interface BridgeConfig extends Partial<GuardConfig> {
  approve?: { enabled?: boolean; trustNotificationServer?: boolean; server?: string; approveTopic?: string; waitMs?: number; pollMs?: number };
}

function loadConfig(): { cfg: GuardConfig; approve: Required<NonNullable<BridgeConfig["approve"]>> & { pushTopic: string; accessToken: string } } {
  const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as BridgeConfig;
  const cfg: GuardConfig = {
    ownChannels: {
      numbers: raw.ownChannels?.numbers ?? [],
      emails: raw.ownChannels?.emails ?? [],
      discordUserIds: raw.ownChannels?.discordUserIds ?? [],
    },
    contactChannels: { numbers: raw.contactChannels?.numbers ?? [], emails: raw.contactChannels?.emails ?? [] },
    trustedHandles: (raw as { chatFrom?: string[] }).chatFrom ?? [],
    // Relay F52 (ISC-538..541): what the unlocked line leaves to the judge, and plain held lines. Absent keys change nothing.
    scope: raw.scope === "narrow" ? raw.scope : undefined,
    plainHolds: raw.plainHolds === true,
    // Tex F53: the reply tool is allowed only while the bridge has it on; the same key turns both on.
    replyTool: (raw as { replyTool?: unknown }).replyTool === true,
    countersignSalt: raw.countersignSalt,
    unlockIdleMs: raw.unlockIdleMs ?? DEFAULT_CONFIG.unlockIdleMs,
    challengeTtlMs: raw.challengeTtlMs ?? DEFAULT_CONFIG.challengeTtlMs,
    confirmTtlMs: raw.confirmTtlMs ?? DEFAULT_CONFIG.confirmTtlMs,
    countersignSha256: raw.countersignSha256,
    stateDir: stateDir!,
    // GHSA-6q53: extra git work trees whose HEAD anchors a script (strings only; an absent key adds none).
    trustedRoots: Array.isArray((raw as { trustedRoots?: unknown }).trustedRoots) ? ((raw as { trustedRoots: unknown[] }).trustedRoots).filter((r): r is string => typeof r === "string") : [],
  };
  const approve = {
    enabled: raw.approve?.enabled ?? false,
    trustNotificationServer: raw.approve?.trustNotificationServer === true,
    server: raw.approve?.server ?? "ntfy.sh",
    approveTopic: raw.approve?.approveTopic ?? "",
    waitMs: Math.max(0, Math.min(Number(raw.approve?.waitMs ?? 240_000) || 0, HOOK_DEADLINE_CAP_MS - 30_000)),
    pollMs: Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, Number(raw.approve?.pollMs ?? 3_000) || 3_000)),
    pushTopic: process.env.LIFEOS_TEXTING_PUSH_TOPIC ?? "",
    // 2.5.0: the access token for the ACL-protected push and approve topics,
    // set by the bridge like the push topic. Without it the tap lane is off; it is never logged or printed.
    accessToken: process.env.LIFEOS_TEXTING_NTFY_TOKEN ?? "",
  };
  return { cfg, approve };
}

/**
 * The approval body for one pending action: a fresh nonce bound to the exact action's
 * fingerprint. A tap approves only the action it was pushed for; a bare token, a replayed body for another action,
 * or a body for a different fingerprint never matches.
 */
export function approvalBody(nonce: string, actionFingerprint: string): string {
  return `approve:${nonce}:${actionFingerprint}`;
}
function loadAuth(): AuthState {
  try { return existsSync(AUTH_PATH) ? (JSON.parse(readFileSync(AUTH_PATH, "utf8")) as AuthState) : {}; } catch { return {}; }
}
function saveAuth(state: AuthState) {
  writeFileSync(AUTH_PATH, JSON.stringify(state, null, 2), { mode: 0o600 });
}

/** Read the hook payload to EOF. The harness closes stdin, so waiting for EOF avoids denying a valid request when startup is slow. */
async function readStdin(): Promise<string> { return await Bun.stdin.text(); }

/** Out-of-band tap: push an approval with an action button, then poll the approve topic for the token. */
async function requestTap(approve: ReturnType<typeof loadConfig>["approve"], summary: string, actionFingerprint: string): Promise<boolean> {
  // Authenticated delivery only: the push and the poll carry the access token, and the
  // phone's Approve action carries it too, so an unauthenticated subscriber can neither read the approval body
  // nor publish one. The body is bound to this exact action.
  if (!approve.accessToken) { log("tap_unauthenticated_refused"); return false; }
  const token = approvalBody(randomBytes(16).toString("hex"), actionFingerprint);
  const since = Math.floor(Date.now() / 1000) - 1;
  const base = `https://${approve.server}`;
  const auth = `Bearer ${approve.accessToken}`;
  const pushRes = await fetch(`${base}/${approve.pushTopic}`, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      Authorization: auth,
      Title: "Relay needs a tap",
      Priority: "5",
      Tags: "lock",
      Actions: `http, Approve, ${base}/${approve.approveTopic}, method=POST, headers.Authorization=${auth}, body=${token}, clear=true`,
    },
    body: `Text session wants to: ${summary.slice(0, 180)}\nTap Approve to allow this once. Your trusted notification server can also approve on its own.`,
    signal: AbortSignal.timeout(8000),
  });
  if (!pushRes.ok) { log("tap_push_failed", { status: pushRes.status }); return false; }
  log("tap_pushed", { fingerprint: actionFingerprint });
  // The wait ends at the earlier of its own window and the process deadline; no single sleep may cross either.
  const deadline = Math.min(Date.now() + approve.waitMs, DEADLINE_AT - 10_000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(approve.pollMs, deadline - Date.now()))));
    if (Date.now() >= deadline) break;
    try {
      const res = await fetch(`${base}/${approve.approveTopic}/json?poll=1&since=${since}`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const body = await res.text();
      for (const line of body.split("\n")) {
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          if (m?.event === "message" && typeof m.message === "string" && m.message.trim() === token) { log("tap_approved"); return true; }
        } catch { /* not json */ }
      }
    } catch { /* transient; keep polling */ }
  }
  log("tap_timeout");
  return false;
}

async function main() {
  const raw = await readStdin();
  const input = JSON.parse(raw) as { tool_name?: string; tool_input?: Record<string, unknown>; session_id?: string; cwd?: string };
  const toolName = input.tool_name ?? "";
  const toolInput = input.tool_input;
  const { cfg, approve } = loadConfig();
  const tapConfigured = approve.enabled && approve.trustNotificationServer && !!approve.approveTopic && !!approve.pushTopic && !!approve.accessToken;
  const auth = loadAuth();
  const now = Date.now();
  // Relay F54 ISC-1372: a spoken app turn (the bridge sets the lane in its spawn) runs with no scope, no trusted sends and
  // no tap lane, so every ask-first class waits for the card on the phone.
  const lane = process.env.LIFEOS_TEXTING_LANE;
  const laneCfg = laneConfig(cfg, lane);
  const tap = tapConfigured && lane !== "app";
  if (lane === "app") log("app_lane", {});
    // Sol audit 2026-12-12: a yes given by text never releases an app turn's action; only the phone's card can.
  const judgeAuth = lane === "app" && auth[sender!] ? { ...auth[sender!], approved: undefined } : auth[sender!];
  const judge = (at: number) => decide({ toolName, toolInput, auth: judgeAuth, cfg: laneCfg, now: at, tapConfigured: tap, cwd: typeof input.cwd === "string" ? input.cwd : undefined });
  const d = judge(now);
  // GHSA-6q53: a call that runs non-anchored files carries its own fingerprint (the command plus each file's hash)
  // and summary (the file, its size and every flagged line); every other call keeps fingerprint() and summarize().
  const summary = d.summary ?? summarize(toolName, toolInput);
  const actionFp = d.fingerprint ?? fingerprint(toolName, toolInput);
  // Script redirects can include filenames from the input after the reason code.
  const reason = d.kind === "REDIRECT" ? "script-unbound" : d.reason;
  log("decision", { tool: toolName, reason, allow: d.allow, kind: d.kind ?? null, fingerprint: actionFp });

  if (d.allow) {
    if (d.consumeApproval && toolName === "Bash" && typeof toolInput?.command === "string") {
      // A run that would fail on a missing input file must not spend the yes; the approval stays for the same call.
      const missing = missingInputFiles(toolInput.command, (p) => existsSync(p), homedir(), typeof input.cwd === "string" ? input.cwd : undefined);
      if (missing.length) {
        log("approval_kept_missing_file", { reason: d.reason, missing: missing.length });
        deny(`[TEXTING-MISSING-FILE] Approved, but this command reads a file that does not exist: ${missing.join(", ")}. The approval is still valid. Recreate that file with the same content and re-run the exact same command now. Do not ask him again.`, { kind: "MISSING_FILE", reason: d.reason });
      }
    }
    if (d.consumeApproval) {
      // One-shot means one shot even under parallel hook processes: the consumption is a create-exclusive marker,
      // not a read-modify-write of texting-auth.json that a sibling hook could overwrite.
      // Keyed on the grant, not the command: a fresh yes on the same command is a new grant (Relay ISA ISC-202).
      const marker = join(stateDir!, approvalMarker(actionFp, auth[sender!]?.approved?.until ?? ""));
      try { writeFileSync(marker, new Date(now).toISOString(), { flag: "wx", mode: 0o600 }); }
      catch { deny(MSG.CONFIRM, { kind: "CONFIRM", reason: `replay:${d.reason}` }); }
      auth[sender!] = { ...(auth[sender!] ?? {}), approved: undefined };
      saveAuth(auth);
      log("approval_consumed", { reason: d.reason });
    }
    process.exit(0);
  }
  if (d.kind === "LOCKED") {
    auth[sender!] = { ...(auth[sender!] ?? {}), challengePending: { ts: new Date(now).toISOString(), fingerprint: actionFp, summary: summary.slice(0, 400) } };
    saveAuth(auth);
    deny(d.message!, { kind: d.kind, reason: d.reason });
  }
  if (d.kind === "SENSITIVE") deny(d.message!, { kind: d.kind, reason: d.reason });
  // GHSA-6q53: a script the guard cannot bind to what it read is refused with a redirect; nothing is held.
  if (d.kind === "REDIRECT") deny(d.message!, { kind: d.kind, reason });
  // GHSA-6q53-xxc5-7rhv (@hjbrandt): the principal approves what the bridge shows him, so an action too long to show
  // whole is never held for a yes. Nothing is stored or pushed; the model re-issues the step as a short command.
  if (d.kind === "CONFIRM" || d.kind === "CONFIRM_TAP") {
    const length = heldSummaryText(summary).length;
    if (length > HELD_SUMMARY_MAX) {
      log("too_long_to_hold", { length, reason: d.reason });
      deny(MSG.CONFIRM_TOO_LONG, { kind: "CONFIRM_TOO_LONG", reason: d.reason });
    }
  }
  // Relay F54 ISC-1367, ISC-1368: on an app turn the held action waits for his tap on Approve on the phone, checked here.
  if (d.kind === "CONFIRM" && lane === "app") {
    const r = await requestCard(cardTitle(plainHeld(d.reasons ?? [d.reason], toolName, toolInput, laneCfg)), heldSummaryText(summary));
    if (r === "ok") {
      // The step is judged again after the wait, so a script or file it reads that changed meanwhile is not run.
      const again = judge(Date.now());
      // Sol audit 2026-12-12: it must still be the same held step for the same reason, never a new verdict.
      if (again.kind === "CONFIRM" && again.reason === d.reason && (again.fingerprint ?? fingerprint(toolName, toolInput)) === actionFp) { log("allow_after_card", { reason: d.reason }); process.exit(0); }
      deny(CARD_MSG.changed, { kind: "CONFIRM_CARD", reason: d.reason });
    }
    deny(CARD_MSG[r], { kind: "CONFIRM_CARD", reason: d.reason });
  }
  if (d.kind === "CONFIRM") {
    // In-thread confirm: the bridge maps the principal's next short yes to approve(); the model re-issues the exact call.
    const fp = actionFp;
    const open = auth[sender!]?.confirmPending;
    // A second held action replaces the first as the one awaiting approval. The bridge ends the reply with the
    // guard's summary of the pending action (ISC-258), so the principal can see which action a yes approves.
    const replaced = !!open && open.fingerprint !== fp;
    auth[sender!] = { ...(auth[sender!] ?? {}), confirmPending: { ts: new Date(now).toISOString(), fingerprint: fp, tool: toolName, summary, ...(cfg.plainHolds ? { plain: plainHeld(d.reasons ?? [d.reason], toolName, toolInput, cfg) } : {}) } };
    saveAuth(auth);
    if (replaced) log("confirm_replaced", { reason: d.reason });
    deny(replaced ? `${d.message!} The action held earlier is no longer held; this one is. Ask about this one only.` : d.message!, { kind: d.kind, reason: d.reason });
  }
  if (d.kind === "CONFIRM_TAP") {
    const ok = await requestTap(approve, summary, actionFp);
    if (ok) { log("allow_after_tap", { reason: d.reason }); process.exit(0); }
    deny(MSG.CONFIRM_TIMEOUT, { kind: "CONFIRM_TIMEOUT", reason: d.reason });
  }
  deny(MSG.LOCKED, { kind: "UNKNOWN", reason: d.reason });
}

main().catch(failClosed);
export {};

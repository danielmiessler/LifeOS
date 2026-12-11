/**
 * Vigil ISA F31: {{DA_NAME}} rings the principal. One plain notice, spoken in the DA's ElevenLabs voice through the Pulse call
 * bridge's principal mode (LIFEOS/PULSE/modules/gptlive.ts), which dials only his own line. One retry about a minute later
 * when the first attempt did not reach him (no answer, busy, declined, or his voicemail picked up). Never a second retry.
 */
import { randomUUID } from "node:crypto";
import { emit } from "./Emit";

export const BRIDGE = "http://127.0.0.1:31337/api/voicellm/live";
export type AttemptResult = "answered" | "voicemail" | "unknown" | "not_connected" | "failed" | "refused";
export type Attempt = { attempt: number; result: AttemptResult; reason?: string; seconds?: number };
export type CallReport = { reached: boolean; attempts: Attempt[] };
export type CallDeps = { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; base?: string; pollMs?: number; maxWaitMs?: number; retryDelayMs?: number };

/** Reached means someone picked up who was not his voicemail: a person spoke, or nobody spoke and the notice played anyway. */
export const reachedHim = (r: AttemptResult): boolean => r === "answered" || r === "unknown";

/** One call record from the bridge, read as what happened to this attempt. */
export function readRecord(rec: { status?: string; endReason?: string | null; answeredBy?: string; durationSeconds?: number }): { result: AttemptResult; reason?: string } {
  const reason = rec.endReason ?? undefined;
  if (reason?.startsWith("not_connected")) return { result: "not_connected", reason };
  if (rec.status === "failed") return { result: "failed", reason };
  if (rec.answeredBy === "voicemail") return { result: "voicemail", reason };
  if (rec.answeredBy === "human") return { result: "answered", reason };
  return { result: "unknown", reason };
}

async function attemptOnce(n: number, notice: string, d: Required<CallDeps>): Promise<Attempt> {
  let placed: Response;
  try {
    placed = await d.fetchImpl(`${d.base}/calls`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "principal", notice }) });
  } catch (err) { return { attempt: n, result: "failed", reason: `bridge unreachable: ${String(err).slice(0, 120)}` }; }
  const body = (await placed.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!placed.ok || !body.id) return { attempt: n, result: placed.status >= 400 && placed.status < 500 ? "refused" : "failed", reason: `${placed.status} ${body.error ?? ""}`.trim() };
  const started = Date.now();
  while (Date.now() - started < d.maxWaitMs) {
    await d.sleep(d.pollMs);
    const r = await d.fetchImpl(`${d.base}/calls/${encodeURIComponent(body.id)}`).catch(() => null);
    const rec = r && r.ok ? ((await r.json().catch(() => null)) as Record<string, any> | null) : null;
    if (rec && rec.status && rec.status !== "active") return { attempt: n, ...readRecord(rec), seconds: rec.durationSeconds };
  }
  return { attempt: n, result: "failed", reason: "no end record within the wait" };
}

/** Ring him; ring once more after retryDelayMs when the first attempt did not reach him. A refused request is not retried. */
export async function callPrincipal(notice: string, o: { retry?: boolean } & CallDeps = {}): Promise<CallReport> {
  const d: Required<CallDeps> = { fetchImpl: o.fetchImpl ?? fetch, sleep: o.sleep ?? ((ms) => Bun.sleep(ms)), base: o.base ?? BRIDGE, pollMs: o.pollMs ?? 3_000, maxWaitMs: o.maxWaitMs ?? 180_000, retryDelayMs: o.retryDelayMs ?? 60_000 };
  const attempts = [await attemptOnce(1, notice, d)];
  if ((o.retry ?? true) && !reachedHim(attempts[0]!.result) && attempts[0]!.result !== "refused") {
    await d.sleep(d.retryDelayMs);
    attempts.push(await attemptOnce(2, notice, d));
  }
  return { reached: attempts.some((a) => reachedHim(a.result)), attempts };
}

/** The call's own row in the record: source vigil, so the tick stores and shows it and never routes it. */
export function recordCall(report: CallReport, about: { key: string; what: string }): void {
  const last = report.attempts[report.attempts.length - 1]!;
  emit({
    id: randomUUID(), source: "vigil", ts: new Date().toISOString(), kind: "life", severity: report.reached ? "info" : "medium",
    title: report.reached ? `Called about ${about.what}` : `Call about ${about.what} did not reach him`,
    summary: report.attempts.map((a) => `attempt ${a.attempt}: ${a.result}`).join("; "),
    ref: about.key, url: null, privacy_class: "personal", dedup_key: `vigil:call:${about.key}:${last.result}`,
  });
}

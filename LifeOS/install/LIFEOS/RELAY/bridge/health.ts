/**
 * Relay F26: a scheduled self-check runs a turn inside the bridge to verify its PATH, account, guard and code.
 * It also counts bridge processes to detect orphan instances.
 */
import { randomUUID } from "node:crypto";
import { FAILURE_TEXT } from "./session.ts";
import { countBridges } from "../../TOOLS/RelayStatus.ts";

export { countBridges };

/** Synthetic; never a real line. The same id Probe.ts uses, so the guard and stores already treat it as a probe. */
export const HEALTH_SENDER = "+10000000000";
export const HEALTH_PROMPT = "This is Relay's scheduled self-check, not a request from anyone. Reply with exactly: OK";
const FAILURES: readonly string[] = [FAILURE_TEXT.guard, FAILURE_TEXT.spawn, FAILURE_TEXT.error];

export interface HealthTurn { text: string; timedOut?: boolean; parseError?: boolean; failure?: string; error?: string }
export interface HealthEvent { severity: "high" | "info"; title: string; summary: string }
/** Relay F38: verify send-provider credentials with an authenticated read because a synthetic turn does not contact it. */
export type AuthCheck = { ok: true } | { ok: false; status: number; error?: string };

/** What is wrong with one check, or nothing (ISC-367, ISC-368). */
export function problems(turn: HealthTurn, bridges: number, auth?: AuthCheck): string[] {
  const out: string[] = [];
  const text = turn.text.trim();
  if (turn.failure || turn.timedOut || turn.parseError || !text || FAILURES.includes(text) || text.startsWith("⏱️ That ran past"))
    out.push(`the test text failed (${turn.failure ?? (turn.timedOut ? "timeout" : turn.parseError ? "parse error" : text ? "failure text" : "empty reply")}${turn.error ? `: ${turn.error.slice(0, 160)}` : ""})`);
  if (bridges !== 1) out.push(`${bridges} bridge processes are running, not 1`);
  if (auth && !auth.ok) out.push(auth.status === 0 ? `the send-key check ${auth.error ?? "could not reach Linq"}` : `the send key was refused (Linq ${auth.status}${auth.error ? `: ${auth.error.slice(0, 120)}` : ""})`);
  return out;
}

/**
 * One problem in plain words for the text (PREFERENCES § Urgent notifications → Relay). problems() keeps the detail (the provider's
 * status, the error) for the record and the terminal; the phone only hears which part broke.
 */
export function plainProblem(problem: string): string {
  if (problem.startsWith("the test text failed")) return "my own test message got no proper reply";
  if (problem.includes("bridge processes")) return "more than one copy of the texting service is running";
  if (problem.includes("send key") || problem.includes("send-key")) return "the texting provider would not accept my sign-in";
  return "one of its checks did not pass";
}

/** Event only on a change of state, so a break lasting hours texts once and its end texts once (ISC-369). */
export function transition(wasFailing: boolean, found: string[]): HealthEvent | null {
  if (found.length > 0 && !wasFailing) return { severity: "high", title: "Texting is broken", summary: `My hourly self-check failed: ${[...new Set(found.map(plainProblem))].join("; ")}. Texts between us may not get through until it's fixed, so use another way to reach me if it's urgent.` };
  if (found.length === 0 && wasFailing) return { severity: "info", title: "Texting is working again", summary: "My hourly self-check passed after a failure, so texts between us are getting through." };
  return null;
}

export async function writeHealthEvent(e: HealthEvent): Promise<void> {
  const { writeEvent } = await import("../../REPLAY/index.ts");
  const ts = new Date().toISOString();
  // transition() already sends one event per change of state, so each event gets its own key.
  const r = writeEvent({
    id: randomUUID(), source: "relay-health", ts, kind: "infra", severity: e.severity,
    title: e.title, summary: e.summary, ref: null, url: null, privacy_class: "personal",
    dedup_key: `relay-health:${e.severity}:${ts}`,
  }) as { ok: boolean; refused?: string };
  if (!r.ok) throw new Error(`relay-health event refused: ${r.refused}`);
}

export interface HealthDeps {
  ask: () => Promise<HealthTurn>;
  /** Relay F38 (ISC-437): an authenticated provider read; absent on transports with no key. */
  auth?: () => Promise<AuthCheck>;
  bridges: () => number;
  emit: (e: HealthEvent) => Promise<void>;
  log: (event: string, data?: Record<string, unknown>) => void;
}

/** Runs checks forever: the first `firstMs` after start (a restart is when things break), then every `everyMs`. */
export function startHealthCheck(d: HealthDeps, firstMs = 2 * 60_000, everyMs = 60 * 60_000): { runOnce: () => Promise<string[]>; fail: (problem: string) => Promise<void> } {
  let failing = false, running = false;
  const settle = async (found: string[]): Promise<void> => {
    d.log(found.length ? "health_failed" : "health_ok", found.length ? { problems: found } : {});
    const event = transition(failing, found);
    failing = found.length > 0;
    if (event) await d.emit(event).catch((error) => d.log("health_event_failed", { error: String(error).slice(0, 200) }));
  };
  const runOnce = async (): Promise<string[]> => {
    if (running) return [];
    running = true;
    try {
      let turn: HealthTurn;
      try { turn = await d.ask(); } catch (error) { turn = { text: "", failure: "exception", error: String(error) }; }
      let auth: AuthCheck | undefined;
      if (d.auth) { try { auth = await d.auth(); } catch (error) { auth = { ok: false, status: 0, error: String(error) }; } }
      const found = problems(turn, d.bridges(), auth);
      await settle(found);
      return found;
    } finally { running = false; }
  };
  setTimeout(() => { void runOnce(); setInterval(() => { void runOnce(); }, everyMs).unref(); }, firstMs).unref();
  /** Relay F38 (ISC-438): a live send refused by the provider fails health now, not at the next hourly check. */
  const fail = (problem: string): Promise<void> => settle([problem]);
  return { runOnce, fail };
}

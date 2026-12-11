/**
 * grant.ts — the principal's yes as a record (Security Rings ISA ISC-21..ISC-25, D10). SHADOW: no store, no caller.
 *
 * Today five stores each decide "did the principal approve this?" by reading prose: a "y" plus an 8-character hash in
 * the last reply (the send-override hook), a question mark near the end of a text (Relay tapbacks), a --standing flag with a
 * ceiling parsed from markdown (SubmitOrder), a session ship approval (WaiverGrant) and a 24-hour ratification row
 * (GateRatify). Here they are one shape. A must-ask action asks admit(); with no live Grant covering it, the answer is an
 * Ask. Ring 0 answers an Ask by its id, or by a message the Ask was bound to when it was shown, and that answer mints a
 * Grant. Every lifetime (one use, a session window, a standing shape, a ratification) is a value of Grant, never a
 * code path, and nothing below branches on what the action is or where the answer came from.
 *
 * Pure: every function takes the clock and returns new values. Persistence (Replay rows), signing and revoking come
 * when gates move. Hard limits (a per-order ceiling) are refusals decided before admit(); a Grant is consent only.
 */
import { createHash } from "node:crypto";
import { invariant } from "../TOOLS/Invariant";
import type { Ring } from "./policy";

export type Value = string | number | boolean;
/** A consequential action, described by data: what it is, its fields, and a digest of its exact payload. */
export type Action = { kind: string; fields: Record<string, Value>; digest: string };
/** One condition over an action's fields; `digest` is a field too. */
export type Cond = { field: string; op: "eq" | "lte" | "gte" | "in"; value: Value | Value[] };
export type Grant = {
  id: string;
  /** Action kinds it covers. */
  kinds: string[];
  /** Every condition must hold. */
  when: Cond[];
  /** Uses left; null is unlimited. */
  uses: number | null;
  /** ISO time it stops; null never expires. */
  expires_at: string | null;
  /** Where the yes came from: the Ask it answered, or a standing approval's own words. */
  from: { ask?: string; channel: string; ts: string };
};
export type Ask = {
  id: string;
  action: Action;
  ts: string;
  expires_at: string;
  /** Message ids the Ask was shown in; an answer to one of these answers this Ask and nothing else. */
  bound: string[];
  state: "open" | "granted" | "declined";
};
/** What one Ask's yes mints. Default: this exact action, once, for 15 minutes. */
export type Shape = { kinds?: string[]; when?: Cond[]; uses?: number | null; ttlMs?: number | null };
export type Answer = { ask?: string; message?: string; from: Ring; value: "yes" | "no"; channel: string };
export type Decision = { kind: "grant"; grant: Grant } | { kind: "ask"; ask: Ask };

export const ASK_TTL_MS = 60 * 60_000;
export const ONE_USE_TTL_MS = 15 * 60_000;

const fieldsOf = (a: Action): Record<string, Value> => ({ ...a.fields, digest: a.digest });

export function holds(c: Cond, fields: Record<string, Value>): boolean {
  const v = fields[c.field];
  if (v === undefined) return false;
  if (c.op === "eq") return v === c.value;
  if (c.op === "in") return Array.isArray(c.value) && c.value.includes(v);
  if (typeof v !== "number" || typeof c.value !== "number") return false;
  return c.op === "lte" ? v <= c.value : v >= c.value;
}

export function live(g: Grant, now: Date): boolean {
  return (g.expires_at === null || now.getTime() < Date.parse(g.expires_at)) && (g.uses === null || g.uses > 0);
}

export function covers(g: Grant, a: Action, now: Date): boolean {
  const f = fieldsOf(a);
  return live(g, now) && g.kinds.includes(a.kind) && g.when.every((c) => holds(c, f));
}

/** The id an Ask has: the same action always asks under the same id. */
export function askId(a: Action): string {
  const keys = Object.keys(a.fields).sort();
  return createHash("sha256").update(JSON.stringify([a.kind, a.digest, keys.map((k) => [k, a.fields[k]])])).digest("hex").slice(0, 16);
}

/** A live Grant that covers the action, or an Ask for it. The one decision every must-ask action takes. */
export function admit(a: Action, grants: readonly Grant[], now: Date, askTtlMs = ASK_TTL_MS): Decision {
  invariant(a.kind.length > 0 && a.digest.length > 0, "an action needs a kind and a digest");
  const g = grants.find((x) => covers(x, a, now));
  if (g) return { kind: "grant", grant: g };
  return { kind: "ask", ask: { id: askId(a), action: a, ts: now.toISOString(), expires_at: new Date(now.getTime() + askTtlMs).toISOString(), bound: [], state: "open" } };
}

/** Record that an Ask was shown in a message, so an answer to that message answers it. */
export function bind(ask: Ask, messageId: string): Ask {
  return ask.bound.includes(messageId) ? ask : { ...ask, bound: [...ask.bound, messageId] };
}

/** Spend one use. A one-use Grant spent is no longer live. */
export function spend(g: Grant): Grant {
  invariant(g.uses === null || g.uses > 0, "a spent Grant cannot be spent again");
  return g.uses === null ? g : { ...g, uses: g.uses - 1 };
}

/** The default shape a yes mints: this exact action, every field and the digest, so a session field binds the session. */
export function exactAction(a: Action): Cond[] {
  return [...Object.keys(a.fields).sort().map((k): Cond => ({ field: k, op: "eq", value: a.fields[k]! })), { field: "digest", op: "eq", value: a.digest }];
}

/**
 * Ring 0's answer to an Ask, found by its id or by a message it was bound to. Returns the Ask's new state and, on a yes,
 * the Grant it mints. Anything else (no such Ask, another ring, an expired or already answered Ask) changes nothing.
 */
export function answer(asks: readonly Ask[], ans: Answer, now: Date, shape: Shape = {}): { ask: Ask; grant: Grant | null } | null {
  const open = asks.filter((x) => x.state === "open" && now.getTime() < Date.parse(x.expires_at));
  const ask = open.find((x) => (ans.ask !== undefined && x.id === ans.ask) || (ans.message !== undefined && x.bound.includes(ans.message)));
  if (!ask || ans.from !== 0) return null;
  if (ans.value === "no") return { ask: { ...ask, state: "declined" }, grant: null };
  const ttl = shape.ttlMs === undefined ? ONE_USE_TTL_MS : shape.ttlMs;
  const grant: Grant = {
    id: createHash("sha256").update(JSON.stringify([ask.id, now.toISOString()])).digest("hex").slice(0, 16),
    kinds: shape.kinds ?? [ask.action.kind],
    when: shape.when ?? exactAction(ask.action),
    uses: shape.uses === undefined ? 1 : shape.uses,
    expires_at: ttl === null ? null : new Date(now.getTime() + ttl).toISOString(),
    from: { ask: ask.id, channel: ans.channel, ts: now.toISOString() },
  };
  return { ask: { ...ask, state: "granted" }, grant };
}

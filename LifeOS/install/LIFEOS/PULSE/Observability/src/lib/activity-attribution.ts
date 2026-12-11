/**
 * Who made a tool call (Pulse ISA F41, ISC-762).
 *
 * The hook logs that write tool-activity.jsonl, tool-failures.jsonl and subagent-events.jsonl are the SOURCE of an event, not
 * its author. The author is a main session or a subagent. `/api/events/recent` now stamps every event with an `actor`
 * (built server-side in activity-identity.ts from the session registry, the subagent sidecar files and the
 * transcripts, with the pure rules here), and every Activity surface reads the credit from `actorOf`, never from
 * `source`. For an event that has no stamp (an older server, a fixture), `actorOf` derives one from the ids the hook wrote,
 * so no row is ever credited to the hook.
 *
 * Pure and free of node imports: it runs in the browser bundle and under bun test.
 */

export type ActorKind = "session" | "subagent";

/** One thing that can make a tool call. */
export interface EventActor {
  /** The lane key. Stable across polls: `s:<sessionId>` for a main session, `a:<sessionId>:<agentId>` for a subagent. */
  key: string;
  kind: ActorKind;
  sessionId: string;
  /** The group a lane sits in: the session's own key. A session's subagents share it, and equal it for the session itself. */
  sessionKey: string;
  /** The subagent's id (the hook's `agent_id`); null for a main session. */
  agentId: string | null;
  /** What a row, lane or label says: the work name of a session, the name (a team member) or description of a subagent. Never empty, never a hook name. */
  name: string;
  /** A session's work title when the registry knows it; for a subagent, the task description it was given. */
  title: string | null;
  /** A subagent's type (`general-purpose`, `Explore`, `Fable`, `workflow-subagent`); null for a main session. */
  agentType: string | null;
  /** The model that ran it, a full id (`claude-sonnet-5-5`) when known, else the alias the harness recorded (`sonnet`). */
  model: string | null;
}

/** What a server-side resolver knows about the author of one event. Every field is optional: the ids alone are enough. */
export interface ActorFacts {
  sessionTitle?: string | null;
  sessionModel?: string | null;
  /** The subagent sidecar (`agent-<id>.meta.json`) fields, plus the model read from its transcript. */
  agent?: {
    name?: string | null;
    description?: string | null;
    /** The type the subagent was spawned as (`spawnedAgentType`, else `agentType`). */
    agentType?: string | null;
    model?: string | null;
  } | null;
}

export type ActivityKind = "tool" | "failure" | "spawn" | "stop" | "voice";

/** The event /api/events/recent serves. The first five fields are what it always carried; the rest are F41's. */
export interface ActivityEvent {
  timestamp: string;
  session_id: string;
  /** The hook that logged it. For provenance only: never drawn as the author. */
  source: string;
  type: string;
  tool_name?: string;
  tool_input_preview?: string;
  error?: string;
  agent_id?: string;
  agent_type?: string;
  /** F41: who made it. Absent on voice events and on any event with no session id. */
  actor?: EventActor | null;
  /** F41: what the event is. */
  kind?: ActivityKind;
  /** F41: whether a tool call went through. */
  outcome?: "ok" | "failed";
  [key: string]: unknown;
}

const clean = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const orNull = (v: unknown): string | null => clean(v) || null;

export const sessionKey = (sessionId: string): string => `s:${sessionId}`;
export const agentKey = (sessionId: string, agentId: string): string => `a:${sessionId}:${agentId}`;

/** The first segment of a session id, which is how a person says it. */
export const shortId = (id: string): string => id.split("-")[0]!.slice(0, 8);

/** The last six characters of an agent ID distinguish lanes of the same type. */
export const shortAgent = (id: string): string => id.slice(-6);

/**
 * Build the actor of an event from its ids and whatever a resolver found. Returns null when the event names no session
 * (a voice event), which is the only case with no author.
 */
export function buildActor(
  ids: { sessionId: unknown; agentId?: unknown; agentType?: unknown },
  facts: ActorFacts = {},
): EventActor | null {
  const sessionId = clean(ids.sessionId);
  if (!sessionId) return null;
  const agentId = orNull(ids.agentId);
  const sk = sessionKey(sessionId);
  if (!agentId) {
    const title = orNull(facts.sessionTitle);
    return {
      key: sk, kind: "session", sessionId, sessionKey: sk, agentId: null,
      name: title ?? `Session ${shortId(sessionId)}`, title, agentType: null, model: orNull(facts.sessionModel),
    };
  }
  const a = facts.agent ?? {};
  const agentType = orNull(a.agentType) ?? orNull(ids.agentType);
  const description = orNull(a.description);
  const name = orNull(a.name) ?? description ?? `${agentType ?? "agent"} ${shortAgent(agentId)}`;
  return {
    key: agentKey(sessionId, agentId), kind: "subagent", sessionId, sessionKey: sk, agentId,
    name, title: description, agentType, model: orNull(a.model),
  };
}

/**
 * The actor of an event: the stamp the server wrote, else one derived from the ids the hook wrote. Null only for an
 * event with no session id. Never the hook's `source`.
 */
export function actorOf(e: Pick<ActivityEvent, "session_id"> & Partial<ActivityEvent>): EventActor | null {
  if (e.actor && typeof e.actor === "object" && typeof e.actor.key === "string") return e.actor;
  return buildActor({ sessionId: e.session_id, agentId: e.agent_id, agentType: e.agent_type });
}

/** What a row, lane or label calls the actor. */
export const actorLabel = (a: EventActor): string => a.name;

/** The line under the name: its type and model, e.g. `general-purpose · Sonnet 5.5`; a session reads `main session · Opus 5.5`. */
export function actorSubtitle(a: EventActor): string {
  const model = a.model ? modelName(a.model) : null;
  const head = a.kind === "session" ? "main session" : a.agentType ?? "subagent";
  return model ? `${head} · ${model}` : head;
}

/** `claude-sonnet-5-5` → `Sonnet 5.5`, `claude-fable-5-2` → `Fable 5.2`, the alias `opus` → `Opus`. Unknown ids pass through. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d+)-(\d+)(?:-\d+)?(?:\[[^\]]*\])?$/.exec(id);
  if (m) return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}.${m[3]}`;
  if (/^[a-z]+$/.test(id)) return id[0]!.toUpperCase() + id.slice(1);
  return id;
}

/** What the event is. Reads the stamp, else the hook's own event name. */
export function kindOf(e: Partial<ActivityEvent>): ActivityKind {
  if (e.kind) return e.kind;
  const t = String(e.event ?? e.type ?? "");
  if (e.source === "voice") return "voice";
  if (t === "subagent_start") return "spawn";
  if (t === "subagent_stop") return "stop";
  if (t === "tool_failure" || e.source === "tool-failure") return "failure";
  return "tool";
}

/** A tool call is a tool use or a tool failure; a spawn, a stop and a voice line are not. */
export const isToolCall = (e: Partial<ActivityEvent>): boolean => {
  const k = kindOf(e);
  return k === "tool" || k === "failure";
};

export const outcomeOf = (e: Partial<ActivityEvent>): "ok" | "failed" => (e.outcome ?? (kindOf(e) === "failure" ? "failed" : "ok"));

/** The tool a call used (`Bash`, `Read`, `mcp__slack__send`), or "" for an event that is not a call. */
export const toolOf = (e: Partial<ActivityEvent>): string => (isToolCall(e) ? clean(e.tool_name) : "");

const SUMMARY_KEYS = ["command", "file_path", "notebook_path", "pattern", "query", "url", "skill", "description", "prompt", "code", "path"];

/**
 * One plain line saying what a call did, read from the hook's input preview. The preview is JSON cut at a fixed length,
 * so a parse failure is normal: the first known key is then read by pattern. Secrets are not masked here (ISC-765 owns that).
 */
export function callSummary(e: Partial<ActivityEvent>, max = 160): string {
  const raw = clean(e.tool_input_preview);
  let line = "";
  if (raw) {
    try {
      const o = JSON.parse(String(e.tool_input_preview)) as Record<string, unknown>;
      for (const k of SUMMARY_KEYS) if (typeof o[k] === "string" && clean(o[k])) { line = clean(o[k]); break; }
    } catch {
      for (const k of SUMMARY_KEYS) {
        const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(String(e.tool_input_preview));
        if (m) { line = clean(m[1]!.replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\\\/g, "\\")); break; }
      }
    }
    if (!line) line = raw;
  }
  if (!line && e.error) line = clean(e.error);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The wire form of /api/events/recent keeps each distinct actor once: an event carries its actor's `key`, and the response's
 * `actors` map holds the objects (a poll of 600 events would otherwise repeat the same few dozen actors 600 times). This puts
 * the objects back on the events, so every reader sees `event.actor` as an EventActor. Events that already carry an object
 * (a fixture, an older server) pass through unchanged; a key with no entry becomes the actor derived from the event's ids.
 */
export function unpackActors(events: readonly ActivityEvent[], actors: Record<string, EventActor> | undefined): ActivityEvent[] {
  return events.map((e) => {
    if (typeof e.actor !== "string") return e;
    return { ...e, actor: actors?.[e.actor] ?? buildActor({ sessionId: e.session_id, agentId: e.agent_id, agentType: e.agent_type }) };
  });
}

/** The events that are tool calls, newest last, grouped by actor key. */
export function groupByActor(events: readonly ActivityEvent[]): Map<string, { actor: EventActor; events: ActivityEvent[] }> {
  const out = new Map<string, { actor: EventActor; events: ActivityEvent[] }>();
  for (const e of events) {
    const actor = actorOf(e);
    if (!actor) continue;
    const slot = out.get(actor.key) ?? { actor, events: [] };
    slot.events.push(e);
    out.set(actor.key, slot);
  }
  return out;
}

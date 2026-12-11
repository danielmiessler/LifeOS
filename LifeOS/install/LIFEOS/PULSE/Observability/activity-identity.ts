/**
 * Who made each event /api/events/recent serves (Pulse ISA F41, ISC-762, ISC-775: no new route, a field added to an
 * existing route's output).
 *
 * The hooks that write tool-activity.jsonl, tool-failures.jsonl and subagent-events.jsonl are the source of an event, not its author.
 * The ids they write are: `session_id` always, plus `agent_id` and `agent_type` on a subagent's tool call. This module
 * turns those ids into an `actor` (src/lib/activity-attribution.ts holds the shape and the rules):
 *
 *   session title   the work registry row of the session (the reader /api/dev uses)
 *   subagent facts  the sidecar `<project>/<session>/subagents/[workflows/<wf>/]agent-<id>.meta.json` (name, description,
 *                   spawned type, model alias), and the model id the subagent's own transcript recorded
 *   session model   the model the session's transcript recorded last
 *
 * A tool failure carries no agent id, so it is matched to the tool call in the activity tail that made it (same session,
 * same tool, same input), and falls back to the session. Everything is read-only and bounded: a transcript is read by its last
 * 128 KB, a sidecar once per agent, a directory listing at most every few seconds.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { findTranscript } from "../../TOOLS/lib/TeamRecord";
import { buildActor, type ActivityKind, type ActorFacts, type EventActor } from "./src/lib/activity-attribution";

/** What a resolver can say. Every method may answer null: the ids alone still give a credited actor. */
export interface IdentityDeps {
  sessionTitle(sessionId: string): string | null;
  sessionModel(sessionId: string): string | null;
  /** The sidecar facts of one subagent, with its model resolved to a full id when the transcript says so. */
  agent(sessionId: string, agentId: string): NonNullable<ActorFacts["agent"]> | null;
  /** The id of the subagent of this session that was given this description, when exactly one was. */
  agentByDescription(sessionId: string, description: string): string | null;
}

type Raw = Record<string, any>;

const clean = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
const PREVIEW_KEY = 100;

/** A tool call's identity for matching a failure to it: the session, the tool and the start of its input. */
const callKey = (e: Raw): string => `${clean(e.session_id)}|${clean(e.tool_name)}|${clean(e.tool_input_preview).slice(0, PREVIEW_KEY)}`;

/**
 * Stamp each raw event with `actor`, `kind` and `outcome`. `raw` holds every event of the response, so a failure can find the
 * call it belongs to. The input events are not changed.
 */
export function attributeEvents(raw: Raw[], deps: IdentityDeps): Raw[] {
  const owner = new Map<string, string | null>(); // callKey -> agent_id of the newest matching tool call
  for (const e of raw) {
    if (e.source === "tool-activity" && e.session_id && e.tool_name) {
      const k = callKey(e);
      if (!owner.has(k) || (clean(e.agent_id) || null) !== null) owner.set(k, clean(e.agent_id) || null);
    }
  }
  return raw.map((e) => {
    const sessionId = clean(e.session_id);
    const kind: ActivityKind =
      e.source === "voice" ? "voice"
      : e.source === "tool-failure" ? "failure"
      : e.source === "subagent" ? (e.type === "subagent_stop" ? "stop" : "spawn")
      : "tool";
    if (kind === "voice" || !sessionId) return { ...e, kind, actor: null, outcome: "ok" };

    let agentId = clean(e.agent_id) || null;
    let agentType = clean(e.agent_type) || null;
    let facts: ActorFacts = { sessionTitle: deps.sessionTitle(sessionId), sessionModel: deps.sessionModel(sessionId) };
    if (kind === "failure" && !agentId) agentId = owner.get(callKey(e)) ?? null;
    if ((kind === "spawn" || kind === "stop") && !agentId) {
      const desc = clean(e.description);
      agentId = desc ? deps.agentByDescription(sessionId, desc) : null;
      // The hook's own event carries what the sidecar may lack: type, model, description.
      facts = { ...facts, agent: { description: desc || null, agentType: clean(e.subagent_type) || null, model: clean(e.subagent_model) || null } };
      if (!agentId && desc) agentId = `${desc}`; // unmatched: a lane of its own, named by what it was asked to do
    }
    if (agentId) {
      const found = deps.agent(sessionId, agentId);
      const hook = facts.agent ?? {};
      facts = {
        ...facts,
        agent: {
          name: found?.name ?? null,
          description: found?.description ?? hook.description ?? null,
          agentType: found?.agentType ?? hook.agentType ?? null,
          model: found?.model ?? hook.model ?? null,
        },
      };
    }
    const actor: EventActor | null = buildActor({ sessionId, agentId, agentType }, facts);
    return { ...e, kind, actor, outcome: kind === "failure" ? "failed" : "ok" };
  });
}

/**
 * The response body: each event carries its actor's key, and `actors` holds each distinct actor once. Also drops what the
 * Activity tab never reads and what should not leave the server: the reconciler's `ground_truth` (it holds file diffs) and
 * the unbounded tail of an error message.
 */
export function packActors(events: Raw[]): { events: Raw[]; actors: Record<string, EventActor> } {
  const actors: Record<string, EventActor> = {};
  const packed = events.map((e) => {
    const { ground_truth: _dropped, actor, ...rest } = e;
    if (actor) actors[actor.key] = actor;
    return { ...rest, ...(typeof rest.error === "string" && rest.error.length > ERROR_MAX ? { error: `${rest.error.slice(0, ERROR_MAX)}…` } : {}), actor: actor ? actor.key : null };
  });
  return { events: packed, actors };
}

const ERROR_MAX = 400;

// ── The filesystem resolver ──

const TAIL_BYTES = 128 * 1024;
const MODEL = /"model":"(claude-[a-z0-9.\-]+)"/g;
const SESSION_TTL_MS = 30_000;
const LIST_TTL_MS = 8_000;
const MISS_TTL_MS = 30_000;

/** The last full model id a transcript recorded in its final 128 KB, or null. Synthetic placeholders never match. */
export function lastModel(path: string): string | null {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - TAIL_BYTES);
    fd = openSync(path, "r");
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    let last: string | null = null;
    for (const m of buf.toString("utf8").matchAll(MODEL)) last = m[1]!;
    return last;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

interface AgentFile { meta: string; transcript: string }

/** A resolver over the real transcripts and sidecars. `registryTitle` is the work-registry reader (devRegistryRows). */
/** What /api/algorithm also asks (Pulse ISA F41, ISC-786): the model of a session's agent known only by its label. */
export interface AgentModelDeps {
  /**
   * The model of the subagent of this session whose sidecar description or name is `label`. Several sidecars can carry
   * one label (a workflow lane run twice): the answer is their model only when every one of them resolves to the same
   * model; otherwise null, never a guess. A sidecar that says "inherit" runs on the session's own model.
   */
  agentModelByLabel(sessionId: string, label: string): string | null;
}

export function fsIdentity(opts: {
  registryTitle: (sessionId: string) => string | null;
  projectsDir: string;
}): IdentityDeps & AgentModelDeps {
  const transcriptCache = new Map<string, string | null>();
  const transcriptMiss = new Map<string, number>();
  const sessionModels = new Map<string, { at: number; model: string | null }>();
  const listings = new Map<string, { at: number; files: Map<string, AgentFile> }>();
  const agentFacts = new Map<string, NonNullable<ActorFacts["agent"]>>();
  const agentMiss = new Map<string, number>();
  const descriptions = new Map<string, string>(); // sidecar path -> its description, read once
  const sidecarNames = new Map<string, string>(); // sidecar path -> its name, read once

  const transcriptOf = (sessionId: string): string | null => {
    const hit = transcriptCache.get(sessionId);
    if (hit && existsSync(hit)) return hit;
    const miss = transcriptMiss.get(sessionId);
    if (miss !== undefined && Date.now() - miss < MISS_TTL_MS) return null;
    const path = findTranscript(sessionId, opts.projectsDir);
    if (path) { transcriptCache.set(sessionId, path); transcriptMiss.delete(sessionId); } else transcriptMiss.set(sessionId, Date.now());
    return path;
  };

  /** Every subagent sidecar of a session, by agent id: direct agents and the lanes of every workflow run. */
  const filesOf = (sessionId: string): Map<string, AgentFile> => {
    const cached = listings.get(sessionId);
    if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.files;
    const files = new Map<string, AgentFile>();
    const transcript = transcriptOf(sessionId);
    if (transcript) {
      const root = join(dirname(transcript), sessionId, "subagents");
      const scan = (dir: string) => {
        let names: string[];
        try { names = readdirSync(dir); } catch { return; }
        for (const n of names) {
          const m = /^agent-(.+)\.meta\.json$/.exec(n);
          if (m) files.set(m[1]!, { meta: join(dir, n), transcript: join(dir, `agent-${m[1]}.jsonl`) });
        }
      };
      scan(root);
      try {
        for (const wf of readdirSync(join(root, "workflows"))) scan(join(root, "workflows", wf));
      } catch { /* no workflow runs */ }
    }
    listings.set(sessionId, { at: Date.now(), files });
    return files;
  };

  const deps: IdentityDeps & AgentModelDeps = {
    sessionTitle: (sessionId) => clean(opts.registryTitle(sessionId)) || null,
    sessionModel(sessionId) {
      const c = sessionModels.get(sessionId);
      if (c && Date.now() - c.at < SESSION_TTL_MS) return c.model;
      const t = transcriptOf(sessionId);
      const model = t ? lastModel(t) : null;
      sessionModels.set(sessionId, { at: Date.now(), model });
      return model;
    },
    agent(sessionId, agentId) {
      const key = `${sessionId}|${agentId}`;
      const known = agentFacts.get(key);
      if (known) return known;
      const miss = agentMiss.get(key);
      if (miss !== undefined && Date.now() - miss < MISS_TTL_MS) return null;
      const file = filesOf(sessionId).get(agentId);
      if (!file) { agentMiss.set(key, Date.now()); return null; }
      try {
        const meta = JSON.parse(readFileSync(file.meta, "utf8")) as Raw;
        const model = lastModel(file.transcript) ?? (clean(meta.model) || null);
        const facts = {
          name: clean(meta.name) || null,
          description: clean(meta.description) || null,
          agentType: clean(meta.spawnedAgentType) || clean(meta.agentType) || null,
          model,
        };
        // A running agent's model can still be unresolved (no assistant line yet): keep it for a poll, not forever.
        if (model && /^claude-/.test(model)) agentFacts.set(key, facts);
        else agentMiss.set(key, Date.now() - MISS_TTL_MS + LIST_TTL_MS);
        return facts;
      } catch {
        agentMiss.set(key, Date.now());
        return null;
      }
    },
    agentByDescription(sessionId, description) {
      let found: string | null = null;
      for (const [id, f] of filesOf(sessionId)) {
        let d = descriptions.get(f.meta);
        if (d === undefined) {
          try { d = clean((JSON.parse(readFileSync(f.meta, "utf8")) as Raw).description); } catch { continue; }
          descriptions.set(f.meta, d);
        }
        if (d !== description) continue;
        if (found !== null) return null; // two agents with one description: no honest single match
        found = id;
      }
      return found;
    },
    agentModelByLabel(sessionId, label) {
      const want = clean(label);
      if (!want) return null;
      const models = new Set<string>();
      let matched = 0;
      for (const [id, f] of filesOf(sessionId)) {
        let d = descriptions.get(f.meta);
        let n = sidecarNames.get(f.meta);
        if (d === undefined || n === undefined) {
          try {
            const meta = JSON.parse(readFileSync(f.meta, "utf8")) as Raw;
            d = clean(meta.description);
            n = clean(meta.name);
          } catch { continue; }
          descriptions.set(f.meta, d);
          sidecarNames.set(f.meta, n);
        }
        if (d !== want && n !== want) continue;
        matched++;
        let model = deps.agent(sessionId, id)?.model ?? null;
        if (model === "inherit") model = deps.sessionModel(sessionId);
        if (!model) return null; // one of them cannot be told: the label's model is not known
        models.add(model);
      }
      return matched > 0 && models.size === 1 ? [...models][0]! : null;
    },
  };
  return deps;
}

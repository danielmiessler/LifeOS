/**
 * Workflows definition format v3: the DNA (WorkflowsSystem.md § The DNA; Workflows ISA F26, ISC-328).
 *
 * A v3 workflow is a state graph. It declares the typed state it carries; each node is an outcome
 * that names what it reads, what it produces and when it is done (`done_when`), and who does it
 * (`by:`) is a swappable detail. There is no hand-written order: a node runs once every field it
 * reads exists, so `needs:` is refused. A workflow that tends a long-lived thing names the GENERA
 * kind it moves (`moves:`), and a node's `moves_to` must be a state of that kind.
 *
 * This module parses and validates only. The runner does not run v3 yet (ISC-329..333), and
 * `parseDefinitionText` in format.ts still accepts only v1 and v2, so nothing that runs today changes.
 */
import { parseDocument } from "yaml";
import { assertSchema } from "./v1.ts";
import { DefinitionError } from "./format-issues.ts";
import {
  ALERTS, DATA_CLASSES, GATED_EFFECTS, LANES, PRINCIPAL_RECIPIENT, RUNS_ON, SANDBOXES, SIDE_EFFECTS, argvSignatures, parseTrigger,
  type Alert, type DataClass, type RunsOn, type Sandbox, type SideEffect, type TriggerV2,
} from "./format.ts";
import { NAME_RE, stemOf } from "./paths.ts";
import { readPauseNote, type PauseNote } from "./paused.ts";
import { GENERA, isKind } from "../../CENSUS/genera.ts";

export const EXECUTORS = ["code", "model", "agent", "judgment", "human", "workflow"] as const;
export type By = (typeof EXECUTORS)[number];

export const MAX_TRIES = 10;
/** A read of the run's trigger input rather than of a node's output. */
export const INPUT_PREFIX = "input.";

export interface NodeV3 {
  id: string;
  by: By;
  description?: string;
  /** State fields (or `input.<field>`) this node needs; its order comes from these. */
  reads: string[];
  /** State fields this node writes; each field has exactly one producer. */
  produces: string[];
  /** The exit criteria: what is true when this node is done. */
  done_when: string[];
  effects: SideEffect[];
  when?: { ref: string; equals: unknown };
  /** Runs allowed while done_when fails, 1 to 10; at the cap the run parks for a person (ISC-331). */
  tries: number;
  /** The state of the root `moves:` kind this node moves the thing to when it is done. */
  moves_to?: string;
  recipient?: string;
  timeout_ms?: number;
  /** code */
  argv?: string[];
  uses?: string;
  env?: string[];
  /** model | agent */
  lane?: string;
  /** model | agent | human */
  prompt?: string;
  prompt_file?: string;
  /** agent */
  tools?: string[];
  sandbox?: Sandbox;
  /** judgment */
  question?: string;
  caller?: string;
  /** workflow */
  workflow?: string;
}

export interface DefinitionV3 {
  version: 3;
  name: string;
  description?: string;
  runs_on: RunsOn;
  sop?: string;
  data_class: DataClass;
  alert: Alert;
  enabled?: boolean;
  paused?: PauseNote;
  deadline_ms?: number;
  triggers: TriggerV2[];
  input?: unknown;
  /** The GENERA kind this workflow moves along its state map. */
  moves?: string;
  /** Field name → JSON Schema. */
  state: Record<string, unknown>;
  nodes: Record<string, NodeV3>;
}

/* ── Keys ───────────────────────────────────────────────────────────────── */

const ROOT_KEYS = new Set([
  "version", "name", "description", "runs_on", "sop", "data_class", "alert", "enabled", "paused", "deadline_ms",
  "triggers", "input", "moves", "state", "nodes",
]);
const COMMON_NODE_KEYS = ["by", "description", "reads", "produces", "done_when", "effects", "when", "tries", "moves_to", "recipient", "timeout_ms"];
const BY_KEYS: Record<By, string[]> = {
  code: ["argv", "uses", "env"],
  model: ["lane", "prompt", "prompt_file"],
  agent: ["lane", "prompt", "prompt_file", "tools", "sandbox"],
  judgment: ["question", "caller"],
  human: ["prompt", "prompt_file"],
  workflow: ["workflow"],
};
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const FIELD_RE = /^[a-z][a-z0-9_]*$/;
const NODE_RE = /^[a-z][a-z0-9_-]*$/;

/* ── Small guards ───────────────────────────────────────────────────────── */

const fail = (message: string, path?: string, code?: string): never => {
  throw new DefinitionError(message, path, code);
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function record(value: unknown, label: string, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label} must be an object.`, path, "invalid-type");
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string, path: string): string {
  if (typeof value !== "string" || !value.trim()) fail(`${label} must be a non-empty string.`, path, "invalid-type");
  return value as string;
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string, path: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) fail(`${label} must be one of ${allowed.join(", ")}.`, path, "invalid-value");
  return value as T;
}
function stringList(value: unknown, label: string, path: string): string[] {
  if (!Array.isArray(value)) fail(`${label} must be a list.`, path, "invalid-type");
  const items = (value as unknown[]).map((item, i) => text(item, `${label} entry ${i + 1}`, `${path}.${i}`));
  if (new Set(items).size !== items.length) fail(`${label} lists an entry more than once.`, path, "duplicate");
  return items;
}
function wholeNumber(value: unknown, min: number, max: number, label: string, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail(`${label} must be a whole number from ${min} to ${max}.`, path, "out-of-range");
  return value as number;
}
function keysWithin(value: Record<string, unknown>, allowed: Iterable<string>, label: string, path: string): void {
  const set = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (UNSAFE_KEYS.has(key)) fail(`${label} contains unsafe key "${key}".`, path, "unsafe-key");
    if (!set.has(key)) fail(`${label} has unknown key "${key}".`, `${path}.${key}`, "unknown-key");
  }
}

/* ── Nodes ──────────────────────────────────────────────────────────────── */

function parseNode(id: string, value: unknown, stateFields: Set<string>): NodeV3 {
  const path = `nodes.${id}`;
  const label = `Node "${id}"`;
  if (!NODE_RE.test(id)) fail(`${label}: node ids are lowercase letters, digits, hyphens and underscores.`, path, "invalid-name");
  const n = record(value, label, path);
  if ("needs" in n) fail(`${label} has needs:. Format v3 derives order from what a node reads; declare the field it needs in reads: instead.`, `${path}.needs`, "needs-refused");
  const by = oneOf(n.by, EXECUTORS, `${label} by`, `${path}.by`);
  keysWithin(n, [...COMMON_NODE_KEYS, ...BY_KEYS[by]], label, path);

  if (n.produces === undefined) fail(`${label} must declare produces: the state fields it writes.`, `${path}.produces`, "missing-produces");
  const produces = stringList(n.produces, `${label} produces`, `${path}.produces`);
  if (!produces.length) fail(`${label} produces must name at least one state field.`, `${path}.produces`, "missing-produces");
  if (n.done_when === undefined) fail(`${label} must declare done_when: what is true when it is done.`, `${path}.done_when`, "missing-done-when");
  const done_when = typeof n.done_when === "string"
    ? [text(n.done_when, `${label} done_when`, `${path}.done_when`)]
    : stringList(n.done_when, `${label} done_when`, `${path}.done_when`);
  if (!done_when.length) fail(`${label} done_when must name at least one criterion.`, `${path}.done_when`, "missing-done-when");

  if (n.effects === undefined) fail(`${label} must declare effects (${SIDE_EFFECTS.join(", ")}).`, `${path}.effects`, "missing-effects");
  const effects = stringList(n.effects, `${label} effects`, `${path}.effects`).map((e, i) => oneOf(e, SIDE_EFFECTS, `${label} effects entry ${i + 1}`, `${path}.effects.${i}`));
  if (!effects.length) fail(`${label} effects must not be empty; use [none].`, `${path}.effects`, "missing-effects");
  if (effects.includes("none") && effects.length > 1) fail(`${label} effects lists none beside another effect.`, `${path}.effects`, "invalid-value");

  const reads = n.reads === undefined ? [] : stringList(n.reads, `${label} reads`, `${path}.reads`);
  for (const [field, list] of [["reads", reads], ["produces", produces]] as const) {
    for (const f of list) {
      if (field === "reads" && f.startsWith(INPUT_PREFIX) && f.length > INPUT_PREFIX.length) continue;
      if (!stateFields.has(f)) fail(`${label} ${field} names undeclared state field "${f}".`, `${path}.${field}`, "undeclared-field");
    }
  }
  for (const f of produces) if (reads.includes(f)) fail(`${label} reads the field "${f}" it produces; a node that repeats until done uses tries:, not a self-read.`, `${path}.reads`, "self-read");

  const node: NodeV3 = { id, by, reads, produces, done_when, effects, tries: 1 };
  if (n.description !== undefined) node.description = text(n.description, `${label} description`, `${path}.description`);
  if (n.tries !== undefined) node.tries = wholeNumber(n.tries, 1, MAX_TRIES, `${label} tries`, `${path}.tries`);
  if (n.timeout_ms !== undefined) node.timeout_ms = wholeNumber(n.timeout_ms, 1, 86_400_000, `${label} timeout_ms`, `${path}.timeout_ms`);
  if (n.recipient !== undefined) {
    node.recipient = text(n.recipient, `${label} recipient`, `${path}.recipient`);
    if (!effects.includes("outbound")) fail(`${label} recipient applies only to a node with the outbound effect.`, `${path}.recipient`, "recipient-without-outbound");
  }
  if (n.moves_to !== undefined) node.moves_to = text(n.moves_to, `${label} moves_to`, `${path}.moves_to`);
  if (n.when !== undefined) {
    const w = record(n.when, `${label} when`, `${path}.when`);
    keysWithin(w, ["ref", "equals"], `${label} when`, `${path}.when`);
    const ref = text(w.ref, `${label} when ref`, `${path}.when.ref`);
    if (!("equals" in w)) fail(`${label} when must carry equals.`, `${path}.when`, "invalid-value");
    if (!reads.includes(ref)) fail(`${label} when tests "${ref}", which it never reads; add it to reads so the order holds.`, `${path}.when.ref`, "when-unread");
    node.when = { ref, equals: w.equals };
  }

  switch (by) {
    case "code": {
      const hasArgv = n.argv !== undefined;
      if (hasArgv === (n.uses !== undefined)) fail(`${label} (by: code) needs exactly one of argv or uses.`, path, "invalid-executor");
      if (hasArgv) {
        node.argv = stringList(n.argv, `${label} argv`, `${path}.argv`);
        if (!node.argv.length) fail(`${label} argv must not be empty.`, `${path}.argv`, "invalid-executor");
        // As in v2: recipient: principal is the approval exemption only with the principal-pinned sender.
        if (node.recipient === PRINCIPAL_RECIPIENT) {
          for (const sig of argvSignatures(node.argv)) {
            if (sig.effect === "outbound" && !sig.principalPinned) fail(`${label} argv runs ${sig.label}, which can reach anyone; recipient: ${PRINCIPAL_RECIPIENT} is allowed only with the principal-pinned Relay sender.`, `${path}.argv`, "principal-unpinned");
          }
        }
      } else node.uses = text(n.uses, `${label} uses`, `${path}.uses`);
      if (n.env !== undefined) node.env = stringList(n.env, `${label} env`, `${path}.env`);
      break;
    }
    case "model":
    case "agent": {
      node.lane = oneOf(n.lane, LANES as readonly string[], `${label} lane`, `${path}.lane`);
      if (by === "model" && node.lane === "sol") fail(`${label} is a model node and cannot name sol: no Inference rung runs Sol since 2026-12-13. Name openaiHigh or astra.`, `${path}.lane`);
      promptOf(node, n, label, path);
      if (by === "agent") {
        if (n.tools !== undefined) node.tools = stringList(n.tools, `${label} tools`, `${path}.tools`);
        if (n.sandbox !== undefined) node.sandbox = oneOf(n.sandbox, SANDBOXES, `${label} sandbox`, `${path}.sandbox`);
      }
      break;
    }
    case "human":
      promptOf(node, n, label, path);
      break;
    case "judgment":
      node.question = text(n.question, `${label} question`, `${path}.question`);
      if (n.caller !== undefined) node.caller = text(n.caller, `${label} caller`, `${path}.caller`);
      break;
    case "workflow":
      node.workflow = text(n.workflow, `${label} workflow`, `${path}.workflow`);
      if (!NAME_RE.test(node.workflow)) fail(`${label} workflow must name a workflow.`, `${path}.workflow`, "invalid-name");
      break;
  }
  return node;
}

function promptOf(node: NodeV3, n: Record<string, unknown>, label: string, path: string): void {
  if ((n.prompt !== undefined) === (n.prompt_file !== undefined)) fail(`${label} needs exactly one of prompt or prompt_file.`, path, "invalid-executor");
  if (n.prompt !== undefined) node.prompt = text(n.prompt, `${label} prompt`, `${path}.prompt`);
  else node.prompt_file = text(n.prompt_file, `${label} prompt_file`, `${path}.prompt_file`);
}

/* ── Derived order ──────────────────────────────────────────────────────── */

/** Who writes each state field. */
function producers(def: Pick<DefinitionV3, "nodes">): Map<string, string> {
  const out = new Map<string, string>();
  for (const node of Object.values(def.nodes)) for (const f of node.produces) out.set(f, node.id);
  return out;
}

/** The nodes each node depends on, from what it reads. */
export function upstreamOf(def: Pick<DefinitionV3, "nodes">): Map<string, Set<string>> {
  const by = producers(def);
  const out = new Map<string, Set<string>>();
  for (const node of Object.values(def.nodes)) {
    const up = new Set<string>();
    for (const r of node.reads) {
      const p = by.get(r);
      if (p) up.add(p);
    }
    out.set(node.id, up);
  }
  return out;
}

/**
 * The order the engine derives: levels of nodes, each level runnable once the levels before it are done,
 * names sorted within a level. Throws on a read cycle.
 */
export function derivedOrder(def: Pick<DefinitionV3, "nodes">): string[][] {
  const up = upstreamOf(def);
  const done = new Set<string>();
  const levels: string[][] = [];
  while (done.size < up.size) {
    const level = [...up.keys()].filter(id => !done.has(id) && [...up.get(id)!].every(u => done.has(u))).sort();
    if (!level.length) {
      const stuck = [...up.keys()].filter(id => !done.has(id)).sort();
      fail(`Nodes ${stuck.map(s => `"${s}"`).join(", ")} read each other's fields in a cycle; a node that repeats until done uses tries:.`, "nodes", "cycle");
    }
    for (const id of level) done.add(id);
    levels.push(level);
  }
  return levels;
}

/* ── Root ───────────────────────────────────────────────────────────────── */

function parseRoot(value: Record<string, unknown>, stem: string | null): DefinitionV3 {
  if ("steps" in value) fail("Format v3 has nodes:, not steps:. Each node states its outcome; order comes from what it reads.", "steps", "steps-refused");
  keysWithin(value, ROOT_KEYS, "Workflow", "");
  const name = text(value.name, "Workflow name", "name");
  if (!NAME_RE.test(name)) fail(`Workflow name "${name}" must be lowercase letters, digits and hyphens.`, "name", "invalid-name");
  if (stem !== null && stem !== name) fail(`Workflow name "${name}" does not match its file name "${stem}.workflow.yaml".`, "name", "name-mismatch");
  if (value.runs_on === undefined) fail(`Workflow must declare runs_on (${RUNS_ON.join(" or ")}).`, "runs_on", "missing-runs-on");

  const stateRaw = record(value.state, "Workflow state", "state");
  const state: Record<string, unknown> = {};
  for (const [field, schema] of Object.entries(stateRaw)) {
    if (UNSAFE_KEYS.has(field) || !FIELD_RE.test(field)) fail(`State field "${field}" must be lowercase letters, digits and underscores.`, `state.${field}`, "invalid-name");
    try {
      assertSchema(schema);
    } catch (error) {
      fail(`State field "${field}": ${error instanceof Error ? error.message : String(error)}`, `state.${field}`, "invalid-schema");
    }
    state[field] = schema;
  }
  if (!Object.keys(state).length) fail("Workflow state must declare at least one field.", "state", "missing-state");

  const nodesRaw = record(value.nodes, "Workflow nodes", "nodes");
  const fields = new Set(Object.keys(state));
  const nodes: Record<string, NodeV3> = {};
  for (const [id, raw] of Object.entries(nodesRaw)) nodes[id] = parseNode(id, raw, fields);
  if (!Object.keys(nodes).length) fail("Workflow nodes must declare at least one node.", "nodes", "missing-nodes");

  const def: DefinitionV3 = {
    version: 3,
    name,
    runs_on: oneOf(value.runs_on, RUNS_ON, "Workflow runs_on", "runs_on"),
    data_class: value.data_class === undefined ? "internal" : oneOf(value.data_class, DATA_CLASSES, "Workflow data_class", "data_class"),
    alert: value.alert === undefined ? "normal" : oneOf(value.alert, ALERTS, "Workflow alert", "alert"),
    triggers: [{ type: "manual" }],
    state,
    nodes,
  };
  if (value.description !== undefined) def.description = text(value.description, "Workflow description", "description");
  if (value.sop !== undefined) def.sop = text(value.sop, "Workflow sop", "sop");
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== "boolean") fail("Workflow enabled must be true or false.", "enabled", "invalid-type");
    def.enabled = value.enabled as boolean;
  }
  if (value.paused !== undefined) {
    const note = readPauseNote(value.paused, def.enabled);
    if (typeof note === "string") fail(note, "paused", "invalid-paused");
    def.paused = note as PauseNote;
  }
  if (value.deadline_ms !== undefined) def.deadline_ms = wholeNumber(value.deadline_ms, 1, 86_400_000, "Workflow deadline_ms", "deadline_ms");
  if (value.input !== undefined) {
    try {
      assertSchema(value.input);
    } catch (error) {
      fail(`Workflow input: ${error instanceof Error ? error.message : String(error)}`, "input", "invalid-schema");
    }
    def.input = value.input;
  }
  if (value.triggers !== undefined) {
    if (!Array.isArray(value.triggers) || !value.triggers.length) fail("Workflow triggers must be a non-empty list.", "triggers", "invalid-type");
    def.triggers = (value.triggers as unknown[]).map((t, i) => parseTrigger(t, `Trigger ${i + 1}`));
    for (const t of def.triggers) if (t.type === "after" && t.workflow === name) fail(`Workflow "${name}" cannot run after itself.`, "triggers", "self-after");
  }
  for (const node of Object.values(nodes)) {
    if (node.by === "workflow" && node.workflow === name) fail(`Node "${node.id}" runs its own workflow "${name}".`, `nodes.${node.id}.workflow`, "self-workflow");
  }

  // An input read names a top-level field of the declared input schema.
  const inputProps = isRecord(def.input) && isRecord((def.input as Record<string, unknown>).properties)
    ? new Set(Object.keys((def.input as Record<string, unknown>).properties as Record<string, unknown>))
    : null;
  for (const node of Object.values(nodes)) {
    for (const r of node.reads) {
      if (!r.startsWith(INPUT_PREFIX)) continue;
      const field = r.slice(INPUT_PREFIX.length).split(".")[0];
      if (!inputProps?.has(field)) fail(`Node "${node.id}" reads "${r}", but the workflow input declares no field "${field}".`, `nodes.${node.id}.reads`, "unknown-input");
    }
  }

  // One producer per field, every read produced by some node (or the trigger input).
  const writer = new Map<string, string>();
  for (const node of Object.values(nodes)) {
    for (const f of node.produces) {
      const other = writer.get(f);
      if (other) fail(`State field "${f}" is produced by both "${other}" and "${node.id}"; each field has one producer.`, `nodes.${node.id}.produces`, "two-producers");
      writer.set(f, node.id);
    }
  }
  for (const node of Object.values(nodes)) {
    for (const r of node.reads) {
      if (r.startsWith(INPUT_PREFIX)) continue;
      if (!writer.has(r)) fail(`Node "${node.id}" reads "${r}", but no node produces "${r}".`, `nodes.${node.id}.reads`, "unproduced-read");
    }
  }

  // The GENERA kind this workflow moves, and every moves_to a state of it.
  if (value.moves !== undefined) {
    const kind = text(value.moves, "Workflow moves", "moves");
    if (!isKind(kind)) fail(`Workflow moves "${kind}" is not a GENERA kind.`, "moves", "unknown-kind");
    def.moves = kind;
  }
  for (const node of Object.values(nodes)) {
    if (node.moves_to === undefined) continue;
    if (!def.moves) fail(`Node "${node.id}" moves_to needs a root moves: naming the GENERA kind it moves.`, `nodes.${node.id}.moves_to`, "moves-to-without-kind");
    if (!GENERA[def.moves!].states.includes(node.moves_to)) fail(`Node "${node.id}" moves_to "${node.moves_to}" is not a state of ${def.moves}.`, `nodes.${node.id}.moves_to`, "unknown-state");
  }

  // Order is derivable (no read cycle), and an outside effect reads a person's yes.
  derivedOrder(def);
  // An approval field: a boolean a human node produces. The effect node reads one directly, so it
  // cannot start before the person answers, and a when: on it may only require true.
  const approvalFields = new Set(
    Object.values(nodes).filter(n => n.by === "human")
      .flatMap(n => n.produces)
      .filter(f => isRecord(state[f]) && (state[f] as Record<string, unknown>).type === "boolean"),
  );
  for (const node of Object.values(nodes)) {
    const gated = node.effects.filter(e => (GATED_EFFECTS as readonly string[]).includes(e));
    if (!gated.length) continue;
    // As in v2: a text to the principal alone needs no approval (the pinned sender is checked on argv).
    if (gated.every(e => e === "outbound") && node.recipient === PRINCIPAL_RECIPIENT) continue;
    const approvals = node.reads.filter(r => approvalFields.has(r));
    if (!approvals.length) fail(`Node "${node.id}" has a ${gated.join(", ")} effect but reads no approval; have it read a boolean field a human node produces.`, `nodes.${node.id}.reads`, "approval-required");
    if (node.when && approvals.includes(node.when.ref) && node.when.equals !== true) fail(`Node "${node.id}" is guarded on its approval "${node.when.ref}" with equals: ${JSON.stringify(node.when.equals)}; an effect runs only on equals: true.`, `nodes.${node.id}.when`, "approval-inverted");
  }
  return def;
}

/** Parses one v3 YAML document, or throws DefinitionError. `source` is the file path when there is one. */
export function parseV3Text(yamlText: string, source?: string): DefinitionV3 {
  const doc = parseDocument(yamlText, { uniqueKeys: true, version: "1.2" });
  if (doc.errors.length || doc.warnings.length) fail([...doc.errors, ...doc.warnings].map(e => e.message).join("; "));
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const root = record(value, "Workflow", "");
  if (root.version !== 3) fail("This parser reads format version 3 only; v1 and v2 go through parseDefinitionText.", "version", "invalid-version");
  return parseRoot(root, source ? stemOf(source) : null);
}

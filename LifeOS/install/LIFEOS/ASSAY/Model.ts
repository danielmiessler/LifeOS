#!/usr/bin/env bun
/**
 * Model.ts — Assay's model checker: TLA+'s method, written in TypeScript (program ISA
 * a private work record; Assay ISA ISC-402..404; ISAFormat § `## Model`).
 *
 * An ISA whose system has more than one actor changing shared state carries a `## Model` section: one
 * fenced `ts` block whose default export takes the kit and returns { init, actions, invariants, bounds,
 * mutants, terminal?, fromRow? }. This tool walks every state reachable from `init` breadth-first, within
 * the declared bound, and fails with the shortest sequence of moves that breaks an invariant. It also
 * fails when a mutant (a deliberately broken move) breaks nothing, when an action is never enabled, when
 * a function the map names is gone, or when the bound is breached. No model, or a block that will not
 * load, is unavailable (exit 2), never a pass.
 *
 *   bun LIFEOS/ASSAY/Model.ts check <isa> [--json] [--no-cache]
 *   bun LIFEOS/ASSAY/Model.ts trace <isa> --rows <file.jsonl> [--json]
 *
 * Exit: 0 no violation within the bound · 1 a violation, surviving mutant, dead action, missing function or
 * breached bound (trace: an illegal or unreadable row) · 2 no model, or it will not load.
 *
 * The block is code from a markdown file, and an ISA can come from a cloned repo or a draft written from outside
 * content, so it never runs unconfined: a child `bun` with an empty environment under the shared Seatbelt sandbox
 * (LIFEOS/TOOLS/lib/Sandbox.ts, the shared confinement for code nobody has ratified): writes only to the temp dirs, no
 * credential store or .env readable, no remote network. Where that sandbox cannot be applied (not macOS, or
 * sandbox-exec missing) the block does not run and the check is unavailable, never a pass (Assay ISA ISC-404.1).
 * The checker calls no model, network or vendor.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { invariant } from "../TOOLS/Invariant.ts";
import { runSandboxed, type SandboxSeams } from "../TOOLS/lib/Sandbox.ts";

export const CHECKER_VERSION = "1.1.0";
const SELF = import.meta.path;
const ROOT = resolve(dirname(SELF), "..", ".."); // the config root: impl paths are relative to it
const GENERA_TS = join(ROOT, "LIFEOS", "CENSUS", "genera.ts");
const DEFAULT_MAX_STATES = 100_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const HARD_KILL_MS = 120_000;

// ── types ────────────────────────────────────────────────────────────────────

type State = unknown;
interface Action { impl: string[]; next: (s: State) => State[] }
interface ModelDef {
  init: () => State[];
  actions: Record<string, Action>;
  invariants: Record<string, (s: State) => boolean>;
  terminal?: (s: State) => boolean;
  bounds?: { maxStates?: number; timeoutMs?: number };
  mutants?: Record<string, Record<string, { next: (s: State) => State[] }>>;
  fromRow?: (row: unknown) => { action: string; check?: (s: State) => boolean } | { skip: true } | null;
}

export interface Step { action: string | null; state: State }
export interface Violation { kind: "invariant" | "stuck" | "error"; name: string; trace: Step[] }
interface Exploration { states: number; depth: number; exhausted: boolean; breach: "maxStates" | "timeout" | null; violation: Violation | null; enabled: string[] }

export interface Receipt {
  isa: string;
  model_sha256: string;
  cache_key: string;
  checker_version: string;
  verdict: "pass" | "fail" | "unavailable";
  reasons: string[];
  line: string;
  bound: { maxStates: number; timeoutMs: number };
  states: number;
  depth: number;
  exhausted: boolean;
  invariants: string[];
  actions: string[];
  violation: Violation | null;
  mutants: { caught: string[]; survived: string[] };
  dead_actions: string[];
  /** Invariants no mutant breaks: a property never shown to fail (Assay ISA ISC-454). Any entry fails the check. */
  unbitten_invariants: string[];
  function_map: { found: string[]; missing: string[] };
  ms: number;
  cached: boolean;
}

// ── pure core: canonical states and breadth-first search ─────────────────────

/** A state's identity: JSON with object keys sorted, so key order never splits one state into two. */
export function canonical(v: unknown): string {
  if (v === null || typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error(`a state holds ${v}; states must be plain JSON`);
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map((x) => { if (x === undefined) throw new Error("a state array holds undefined; states must be plain JSON"); return canonical(x); }).join(",")}]`;
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new Error(`a state holds a ${(v as object).constructor?.name ?? "non-plain object"}; states must be plain JSON`);
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  throw new Error(`a state holds a ${typeof v}; states must be plain JSON`);
}

type Seen = Map<string, { state: State; parent: string | null; action: string | null; depth: number }>;

function traceTo(id: string, seen: Seen): Step[] {
  const out: Step[] = [];
  for (let cur: string | null = id; cur !== null; ) {
    const n = seen.get(cur)!;
    out.push({ action: n.action, state: n.state });
    cur = n.parent;
  }
  return out.reverse();
}

/** Breadth-first walk of every reachable state; the first violation found is a shortest one. */
export function explore(m: ModelDef, actions: Record<string, Action>, maxStates: number, timeoutMs: number): Exploration {
  const started = Date.now();
  const seen: Seen = new Map();
  const enabled = new Set<string>();
  let depth = 0;
  const check = (id: string): Violation | null => {
    const s = seen.get(id)!.state;
    for (const [name, inv] of Object.entries(m.invariants)) {
      let ok: boolean;
      try { ok = inv(structuredClone(s)) === true; } catch (e) { return { kind: "error", name: `${name}: ${(e as Error).message}`, trace: traceTo(id, seen) }; }
      if (!ok) return { kind: "invariant", name, trace: traceTo(id, seen) };
    }
    return null;
  };
  const result = (violation: Violation | null, breach: Exploration["breach"]): Exploration =>
    ({ states: seen.size, depth, exhausted: violation === null && breach === null, breach, violation, enabled: [...enabled] });

  let queue: string[] = [];
  let inits: State[];
  try { inits = m.init(); } catch (e) { return result({ kind: "error", name: `init: ${(e as Error).message}`, trace: [] }, null); }
  for (const s of inits) {
    let id: string;
    try { id = canonical(s); } catch (e) { return result({ kind: "error", name: `init: ${(e as Error).message}`, trace: [] }, null); }
    if (seen.has(id)) continue;
    if (seen.size >= maxStates) return result(null, "maxStates");
    seen.set(id, { state: JSON.parse(id), parent: null, action: null, depth: 0 });
    const v = check(id);
    if (v) return result(v, null);
    queue.push(id);
  }
  while (queue.length) {
    const nextQueue: string[] = [];
    for (const id of queue) {
      if (Date.now() - started > timeoutMs) return result(null, "timeout");
      const here = seen.get(id)!;
      let moved = false;
      for (const [name, a] of Object.entries(actions)) {
        let nexts: State[];
        try { nexts = a.next(structuredClone(here.state)); } catch (e) { return result({ kind: "error", name: `${name}: ${(e as Error).message}`, trace: traceTo(id, seen) }, null); }
        if (!Array.isArray(nexts)) return result({ kind: "error", name: `${name}: next() must return an array`, trace: traceTo(id, seen) }, null);
        if (nexts.length) { enabled.add(name); moved = true; }
        for (const n of nexts) {
          let nid: string;
          try { nid = canonical(n); } catch (e) { return result({ kind: "error", name: `${name}: ${(e as Error).message}`, trace: traceTo(id, seen) }, null); }
          if (seen.has(nid)) continue;
          if (seen.size >= maxStates) return result(null, "maxStates");
          seen.set(nid, { state: JSON.parse(nid), parent: id, action: name, depth: here.depth + 1 });
          depth = Math.max(depth, here.depth + 1);
          const v = check(nid);
          if (v) return result(v, null);
          nextQueue.push(nid);
        }
      }
      if (!moved && m.terminal && !m.terminal(structuredClone(here.state))) {
        return result({ kind: "stuck", name: "no move from a non-terminal state", trace: traceTo(id, seen) }, null);
      }
    }
    queue = nextQueue;
  }
  return result(null, null);
}

// ── the child: loads the block with an empty environment and runs the walk ───

interface ChildJob { mode: "check" | "trace"; modelFile: string; rows?: unknown[]; token: string }
interface ChildCheck {
  ok: true; actions: string[]; invariants: string[]; impl: string[]; bound: { maxStates: number; timeoutMs: number };
  base: Exploration; mutants: Record<string, Exploration>; hasMutants: boolean;
  /** Invariants that no mutant breaks, each searched for on its own (ISC-454). */
  unbitten: string[];
  /** Invariants whose own search hit the bound before any mutant broke them: not shown either way. */
  inconclusive: string[];
}
interface ChildTrace { ok: true; steps: number; illegal: { row: number; action: string } | null; unread: number[]; skipped: number }
type ChildOut = ChildCheck | ChildTrace | { ok: false; error: string };

function kit() {
  return {
    /** A GENERA kind's states and moves, read from their one owner (a copy, never a live reference). */
    genera: async (kind: string) => {
      const { GENERA } = await import(GENERA_TS);
      const d = GENERA[kind];
      if (!d) throw new Error(`GENERA has no kind "${kind}"`);
      return { states: [...d.states] as string[], moves: JSON.parse(JSON.stringify(d.moves)) as Record<string, string[]>, bucket: { ...d.bucket } as Record<string, string> };
    },
  };
}

function validateModel(m: unknown): asserts m is ModelDef {
  const o = m as Record<string, unknown>;
  invariant(o && typeof o === "object", "the model's default export must return an object");
  invariant(typeof o.init === "function", "model.init must be a function returning the starting states");
  invariant(o.actions && typeof o.actions === "object" && Object.keys(o.actions).length > 0, "model.actions must name at least one action");
  for (const [n, a] of Object.entries(o.actions as Record<string, Action>)) {
    invariant(typeof a?.next === "function", `action ${n} needs next(state) => state[]`);
    invariant(Array.isArray(a.impl) && a.impl.length > 0 && a.impl.every((x) => typeof x === "string" && /^[^#\s]+#[A-Za-z_$][\w$]*$/.test(x)),
      `action ${n} needs impl: ["path#function", …] (the function map)`);
  }
  invariant(o.invariants && typeof o.invariants === "object" && Object.keys(o.invariants).length > 0, "model.invariants must name at least one property");
  for (const [n, f] of Object.entries(o.invariants as Record<string, unknown>)) invariant(typeof f === "function", `invariant ${n} must be a function`);
  const b = (o.bounds ?? {}) as Record<string, unknown>;
  for (const k of ["maxStates", "timeoutMs"]) invariant(b[k] === undefined || (Number.isInteger(b[k]) && (b[k] as number) > 0), `bounds.${k} must be a positive integer`);
}

async function runChild(): Promise<void> {
  const job = JSON.parse(await Bun.stdin.text()) as ChildJob;
  // Held only in this closure and written only below, after the model has run: a block that prints its own result
  // cannot know it, so a forged stdout line never parses as this child's answer.
  const token = job.token;
  job.token = "";
  const write = process.stdout.write.bind(process.stdout);
  let out: ChildOut;
  try {
    const mod = await import(job.modelFile);
    invariant(typeof mod.default === "function", "the ts block must `export default (kit) => ({ … })`");
    const m = await mod.default(kit());
    validateModel(m);
    if (job.mode === "trace") {
      out = traceRun(m, job.rows ?? []);
    } else {
      const bound = { maxStates: m.bounds?.maxStates ?? DEFAULT_MAX_STATES, timeoutMs: m.bounds?.timeoutMs ?? DEFAULT_TIMEOUT_MS };
      const base = explore(m, m.actions, bound.maxStates, bound.timeoutMs);
      const mutants: Record<string, Exploration> = {};
      for (const [name, overrides] of Object.entries(m.mutants ?? {})) {
        const acts: Record<string, Action> = { ...m.actions };
        for (const [an, o] of Object.entries(overrides)) {
          invariant(an in acts, `mutant ${name} overrides unknown action ${an}`);
          invariant(typeof o?.next === "function", `mutant ${name}.${an} needs next()`);
          acts[an] = { impl: acts[an]!.impl, next: o.next };
        }
        mutants[name] = explore(m, acts, bound.maxStates, bound.timeoutMs);
      }
      // ISC-454: every invariant must be broken by at least one mutant. A mutant's walk stops at its first violation, so
      // an invariant it did not name is searched for again on its own, with no terminal, so a stuck state never stands
      // in for a broken property.
      const bitten = new Set(Object.values(mutants).flatMap((e) => (e.violation?.kind === "invariant" ? [e.violation.name] : [])));
      const unbitten: string[] = [];
      const inconclusive: string[] = [];
      for (const [inv, f] of Object.entries(m.invariants)) {
        if (bitten.has(inv)) continue;
        const alone: ModelDef = { ...m, invariants: { [inv]: f }, terminal: undefined };
        let hit = false;
        let breached = false;
        for (const overrides of Object.values(m.mutants ?? {})) {
          const acts: Record<string, Action> = { ...m.actions };
          for (const [an, o] of Object.entries(overrides)) acts[an] = { impl: acts[an]!.impl, next: o.next };
          const e = explore(alone, acts, bound.maxStates, bound.timeoutMs);
          if (e.violation?.kind === "invariant" && e.violation.name === inv) { hit = true; break; }
          if (e.breach) breached = true;
        }
        // A search cut off by the bound has not shown the invariant can never fail, so it is named as such.
        if (!hit) (breached ? inconclusive : unbitten).push(inv);
      }
      out = {
        ok: true, actions: Object.keys(m.actions), invariants: Object.keys(m.invariants),
        impl: [...new Set(Object.values(m.actions).flatMap((a) => a.impl))], bound, base, mutants,
        hasMutants: Object.keys(m.mutants ?? {}).length > 0, unbitten, inconclusive,
      };
    }
  } catch (e) {
    out = { ok: false, error: (e as Error).message };
  }
  write(`\n${token}${JSON.stringify(out)}\n`);
}

/** Replays recorded rows as moves over the set of states the model could be in (moves may be nondeterministic). */
export function traceRun(m: ModelDef, rows: unknown[]): ChildTrace {
  invariant(typeof m.fromRow === "function", "trace needs model.fromRow(row) => { action, check? } | { skip: true } | null");
  let current = new Map<string, State>(m.init().map((s) => [canonical(s), s]));
  const unread: number[] = [];
  let skipped = 0;
  let steps = 0;
  for (let i = 0; i < rows.length; i++) {
    let mapped: ReturnType<NonNullable<ModelDef["fromRow"]>>;
    try { mapped = rows[i] === null ? null : m.fromRow!(rows[i]); } catch { mapped = null; }
    if (mapped === null || typeof mapped !== "object") { unread.push(i + 1); continue; }
    if ((mapped as { skip?: unknown }).skip === true) { skipped++; continue; }
    const a = Object.hasOwn(m.actions, (mapped as { action: string }).action) ? m.actions[(mapped as { action: string }).action] : undefined;
    if (!a) { unread.push(i + 1); continue; }
    const mv = mapped as { action: string; check?: (s: State) => boolean };
    const next = new Map<string, State>();
    for (const s of current.values()) for (const n of a.next(structuredClone(s))) if (!mv.check || mv.check(n)) next.set(canonical(n), n);
    steps++;
    if (next.size === 0) return { ok: true, steps, illegal: { row: i + 1, action: mv.action }, unread, skipped };
    current = next;
  }
  return { ok: true, steps, illegal: null, unread, skipped };
}

// ── the parent: extract, cache, spawn, judge ─────────────────────────────────

/** The `## Model` section's one fenced ts block, or the reason there is none. */
export function extractModel(isaText: string): { code: string } | { error: string } {
  const body = isaText.replace(/^---\n[\s\S]*?\n---\n?/, "");
  const lines = body.split("\n");
  const heads: number[] = [];
  let fenced = false;
  lines.forEach((l, i) => { if (/^(```|~~~)/.test(l)) fenced = !fenced; else if (!fenced && /^##\s+Model\s*$/.test(l)) heads.push(i); });
  if (heads.length === 0) return { error: "the ISA has no ## Model section" };
  if (heads.length > 1) return { error: `the ISA has ${heads.length} ## Model sections; it may have one` };
  const start = heads[0]!;
  let end = lines.length;
  let inFence = false;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^(```|~~~)/.test(lines[i]!)) inFence = !inFence;
    if (!inFence && /^##\s/.test(lines[i]!)) { end = i; break; }
  }
  const section = lines.slice(start + 1, end).join("\n");
  const blocks = [...section.matchAll(/^(```|~~~)[ \t]*(?:ts|typescript)[ \t]*\n([\s\S]*?)^\1[ \t]*$/gm)].map((m) => m[2]!);
  if (blocks.length !== 1) return { error: `## Model must hold exactly one fenced ts block (found ${blocks.length})` };
  // A model reads owners only through the kit, so the cache key can cover everything it depends on.
  if (/(^|[^\w$.])(import\s*[\s({*"'`]|require\s*\()/m.test(stripCode(blocks[0]!))) return { error: "a model block may not import or require anything; read owners through the kit" };
  return { code: blocks[0]! };
}

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const readOr = (p: string) => (existsSync(p) ? readFileSync(p) : Buffer.from(`missing:${p}`));
/**
 * The file a function-map entry names, or null unless it resolves to a regular file inside root
 * (Assay ISC-404.2). The untrusted model supplies the paths, and this process runs outside its sandbox, so a path that
 * left the root (../, an absolute path, a symlink inside the root that points out) would let a receipt say whether an
 * outside file exists and what it defines. Both real paths are compared, so a link that leaves is refused too; such an
 * entry reads as missing. Only source files outside private or hidden subtrees qualify.
 */
export function implFile(rel: string, root: string): string | null {
  let realRoot: string, real: string;
  try { realRoot = realpathSync(root); real = realpathSync(resolve(root, rel)); } catch { return null; }
  if (!real.startsWith(realRoot + sep) || !/\.[cm]?[jt]sx?$/i.test(real)) return null;
  const parts = relative(realRoot, real).toLowerCase().split(sep);
  if (parts.some((part) => part.startsWith(".")) || (parts[0] === "lifeos" && ["memory", "user"].includes(parts[1] ?? ""))) return null;
  return statSync(real, { throwIfNoEntry: false })?.isFile() ? real : null;
}
const implBytes = (rel: string, root: string) => { const f = implFile(rel, root); return f ? readFileSync(f) : Buffer.from(`missing:${rel}`); };

/** `path#fn` entries written in the block, read statically so the cache key covers them before anything runs. */
export function staticImpls(code: string): string[] {
  return [...new Set([...code.matchAll(/["'`]([^"'`\s#]+#[A-Za-z_$][\w$]*)["'`]/g)].map((m) => m[1]!))].sort();
}

/** Does the file define this function (declaration, const/let, object or class method)? */
/** Source with comments removed and string and template contents blanked, so a name in either never counts. */
export function stripCode(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, (m) => (m.startsWith("/") ? " " : m[0] + m[0]));
}

export function definesFunction(text: string, fn: string): boolean {
  text = stripCode(text);
  const n = fn.replace(/\$/g, "\\$");
  const forms = [
    `function\\s*\\*?\\s*${n}\\s*[<(]`,
    `(?:const|let|var)\\s+${n}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:function\\b|\\(|[A-Za-z_$][\\w$]*\\s*=>)`,
    `(?:^|[\\s{,;])(?:(?:async|static|public|private|protected|readonly)\\s+)*${n}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::[^{;]+)?\\{`,
    `(?:^|[\\s{,])${n}\\s*:\\s*(?:async\\s*)?(?:function|\\()`,
  ];
  return forms.some((f) => new RegExp(f, "m").test(text));
}

export function functionMap(impls: string[], root: string = ROOT): { found: string[]; missing: string[] } {
  const found: string[] = [];
  const missing: string[] = [];
  for (const entry of impls) {
    const [rel, fn] = entry.split("#") as [string, string];
    const p = implFile(rel, root);
    if (p !== null && definesFunction(readFileSync(p, "utf8"), fn)) found.push(entry);
    else missing.push(entry);
  }
  return { found, missing };
}

function cacheDir(): string {
  return process.env.LIFEOS_MODEL_CACHE ?? join(ROOT, "LIFEOS", "MEMORY", "STATE", "assay-model");
}

/** The cache key: the checker's bytes, the block, GENERA when the block reads it, and every file the map names. */
export function cacheKey(code: string, root: string = ROOT): string {
  const parts = [CHECKER_VERSION, sha(readOr(SELF)), sha(readOr(join(ROOT, "LIFEOS", "TOOLS", "Invariant.ts"))), `bun:${Bun.version}`, sha(code)];
  if (/genera/i.test(code)) parts.push(sha(readOr(GENERA_TS)));
  for (const e of staticImpls(code)) parts.push(`${e}:${sha(implBytes(e.split("#")[0]!, root))}`);
  return sha(parts.join("\n"));
}

function spawnChild(job: Omit<ChildJob, "modelFile" | "token">, code: string, sandbox: SandboxSeams = {}): ChildOut {
  const token = `ASSAY-MODEL-${crypto.randomUUID()}:`;
  const dir = mkdtempSync(join(tmpdir(), "assay-model-"));
  try {
    const modelFile = join(dir, "model.ts");
    writeFileSync(modelFile, code);
    // An empty environment (no secret through env, ISC-404) under the shared Seatbelt sandbox (ISC-404.1): no write
    // outside the temp dirs, no credential store or .env read, no remote network. A sandbox that cannot be applied
    // runs nothing (ran: false), so an unconfined run is impossible here.
    const r = runSandboxed([process.execPath, SELF, "child"], {
      platform: sandbox.platform, sandboxExec: sandbox.sandboxExec, exists: sandbox.exists, cwd: dir, env: {}, input: JSON.stringify({ ...job, modelFile, token }), timeoutMs: HARD_KILL_MS,
    });
    if (!r.ran) return { ok: false, error: r.err };
    const { out, err } = r;
    const hits = out.split("\n").filter((l) => l.startsWith(token));
    if (hits.length === 1) { try { return JSON.parse(hits[0]!.slice(token.length)) as ChildOut; } catch { /* fall through */ } }
    return { ok: false, error: hits.length > 1 ? "the model child answered more than once" : `the model child produced no result${err.trim() ? `: ${err.trim().split("\n").slice(-3).join(" ")}` : ""}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const n = (x: number) => x.toLocaleString("en-US");

function describe(e: Exploration, bound: Receipt["bound"]): string {
  if (e.breach === "maxStates") return `bound breached: more than ${n(bound.maxStates)} states`;
  if (e.breach === "timeout") return `bound breached: over ${n(bound.timeoutMs)} ms`;
  if (e.violation) return `${e.violation.kind === "invariant" ? "invariant" : e.violation.kind} "${e.violation.name}" broken after ${e.violation.trace.length - 1} moves`;
  return `no violation within ${n(e.states)} states (depth ${e.depth})`;
}

/** `sandbox` is a test seam over the platform and sandbox-exec lookup only; there is no option that runs unconfined. */
/** `root` is the folder function-map paths resolve in and may not leave; the config root unless a test names its own. */
export async function check(isaPath: string, opts: { noCache?: boolean; sandbox?: SandboxSeams; root?: string } = {}): Promise<Receipt> {
  const root = opts.root ?? ROOT;
  const started = Date.now();
  const isa = resolve(isaPath);
  const blank = (verdict: Receipt["verdict"], reasons: string[], code = "", key = ""): Receipt => ({
    isa, model_sha256: code ? sha(code) : "", cache_key: key, checker_version: CHECKER_VERSION, verdict, reasons,
    line: `${verdict === "unavailable" ? "Unavailable" : "Failed"}: ${reasons.join("; ")}.`,
    bound: { maxStates: 0, timeoutMs: 0 }, states: 0, depth: 0, exhausted: false, invariants: [], actions: [], violation: null,
    mutants: { caught: [], survived: [] }, dead_actions: [], unbitten_invariants: [], function_map: { found: [], missing: [] }, ms: Date.now() - started, cached: false,
  });
  if (!existsSync(isa)) return blank("unavailable", [`no ISA at ${isa}`]);
  const ex = extractModel(readFileSync(isa, "utf8"));
  if ("error" in ex) return blank("unavailable", [ex.error]);
  const key = cacheKey(ex.code, root);
  const cachePath = join(cacheDir(), `${key}.json`);
  if (!opts.noCache && existsSync(cachePath)) {
    try { return { ...(JSON.parse(readFileSync(cachePath, "utf8")) as Receipt), isa, cached: true, ms: Date.now() - started }; } catch { /* a broken cache file is re-run */ }
  }
  const out = spawnChild({ mode: "check" }, ex.code, opts.sandbox);
  if (!out.ok) return blank("unavailable", [`the model did not load: ${out.error}`], ex.code, key);
  const c = out as ChildCheck;
  const reasons: string[] = [];
  if (c.base.violation || c.base.breach) reasons.push(describe(c.base, c.bound));
  const caught: string[] = [];
  const survived: string[] = [];
  const brokeOther: string[] = [];
  for (const [name, e] of Object.entries(c.mutants)) {
    if (e.violation && (e.violation.kind === "invariant" || e.violation.kind === "stuck")) caught.push(name);
    else if (e.violation || e.breach) brokeOther.push(`${name} (${e.breach ? `bound breached: ${e.breach}` : `error: ${e.violation!.name}`})`);
    else survived.push(name);
  }
  if (survived.length) reasons.push(`mutant${survived.length > 1 ? "s" : ""} survived: ${survived.join(", ")}`);
  if (brokeOther.length) reasons.push(`mutant${brokeOther.length > 1 ? "s" : ""} broke no invariant: ${brokeOther.join(", ")}`);
  const dead = c.base.violation || c.base.breach ? [] : c.actions.filter((a) => !c.base.enabled.includes(a));
  if (dead.length) reasons.push(`action${dead.length > 1 ? "s" : ""} never enabled: ${dead.join(", ")}`);
  const fmap = functionMap(c.impl, root);
  if (fmap.missing.length) reasons.push(`function map: ${fmap.missing.join(", ")} not found`);
  if (!c.hasMutants) reasons.push("no mutants: nothing shows the invariants bite");
  const unbitten = c.hasMutants ? c.unbitten : [];
  if (unbitten.length) reasons.push(`invariant${unbitten.length > 1 ? "s" : ""} no mutant breaks: ${unbitten.join(", ")}`);
  const inconclusive = c.hasMutants ? c.inconclusive : [];
  if (inconclusive.length) reasons.push(`invariant${inconclusive.length > 1 ? "s" : ""} could not be searched within the bound: ${inconclusive.join(", ")} (raise maxStates or narrow the mutant)`);
  const verdict: Receipt["verdict"] = reasons.length === 0 ? "pass" : reasons.length === 1 && !c.hasMutants ? "unavailable" : "fail";
  const receipt: Receipt = {
    isa, model_sha256: sha(ex.code), cache_key: key, checker_version: CHECKER_VERSION, verdict, reasons,
    line: verdict === "pass"
      ? `No violation within the bound: ${n(c.base.states)} states, depth ${c.base.depth}, ${caught.length} of ${caught.length} mutants caught, ${fmap.found.length} functions mapped.`
      : `${verdict === "unavailable" ? "Unavailable" : "Failed"}: ${reasons.join("; ")}.`,
    bound: c.bound, states: c.base.states, depth: c.base.depth, exhausted: c.base.exhausted,
    invariants: c.invariants, actions: c.actions, violation: c.base.violation,
    mutants: { caught, survived: [...survived, ...brokeOther.map((s) => s.split(" ")[0]!)] }, dead_actions: dead, unbitten_invariants: unbitten, function_map: fmap, ms: Date.now() - started, cached: false,
  };
  invariant(!/\bverified\b/i.test(receipt.line), "a model receipt never says verified");
  invariant(receipt.verdict !== "pass" || (receipt.exhausted && receipt.reasons.length === 0), "a pass needs an exhausted walk and no reasons");
  // Cache only when the static read of the map matched what loaded, so the key covered every mapped file.
  if (staticImpls(ex.code).join() === [...c.impl].sort().join()) {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(receipt, null, 2));
  }
  return receipt;
}

export async function trace(isaPath: string, rowsPath: string, opts: { sandbox?: SandboxSeams } = {}): Promise<{ verdict: "pass" | "fail" | "unavailable"; line: string; detail: ChildTrace | null }> {
  const ex = existsSync(isaPath) ? extractModel(readFileSync(isaPath, "utf8")) : { error: `no ISA at ${isaPath}` };
  if ("error" in ex) return { verdict: "unavailable", line: `Unavailable: ${ex.error}.`, detail: null };
  if (!existsSync(rowsPath)) return { verdict: "unavailable", line: `Unavailable: no rows at ${rowsPath}.`, detail: null };
  const rows: unknown[] = [];
  for (const l of readFileSync(rowsPath, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try { rows.push(JSON.parse(l)); } catch { rows.push(null); } // an unparseable line is an unread row, never dropped
  }
  const out = spawnChild({ mode: "trace", rows }, ex.code, opts.sandbox);
  if (!out.ok) return { verdict: "unavailable", line: `Unavailable: the model did not load: ${out.error}.`, detail: null };
  const t = out as ChildTrace;
  if (t.illegal) return { verdict: "fail", line: `Failed: row ${t.illegal.row} (${t.illegal.action}) is not a legal move from the state before it.`, detail: t };
  if (t.unread.length) return { verdict: "fail", line: `Failed: ${t.unread.length} row(s) the model could not read: ${t.unread.slice(0, 10).join(", ")}.`, detail: t };
  if (t.steps === 0) return { verdict: "unavailable", line: `Unavailable: no recorded row was a move of this model (${t.skipped} skipped).`, detail: t };
  return { verdict: "pass", line: `${t.steps} recorded moves are legal in the model (${t.skipped} rows skipped as not this model's).`, detail: t };
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const exitFor = (v: string) => (v === "pass" ? 0 : v === "fail" ? 1 : 2);

if (import.meta.main) {
  const [cmd, target, ...rest] = process.argv.slice(2);
  const json = rest.includes("--json");
  if (cmd === "child") {
    await runChild();
  } else if (cmd === "check" && target) {
    const r = await check(target, { noCache: rest.includes("--no-cache") });
    if (json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(r.line);
      if (r.violation) for (const [i, s] of r.violation.trace.entries()) console.log(`  ${i}. ${s.action ?? "init"} → ${canonical(s.state)}`);
    }
    process.exit(exitFor(r.verdict));
  } else if (cmd === "trace" && target) {
    const i = rest.indexOf("--rows");
    const rows = i >= 0 ? rest[i + 1] : undefined;
    if (!rows) { console.error("trace needs --rows <file.jsonl>"); process.exit(2); }
    const r = await trace(target, rows);
    console.log(json ? JSON.stringify(r, null, 2) : r.line);
    process.exit(exitFor(r.verdict));
  } else {
    console.error("usage: Model.ts check <isa> [--json] [--no-cache] | trace <isa> --rows <file.jsonl> [--json]");
    process.exit(2);
  }
}

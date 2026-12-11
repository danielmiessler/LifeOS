#!/usr/bin/env bun
/**
 * IntentSuite.ts — a saved suite per skill intent, so a change to an intent is re-measured (assay-everywhere ISC-59,
 * ISC-60, ISC-79; AssaySystem.md § Intents as the criteria source, "Per change").
 *
 * A suite is the intent's compiled check set per output kind, the intent revision it came from, and its goldens: up to
 * five recent outputs that passed under the intent, referenced by path and sha256 (never copied). Suites live one file
 * per skill under LIFEOS/USER/ASSAY/intent-suites/<Skill>.json.
 *
 *   save     deterministic. Writes a suite for every compiling intent that has none, refreshes every suite's goldens,
 *            and marks a suite `pending_since` the first time its intent's revision is seen to differ from the last run.
 *            It never replaces the check set of a pending suite, so `changed` can say what an edit dropped.
 *   changed  deterministic, no model (what `/ic` calls): every pending intent with the checks the edit dropped.
 *   rerun    the judged leg, run by the daily `assay-intent-suites` workflow only: each pending intent's goldens go back
 *            through Proof against the intent as it reads now; a golden that passed before and fails now writes a
 *            regression event through Replay. The suite then takes the new revision and check set.
 *   status   coverage and anything overdue (pending over 24 hours with goldens).
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { getClaudeDir, getLifeosDir } from "../../../LIFEOS/TOOLS/Paths.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { intentNames, loadIntent, skillIntentPaths } from "./IntentRubric.ts";
import { readReceipts, sourceOf, type ReceiptView } from "./ReceiptReport.ts";

export const MAX_GOLDENS = 5;
export const OVERDUE_MS = 24 * 3_600_000;
/** Receipts this far back are searched for goldens. */
export const GOLDEN_DAYS = 90;

/**
 * A compiled check as the suite keeps it: the bullet it came from by sha256, never its text. Bullets quote paths and
 * prose that belong to the intent; a copy in generated data would be read as references the intent owns.
 */
export type SavedCheck = { id: string; type: string; derived_sha256: string };
export type Golden = { artifact: string; sha256: string; kind: string; passed_at: string };
export type Suite = {
  path: string;
  intent_sha256: string;
  kinds: Record<string, { checks: SavedCheck[]; checks_sha256: string }>;
  goldens: Golden[];
  last_run: { ts: string; intent_sha256: string; seeded?: boolean; results?: { artifact: string; before: string; now: string }[] };
  pending_since?: string;
};
export type SkillSuites = { v: 1; skill: string; intents: Record<string, Suite> };

/** What a compile returns for one kind: `gap` set when the intent has no Ideal State to compile. */
export type CompileFn = (intentPath: string, kind: string) => { checks: { id: string; type: string; derived_from?: string }[]; gap: string | null; sha256: string };
export type RunFn = (o: { artifact: string; intent: string }) => Promise<{ verdict: string }>;
export type EventFn = (e: Record<string, unknown>) => { ok: boolean };

export interface Deps {
  /** Every intent file to consider (default: every skill's intents under the config root). */
  intentPaths?: () => string[];
  compile?: CompileFn;
  receipts?: () => (ReceiptView & { artifact?: string; sha256?: string; kind?: string })[];
  suiteDir?: string;
  now?: () => Date;
  /** sha256 of a file's bytes, or null when it is gone. */
  fileSha?: (path: string) => string | null;
  run?: RunFn;
  event?: EventFn;
  /** Config root intent paths are stored relative to. */
  root?: string;
}

const root = (d: Deps) => d.root ?? getClaudeDir();
export { suiteDir } from "./SuitePaths.ts";
import { suiteDir } from "./SuitePaths.ts";
const now = (d: Deps) => (d.now ?? (() => new Date()))();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function allIntentPaths(r: string): string[] {
  const skills = join(r, "skills");
  const out: string[] = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(skills); } catch { return out; }
  for (const s of dirs.sort()) {
    if (!existsSync(join(skills, s, "SKILL.md"))) continue;
    try { out.push(...skillIntentPaths(join(skills, s))); } catch { /* a skill with no intents has nothing to suite */ }
  }
  return out;
}

const defaultCompile: CompileFn = (intentPath, kind) => {
  // Proof is loaded only here, so `changed` with a stub compile (the /ic test) never imports a judge path.
  const { compileIntent } = require("./Proof.ts") as typeof import("./Proof.ts");
  const li = loadIntent(intentPath);
  const ic = compileIntent(li, kind as never);
  return { checks: ic.checks.map((c) => ({ id: String(c.id), type: String(c.type), derived_from: typeof (c as { derived_from?: unknown }).derived_from === "string" ? (c as { derived_from: string }).derived_from : "" })), gap: ic.gap, sha256: li.sha256 };
};

const defaultFileSha = (p: string): string | null => {
  try { return createHash("sha256").update(readFileSync(p)).digest("hex"); } catch { return null; }
};

const defaultRun: RunFn = async ({ artifact, intent }) => {
  const { runProof } = await import("./Proof.ts");
  const r = await runProof({ artifact, intent, intentSource: "explicit", destination: "none", layoutJudgeFn: null });
  return { verdict: r.receipt.verdict };
};

const defaultEvent: EventFn = (e) => {
  const p = join(getLifeosDir(), "REPLAY", "index.ts"); // Replay's code home since the 2026-11-02 rename from STATVS
  if (!existsSync(p)) return { ok: false };
  return (require(p) as { writeEvent: EventFn }).writeEvent(e);
};

function readSkill(dir: string, skill: string): SkillSuites {
  const p = join(dir, `${skill}.json`);
  try {
    const j = JSON.parse(readFileSync(p, "utf8")) as SkillSuites;
    if (j && j.v === 1 && j.intents && typeof j.intents === "object") {
      // Suites written before bullets were kept by hash carry the text: hash it on read, and the next write drops the text.
      for (const s of Object.values(j.intents)) for (const k of Object.values(s.kinds ?? {})) {
        k.checks = k.checks.map((c) => { const old = c as SavedCheck & { derived_from?: string }; return old.derived_sha256 ? c : { id: old.id, type: old.type, derived_sha256: sha(old.derived_from ?? "") }; });
        k.checks_sha256 = sha(JSON.stringify(k.checks));
      }
      return j;
    }
  } catch { /* absent or unreadable reads as empty; a write replaces it whole */ }
  return { v: 1, skill, intents: {} };
}

function writeSkill(dir: string, s: SkillSuites): void {
  for (const [name, suite] of Object.entries(s.intents)) {
    invariant(/^[0-9a-f]{64}$/.test(suite.intent_sha256), `suite ${s.skill}/${name} has no intent revision`);
    invariant(!isAbsolute(suite.path), `suite ${s.skill}/${name} stores an absolute intent path`);
    invariant(suite.goldens.length <= MAX_GOLDENS, `suite ${s.skill}/${name} holds more than ${MAX_GOLDENS} goldens`);
  }
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${s.skill}.json`);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, p);
}

/** Newest passing receipts per intent path, bytes still matching, at most MAX_GOLDENS each. */
function goldensByIntent(d: Deps): Map<string, Golden[]> {
  const out = new Map<string, Golden[]>();
  const rs = (d.receipts ?? (() => readReceipts(GOLDEN_DAYS) as never))();
  const fileSha = d.fileSha ?? defaultFileSha;
  const sorted = [...rs].filter((r) => r.verdict === "pass" && typeof r.artifact === "string" && typeof r.sha256 === "string")
    .sort((a, b) => String(b.ran_at ?? "").localeCompare(String(a.ran_at ?? "")));
  for (const r of sorted) {
    const s = sourceOf(r);
    if (s.kind !== "intent" || !s.path) continue;
    const key = resolve(s.path);
    const list = out.get(key) ?? [];
    if (list.length >= MAX_GOLDENS || list.some((g) => g.artifact === r.artifact)) continue;
    if (fileSha(r.artifact!) !== r.sha256) continue; // changed or gone: no longer the bytes that passed
    list.push({ artifact: r.artifact!, sha256: r.sha256!, kind: r.kind ?? "text", passed_at: String(r.ran_at ?? "") });
    out.set(key, list);
  }
  return out;
}

function compileKinds(path: string, kinds: string[], compile: CompileFn): { sha256: string; kinds: Suite["kinds"] } | null {
  const out: Suite["kinds"] = {};
  let rev = "";
  for (const k of kinds) {
    const c = compile(path, k);
    if (c.gap) return null;
    rev = c.sha256;
    const checks = c.checks.map((x) => ({ id: x.id, type: x.type, derived_sha256: sha(x.derived_from ?? "") }));
    out[k] = { checks, checks_sha256: sha(JSON.stringify(checks)) };
  }
  return { sha256: rev, kinds: out };
}

const kindsFor = (goldens: Golden[]) => [...new Set(goldens.length ? goldens.map((g) => g.kind) : ["text"])].sort();
const intentKey = (path: string) => intentNames(path);

export type SaveResult = { intents: number; compiling: number; created: number; pending: number; goldens: number; gaps: number };

export function save(d: Deps = {}): SaveResult {
  const r = root(d), dir = suiteDir(d), compile = d.compile ?? defaultCompile, t = now(d).toISOString();
  const paths = (d.intentPaths ?? (() => allIntentPaths(r)))();
  const goldens = goldensByIntent(d);
  const bySkill = new Map<string, SkillSuites>();
  const res: SaveResult = { intents: paths.length, compiling: 0, created: 0, pending: 0, goldens: 0, gaps: 0 };
  for (const abs of paths) {
    const names = intentKey(abs);
    if (!names) continue;
    const s = bySkill.get(names.skill) ?? readSkill(dir, names.skill);
    bySkill.set(names.skill, s);
    const g = goldens.get(resolve(abs)) ?? [];
    const existing = s.intents[names.intent];
    if (!existing) {
      const c = compileKinds(abs, kindsFor(g), compile);
      if (!c) { res.gaps++; continue; }
      s.intents[names.intent] = { path: relative(r, abs), intent_sha256: c.sha256, kinds: c.kinds, goldens: g, last_run: { ts: t, intent_sha256: c.sha256, seeded: true } };
      res.created++; res.compiling++; res.goldens += g.length;
      continue;
    }
    // An existing suite keeps its check set until a re-run; its goldens are refreshed, and a moved revision starts the clock.
    const current = compile(abs, Object.keys(existing.kinds)[0] ?? "text");
    if (current.gap) { res.gaps++; continue; }
    res.compiling++;
    existing.goldens = g.length ? g : existing.goldens.filter((x) => (d.fileSha ?? defaultFileSha)(x.artifact) === x.sha256);
    res.goldens += existing.goldens.length;
    if (current.sha256 !== existing.last_run.intent_sha256) { existing.pending_since ??= t; res.pending++; }
    else delete existing.pending_since;
  }
  for (const s of bySkill.values()) writeSkill(dir, s);
  return res;
}

export type Changed = { skill: string; intent: string; path: string; pending_since: string; goldens: number; dropped: SavedCheck[]; added: number };

/** Every intent whose revision moved since its suite last ran, with the checks the edit dropped. Compiles only; no model. */
export function changed(d: Deps = {}): Changed[] {
  const r = root(d), dir = suiteDir(d), compile = d.compile ?? defaultCompile;
  const out: Changed[] = [];
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return out; }
  for (const f of files.sort()) {
    const s = readSkill(dir, basename(f, ".json"));
    for (const [intent, suite] of Object.entries(s.intents)) {
      const abs = join(r, suite.path);
      if (!existsSync(abs)) continue;
      const dropped: SavedCheck[] = [];
      let added = 0, moved = false;
      for (const [kind, saved] of Object.entries(suite.kinds)) {
        const c = compile(abs, kind);
        if (c.sha256 !== suite.last_run.intent_sha256) moved = true;
        const fresh = new Set(c.checks.map((x) => `${x.type}\0${sha(x.derived_from ?? "")}`));
        const was = new Set(saved.checks.map((x) => `${x.type}\0${x.derived_sha256}`));
        for (const x of saved.checks) if (!fresh.has(`${x.type}\0${x.derived_sha256}`)) dropped.push(x);
        for (const k of fresh) if (!was.has(k)) added++;
      }
      if (moved) out.push({ skill: s.skill, intent, path: suite.path, pending_since: suite.pending_since ?? now(d).toISOString(), goldens: suite.goldens.length, dropped, added });
    }
  }
  return out;
}

export type RerunResult = { intents: number; reran: number; rebaselined: number; regressions: { skill: string; intent: string; artifact: string; now: string }[]; unavailable: number };

/** The judged leg: workflow only. Re-measures each pending intent's goldens and moves the suite to the new revision. */
export async function rerun(d: Deps & { limit?: number } = {}): Promise<RerunResult> {
  const r = root(d), dir = suiteDir(d), compile = d.compile ?? defaultCompile, run = d.run ?? defaultRun, event = d.event ?? defaultEvent;
  const res: RerunResult = { intents: 0, reran: 0, rebaselined: 0, regressions: [], unavailable: 0 };
  let budget = d.limit ?? 20;
  const pending = changed(d);
  for (const p of pending) {
    res.intents++;
    const s = readSkill(dir, p.skill);
    const suite = s.intents[p.intent];
    if (!suite) continue;
    const abs = join(r, suite.path);
    const results: { artifact: string; before: string; now: string }[] = [];
    let incomplete = false;
    for (const g of suite.goldens) {
      if (budget <= 0) { incomplete = true; break; }
      if ((d.fileSha ?? defaultFileSha)(g.artifact) !== g.sha256) continue; // bytes moved on: not this golden any more
      budget--;
      const v = await run({ artifact: g.artifact, intent: abs });
      results.push({ artifact: g.artifact, before: "pass", now: v.verdict });
      if (v.verdict === "unavailable") { incomplete = true; res.unavailable++; continue; }
      if (v.verdict === "fail") {
        res.regressions.push({ skill: p.skill, intent: p.intent, artifact: g.artifact, now: v.verdict });
        event({
          id: randomUUID(), source: "assay:intent-suite", ts: now(d).toISOString(), kind: "other", severity: "medium",
          title: "Intent change failed a golden",
          summary: `${p.skill}/${p.intent}: a golden that passed before fails under the intent as it reads now (${basename(g.artifact)}).`,
          ref: null, url: null, privacy_class: "internal", dedup_key: `intent-suite:${p.skill}/${p.intent}:${g.sha256.slice(0, 12)}`,
        });
      }
    }
    if (incomplete) continue; // asked again next run; the suite stays pending
    const c = compileKinds(abs, Object.keys(suite.kinds), compile);
    if (!c) continue;
    suite.kinds = c.kinds;
    suite.intent_sha256 = c.sha256;
    suite.last_run = { ts: now(d).toISOString(), intent_sha256: c.sha256, ...(results.length ? { results } : {}) };
    delete suite.pending_since;
    writeSkill(dir, s);
    if (results.length) res.reran++; else res.rebaselined++;
  }
  return res;
}

export type Status = { suites: number; /** Compiling intents with no saved suite (ISC-59: 0). */ missing: string[]; pending: number; overdue: { skill: string; intent: string; pending_since: string; goldens: number }[]; with_goldens: number };

export function status(d: Deps = {}): Status {
  const dir = suiteDir(d), t = now(d).getTime();
  const out: Status = { suites: 0, missing: [], pending: 0, overdue: [], with_goldens: 0 };
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { /* no suites yet: every compiling intent is missing */ }
  const have = new Set<string>();
  for (const f of files) {
    const s = readSkill(dir, basename(f, ".json"));
    for (const name of Object.keys(s.intents)) have.add(`${s.skill}/${name}`);
    for (const [intent, suite] of Object.entries(s.intents)) {
      out.suites++;
      if (suite.goldens.length) out.with_goldens++;
      if (!suite.pending_since) continue;
      out.pending++;
      if (suite.goldens.length && t - Date.parse(suite.pending_since) > OVERDUE_MS) out.overdue.push({ skill: s.skill, intent, pending_since: suite.pending_since, goldens: suite.goldens.length });
    }
  }
  const compile = d.compile ?? defaultCompile;
  for (const abs of (d.intentPaths ?? (() => allIntentPaths(root(d))))()) {
    const n = intentKey(abs);
    if (!n || have.has(`${n.skill}/${n.intent}`)) continue;
    try { if (!compile(abs, "text").gap) out.missing.push(`${n.skill}/${n.intent}`); } catch { /* an unreadable intent is not a compiling one */ }
  }
  return out;
}

const USAGE = `usage:
  IntentSuite.ts save [--json]              write missing suites, refresh goldens, mark moved intents pending (no model)
  IntentSuite.ts changed [--json]           intents whose revision moved since their suite last ran, with dropped checks (no model)
  IntentSuite.ts rerun [--limit N] [--json] re-run pending intents' goldens through Proof with judgment (workflow only)
  IntentSuite.ts status [--json]            suites, pending, overdue (pending over 24 h with goldens)
exit: 0 ok · 1 overdue or missing suites (status) or a regression (rerun) · 64 usage`;

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const json = rest.includes("--json");
  const print = (x: unknown, text: string) => console.log(json ? JSON.stringify(x, null, 2) : text);
  switch (cmd) {
    case "save": { const r = save(); print(r, `${r.compiling} compiling of ${r.intents} intents · ${r.created} new suites · ${r.pending} pending · ${r.goldens} goldens · ${r.gaps} with no Ideal State`); return 0; }
    case "changed": {
      const c = changed();
      print(c, c.length ? c.map((x) => `${x.skill}/${x.intent}: changed since ${x.pending_since.slice(0, 16)} · ${x.goldens} goldens · ${x.dropped.length} checks dropped${x.dropped.length ? ` (${x.dropped.map((y) => y.id).join(", ")})` : ""}`).join("\n") : "no intent changed since its suite last ran");
      return 0;
    }
    case "rerun": {
      const i = rest.indexOf("--limit");
      const limit = i >= 0 ? Number(rest[i + 1]) : undefined;
      if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) { console.error(USAGE); return 64; }
      const r = await rerun({ limit });
      print(r, `${r.intents} pending · ${r.reran} re-run · ${r.rebaselined} re-baselined (no goldens) · ${r.regressions.length} regressions · ${r.unavailable} unavailable`);
      return r.regressions.length ? 1 : 0;
    }
    case "status": {
      const s = status();
      print(s, `${s.suites} suites · ${s.missing.length} compiling intents with none · ${s.with_goldens} with goldens · ${s.pending} pending · ${s.overdue.length} overdue${s.overdue.length ? `: ${s.overdue.map((x) => `${x.skill}/${x.intent}`).join(", ")}` : ""}`);
      return s.overdue.length || s.missing.length ? 1 : 0;
    }
    default: console.error(USAGE); return 64;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

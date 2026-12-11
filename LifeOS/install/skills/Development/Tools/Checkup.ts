#!/usr/bin/env bun
/**
 * Checkup — gathers every signal about one app into one bundle, so a Checkup run
 * reads evidence instead of re-deriving it: the ISA against the current standard,
 * the code against the ISA, what production probes recorded, and what went wrong
 * recently (Vigil events, Errata complaints, Achilles findings). Read-only.
 *
 *   bun Checkup.ts <repo> [--isa <path>] [--since 14d] [--name <alias>]... [--json]
 *   bun Checkup.ts models [--json]   (sweep the live ISAs for systems that need a `## Model` and have none)
 *
 * Each source runs as its own child process with an argument array and a timeout.
 * A source that fails or is not installed is listed under `unavailable` with its
 * reason; it is never reported as clean.
 *
 * Exit codes: 0 gathered (findings or not), 2 bad input.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths.ts";

const ROOT = getClaudeDir();
const TOOLS = dirname(new URL(import.meta.url).pathname);

export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (cmd: string[], cwd?: string) => RunResult;

export const spawnRunner: Runner = (cmd, cwd) => {
  const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  return { code: p.exitCode ?? 124, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
};

/** `14d`, `36h`, `2w` → milliseconds. */
export function parseSince(s: string): number {
  const m = s.match(/^(\d+)([hdw])$/);
  if (!m) throw new Error(`--since takes <n>h, <n>d or <n>w, got '${s}'`);
  return Number(m[1]) * { h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as "h" | "d" | "w"];
}

/** Frontmatter scalars the gatherer uses: slug, project, phase, progress, updated. */
export function frontmatter(isaText: string): Record<string, string> {
  const m = isaText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out: Record<string, string> = {};
  for (const line of (m?.[1] ?? "").split(/\r?\n/)) {
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (kv && kv[2]) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

/** True when the text names the app as a whole word, or names its repo path. */
export function mentions(text: string, names: string[], repo: string): boolean {
  if (text.includes(repo)) return true;
  return names.some((n) => n.length >= 3 && new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text));
}

/** `N hard · M advisory` from ISAGate's last line. */
export function gateSummary(out: string): { hard: number; advisory: number } | null {
  const m = out.match(/(\d+)\s+hard\s+·\s+(\d+)\s+advisory/);
  return m ? { hard: Number(m[1]), advisory: Number(m[2]) } : null;
}

// ── Model check: does this ISA describe a system that needs a `## Model`? ─────────────────────────────
// Development/Intents/Build.md: a system where more than one actor changes shared state reaches its first
// deploy with a `## Model` in its ISA. Words in the ISA's own prose stand in for "more than one actor
// changes shared state". They fall into six families. One family is not enough: a plain tool that says
// "retry the fetch" shows one word of one family and is not a concurrent system. A system with a shared
// resource and multiple interacting actors uses terms from several families. Require four distinct families
// and no Model section. Report the family count so near-threshold cases remain visible.
// Code fences and the Test Strategy section are skipped: they hold commands and check strings, not the
// system's description.

export const MODEL_MIN_FAMILIES = 4;
export const MODEL_FAMILIES = ["leases", "queues", "retries", "parallel", "money", "approval"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

const MODEL_SIGNALS: Record<ModelFamily, RegExp> = {
  leases: /\bleas(?:e|es|ed|ing)\b|\bmutex(?:es)?\b|\b(?:acquir|releas|hold|tak|steal|stole|expir)\w*\s+(?:a |the |its |an )?(?:file |advisory |distributed )?lock\b|\block (?:is |was )?(?:held|expires?|released|contention)\b|\bclaim(?:s|ed|ing)? (?:a|the|an|each|every|its) (?:job|task|item|lease|run|row|work|message|ticket|slot|issue)\b/gi,
  queues: /\b(?:en|de)?queue(?:s|d|ing)?\b|\bdead[- ]letter\b|\bwork[- ]stealing\b/gi,
  retries: /\bretr(?:y|ies|ied|ying)\b|\bidempoten(?:cy|ce)\b|\bback-?off\b|\b(?:at[- ]most|at[- ]least|exactly)[- ]once\b|\bduplicate (?:send|delivery|deliveries|charge|run|write|post)s?\b/gi,
  parallel: /\bconcurren(?:t|tly|cy)\b|\bparallel (?:session|agent|worker|run|builder|actor|writer|job|process|execution)\w*|\brace conditions?\b|\bsimultaneous(?:ly)?\b|\b(?:two|three|multiple|several|many|peer|other|competing) (?:live |parallel )?(?:sessions|agents|workers|writers|actors|processes|machines|clients|runners)\b|\bmulti-(?:writer|agent|session|actor)\b/gi,
  money: /\brefund\w*|\bpayments?\b|\bpayouts?\b|\bchargebacks?\b|\bcharg(?:e|es|ed|ing) (?:a |the |each |every |their |an )?(?:card|customer|user|subscriber|account)s?\b|\bmoney (?:move|moves|moving)\b/gi,
  approval: /\bapproval[- ](?:gate[sd]?|gated|queue|request|state|flow|step|required)\b|\b(?:pending|awaiting|needs?|requires?) (?:the principal's |his |her |an? )?approval\b|\bapproves? (?:a|the|each|every|an) (?:deploy|purchase|spend|payment|request|run|send|action|merge)\w*|\bmust-ask\b|\bhuman-in-the-loop\b/gi,
};

export interface ModelCheck {
  /** Families with at least one signal word, in MODEL_FAMILIES order. */
  families: ModelFamily[];
  /** The distinct words that matched, per family that matched. */
  signals: Partial<Record<ModelFamily, string[]>>;
  /** True when the ISA has a `## Model` heading outside any code fence. */
  hasModel: boolean;
  /** MODEL_MIN_FAMILIES or more families and no `## Model`. */
  needed: boolean;
}

/** The lines a reader takes as the system's description: no frontmatter, no code fences, no Test Strategy section. */
function proseLines(isaText: string): string[] {
  const out: string[] = [];
  let fence = "";
  let inStrategy = false;
  for (const line of isaText.replace(/^---\r?\n[\s\S]*?\r?\n---/, "").split(/\r?\n/)) {
    const f = line.match(/^\s*(```|~~~)/);
    if (fence) { if (f && f[1] === fence) fence = ""; continue; }
    if (f) { fence = f[1]; continue; }
    if (/^##\s/.test(line)) inStrategy = /^##\s+Test Strategy\b/i.test(line);
    if (!inStrategy) out.push(line);
  }
  return out;
}

export function modelCheck(isaText: string): ModelCheck {
  const lines = proseLines(isaText);
  const prose = lines.join("\n");
  const signals: ModelCheck["signals"] = {};
  for (const fam of MODEL_FAMILIES) {
    const hits = [...new Set([...prose.matchAll(MODEL_SIGNALS[fam])].map((m) => m[0].toLowerCase()))];
    if (hits.length) signals[fam] = hits;
  }
  const families = MODEL_FAMILIES.filter((f) => signals[f]);
  const hasModel = lines.some((l) => /^##\s+Model\b/.test(l));
  return { families, signals, hasModel, needed: families.length >= MODEL_MIN_FAMILIES && !hasModel };
}

/** The live ISAs: LIFEOS/*, skills/*, and every ISA.md path PROJECTS.md names (same pattern ISAGate.leakRoots reads; leakRoots itself also sweeps the thousands of task ISAs under MEMORY/WORK, which are not systems). */
export function liveIsaPaths(root = ROOT): string[] {
  const found: string[] = [];
  for (const parent of [join(root, "LIFEOS"), join(root, "skills")]) {
    if (!existsSync(parent)) continue;
    for (const e of readdirSync(parent, { withFileTypes: true })) if (e.isDirectory()) found.push(join(parent, e.name, "ISA.md"));
  }
  const projects = join(root, "LIFEOS/USER/PROJECTS.md");
  if (existsSync(projects)) {
    for (const m of readFileSync(projects, "utf8").matchAll(/`([^`\n]*ISA\.md)`/g)) {
      const raw = m[1];
      found.push(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : isAbsolute(raw) ? raw : resolve(root, raw));
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of found) {
    if (!existsSync(p)) continue;
    const real = realpathSync(p);
    if (!seen.has(real)) { seen.add(real); out.push(p); }
  }
  return out.sort();
}

export interface ModelSweep {
  read: number;
  needed: { isa: string; families: ModelFamily[]; signals: ModelCheck["signals"] }[];
  unreadable: string[];
}

/** Reads every path and returns the ones that need a `## Model`. Writes nothing. */
export function modelSweep(paths: string[]): ModelSweep {
  const r: ModelSweep = { read: 0, needed: [], unreadable: [] };
  for (const isa of paths) {
    let text: string;
    try { text = readFileSync(isa, "utf8"); } catch { r.unreadable.push(isa); continue; }
    r.read++;
    const m = modelCheck(text);
    if (m.needed) r.needed.push({ isa, families: m.families, signals: m.signals });
  }
  // Most families first: the ISAs that show the most shared-state vocabulary are the likeliest concurrent systems.
  r.needed.sort((a, b) => b.families.length - a.families.length || a.isa.localeCompare(b.isa));
  return r;
}

export function modelSweepText(s: ModelSweep): string {
  const lines = s.needed.map((n) => `${n.isa}\n    ${n.families.map((f) => `${f} (${(n.signals[f] ?? []).slice(0, 3).join(", ")})`).join(" · ")}`);
  lines.push(`${s.read} ISAs read · ${s.needed.length} describe shared state changed by more than one actor and have no ## Model`);
  if (s.unreadable.length) lines.push(`unreadable: ${s.unreadable.join(", ")}`);
  return lines.join("\n");
}

function json(r: RunResult): unknown {
  try { return JSON.parse(r.stdout); } catch { return undefined; }
}

export interface Bundle {
  repo: string;
  isa: string;
  names: string[];
  window: { since: string; from: string };
  isaMeta: Record<string, string>;
  /** Whether the ISA describes shared state changed by more than one actor and still has no `## Model`. */
  model: ModelCheck;
  standard: { bar?: unknown; writeProbes?: unknown; gate?: { hard: number; advisory: number; findings: string[] } };
  code: { head?: string; dirtyFiles?: number; commitsSince?: string[]; commitsSinceIsaEdit?: number; sync?: unknown };
  production: { monitor?: { app: string; status?: string; failing?: string[]; [k: string]: unknown } };
  signals: { vigil?: unknown[]; errata?: unknown[]; achilles?: string[] };
  unavailable: { source: string; reason: string }[];
}

export function gather(opts: { repo: string; isa: string; since: string; names: string[]; monitorState?: string }, run: Runner = spawnRunner, now = Date.now()): Bundle {
  const { repo, isa } = opts;
  const from = new Date(now - parseSince(opts.since)).toISOString();
  const isaText = readFileSync(isa, "utf8");
  const meta = frontmatter(isaText);
  const names = [...new Set([...opts.names, meta.slug, meta.project, basename(repo)].filter(Boolean).map((n) => n.toLowerCase()))];
  const b: Bundle = { repo, isa, names, window: { since: opts.since, from }, isaMeta: meta, model: modelCheck(isaText), standard: {}, code: {}, production: {}, signals: {}, unavailable: [] };
  const miss = (source: string, r: RunResult | string) =>
    b.unavailable.push({ source, reason: typeof r === "string" ? r : `exit ${r.code}: ${(r.stderr || r.stdout).trim().split("\n").slice(-1)[0] ?? ""}`.slice(0, 200) });

  // The ISA against the current standard. IsaCheck and Inventory exit 1 on findings, a result, not a failure.
  const bar = run(["bun", join(TOOLS, "IsaCheck.ts"), "bar", isa, "--json"]);
  bar.code <= 1 && json(bar) !== undefined ? (b.standard.bar = json(bar)) : miss("IsaCheck bar", bar);
  const wp = run(["bun", join(TOOLS, "IsaCheck.ts"), "write-probes", isa, "--json"]);
  wp.code <= 1 && json(wp) !== undefined ? (b.standard.writeProbes = json(wp)) : miss("IsaCheck write-probes", wp);
  const gate = run(["bun", join(ROOT, "LIFEOS/TOOLS/ISAGate.ts"), isa]);
  const gs = gateSummary(gate.stdout + gate.stderr);
  gs ? (b.standard.gate = { ...gs, findings: (gate.stdout + gate.stderr).split("\n").filter((l) => /HARD|ADVISORY/.test(l)).map((l) => l.trim()) }) : miss("ISAGate", gate);

  // The code against the ISA.
  const head = run(["git", "-C", repo, "rev-parse", "--short", "HEAD"]);
  if (head.code === 0) {
    b.code.head = head.stdout.trim();
    b.code.dirtyFiles = run(["git", "-C", repo, "status", "--porcelain"]).stdout.split("\n").filter(Boolean).length;
    b.code.commitsSince = run(["git", "-C", repo, "log", `--since=${from}`, "--format=%h %as %s"]).stdout.split("\n").filter(Boolean);
    const isaRel = isa.startsWith(repo + "/") ? isa.slice(repo.length + 1) : null;
    const lastIsa = isaRel ? run(["git", "-C", repo, "log", "-1", "--format=%H", "--", isaRel]).stdout.trim() : "";
    if (lastIsa) b.code.commitsSinceIsaEdit = Number(run(["git", "-C", repo, "rev-list", "--count", `${lastIsa}..HEAD`]).stdout.trim()) || 0;
  } else miss("git", head);
  const sync = run(["bun", join(TOOLS, "Inventory.ts"), "sync", repo, isa, "--json"]);
  sync.code <= 1 && json(sync) !== undefined ? (b.code.sync = json(sync)) : miss("Inventory sync", sync);

  // What the live monitor last saw: Bunker runs every adopted app's rows against production on a schedule.
  const state = opts.monitorState ?? join(ROOT, "LIFEOS/USER/PULSE/Bunker/monitor-state.json");
  try {
    const all = JSON.parse(readFileSync(state, "utf8")) as Record<string, Record<string, unknown>>;
    const app = Object.keys(all).find((k) => names.includes(k.toLowerCase()));
    app
      ? (b.production.monitor = { app, ...all[app] })
      : miss("Bunker monitor", `no monitored app named ${names.join(" or ")} (not adopted, or adopted under another name: pass --name)`);
  } catch (e) {
    miss("Bunker monitor", (e as Error).message.slice(0, 200));
  }

  // What went wrong recently.
  // Match on what a record says about itself, never on conversation context attached to it.
  const vigilText = (e: any) => [e.title, e.summary, e.ref, e.url, JSON.stringify(e.meta ?? {})].join(" ");
  // Some captures carry a "## Delivered conversation context" block inside the complaint and the request.
  const own = (t: unknown) => String(t ?? "").split("## Delivered conversation context")[0];
  const errataText = (e: any) => [own(e.complaint), own(e.context?.requested), e.context?.isa, e.context?.cwd].join(" ");
  const vigil = run(["bun", join(ROOT, "LIFEOS/VIGIL/Vigil.ts"), "list", "--limit", "2000", "--json"]);
  const ve = json(vigil);
  Array.isArray(ve)
    // News events carry published content. Exclude them from operational health signals.
    ? (b.signals.vigil = ve.filter((e: any) => String(e.ts) >= from && e.kind !== "news" && (names.includes(String(e.source).toLowerCase()) || mentions(vigilText(e), names, repo))))
    : miss("Vigil", vigil);
  const errata = run(["bun", join(ROOT, "LIFEOS/ERRATA/Errata.ts"), "list", "--since", from.slice(0, 10), "--json"]);
  const ee = json(errata);
  Array.isArray(ee) ? (b.signals.errata = ee.filter((e) => mentions(errataText(e), names, repo))) : miss("Errata", errata);
  const ach = run(["bun", join(ROOT, "LIFEOS/TOOLS/Achilles.ts"), "list"]);
  ach.code === 0
    ? (b.signals.achilles = ach.stdout.split("\n").filter((l) => /^ACH-/.test(l) && !/\b(remediated|false_positive|closed)\b/.test(l) && mentions(l, names, repo)))
    : miss("Achilles", ach);
  return b;
}

function count(x: unknown): number | string {
  return Array.isArray(x) ? x.length : x === undefined ? "n/a" : "present";
}

export function summary(b: Bundle): string {
  const sync = b.code.sync as { unreferenced?: unknown[]; missingProbeTargets?: unknown[] } | undefined;
  const lines = [
    `Checkup evidence — ${b.repo} (ISA ${b.isa})`,
    `names matched: ${b.names.join(", ")} · window: ${b.window.since} (from ${b.window.from.slice(0, 10)})`,
    `ISA: phase ${b.isaMeta.phase ?? "?"} · progress ${b.isaMeta.progress ?? "?"} · updated ${b.isaMeta.updated ?? "?"}`,
    `model: ${b.model.needed ? "needed" : "not needed"} · ${b.model.families.length ? b.model.families.join(", ") : "no shared-state signals"} · ${b.model.hasModel ? "has" : "no"} ## Model`,
    `standard: bar findings ${count(b.standard.bar)} · production-write rows ${count(b.standard.writeProbes)} · ISAGate ${b.standard.gate ? `${b.standard.gate.hard} hard, ${b.standard.gate.advisory} advisory` : "n/a"}`,
    `code: HEAD ${b.code.head ?? "n/a"} · ${b.code.dirtyFiles ?? "n/a"} dirty · ${count(b.code.commitsSince)} commits in window · ${b.code.commitsSinceIsaEdit ?? "n/a"} commits since the ISA last changed`,
    `sync: ${count(sync?.unreferenced)} surfaces no criterion names · ${count(sync?.missingProbeTargets)} rows pointing at missing files`,
    `production: ${b.production.monitor ? `Bunker monitor ${b.production.monitor.status ?? "?"} · ${count(b.production.monitor.failing)} failing ISCs` : "n/a"}`,
    `signals: Vigil ${count(b.signals.vigil)} · Errata ${count(b.signals.errata)} · open Achilles ${count(b.signals.achilles)}`,
  ];
  if (b.unavailable.length) lines.push("unavailable (not clean):", ...b.unavailable.map((u) => `  - ${u.source}: ${u.reason}`));
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "models") {
    const s = modelSweep(liveIsaPaths());
    console.log(args.includes("--json") ? JSON.stringify(s, null, 2) : modelSweepText(s));
    process.exit(0);
  }
  const val = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const names: string[] = [];
  args.forEach((a, i) => a === "--name" && args[i + 1] && names.push(args[i + 1]));
  const flagValues = new Set(["--isa", "--since", "--name"].flatMap((f) => args.flatMap((a, i) => (a === f ? [args[i + 1]] : []))));
  const repoArg = args.find((a) => !a.startsWith("--") && !flagValues.has(a));
  if (!repoArg || args.includes("--help")) {
    console.error("usage: bun Checkup.ts <repo> [--isa <path>] [--since 14d] [--name <alias>]... [--json]");
    process.exit(2);
  }
  const repo = resolve(repoArg);
  const isa = resolve(val("--isa") ?? join(repo, "ISA.md"));
  if (!existsSync(isa)) { console.error(`no ISA at ${isa}`); process.exit(2); }
  try {
    const b = gather({ repo, isa, since: val("--since") ?? "14d", names });
    console.log(args.includes("--json") ? JSON.stringify(b, null, 2) : summary(b));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}

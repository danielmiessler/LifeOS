/**
 * @version 1.0.0.0
 * HarnessContract: the flags, settings, features and model ids our launchers pass to the three model CLIs (codex,
 * Antigravity's agy and the Gemini CLI fallback), checked against what the installed CLIs offer today. agy updates
 * itself (1.5.26 → 1.5.27 on 2026-12-09, mid-run) and codex moves fast, so a flag that silently disappears would
 * otherwise only show as failed runs (Harness model usage ISA ISC-23).
 *
 * What a launcher passes is read from the launchers' own argv builders, never from a hand list, so the check follows
 * the code. What codex checks for us: enum values (`approval_policy`, `web_search`) fail `codex -c`; unknown keys
 * do not, so keys are not checked, feature names are checked against `codex features list`, and reasoning efforts
 * against `codex debug models`.
 *
 *   bun LIFEOS/TOOLS/HarnessContract.ts [--json]     exit 0 when every flag, value, feature and model is offered
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexArgv, codexResumeArgv, WORKER_FEATURES_OFF } from "./CodexProgress";
import { agyArgv, geminiArgv, BUILD_ORCHESTRATOR } from "./GeminiProgress";
import { codexInferenceArgv, CODEX_TEXT_ONLY_FEATURES_OFF } from "./Inference";
import { CROSS_VENDOR } from "./models";
import { researchArgv } from "./CodexResearch";
import { planModelFor, readCatalog, parseCatalog } from "./lib/AgyCatalog";

export type Cli = "codex exec" | "codex exec resume" | "agy" | "gemini";
export interface Passed { flags: Record<Cli, string[]>; codexConfig: string[]; codexFeatures: string[]; codexEfforts: { model: string; effort: string }[]; agyModels: string[] }

/** The flag names in an argv: `--x`, `-x`, and `-p=...` read as `-p`; values and the stdin `-` are not flags. Pure. */
export function flagsOf(argv: readonly string[]): string[] {
  const out = new Set<string>();
  for (const a of argv) { const m = a.match(/^(--?[A-Za-z][A-Za-z0-9-]*)(?:=|$)/); if (m) out.add(m[1]!); }
  return [...out];
}

/** The values passed with `-c`. Pure. */
export function configOf(argv: readonly string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => { if ((a === "-c" || a === "--config") && argv[i + 1]) out.push(argv[i + 1]!); });
  return out;
}

/** What our launchers pass today, built from their own argv builders on a throwaway folder. */
export function passed(): Passed {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-contract-")));
  try {
    const run = codexArgv("codex", { model: CROSS_VENDOR.astra!, effort: "high", sandbox: "read-only", outputSchema: "/s.json" }, join(dir, "f"), dir, dir, join(dir, "t"), null);
    const resume = codexResumeArgv("codex", { model: CROSS_VENDOR.astra!, sandbox: "read-only" }, "00000000-0000-0000-0000-000000000000", join(dir, "f"), dir, dir, join(dir, "t"), null);
    const inference = codexInferenceArgv("codex", CROSS_VENDOR.astra!, join(dir, "f"), dir, ["/i.png"], "high");
    const research = researchArgv("codex", CROSS_VENDOR.codexResearcher ?? CROSS_VENDOR.astra!, join(dir, "f"), dir);
    const agy = [...agyArgv("gemini-4-neon-high", "q", "worker", undefined, undefined, undefined, "00000000-0000-0000-0000-000000000000", "/s.json"), "--input-format"];
    const gemini = geminiArgv({ model: CROSS_VENDOR.neon!, sandbox: "read-only" }, [dir]);
    const config = [...new Set([...configOf(run), ...configOf(resume), ...configOf(inference), ...configOf(research)])];
    const featureArgs = [...inference.flatMap((a, i) => (a === "--disable" ? [inference[i + 1]!] : [])), ...config.filter((c) => c.startsWith("features.")).map((c) => c.slice(9).split("=")[0]!)];
    const efforts = [...new Set([...run, ...inference].flatMap((a) => a.match(/^model_reasoning_effort=(\w+)/)?.[1] ?? []))];
    return {
      flags: { "codex exec": [...new Set([...flagsOf(run.slice(2)), ...flagsOf(inference.slice(2)), ...flagsOf(research.slice(2))])], "codex exec resume": flagsOf(resume.slice(4)), agy: flagsOf(agy), gemini: flagsOf(gemini) },
      // The permission profile's own keys are checked in force before every run (profileRefusal), so they are not repeated here.
      codexConfig: config.filter((c) => !c.startsWith("features.") && !c.startsWith("permissions.") && !c.startsWith("default_permissions")),
      codexFeatures: [...new Set([...featureArgs, ...WORKER_FEATURES_OFF, ...CODEX_TEXT_ONLY_FEATURES_OFF])],
      codexEfforts: efforts.map((effort) => ({ model: CROSS_VENDOR.astra!, effort })),
      agyModels: [...["neon", "carbon"].map((k) => CROSS_VENDOR[k]!).filter(Boolean), ...Object.values(BUILD_ORCHESTRATOR)],
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The flags a CLI's help text lists, the short and long forms both. Pure. */
export function helpFlags(help: string): Set<string> {
  const out = new Set<string>();
  for (const m of help.matchAll(/(?:^|[\s,])(--?[A-Za-z][A-Za-z0-9-]*)/gm)) out.add(m[1]!);
  return out;
}

/** The features `codex features list` names and has not removed. Pure. */
export function liveFeatures(list: string): Set<string> {
  const out = new Set<string>();
  for (const line of list.split("\n")) { const m = line.match(/^([a-z0-9_]+)\s+(.+?)\s+(true|false)\s*$/); if (m && m[2]!.trim() !== "removed") out.add(m[1]!); }
  return out;
}

/** The reasoning efforts `codex debug models` lists for each model. Pure. */
export function liveEfforts(json: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  try { for (const m of (JSON.parse(json) as { models?: { slug: string; supported_reasoning_levels?: { effort: string }[] }[] }).models ?? []) out.set(m.slug, new Set((m.supported_reasoning_levels ?? []).map((l) => l.effort))); } catch { /* checked by the caller */ }
  return out;
}

export interface Live { help: Record<Cli, string>; features: string; models: string; agyModels: string; refusedConfig: Set<string> }

/** Every way what we pass differs from what the CLIs offer; empty when the contract holds. Pure over its inputs. */
export function breaches(p: Passed, live: Live): string[] {
  const out: string[] = [];
  for (const cli of Object.keys(p.flags) as Cli[]) {
    if (!live.help[cli].trim()) { out.push(`${cli}: no help text (is it installed?)`); continue; }
    const have = helpFlags(live.help[cli]);
    for (const f of p.flags[cli]) if (!have.has(f)) out.push(`${cli}: the flag ${f} we pass is not in its help`);
  }
  const feats = liveFeatures(live.features);
  if (!feats.size) out.push("codex features list: no features read");
  else for (const f of p.codexFeatures) if (!feats.has(f)) out.push(`codex: the feature ${f} we turn off is gone or removed`);
  for (const c of p.codexConfig) if (live.refusedConfig.has(c)) out.push(`codex: the setting ${c} we pass is refused`);
  const efforts = liveEfforts(live.models);
  for (const { model, effort } of p.codexEfforts) if (!efforts.get(model)?.has(effort)) out.push(`codex: ${model} does not list the effort ${effort}`);
  const ids = parseCatalog(live.agyModels);
  if (!ids.length) out.push("agy models: no model list read");
  else for (const m of p.agyModels) if (!planModelFor(m, "high", ids)) out.push(`agy: the plan no longer serves ${m}`);
  return out;
}

/** The installed CLIs' answers, each run with an empty codex home so no config of ours colours them. */
export function readLive(p: Passed): Live {
  const home = mkdtempSync(join(tmpdir(), "harness-contract-home-"));
  const env = { ...process.env, CODEX_HOME: home };
  const run = (cmd: string, args: string[]) => { const r = spawnSync(cmd, args, { encoding: "utf8", env, timeout: 60_000 }); return `${r.stdout ?? ""}${r.stderr ?? ""}`; };
  try {
    const cached = readCatalog(join(process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? "", ".cache"), "lifeos-agy-catalog"));
    return {
      help: { "codex exec": run("codex", ["exec", "--help"]), "codex exec resume": run("codex", ["exec", "resume", "--help"]), agy: run("agy", ["--help"]), gemini: run("gemini", ["--help"]) },
      features: run("codex", ["features", "list"]),
      models: (() => { const r = spawnSync("codex", ["debug", "models"], { encoding: "utf8", env, timeout: 60_000 }); return r.stdout ?? ""; })(),
      agyModels: cached ? cached.ids.map((id) => `${id}\tx`).join("\n") : "",
      refusedConfig: new Set(p.codexConfig.filter((value) => spawnSync("codex", ["-c", value, "features", "list"], { env, timeout: 60_000 }).status !== 0)),
    };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const p = passed(), found = breaches(p, readLive(p));
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ok: !found.length, breaches: found, passed: p }));
  else console.log(found.length ? `Harness contract broken:\n${found.map((b) => `- ${b}`).join("\n")}` : "Harness contract holds: every flag, setting, feature, effort and plan model our launchers pass is offered.");
  process.exit(found.length ? 1 : 0);
}

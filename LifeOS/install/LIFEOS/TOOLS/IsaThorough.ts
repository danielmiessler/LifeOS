#!/usr/bin/env bun
/**
 * IsaThorough.ts — how thoroughly an ISA articulates its ideal state, as a 0–10 score with every gap phrased as a question.
 *
 * ISAFormat § Thoroughness. The scorer is lib/IsaThoroughness.ts;
 * `IsaAlign.ts status` reads the same score, so a non-complete ISA below its bar owes a `deepen` Discuss round.
 *
 *   score <isa> [--json] [--judge] [--write]
 *       The deterministic score over coverage, precision, accuracy, coherence and unknowns, its bar
 *       (7.0 project and system, 5.0 task) and the gaps. `--judge` adds the Assay judgment-layer pass
 *       (caller `isa-thoroughness`, shadow: reported beside the score, never changing it) when the code
 *       checks found a ladder and criteria and the caller has a configured budget. `--write` sets the
 *       frontmatter `thoroughness:` key and nothing else.
 *   gate <isa> [--json]
 *       Development Build's first move. Exit 1 when a project or system ISA scores below its bar with no
 *       `discuss skipped` Decisions row dated today or later; exit 0 otherwise (task ISAs are advisory).
 *   sweep [--scope project|system|task] [--event] [--json]
 *       Scores every ISA in scope the bar applies to, thinnest first. `--event` writes one Replay event.
 *
 * Exit codes: 0 ok · 1 below the bar (gate) · 2 bad input.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { getClaudeDir } from "./Paths";
import { loadLifeosConfig } from "./LifeosConfig";
import { invariant } from "./Invariant";
import { discover, type Scope } from "./IsaLadder";
import { latestSkip } from "./IsaAlign";
import { isaBody } from "./lib/IsaClaims";
import { scoreText, type Thoroughness } from "./lib/IsaThoroughness";
import { redactState, type Questions } from "../ASSAY/Engine";

export const CALLER = "isa-thoroughness";

/** The judged questions, or null when the code checks gate them off (no ladder or no criteria to judge). */
export function judgedQuestionsFor(t: Thoroughness, text: string): Questions | null {
  if (t.criteria === 0 || !/^###\s+L3\b/m.test(text)) return null;
  return {
    covered: {
      type: "score",
      instructions: "Read the ISA. How much of what its Ideal State ladder (L3, L2, L1) promises do its criteria actually test?",
      criteria: ["Little of it", "About half", "Most of it", "All of it, with nothing promised left untested"],
    },
    contradiction: {
      type: "noul",
      instructions: "Does any part of this ISA contradict another part: the ladder against the criteria, a Decisions row against the prose, or two criteria against each other?",
      criteria: { true: "At least one contradiction is present", false: "The parts agree" },
    },
    buildable: {
      type: "score",
      instructions: "Could an engineer who never met the author build the right thing from this ISA alone, without guessing what done means?",
      criteria: ["No, it is mostly guesswork", "Only with many guesses", "With a few guesses", "Yes, done is unambiguous"],
    },
  };
}

/** The same ISA text with the frontmatter `thoroughness:` key set; the body bytes are unchanged. */
export function withStamp(text: string, t: Thoroughness, date: string): string {
  const stamp = `thoroughness: "${t.score}/10 (bar ${t.bar.toFixed(1)}, ${date})"`;
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  invariant(!!m, "IsaThorough: an ISA without frontmatter cannot be stamped");
  const fm = m![1]!;
  const next = /^thoroughness:.*$/m.test(fm) ? fm.replace(/^thoroughness:.*$/m, () => stamp) : `${fm}\n${stamp}`;
  const out = text.replace(m![0], () => m![0].replace(fm, () => next));
  invariant(isaBody(out) === isaBody(text), "IsaThorough: stamping changed the ISA body");
  return out;
}

export interface GateResult { pass: boolean; score: number; bar: number; reason: string }
export function gateText(text: string, path: string, today: string): GateResult {
  const t = scoreText(text, path);
  if (!t.applies) return { pass: true, score: t.score, bar: t.bar, reason: "complete, frozen, or an archived task ISA" };
  if (t.score >= t.bar) return { pass: true, score: t.score, bar: t.bar, reason: "at or above the bar" };
  if (t.scale === "task") return { pass: true, score: t.score, bar: t.bar, reason: "task ISA below the bar: advisory" };
  const skip = latestSkip(text);
  if (skip && skip >= today) return { pass: true, score: t.score, bar: t.bar, reason: `discuss skipped ${skip}` };
  return { pass: false, score: t.score, bar: t.bar, reason: `${t.score}/10 below the ${t.bar.toFixed(1)} bar: run Skill("ISA","discuss <isa>") in deepen mode, or log "discuss skipped" in Decisions` };
}

export interface SweepRow { path: string; score: number; bar: number; scale: string; top: string }

/** A short human name for an ISA: its folder under the projects or config root, segments joined by " › ".
 *  Never one long slash-joined run, which Replay refuses as credential-shaped (a 48+ character run). */
export function isaLabel(path: string): string {
  let projectsDir = "";
  try { projectsDir = loadLifeosConfig().paths.projectsDir; } catch { /* No configured projects root. */ }
  const full = resolve(path);
  // Every configured project root, not only the first, so ISAs under a second root keep short names too.
  const projectRoots = (process.env.LIFEOS_PROJECT_ROOTS ?? "").split(":").map((p) => p.trim()).filter(Boolean);
  const roots = [projectsDir, ...projectRoots, getClaudeDir(), homedir()].filter(Boolean).map(root => `${resolve(root)}/`);
  const prefix = roots.find(root => full.startsWith(root));
  const rel = (prefix ? full.slice(prefix.length) : path).replace(/\/?ISA\.md$/, "");
  return rel.split("/").filter(Boolean).join(" › ") || "ISA";
}
export function sweepEvent(rows: SweepRow[], scope: string, date: string) {
  const thin = rows.filter((r) => r.score < r.bar);
  const list = thin.slice(0, 10).map((r) => `${isaLabel(r.path)} ${r.score}/10 (${r.top})`).join("; ");
  return {
    id: randomUUID(), source: "isa-thoroughness", ts: new Date().toISOString(), kind: "infra" as const,
    severity: thin.length ? ("low" as const) : ("info" as const),
    title: thin.length ? `${thin.length} of ${rows.length} ${scope} ISAs are below the thoroughness bar` : `All ${rows.length} ${scope} ISAs meet the thoroughness bar`,
    summary: thin.length ? `Thinnest first: ${list}. Each owes a Discuss deepen round (Skill("ISA","discuss <isa>")).` : "No Discuss round owed on thoroughness.",
    ref: null, url: null, privacy_class: "personal" as const, dedup_key: `isa-thoroughness:${scope}:${date}`,
  };
}

function today(): string { return new Date().toLocaleDateString("en-CA"); }
function readIsa(p: string): string {
  if (!existsSync(p)) { console.error(`IsaThorough: no such file ${p}`); process.exit(2); }
  return readFileSync(p, "utf8");
}

function printScore(path: string, t: Thoroughness, judged?: unknown): void {
  console.log(`${path}: ${t.score}/10 (bar ${t.bar.toFixed(1)}, ${t.scale}${t.applies ? "" : ", not held to the bar"})`);
  console.log("  " + Object.entries(t.dimensions).map(([d, v]) => `${d} ${Math.round(v * 100)}%`).join(" · "));
  for (const g of t.gaps) console.log(`  - ${g.dimension}: ${g.text}`);
  if (judged) console.log(`  judged (shadow): ${JSON.stringify(judged)}`);
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const json = rest.includes("--json");
  const target = rest.find((a) => !a.startsWith("--") && !["project", "system", "task"].includes(a));
  if (cmd === "score" && target) {
    const text = readIsa(target);
    const t = scoreText(text, target);
    let judged: Record<string, unknown> | undefined;
    if (rest.includes("--judge")) {
      const q = judgedQuestionsFor(t, text);
      if (!q) judged = { skipped: "code checks found no ladder or no criteria" };
      else {
        try {
          const { judge, loadCallers } = await import("../ASSAY/Assay.ts");
          const caller = loadCallers()[CALLER];
          const budget = caller?.budget;
          invariant(
            caller?.mode === "shadow" && caller.kind !== "product" && budget &&
            Number.isInteger(budget.calls_per_day) && budget.calls_per_day > 0 &&
            Number.isInteger(budget.tokens_per_day) && budget.tokens_per_day > 0,
            `assay-callers.json must register "${CALLER}" as a shadow judge with a positive budget for calls and tokens per day`,
          );
          const r = await judge(redactState(text), q, { caller: CALLER });
          judged = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.answer]));
        } catch (e) { judged = { unavailable: (e as Error).message }; }
      }
    }
    if (rest.includes("--write")) writeFileSync(target, withStamp(text, t, today()));
    if (json) console.log(JSON.stringify({ path: target, ...t, ...(judged ? { judged } : {}) }));
    else printScore(target, t, judged);
    return 0;
  }
  if (cmd === "gate" && target) {
    const g = gateText(readIsa(target), target, today());
    if (json) console.log(JSON.stringify({ path: target, ...g }));
    else console.log(`${g.pass ? "PASS" : "BELOW BAR"} ${target}: ${g.reason}`);
    return g.pass ? 0 : 1;
  }
  if (cmd === "sweep") {
    const at = rest.indexOf("--scope");
    const scope = (at >= 0 ? rest[at + 1] : "project") as Scope;
    if (!["project", "system", "task"].includes(scope)) { console.error("IsaThorough: --scope must be project, system or task"); return 2; }
    const unreadable: string[] = [];
    const rows: SweepRow[] = [];
    const seen = new Set<string>();
    for (const p of discover(scope, unreadable)) {
      // Resolve aliases so a project reached by two paths is scored once.
      let real = p;
      try { real = realpathSync(p); } catch { /* unreadable below */ }
      if (seen.has(real)) continue;
      seen.add(real);
      let text: string;
      try { text = readFileSync(p, "utf8"); } catch { unreadable.push(p); continue; }
      const t = scoreText(text, p);
      if (!t.applies) continue;
      rows.push({ path: p, score: t.score, bar: t.bar, scale: t.scale, top: t.gaps[0]?.text ?? "no gaps" });
    }
    rows.sort((a, b) => a.score - b.score);
    if (rest.includes("--event")) {
      const { writeEvent } = await import("../REPLAY/index.ts");
      const r = writeEvent(sweepEvent(rows, scope, today()));
      if (!r.ok) { console.error(`IsaThorough: event refused: ${r.refused}`); return 2; }
    }
    const thin = rows.filter((r) => r.score < r.bar).length;
    if (json) console.log(JSON.stringify({ ok: true, scope, scored: rows.length, thin, unreadable: unreadable.length, rows }));
    else {
      console.log(`${rows.length} ${scope} ISAs scored, ${thin} below the bar${unreadable.length ? `, ${unreadable.length} unreadable` : ""}`);
      for (const r of rows) console.log(`  ${r.score < r.bar ? "✗" : "✓"} ${r.score.toFixed(1)}  ${r.path.replace(homedir(), "~")}  ${r.score < r.bar ? r.top : ""}`);
    }
    return 0;
  }
  console.error("usage: IsaThorough.ts score <isa> [--json] [--judge] [--write] | gate <isa> [--json] | sweep [--scope project|system|task] [--event] [--json]");
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

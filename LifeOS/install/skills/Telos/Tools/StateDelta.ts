#!/usr/bin/env bun
/**
 * StateDelta — the view of the Loop's whole-picture comparison: the whole TELOS ideal state against current state,
 * plus the measured targets with their numbers, as a terminal summary, JSON, or a self-contained page.
 *
 *   bun skills/Telos/Tools/StateDelta.ts                     terminal summary
 *   bun skills/Telos/Tools/StateDelta.ts --json              the data the summary is drawn from
 *   bun skills/Telos/Tools/StateDelta.ts --html <out.html>   also writes the visual page
 *   bun skills/Telos/Tools/StateDelta.ts --fresh             have the Loop judge every item again
 *
 * The comparison itself is the Loop's (`LIFEOS/LOOP/Items.ts`, LoopSystem.md § The whole-picture comparison): this
 * file holds no judge. It reads the measured targets from the latest reconcile (`IdealState.ts gap --json`) and the
 * live IDEAL_STATE rows, and renders. Writes only the --html file; the Loop writes its own cache and Replay row.
 *
 * Exit: 0 ok · 2 usage.
 *
 * @version 1.2.0.0
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { allRows, isNumericMeasure, type Row } from "../../../LIFEOS/IDEALSTATE/Rows";
import { cleanQuote, itemsSafe, labelOf, type Domain, type Verdict } from "../../../LIFEOS/LOOP/Items";

const LIFEOS = join(import.meta.dir, "..", "..", "..", "LIFEOS");
const IDEAL_DIR = join(LIFEOS, "USER", "TELOS", "IDEAL_STATE");
const IDEALSTATE_CLI = join(LIFEOS, "IDEALSTATE", "IdealState.ts");

export type { Domain, Verdict };
export interface Target {
  id: string; label: string;
  value: number | null; baseline: number | null; target: number; by: string; unit: string;
  progress: number | null; tier: string | null; next: string | null;
  /** The live target differs from the one the last reconcile used, so its tier may be out of date. */
  targetChangedSinceReconcile: boolean;
}
export interface Delta {
  generatedAt: string; reconcileAt: string | null; currentStateUpdated: string | null; idealStateUpdated: string | null;
  domains: Domain[]; targets: Target[];
  totals: { items: number; have: number; partial: number; missing: number; unknown: number; unjudged: number; pct: number | null; engineCalls: number };
  problems: string[];
}

export function unitOf(path: string): string {
  if (/sleep_h|hours/.test(path)) return "h";
  if (/hrv/.test(path)) return "ms";
  if (/rhr|_hr_|heart/.test(path)) return "bpm";
  if (/steps/.test(path)) return "steps";
  if (/pct|percent/.test(path)) return "%";
  if (/kg|weight/.test(path)) return "kg";
  return "";
}

/** Share of the way from baseline to target, 0..1; null when it cannot be known. */
export function progressOf(value: number | null, baseline: number | null, target: number): number | null {
  if (value === null || baseline === null || baseline === target) return value === null ? null : value === target ? 1 : null;
  return Math.max(0, Math.min(1, (value - baseline) / (target - baseline)));
}

interface GapRow { key: string; value: number | null; target: number; baseline: number | null; tier?: string; next_move?: { text?: string } }
interface GapJson { generated_at?: string; rows?: GapRow[] }

function measuredTargets(): { targets: Target[]; reconcileAt: string | null } {
  let gap: GapJson = {};
  try {
    gap = JSON.parse(execFileSync("bun", [IDEALSTATE_CLI, "gap", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  } catch { gap = {}; } // no reconcile yet: targets show without values, never invented ones
  const byId = new Map((gap.rows ?? []).map((r) => [r.key, r] as const));
  const rows: Row[] = existsSync(IDEAL_DIR) ? allRows(IDEAL_DIR) : [];
  const targets = rows
    .filter((r) => r.type === "target" && r.measure && isNumericMeasure(r.measure))
    .map((r) => {
      const m = r.measure as { path: string; target: number; by: string };
      const g = r.id ? byId.get(r.id) : undefined;
      const value = g?.value ?? null, baseline = g?.baseline ?? null;
      return {
        id: r.id ?? r.key, label: labelOf(r.text), value, baseline, target: m.target, by: m.by, unit: unitOf(m.path),
        progress: progressOf(value, baseline, m.target), tier: g?.tier ?? null, next: g?.next_move?.text ?? null,
        targetChangedSinceReconcile: g !== undefined && g.target !== m.target,
      };
    });
  return { targets, reconcileAt: gap.generated_at ?? null };
}

export async function gather(fresh = false): Promise<Delta> {
  const r = await itemsSafe({ fresh });
  const { targets, reconcileAt } = measuredTargets();
  return {
    generatedAt: r.now, reconcileAt, currentStateUpdated: r.currentStateUpdated, idealStateUpdated: r.idealStateUpdated,
    domains: r.domains, targets,
    totals: { ...r.totals, engineCalls: r.calls },
    problems: r.problems,
  };
}

// ── rendering ────────────────────────────────────────────────────────────────

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const fmt = (n: number | null, unit = "") => n === null ? "—" : `${Number.isInteger(n) ? n : n.toFixed(1)}${unit ? ` ${unit}` : ""}`;
const bar = (p: number | null, w = 12) => p === null ? "·".repeat(w) : "█".repeat(Math.round(p * w)).padEnd(w, "░");
/** Clock time in the principal's zone (TZ env, set from the location service) as HH:mm. */
const hhmm = (iso: string | null) => iso === null ? "—" : new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
const day = (iso: string) => new Date(iso).toLocaleDateString("en-CA");
const counts = (d: { have: number; partial: number; missing: number; unknown: number; unjudged: number }) =>
  [`${d.have} have`, `${d.partial} partial`, `${d.missing} missing`, d.unknown ? `${d.unknown} unknown` : "", d.unjudged ? `${d.unjudged} unjudged` : ""].filter(Boolean).join(" · ");

export function terminal(d: Delta): string {
  const L: string[] = [];
  const T = d.totals;
  L.push(`State delta · ${day(d.generatedAt)} ${hhmm(d.generatedAt)}`);
  L.push(`Whole TELOS: the record shows you ${T.pct === null ? "—" : `${T.pct}%`} of the way · ${T.items} ideal items · ${counts(T)}`);
  if (T.unknown) L.push(`${T.unknown} items have nothing in the current state about them, so they count as not yet shown`);
  L.push("");
  L.push("Domain              Now  Toward ideal   Items");
  for (const x of d.domains) {
    L.push(`${x.name.padEnd(17).slice(0, 17)} ${(x.pct === null ? "—" : `${x.pct}%`).padStart(5)}  ${bar(x.pct === null ? null : x.pct / 100)}   ${counts(x)}`);
  }
  const tr = d.domains.filter((x) => x.tracked);
  if (tr.length) L.push(`Also tracked by status rows: ${tr.map((x) => `${x.name} ${x.tracked!.have + x.tracked!.partial + x.tracked!.missing} rows (${x.tracked!.have} have · ${x.tracked!.partial} partial · ${x.tracked!.missing} missing)`).join("; ")}`);
  if (d.targets.length) {
    L.push("");
    L.push(`Measured targets (values from the ${hhmm(d.reconcileAt)} reconcile)`);
    for (const t of d.targets) {
      const tier = t.targetChangedSinceReconcile ? "Target changed" : cap(t.tier ?? "—");
      const label = t.label.length > 30 ? `${t.label.slice(0, 29)}…` : t.label;
      L.push(`${label.padEnd(30)} ${fmt(t.value, t.unit).padStart(9)} → ${fmt(t.target, t.unit).padEnd(9)} ${bar(t.progress, 10)} ${(t.progress === null ? "—" : `${Math.round(t.progress * 100)}%`).padStart(4)}  ${tier}`);
    }
  }
  L.push("");
  L.push(`Judged through Assay (${T.engineCalls ? `${T.engineCalls} of ${d.domains.length} domains judged now` : "all cached, nothing changed"}) · current state written ${d.currentStateUpdated ?? "—"}`);
  return L.join("\n");
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
/** Inline markdown the ideal lines use: *italic* and **bold**, after escaping. */
const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\*(.+?)\*/g, "<i>$1</i>");
const MARK: Record<Verdict, string> = { have: "Have", partial: "Partial", missing: "Missing", unknown: "Unknown", unjudged: "Unjudged" };

export function html(d: Delta): string {
  const T = d.totals;
  const ring = (pct: number | null, size: number) => {
    const r = size / 2 - 7, c = 2 * Math.PI * r, p = (pct ?? 0) / 100;
    return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
      <circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="ring-bg"/>
      <circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="ring-fg" stroke-dasharray="${(c * p).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 ${size / 2} ${size / 2})"/></svg>`;
  };
  const stack = (x: { have: number; partial: number; missing: number; unknown: number; unjudged: number }) =>
    `<div class="stack">${(["have", "partial", "missing", "unknown", "unjudged"] as const).map((k) => x[k] ? `<span class="${k}" style="flex:${x[k]}"></span>` : "").join("")}</div>`;

  const domains = d.domains.map((x) => `<article class="domain">
    <header>
      <div class="dring">${ring(x.pct, 76)}<span>${x.pct === null ? "—" : `${x.pct}%`}</span></div>
      <div class="dhead"><h3>${esc(x.name)}</h3>${stack(x)}<p class="legend">${esc(counts(x))}</p></div>
    </header>
    ${x.tracked ? `<p class="tracked">Also tracked: <b>${x.tracked.have + x.tracked.partial + x.tracked.missing}</b> status rows · ${x.tracked.have} have · ${x.tracked.partial} partial · ${x.tracked.missing} missing</p>` : ""}
    <ul>${x.items.map((i) => `<li class="v-${i.verdict}">
      <span class="mark">${MARK[i.verdict]}</span>
      <div><p class="ideal">${inline(i.ideal)}</p>${i.evidence ? `<p class="ev">Now: ${inline(i.evidence.split(" · ").map(cleanQuote).join(" · "))}</p>` : `<p class="ev none">${i.verdict === "unjudged" ? "Not judged this run" : i.verdict === "unknown" ? (i.rejected ? "Unknown: the judge’s quote didn’t match the current state word for word" : "Nothing in the current state speaks to this yet") : "No quote from the current state held up word for word"}</p>`}${i.gap ? `<p class="gapl">Gap: ${esc(i.gap)}</p>` : ""}</div>
    </li>`).join("")}</ul>
  </article>`).join("\n");

  const targets = d.targets.map((t) => {
    const p = t.progress === null ? null : Math.round(t.progress * 100);
    const tier = t.targetChangedSinceReconcile ? "Target changed" : cap(t.tier ?? "Unknown");
    return `<article class="tgt tier-${esc((t.tier ?? "unknown").replace(/[^a-z-]/g, ""))}">
      <div class="tgt-head"><h4>${esc(t.label)}</h4><span class="pill">${esc(tier)}</span></div>
      <div class="tgt-nums"><span class="now">${esc(fmt(t.value, t.unit))}</span><span class="arrow">→</span><span class="goal">${esc(fmt(t.target, t.unit))}</span></div>
      <div class="lane"><span class="lfill" style="width:${p ?? 0}%"></span><span class="dot" style="left:${p ?? 0}%"></span></div>
      <div class="lane-ends"><span>Start ${esc(fmt(t.baseline, t.unit))}</span><span>${p === null ? "Unknown" : `${p}%`}</span><span>by ${esc(t.by)}</span></div>
    </article>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>State Delta</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,600;12..96,800&family=Space+Mono:wght@400;700&display=swap" rel="stylesheet">
<style>
:root{--bg:#0b1220;--bg2:#111a2e;--card:#16213a;--line:#24324f;--ink:#e8edf7;--dim:#8b9bb8;--accent:#5eead4;--ideal:#fbbf24;--have:#34d399;--partial:#fbbf24;--missing:#f87171;--unknown:#475569;--unjudged:#334155}
*{box-sizing:border-box}html,body{margin:0}
body{background:radial-gradient(1200px 600px at 50% -200px,#1e2b55 0%,var(--bg) 60%) fixed,var(--bg);color:var(--ink);font:16px/1.5 "Bricolage Grotesque",system-ui,sans-serif;padding:48px 16px 64px}
main{max-width:1240px;margin:0 auto}
.hero{display:grid;grid-template-columns:auto 1fr;gap:36px;align-items:center;max-width:980px;margin:0 auto 44px}
.hring{position:relative;width:200px;height:200px}.hring span{position:absolute;inset:0;display:grid;place-items:center;font-weight:800;font-size:52px}
.hring small{display:block;font:400 12px "Space Mono",monospace;color:var(--dim);letter-spacing:.12em;text-transform:uppercase;margin-top:-6px}
.ring-bg{fill:none;stroke:#1a2540;stroke-width:12}.ring-fg{fill:none;stroke:var(--accent);stroke-width:12;stroke-linecap:round}
.eyebrow{font:700 12px/1 "Space Mono",monospace;letter-spacing:.2em;text-transform:uppercase;color:var(--accent)}
.hero h1{font-weight:800;font-size:clamp(34px,5.4vw,60px);line-height:1.02;margin:12px 0 12px;letter-spacing:-.02em}
.hero p{color:var(--dim);margin:0}
.hero .stack{height:10px;margin:18px 0 8px}
.legend{font:400 12px "Space Mono",monospace;color:var(--dim);margin:6px 0 0}
h2{font-weight:600;font-size:14px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);text-align:center;margin:48px 0 18px}
.domains{columns:2 520px;column-gap:18px}
.domain{break-inside:avoid;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:20px 20px 8px;margin:0 0 18px}
.domain header{display:flex;gap:16px;align-items:center;margin-bottom:12px}
.dring{position:relative;width:76px;height:76px;flex:none}.dring span{position:absolute;inset:0;display:grid;place-items:center;font-weight:800;font-size:19px}
.dhead{flex:1;min-width:0}.dhead h3{margin:0 0 8px;font-size:22px;font-weight:600}
.stack{display:flex;height:7px;border-radius:999px;overflow:hidden;gap:2px;background:#0d1526}
.stack .have{background:var(--have)}.stack .partial{background:var(--partial)}.stack .missing{background:var(--missing)}.stack .unknown{background:var(--unknown)}.stack .unjudged{background:var(--unjudged)}
.domain ul{list-style:none;margin:0;padding:0}
.domain li{display:grid;grid-template-columns:78px 1fr;gap:12px;padding:12px 0;border-top:1px solid var(--line)}
.mark{font:700 10px "Space Mono",monospace;letter-spacing:.08em;text-transform:uppercase;padding:5px 0;border-radius:6px;text-align:center;align-self:start}
.v-have .mark{background:#0f2e24;color:var(--have)}.v-partial .mark{background:#2a2410;color:var(--partial)}.v-missing .mark{background:#2e1a1a;color:var(--missing)}
.v-unknown .mark,.v-unjudged .mark{background:#1c2336;color:var(--dim)}
.ideal{margin:0;font-size:15px;line-height:1.45}
.ev{margin:6px 0 0;font-size:13px;color:var(--dim);border-left:2px solid var(--line);padding-left:10px}
.v-have .ev{border-color:#1f5c48}.v-partial .ev{border-color:#5c4a1a}.v-missing .ev{border-color:#5c2828}
.ev.none{font-style:italic;border-color:transparent;padding-left:0}
.tracked{margin:0 0 10px;padding:8px 12px;border-radius:10px;background:#0f1729;font:400 12px "Space Mono",monospace;color:var(--dim)}.tracked b{color:var(--ink)}
.gapl{margin:6px 0 0;font:400 12px "Space Mono",monospace;color:#a5b4cf}
.targets{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}
.tgt{background:linear-gradient(180deg,var(--card),var(--bg2));border:1px solid var(--line);border-radius:18px;padding:20px}
.tgt-head{display:flex;justify-content:space-between;align-items:center;gap:12px}
.tgt h4{margin:0;font-size:17px;font-weight:600}
.pill{font:700 11px "Space Mono",monospace;text-transform:uppercase;letter-spacing:.08em;padding:5px 10px;border-radius:999px;background:#1c2336;color:var(--dim);white-space:nowrap}
.tier-on-track .pill{background:#0f2e24;color:var(--have)}.tier-drift .pill,.tier-needs-input .pill{background:#2e1a1a;color:var(--missing)}
.tgt-nums{display:flex;align-items:baseline;gap:10px;margin:14px 0 12px}
.now,.goal{font-weight:800;font-size:28px}.goal{color:var(--ideal)}.arrow{color:var(--dim);font-size:20px}
.lane{position:relative;height:10px;border-radius:999px;background:#0d1526}
.lfill{position:absolute;inset:0 auto 0 0;border-radius:999px;background:linear-gradient(90deg,#1d4ed8,var(--accent))}
.dot{position:absolute;top:50%;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:var(--ink);border:4px solid var(--accent)}
.lane-ends{display:flex;justify-content:space-between;gap:8px;font:400 12px "Space Mono",monospace;color:var(--dim);margin-top:10px}
footer{text-align:center;color:var(--unknown);font:400 12px "Space Mono",monospace;margin-top:44px}
@media (max-width:640px){.hero{grid-template-columns:1fr;justify-items:center;text-align:center}.hring{width:160px;height:160px}.hring svg{width:160px;height:160px}.domain li{grid-template-columns:1fr;gap:6px}.mark{justify-self:start;padding:4px 8px}}
</style></head>
<body><main>
<section class="hero">
  <div class="hring">${ring(T.pct, 200)}<span><span>${T.pct === null ? "—" : `${T.pct}%`}<small>of the way</small></span></span></div>
  <div>
    <div class="eyebrow">State delta · whole TELOS</div>
    <h1>Where you are vs. your ideal state</h1>
    <p>Every item you wrote in your ideal state, checked against everything your current state records. An item the current state says nothing about counts as not yet shown.</p>
    ${stack(T)}
    <p class="legend">${T.items} items · ${esc(counts(T))}</p>
  </div>
</section>
<section class="domains">${domains}</section>
${d.targets.length ? `<h2>Measured targets</h2><section class="targets">${targets}</section>` : ""}
<footer>${esc(day(d.generatedAt))} ${esc(hhmm(d.generatedAt))} · verdicts judged by Assay against the current state written ${esc(d.currentStateUpdated ?? "—")} · measured values from the ${esc(hhmm(d.reconcileAt))} reconcile</footer>
</main></body></html>`;
}

// ── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const args = process.argv.slice(2);
  const known = new Set(["--json", "--html", "--fresh", "--help", "-h"]);
  const htmlAt = args.indexOf("--html");
  const bad = args.filter((a, i) => !known.has(a) && i !== htmlAt + 1);
  const usage = "usage: StateDelta.ts [--json] [--html <out.html>] [--fresh]";
  if (args.includes("--help") || args.includes("-h")) { console.log(usage); process.exit(0); }
  if (bad.length || (htmlAt >= 0 && !args[htmlAt + 1])) { console.error(usage); process.exit(2); }
  const d = await gather(args.includes("--fresh"));
  if (d.problems.length) console.error(`StateDelta: the Loop reported ${d.problems.length} problem(s): ${d.problems.join("; ")}`);
  if (htmlAt >= 0) {
    const out = resolve(args[htmlAt + 1]!);
    if (!existsSync(dirname(out))) { console.error(`StateDelta: no directory ${dirname(out)}`); process.exit(2); }
    writeFileSync(out, html(d));
  }
  console.log(args.includes("--json") ? JSON.stringify(d, null, 2) : terminal(d));
}

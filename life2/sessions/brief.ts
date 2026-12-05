/**
 * The project brief and the next prompt: plain text a chat-only agent reads before it starts a step.
 *
 * Port of the reference ledger implementation's brief and next-prompt texts, with the same wording, except:
 *  - the state file path starts with the projects folder, so it resolves from the USER root;
 *  - RECENT WORK lists per-computer session counts by agent instead of session titles (Life2 keeps no titles);
 *  - the next prompt is per project step, not per session, so it names the step and the project's sessions.
 * Only this project's evidence enters the text. Pure: the caller passes `today`.
 */
import type { Evidence, Ledger } from "./ledger.ts";
import { dayOf, toolLabel, toolOf } from "./flags.ts";
import { DEFAULT_PROJECTS_REL, KNOWN_AGENTS, type Project } from "./projects.ts";
import { isClientSensitive } from "./registry.ts";

export const BRIEF_START = "--- PROJECT BRIEF ---";
export const BRIEF_END = "--- END BRIEF ---";
const MAX_LINES = 40;
const RECENT_MAX = 8;
const MAX_PROMPT = 1600;
const SYMBOLS: Record<string, string> = { done: "✓ ", doing: "▶ ", todo: "○ ", blocked: "✖ " };
const NO_LADDER = "none defined yet ([FILL-IN: milestone ladder])";
const FLAG_LABELS: Record<string, string> = { parallel_work: "Parallel work", repeat_start: "Repeat start", state_drift: "State drift" };
const TAG_RE = /\[(M-[A-Z]{2,4}-\d{2,})\]/g;
const AGENTS = `<${KNOWN_AGENTS.join(" | ")}>`;

/** One line: whitespace collapsed, optionally cut to `limit` characters with "...". */
function clean(text: string | null | undefined, limit?: number): string {
  const out = String(text ?? "").split(/\s+/).filter(Boolean).join(" ");
  const chars = [...out];
  if (limit && chars.length > limit) return chars.slice(0, limit - 3).join("").trimEnd() + "...";
  return out;
}

type Touch = { date: string | null; label: string | null };
const touch = (slot: Touch, date: string, label: string) => {
  if (date && (slot.date === null || date >= slot.date)) {
    slot.date = date;
    slot.label = label;
  }
};

function milestoneLines(p: Project, evidence: Evidence[]): string[] {
  const recent = evidence.filter((e) => e.source === "agentsview" || e.source === "github").flatMap((e) => e.per_project.find((x) => x.slug === p.slug)?.recent ?? []);
  const lines: string[] = [];
  for (const m of p.milestones) {
    if (m.status === "dropped") continue;
    let text = `  ${SYMBOLS[m.status] ?? "- "}${m.id}  ${m.stage}  ${clean(m.title, 100)}`;
    if (m.status === "done") text += m.date ? `  (done ${m.date})` : "  (done)";
    else if (m.status === "doing") {
      text += " — doing";
      const last: Touch = { date: null, label: null };
      for (const s of recent) if (s.milestones_confirmed.includes(m.id)) touch(last, dayOf(s.started_at), toolLabel(toolOf(s.agent)));
      for (const r of p.change_history) if ([...r.text.matchAll(TAG_RE)].some((x) => x[1] === m.id)) touch(last, r.date, r.agent);
      if (last.date) text += ` — last: ${last.label} ${last.date}`;
    } else if (m.status === "blocked") text += " — blocked";
    if (m.unverified) text += " [unverified]";
    lines.push(text);
  }
  return lines;
}

/**
 * Per computer: session counts by agent over the evidence window. A profile computer with no evidence file is not
 * tracked. "none" only when every computer was tracked.
 */
function recentLines(slug: string, evidence: Evidence[], ledger: Ledger): string[] {
  const silent = ledger.machines.filter((m) => !m.reporting && !evidence.some((e) => e.machine === m.machine));
  const all: Evidence[] = [
    ...evidence,
    ...silent.map((m): Evidence => ({ machine: m.machine, generated_at: "", source: "not tracked", per_project: [], unassigned: null, system: null })),
  ];
  if (!all.length) return ["  not tracked"];
  const sorted = all.sort((a, b) => (a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0));
  const lines: string[] = [];
  let total = 0;
  for (const e of sorted) {
    if (e.source !== "agentsview" && e.source !== "github") {
      lines.push(`  ${e.machine}: not tracked`);
      continue;
    }
    const recent = e.per_project.find((x) => x.slug === slug)?.recent ?? [];
    if (e.source === "github") {
      total += recent.length;
      const commits = recent.filter((r) => r.id.startsWith("commit:")).length;
      lines.push(`  ${e.machine}: ${commits} commit${commits === 1 ? "" : "s"}, ${recent.length - commits} pull request${recent.length - commits === 1 ? "" : "s"}`);
      continue;
    }
    total += recent.length;
    const counts = new Map<string, number>();
    for (const r of recent) counts.set(r.agent, (counts.get(r.agent) ?? 0) + 1);
    const mix = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([a, n]) => `${a} ${n}`);
    lines.push(`  ${e.machine}: ${recent.length} session${recent.length === 1 ? "" : "s"}${mix.length ? ` (${mix.join(", ")})` : ""}`);
  }
  if (total === 0 && sorted.every((e) => e.source === "agentsview" || e.source === "github")) return ["  none"];
  return lines;
}

/** The text/plain brief for one project, at most 40 lines. The state file is named from the USER root. */
export function renderBrief(p: Project, ledger: Ledger, evidence: Evidence[], today: string, recentDays: number, projectsRel: string = DEFAULT_PROJECTS_REL): string {
  const flags = (ledger.projects.find((x) => x.slug === p.slug)?.flags ?? []).filter((f) => f.project === p.slug);
  const msAll = milestoneLines(p, evidence);
  const ms0 = msAll.length ? msAll : [`  ${NO_LADDER}`];
  const actionsAll = p.next_actions.length ? p.next_actions.map((a, i) => `  ${i + 1}. ${clean(a, 160)}`) : ["  none listed"];
  const flagsAll = flags.length ? flags.map((f) => `  ${FLAG_LABELS[f.kind] ?? f.kind}: ${clean(f.detail, 200)}`) : ["  none"];
  const recentAll = recentLines(p.slug, evidence, ledger);
  const limits: Record<string, number> = { recent: RECENT_MAX, ms: ms0.length, actions: actionsAll.length, flags: flagsAll.length };

  const assemble = (): string[] => {
    const recent = recentAll.slice(0, limits.recent);
    const cut = (rows: string[], key: string): string[] => {
      let keep = rows.slice(0, Math.max(limits[key]!, 1));
      if (rows.length > keep.length) keep = [...keep.slice(0, -1), `  ... ${rows.length - keep.length + 1} more`];
      return keep;
    };
    return [
      BRIEF_START,
      `PROJECT: ${clean(p.name)} (${p.slug}) · state file ${projectsRel}/${p.slug}/PROJECT.md`,
      `STATUS: ${clean(p.current_status, 240) || "none recorded"}`,
      "MILESTONES", ...cut(ms0, "ms"),
      `RECENT WORK (${recentDays} days, all tools)`, ...(recent.length ? recent : ["  none"]),
      "FLAGS", ...cut(flagsAll, "flags"),
      "NEXT ACTIONS (from PROJECT.md)", ...cut(actionsAll, "actions"),
      "BEFORE YOU START: do not redo anything marked ✓ or ▶ without checking it first.",
      "WHEN YOU FINISH: end your final reply with a RECEIPT in exactly this format:",
      "  RECEIPT",
      `  project: ${p.slug}`,
      "  milestone: <milestone ID from the list above, or none>",
      `  agent: ${AGENTS}`,
      `  date: ${today}`,
      "  did: <one line, 300 characters or fewer>",
      "  status: <optional: milestone ID and new status, e.g. done>",
      BRIEF_END,
    ];
  };

  let lines = assemble();
  const shrink = ["recent", "actions", "ms", "flags"];
  while (lines.length > MAX_LINES) {
    const key = shrink.reduce((a, b) => (limits[b]! > limits[a]! ? b : a));
    if (limits[key]! <= 1) break;
    limits[key]!--;
    lines = assemble();
  }
  return lines.join("\n") + "\n";
}

/** A copyable prompt for the step in progress (first doing, else first todo), or null when there is none. */
export function nextPrompt(p: Project, ledger: Ledger): string | null {
  const pp = ledger.projects.find((x) => x.slug === p.slug);
  const s = pp?.current_step;
  if (!pp || !s) return null;
  const lm = pp.last_moved;
  return [
    "Continue this project step.",
    "",
    `Project: ${clean(p.name)} (${p.slug})`,
    `Step: ${s.id} ${clean(s.title)} (${s.status})`,
    lm ? `Last moved: ${lm.date} (${lm.agent}${lm.machine ? `, ${lm.machine}` : ""})` : "Last moved: none recorded",
    "",
    "Before making changes, open this project's sessions in agentsview and review the prompts, tool calls, outputs, and any errors.",
    "Continue from the current files, keep the work traceable, and end with a RECEIPT if project state or a milestone changed.",
    "",
    "RECEIPT",
    `project: ${p.slug}`,
    `milestone: ${s.id}`,
    `agent: ${AGENTS}`,
    "date: <YYYY-MM-DD>",
    "did: <one-line summary>",
  ]
    .join("\n")
    .slice(0, MAX_PROMPT);
}

export const HANDOFF_FILE = "HANDOFF.md";
export const HANDOFF_BANNER =
  "<!-- GENERATED by life2 SessionLedger from this project's PROJECT.md and session and GitHub evidence; edit PROJECT.md, not this file -->";
/** The tools that get their own copy of the next prompt (ADR-028 Q4: Claude Code and Codex in v1). */
export const HANDOFF_TOOLS = ["Claude Code", "Codex"] as const;

/** Zone rules carried into every prompt of a client (Zone 2) project. Generic: no names, paths or client terms. */
export const CLIENT_ZONE_RULES = [
  "ZONE RULES (client project, Zone 2):",
  "- Work only in this project's own files and repositories.",
  "- Never copy client documents or client text into another project, the personal notes, a public repository or a chat outside this project.",
  "- Never open or copy anything under a Records folder.",
  "- Summaries may name files; they do not quote them.",
];

/**
 * The generated `<projects>/<slug>/HANDOFF.md`: the brief, then the next prompt once per tool, each in a
 * copy block. Deterministic (ADR-028 H2): built only from PROJECT.md, the ledger and evidence; no model writes it.
 */
export function renderHandoff(p: Project, ledger: Ledger, evidence: Evidence[], today: string, recentDays: number, projectsRel: string = DEFAULT_PROJECTS_REL): string {
  const zone = isClientSensitive(p) ? CLIENT_ZONE_RULES : [];
  const prompt = nextPrompt(p, ledger);
  const out = [
    HANDOFF_BANNER,
    "",
    `# Handoff: ${clean(p.name)}`,
    "",
    `Generated ${today} from \`${projectsRel}/${p.slug}/PROJECT.md\`. Read it before starting work on this project in any tool.`,
    "",
    "## Brief",
    "",
    "```text",
    renderBrief(p, ledger, evidence, today, recentDays, projectsRel).trimEnd(),
    "```",
  ];
  if (zone.length) out.push("", "## Zone rules", "", "```text", ...zone, "```");
  const pending = ledger.projects.find((x) => x.slug === p.slug)?.receipts_pending ?? [];
  if (pending.length) {
    out.push("", "## Receipts waiting for review", "", "Sessions wrote these receipts; PROJECT.md does not record them yet. Nothing changes until each one is reviewed.", "");
    for (const r of pending)
      out.push(`- ${r.date} ${r.agent}: ${r.milestone === "none" ? "no step" : r.milestone}${r.status ? `, status ${r.status}` : ""} (computer ${r.machine}, session ${r.session})`);
    const machines = [...new Set(pending.map((r) => r.machine))].sort();
    out.push("", `Review on ${machines.join(" or ")} with \`SessionLedger receipts --machine <id>\`.`);
  }
  for (const tool of HANDOFF_TOOLS) {
    out.push("", `## Next prompt for ${tool}`, "");
    if (prompt === null) {
      out.push("None: no step is doing or todo in PROJECT.md.");
      continue;
    }
    const tuned = prompt.replace(`agent: ${AGENTS}`, `agent: ${tool}`);
    out.push("```text", ...(zone.length ? [...zone, ""] : []), tuned, "```");
  }
  return out.join("\n") + "\n";
}

// Counts thinking skills the main session picked without the principal naming one,
// per interactive turn, over a window. Router ISA R304.
//   bun LIFEOS/ROUTER/SkillPickRecount.ts <days> [endDate YYYY-MM-DD]   (window = the <days> days ending at endDate, default now)
import { readFileSync } from "fs";
import { join } from "path";
import { zonedMidnight } from "../LOCATION/Plans";
import { principalTimezone } from "../TOOLS/lib/Timezone";
const OBS = join(import.meta.dir, "../MEMORY/OBSERVABILITY");
const THINK = new Set(["FirstPrinciples","Superior","SystemsThinking","IterativeDepth","ApertureOscillation","RedTeam","Council","Science","BeCreative","RootCauseAnalysis","Unify","Simplify","BitterLessonEngineering","Novelty"]);
const rows = (f: string) => readFileSync(join(OBS, f), "utf8").split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const days = Number(process.argv[2] ?? 7);
const endDate = process.argv[3];
const zone = principalTimezone();
const end = endDate ? new Date(zonedMidnight(endDate, zone)) : new Date();
const calendarStart = endDate ? new Date(Date.parse(endDate) - days * 864e5).toISOString().slice(0, 10) : null;
const from = new Date(calendarStart ? zonedMidnight(calendarStart, zone) : end.getTime() - days * 864e5).toISOString();
const to = end.toISOString();
const notPrincipal = (p: string) => /^\s*(\[Subagent hand-back\]|<task-notification|<local-command|Caveat:)/.test(p || "");
const turns = rows("turn-outcomes.jsonl").filter((t: any) => t.ts >= from && t.ts < to && !notPrincipal(t.prompt_excerpt));
const bySess: Record<string, any[]> = {};
for (const t of turns) (bySess[t.session] ??= []).push(t);
for (const s in bySess) bySess[s].sort((a, b) => (a.ts < b.ts ? -1 : 1));
const named = (p: string) => { const s = (p || "").trim().toLowerCase();
  return /^\/?(a|al|ee|di|ctx|cc|hc|ut|uc|u|dw)\b/.test(s) || /\b(full analysis|analy[sz]e|do an analysis)\b/.test(s)
    || /first principles|red ?team|superior|council|systems thinking|unify|simplify|bitter lesson|\bble\b|root cause|rca|be (more )?creative|brainstorm|think (hard|deeply|about)|thinking skills?|devil|poke holes|stress test|harmon/.test(s); };
let mainCalls = 0, asked = 0;
const picked = new Map<string, Set<string>>();
for (const a of rows("tool-activity.jsonl")) {
  if (a.tool_name !== "Skill" || a.agent_id) continue; // main session only: a workflow or subagent call was told to run
  const name = /"skill":"([^"]+)"/.exec(a.tool_input_preview || "")?.[1] ?? "";
  if (!THINK.has(name)) continue;
  const list = bySess[a.session_id]; const at = new Date(a.timestamp).toISOString(); if (at < from || at >= to) continue; mainCalls++; if (!list) continue; // subagent or headless: no principal turn
  const ts = new Date(a.timestamp).toISOString();
  const turn = list.find(t => t.ts >= ts) ?? list[list.length - 1];
  if (named(turn.prompt_excerpt)) { asked++; continue; }
  (picked.get(turn.turn) ?? picked.set(turn.turn, new Set()).get(turn.turn)!).add(name);
}
const n = picked.size, total = turns.length;
console.log(JSON.stringify({ from: calendarStart ?? from.slice(0, 10), to: endDate ?? to.slice(0, 10), turns: total, sessions: Object.keys(bySess).length, main_session_thinking_calls: mainCalls, on_a_turn_that_asked: asked, unprompted_turns: n, one_per: n ? Math.round(total / n) : null }));
for (const [k, set] of picked) { const t = turns.find((x: any) => x.turn === k); console.error(" ", t.ts.slice(0, 10), [...set].join("+"), "|", (t.prompt_excerpt || "").slice(0, 90).replace(/\n/g, " ")); }


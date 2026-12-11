#!/usr/bin/env bun
/**
 * ShortcutMap — draws every shortcut in commands/ as an ASCII map, grouped by
 * what it is for. The command files are the source of truth: names and the
 * fallback labels come from their frontmatter, so a new command always shows
 * up (in "New, not yet grouped" until it is placed in GROUPS below).
 *
 *   bun LIFEOS/TOOLS/ShortcutMap.ts              # fill the terminal: as many box columns as fit, stretched to the edge
 *   bun LIFEOS/TOOLS/ShortcutMap.ts --width 60   # narrower, one column of boxes
 *   bun LIFEOS/TOOLS/ShortcutMap.ts --json       # the grouped data
 *
 * Invoked by the /sc shortcut (commands/sc.md).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { getClaudeDir } from "./Paths.ts";

const COMMANDS_DIR = join(getClaudeDir(), "commands");
const MIN_BOX = 46; // narrowest group box that fits every label unclipped
const GAP = 2;

/** Each row is one or more aliases sharing one short label. */
type Row = { names: string[]; label: string };
type Group = { icon: string; title: string; rows: Row[] };

const GROUPS: Group[] = [
  { icon: "⚡", title: "Steer the turn", rows: [
    { names: ["y"], label: "yes, do what you proposed" },
    { names: ["c"], label: "continue the work in flight" },
    { names: ["hu"], label: "hurry up: deliver what exists" },
    { names: ["j"], label: "use your judgement on picks" },
    { names: ["rec"], label: "what do you recommend?" },
    { names: ["r"], label: "Fable + Neon check, then do it" },
    { names: ["s"], label: "status: what's running and why" },
    { names: ["oc"], label: "okay to close this session?" },
    { names: ["ww"], label: "wrong window, ignore that" },
    { names: ["cl"], label: "next paste onto the clipboard" },
  ]},
  { icon: "🚀", title: "Ship & push", rows: [
    { names: ["si", "d"], label: "deploy, push, verify live" },
    { names: ["rc"], label: "cut a LifeOS release candidate" },
  ]},
  { icon: "🧠", title: "Depth & width", rows: [
    { names: ["ut"], label: "ultrathink this one turn" },
    { names: ["p", "p1"], label: "parallelize, level 1" },
    { names: ["pp", "p2", "ff"], label: "parallelize, level 2" },
    { names: ["ppp", "p3", "fff"], label: "parallelize max, as a Workflow" },
    { names: ["dw"], label: "run as a dynamic Workflow" },
    { names: ["tt", "t"], label: "run on the Team track" },
    { names: ["n"], label: "Neon does the work" },
    { names: ["uc", "u"], label: "ultracode for this session" },
    { names: ["rv"], label: "Reserve mode: go easy on Claude" },
    { names: ["f"], label: "fast mode on / off" },
  ]},
  { icon: "📖", title: "Explain & learn", rows: [
    { names: ["e"], label: "what we did, why it's better" },
    { names: ["ef"], label: "explain an area's fundamentals" },
    { names: ["qf"], label: "quiz me on the fundamentals" },
    { names: ["tm", "teach-me"], label: "spoken interactive lesson" },
    { names: ["dlc"], label: "LifeOS core systems" },
    { names: ["fu"], label: "features update for a window" },
    { names: ["v"], label: "visualize anything" },
    { names: ["sc"], label: "this map of shortcuts" },
    { names: ["ri"], label: "read it aloud" },
  ]},
  { icon: "🔬", title: "Analyze & improve", rows: [
    { names: ["a"], label: "full analysis, read-only" },
    { names: ["fr"], label: "fix root: end the whole class" },
    { names: ["al"], label: "full analysis of LifeOS" },
    { names: ["lc"], label: "LifeOS check: DNA and BLE" },
    { names: ["di"], label: "doctrine improvement" },
    { names: ["ctx"], label: "startup context load review" },
    { names: ["ee"], label: "what's working and what isn't" },
    { names: ["algo"], label: "Algorithm improvement pass" },
    { names: ["hc"], label: "improve anything by experiment" },
    { names: ["witm"], label: "was it the model?" },
    { names: ["ic"], label: "full integrity check" },
    { names: ["losintegrity"], label: "deep pre-release sweep" },
    { names: ["ud"], label: "update documentation" },
    { names: ["discuss"], label: "alignment talk for an ISA" },
  ]},
  { icon: "📥", title: "Read content", rows: [
    { names: ["ea"], label: "extract alpha (top N ideas)" },
    { names: ["ew"], label: "extract wisdom" },
    { names: ["ws"], label: "word summary at N levels" },
    { names: ["se"], label: "story explanation" },
    { names: ["se3", "se4", "se5", "se8", "se12"], label: "story explanation at N lines" },
    { names: ["ev"], label: "evolutionary read of behavior" },
    { names: ["gv"], label: "download a video" },
    { names: ["ha", "harvest"], label: "mine content for LifeOS" },
  ]},
  { icon: "🔭", title: "Lenses", rows: [
    { names: ["len"], label: "what would Naval say?" },
    { names: ["led"], label: "what would Deutsch say?" },
  ]},
  { icon: "💡", title: "Ideas & memory", rows: [
    { names: ["k"], label: "distill knowledge ideas (/k)" },
    { names: ["ll"], label: "ideas from the lifelog" },
    { names: ["clips"], label: "idea clips to read aloud" },
    { names: ["cs", "context-search"], label: "search prior work" },
    { names: ["ma"], label: "adopt memory-file edits" },
    { names: ["lu"], label: "LifeOS upgrade from content" },
    { names: ["aw"], label: "agent watch: peer agents" },
    { names: ["tb"], label: "Twitter bookmarks → upgrades" },
  ]},
  { icon: "📣", title: "Publish & share", rows: [
    { names: ["sh"], label: "put it on share, get a link" },
    { names: ["b"], label: "blog this: post it live" },
    { names: ["us"], label: "update site: refresh pages" },
    { names: ["nli"], label: "newsletter UPDATES blurbs" },
    { names: ["cts"], label: "this week's tech stack card" },
    { names: ["sn"], label: "Surface News: write the story" },
    { names: ["ec"], label: "editor notes for the digest" },
    { names: ["pv"], label: "narrated video for a post" },
    { names: ["cv"], label: "capability announcement film" },
    { names: ["dis"], label: "post to community Discord" },
  ]},
  { icon: "🧭", title: "Life & state", rows: [
    { names: ["sd"], label: "state delta: current vs ideal" },
    { names: ["cc"], label: "course correct my direction" },
    { names: ["i"], label: "interview: refresh TELOS" },
    { names: ["br"], label: "book recommendations" },
    { names: ["ex"], label: "expenses per month" },
    { names: ["rsu"], label: "RPG session update" },
  ]},
  { icon: "🔧", title: "System & session", rows: [
    { names: ["acct"], label: "pick / switch accounts" },
    { names: ["rs"], label: "restore killed sessions" },
    { names: ["voice"], label: "voice mode on / off" },
    { names: ["ob"], label: "obfuscation (stream-safe)" },
    { names: ["obc"], label: "obfuscation: collapse all lists" },
    { names: ["slt"], label: "status line: toggle all lists" },
    { names: ["slc"], label: "status line: Claude accounts" },
    { names: ["sltm"], label: "status line: Team seats" },
    { names: ["sla"], label: "status line: API credits" },
    { names: ["slf"], label: "status line: Fleet machines" },
    { names: ["statusline"], label: "statusline on / off" },
    { names: ["ur"], label: "update Rex docs + skill" },
    { names: ["isdown"], label: "is a site down?" },
  ]},
  { icon: "🐛", title: "Feedback & community", rows: [
    { names: ["er"], label: "errata: file a complaint" },
    { names: ["feedback"], label: "feedback issue upstream" },
    { names: ["LI"], label: "triage public LifeOS repo" },
    { names: ["secupdates"], label: "security news digest" },
    { names: ["sa"], label: "full security audit" },
    { names: ["era"], label: "external risk assessment" },
    { names: ["cra"], label: "comprehensive risk assessment" },
    { names: ["vm"], label: "fix open criticals and highs" },
    { names: ["leaderboard"], label: "community leaderboard" },
  ]},
];

/** Display width: emoji and wide glyphs take two cells, variation selectors none. */
function cellWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0xfe0f || cp === 0x200d) continue;
    w += cp >= 0x1f000 || (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0x2b00 && cp <= 0x2bff) ? 2 : 1;
  }
  return w;
}
export const cells = cellWidth;
const padEnd = (s: string, w: number) => s + " ".repeat(Math.max(0, w - cellWidth(s)));
function clip(s: string, w: number): string {
  if (cellWidth(s) <= w) return s;
  let out = "";
  for (const ch of s) { if (cellWidth(out + ch + "…") > w) break; out += ch; }
  return out + "…";
}

/** Fallback label for a command not yet in GROUPS: its description, before the first dash. */
function labelFromDescription(desc: string): string {
  return desc.replace(/^['"]|['"]$/g, "").replace(/^Shortcut for\s+/i, "")
    .split(/\s+—\s+|\.\s/)[0].replace(/["“”]/g, "").trim();
}

export function readCommands(dir = COMMANDS_DIR): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md")) continue;
    const text = readFileSync(join(dir, f), "utf8");
    const desc = text.match(/^description:\s*(.+)$/m)?.[1] ?? "";
    out.set(f.slice(0, -3), desc);
  }
  return out;
}

export function buildGroups(commands: Map<string, string>): Group[] {
  const placed = new Set<string>();
  const groups = GROUPS.map((g) => ({
    ...g,
    rows: g.rows
      .map((r) => ({ ...r, names: r.names.filter((n) => commands.has(n)) }))
      .filter((r) => r.names.length > 0),
  })).filter((g) => g.rows.length > 0);
  for (const g of groups) for (const r of g.rows) r.names.forEach((n) => placed.add(n));
  const loose = [...commands.keys()].filter((n) => !placed.has(n)).sort();
  if (loose.length) groups.push({
    icon: "🆕", title: "New, not yet grouped",
    rows: loose.map((n) => ({ names: [n], label: labelFromDescription(commands.get(n)!) })),
  });
  return groups;
}

function renderBox(g: Group, boxW: number): string[] {
  const inner = boxW - 2;
  const head = `─ ${g.icon} ${g.title} `;
  const lines = [`┌${head}${"─".repeat(Math.max(0, inner - cellWidth(head)))}┐`];
  const keyW = 11;
  for (const r of g.rows) {
    const key = r.names.join(" ");
    const body = cellWidth(key) > keyW
      ? [` ${clip(key, inner - 2)}`, ` ${" ".repeat(keyW)} ${clip(r.label, inner - keyW - 3)}`]
      : [` ${padEnd(key, keyW)} ${clip(r.label, inner - keyW - 3)}`];
    for (const b of body) lines.push(`│${padEnd(b, inner)}│`);
  }
  lines.push(`└${"─".repeat(inner)}┘`);
  return lines;
}

export function render(groups: Group[], width: number): string {
  // As many columns as fit, then stretch the boxes so the map spans the full width.
  const cols = Math.max(1, Math.floor((width + GAP) / (MIN_BOX + GAP)));
  const boxW = Math.max(30, Math.floor((width - GAP * (cols - 1)) / cols));
  const boxes = groups.map((g) => renderBox(g, boxW));
  const total = groups.reduce((n, g) => n + g.rows.reduce((m, r) => m + r.names.length, 0), 0);
  const out: string[] = [`LifeOS shortcuts · ${total} commands`, "type /<name>, or the bare name", ""];
  // Column-major fill keeps related groups reading top to bottom; columns balance by height.
  const colBoxes: string[][][] = Array.from({ length: cols }, () => []);
  const heights = new Array(cols).fill(0);
  for (const b of boxes) {
    const i = heights.indexOf(Math.min(...heights));
    colBoxes[i].push(b);
    heights[i] += b.length;
  }
  const colLines = colBoxes.map((bs) => bs.flat());
  const rows = Math.max(...colLines.map((c) => c.length));
  for (let y = 0; y < rows; y++) {
    out.push(colLines.map((c) => padEnd(c[y] ?? "", boxW)).join(" ".repeat(GAP)).trimEnd());
  }
  return out.join("\n");
}

/**
 * The width to fill. A real terminal reports its own columns. Run from the
 * agent's Bash tool there is no TTY, so ask Rex for the pane's size and leave
 * room for the margins Claude Code draws around a code block.
 */
export function detectWidth(): number {
  if (process.stdout.isTTY && process.stdout.columns) return process.stdout.columns;
  const block = process.env.REX_BLOCK;
  if (block) {
    try {
      const out = execFileSync("rex", ["block", "call", "size", "{}", "-b", block], { encoding: "utf8", timeout: 3000 });
      const cols = JSON.parse(out).columns;
      if (typeof cols === "number" && cols > 0) return cols - 4;
    } catch { /* Rex unavailable: use the default */ }
  }
  return 100;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const wi = args.indexOf("--width");
  const width = wi >= 0 ? Number(args[wi + 1]) : detectWidth();
  const groups = buildGroups(readCommands());
  if (args.includes("--json")) console.log(JSON.stringify(groups, null, 2));
  else console.log(render(groups, width));
}

#!/usr/bin/env bun
// Journey.ts — turn a recorded Interceptor flow into a strict replay script (native end-to-end verification,
// J1–J4). The script replays with no model, only in the test
// profile, checks each named element exactly before clicking it (Interceptor fuzzy-matches names), and ends
// on a text expectation, so a page that changed fails loudly instead of passing down the wrong path.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { lifeosPath } from "../../../LIFEOS/TOOLS/Paths";

export interface JourneyOptions { name: string; expect: string; source?: string; date?: string }
export interface Journey { script: string; warnings: string[] }

const q = (s: string) => '"' + s.replace(/(["\\$`])/g, "\\$1") + '"';
/** Fields the replay never guards: they are not ARIA roles, so `find` cannot report them. */
const NOT_ROLES = new Set(["text", "css", "xpath", "selector", "ref", "id", "label", "placeholder", "testid"]);
const SEMANTIC = /^([a-z][a-z-]*):(.+)$/s;

/**
 * The Interceptor subcommands a journey replays: page navigation, element interaction and page reads. An imported
 * plan is someone else's text, and the saved script runs unattended, so every other subcommand (eval and the other
 * script runners, network overrides, cookies and storage, file saves, macos, batch and run) is refused, never written.
 * `tab` is allowed only as `tab new`, which becomes `open`. URL arguments must use HTTP(S), and native input flags are refused.
 */
export const REPLAY_VERBS: ReadonlySet<string> = new Set([
  "tab", "navigate", "back", "forward", "reload", "wait", "wait-stable",
  "act", "click", "dblclick", "type", "select", "check", "focus", "hover", "keys", "scroll",
  "read", "find", "text",
]);

interface Tok { value: string; bare: boolean }
/** Splits one plan line into words the way bash does: a word joins bare text, "double" quoted parts (where a
 *  backslash escapes only $ ` " \ and newline) and 'single' quoted parts, so --context="Default Profile" is one word.
 *  A word that starts unquoted with # ends the line (an inline comment). `bare` is true when no part was quoted. */
export function tokens(rest: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = rest.length;
  while (i < n) {
    while (i < n && /\s/.test(rest[i]!)) i++;
    if (i >= n) break;
    if (rest[i] === "#") break;
    let value = "";
    let bare = true;
    while (i < n && !/\s/.test(rest[i]!)) {
      const c = rest[i]!;
      if (c === "'") {
        bare = false;
        const end = rest.indexOf("'", i + 1);
        const stop = end < 0 ? n : end;
        value += rest.slice(i + 1, stop);
        i = stop + 1;
      } else if (c === '"') {
        bare = false;
        i++;
        while (i < n && rest[i] !== '"') {
          if (rest[i] === "\\" && i + 1 < n && '$`"\\\n'.includes(rest[i + 1]!)) { value += rest[i + 1]; i += 2; }
          else { value += rest[i]; i++; }
        }
        i++;
      } else if (c === "\\" && i + 1 < n) { value += rest[i + 1]; i += 2; }
      else { value += c; i++; }
    }
    out.push({ value, bare });
  }
  return out;
}

export function normalize(plan: string, o: JourneyOptions): Journey {
  const expect = o.expect.trim();
  if (!expect) throw new Error("a journey needs --expect: the text the page must show at the end");
  if (/[\r\n]/.test(expect)) throw new Error("--expect is one line of text: grep reads each line of a multi-line pattern as its own alternative");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o.name)) throw new Error(`journey name "${o.name}" must be lowercase words joined by hyphens`);
  const warnings: string[] = [];
  const lines = plan.split(/\r?\n/);
  if (lines.some((l) => /#\s*TODO/.test(l))) throw new Error("the plan has a # TODO (a masked password field): substitute the value in the plan first, then save");
  const instruction = lines.find((l) => l.startsWith("# Instruction:"))?.slice(15).trim().replace(/[\r\n]/g, " ") ?? "";
  const body: string[] = [];
  let last = "";
  let lastAction = ""; // the last verb that is not a wait
  let opened = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      if (/^# (Replay plan|Instruction:|Generated at|Recorded)/.test(line) || /autonomous fetch|focus-switch/.test(line)) continue;
      if (/no accessible name/.test(line)) warnings.push(`fragile step: ${line.slice(2)}; give the element an accessible name`);
      body.push("# " + line.slice(1).trim());
      continue;
    }
    const m = line.match(/^interceptor\s+([a-z][a-z-]*)\s*(.*)$/);
    if (!m) { warnings.push(`dropped a line that is not an interceptor command: ${line.slice(0, 80)}`); continue; }
    const verb = m[1]!;
    let toks = tokens(m[2] ?? "");
    if (!REPLAY_VERBS.has(verb) || (verb === "tab" && toks[0]?.value !== "new")) {
      const shown = verb === "tab" ? `tab ${toks[0]?.value ?? ""}`.trim() : verb;
      throw new Error(`the plan runs "interceptor ${shown}", which a journey never replays; a journey replays only ${[...REPLAY_VERBS].filter((v) => v !== "tab").join(", ")} and tab new. Remove the line from the plan and save again: ${line.slice(0, 80)}`);
    }
    if (toks.some((t) => t.value.startsWith("--trusted") || t.value.startsWith("--os"))) {
      throw new Error("a journey never replays native input flags (--trusted or --os)");
    }
    if (toks.some((t) => t.value === "--tab" || t.value.startsWith("--tab="))) continue; // another tab: the recording wandered off the flow
    // The recording's own context is never replayed; the journey's test context is the only one.
    const kept: Tok[] = [];
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]!;
      if (t.value === "--context") { i++; continue; }
      if (t.value.startsWith("--context=")) continue;
      kept.push(t);
    }
    toks = kept;
    if (verb === "wait-stable") { if (last === "wait-stable") continue; body.push('interceptor wait-stable --context "$C" >/dev/null'); last = verb; continue; }
    if (verb === "tab" || verb === "navigate") {
      const url = (verb === "tab" ? toks[1] : toks[0])?.value;
      if (!url || !/^https?:\/\//.test(url)) throw new Error(`no http(s) URL in: ${line}`);
      if (verb === "navigate" && (lastAction === "click" || lastAction === "act")) continue; // the click caused it; replaying it would hide a broken click
      if (verb === "tab" || !opened) {
        body.push(`interceptor open ${q(url)} --no-reuse --context "$C" >/dev/null`);
        opened = true;
        last = lastAction = "open";
        continue;
      }
    }
    if (verb === "click" || verb === "act") {
      const target = toks[0]?.value ?? "";
      const sem = target.match(SEMANTIC);
      if (sem && !NOT_ROLES.has(sem[1]!)) body.push(`need ${q(sem[1]!)} ${q(sem[2]!)}`);
      else warnings.push(`${verb} ${target} has no role:name selector, so its target is not checked before the click`);
    }
    body.push(["interceptor", verb, ...toks.map((t) => q(t.value)), '--context "$C" >/dev/null'].join(" "));
    last = lastAction = verb;
  }
  if (!opened) throw new Error("the plan never opens a page (no tab new or navigate)");
  const script = [
    "#!/usr/bin/env bash",
    `# Journey: ${o.name}${instruction ? ` — ${instruction}` : ""}`,
    // source and date arrive with an imported plan: one line each, so neither can end this comment and start a command.
    `# Saved by skills/Interceptor/Tools/Journey.ts${o.source ? ` from ${o.source.replace(/[\r\n]+/g, " ")}` : ""}${o.date ? ` on ${o.date.replace(/[\r\n]+/g, " ")}` : ""}.`,
    "# Replays with no model, only in the Interceptor test profile, and exits non-zero when the page no longer matches.",
    'source "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env" || { echo "journey: Interceptor preferences not found" >&2; exit 3; }',
    "set -euo pipefail",
    'C="${INTERCEPTOR_TEST_CONTEXT_ID:-}"',
    '[ -n "$C" ] || { echo "journey: no Interceptor test context; refusing to run outside the test profile" >&2; exit 3; }',
    "# The preflight refuses an old CLI that ignores --context, a disconnected test context, and the Default or a working profile.",
    "# Its OK line goes to /dev/null: a runner that keeps the first stderr line must see this journey's own failure, never the preflight's success.",
    'bash "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/Interceptor/Tools/PreflightIsolation.sh" >/dev/null || { echo "journey: the Interceptor preflight refused this context" >&2; exit 3; }',
    'export INTERCEPTOR_GROUP="${INTERCEPTOR_GROUP:-journey-' + o.name + '}"',
    "trap 'interceptor group close \"$INTERCEPTOR_GROUP\" --context \"$C\" >/dev/null 2>&1 || true' EXIT",
    "# Interceptor fuzzy-matches names, so a renamed element would be clicked by its nearest neighbour: check the exact role and name first.",
    "# Output is read into a variable, never piped into grep -q, so a long page cannot SIGPIPE a pass into a failure under pipefail.",
    'need() { local found; found=$(interceptor find "$2" --context "$C" 2>/dev/null || true); grep -qF -- "] $1 \\"$2\\" score=100" <<<"$found" || { echo "journey: no $1 named \\"$2\\" on the page" >&2; exit 1; }; }',
    ...body,
    'page=$(interceptor read --text-only --context "$C")',
    "grep -qF -- " + q(expect) + ' <<<"$page" || { echo ' + q('journey: the page does not show "' + expect + '"') + " >&2; exit 1; }",
    "echo " + q("journey " + o.name + ": pass"),
    "",
  ].join("\n");
  return { script, warnings };
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v === undefined || v.startsWith("--") ? undefined : v; // a missing value never swallows the next flag
}

if (import.meta.main) {
  const [cmd, ...args] = Bun.argv.slice(2);
  if (cmd !== "save" || args.includes("--help")) {
    console.log(readFileSync(join(import.meta.dir, "Journey.help.md"), "utf8"));
    process.exit(cmd === "save" || cmd === "--help" || cmd === undefined ? 0 : 2);
  }
  const name = flag(args, "--name"), expect = flag(args, "--expect"), out = flag(args, "--out") ?? "journeys";
  const session = flag(args, "--session"), from = flag(args, "--from");
  if (!name || expect === undefined || (!session && !from)) { console.error("usage: Journey.ts save (--session <sid> | --from <plan.sh>) --name <name> --expect <text> [--out <dir>]"); process.exit(2); }
  let plan: string;
  if (from) plan = readFileSync(from, "utf8");
  else {
    const prefs = lifeosPath("USER", "CUSTOMIZATIONS", "SKILLS", "Interceptor", "preferences.env");
    const r = spawnSync("bash", ["-c", 'source "$1" && [ -n "$INTERCEPTOR_TEST_CONTEXT_ID" ] && interceptor monitor export "$2" --plan --context "$INTERCEPTOR_TEST_CONTEXT_ID"', "_", prefs, session!], { encoding: "utf8" });
    if (r.status !== 0) { console.error(`Journey.ts: monitor export failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`); process.exit(3); }
    plan = r.stdout;
  }
  try {
    const j = normalize(plan, { name, expect, source: session ? `monitor session ${session}` : from, date: new Date().toISOString().slice(0, 10) });
    const path = resolve(out, `${name}.sh`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, j.script);
    chmodSync(path, 0o755);
    for (const w of j.warnings) console.error(`⚠ ${w}`);
    console.log(path);
  } catch (e) {
    console.error(`Journey.ts: ${(e as Error).message}`);
    process.exit(2);
  }
}

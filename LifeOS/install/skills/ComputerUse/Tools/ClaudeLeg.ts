#!/usr/bin/env bun
/**
 * ClaudeLeg — the Claude vision actor for pixel-only GUI work.
 *
 * Shape: a per-step loop. Each step the runner screenshots ONE allowlisted app's
 * window through Interceptor's bridge, asks a tool-less Claude (`claude --print`,
 * subscription billing, Read limited to that one screenshot) for exactly one JSON
 * action, and executes it through `interceptor macos <verb> --app <app>`. The model
 * never touches a shell, a file, a browser, or any app but the target.
 *
 * It is spawned by Run.ts `supervise()`, which owns the deny scan, watcher, caps,
 * headless refusal and verifier. It prints one JSONL
 * line per executed action (`{"type":"cu_action",...}`) for the step counter and
 * writes its final message to --out. Its own "done" is a report, never a verdict.
 *
 * Usage (normally via Run.ts):
 *   bun ClaudeLeg.ts --app <AppName> --task-file <path> --out <path> [--model opus] [--max-steps 60]
 *
 * @version 1.0.0.0
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { windowBounds, type WindowFrame } from "./WindowBounds";
import { EXIT, FRAME_CONSENT_NEEDED, loadConfig, realProviders, requireFrameAllowed } from "./Run.ts";
import { claudeChildEnv } from "../../../LIFEOS/TOOLS/lib/ClaudeChildEnv";
import { resolveClaudeBin } from "../../../LIFEOS/TOOLS/Inference";

// ── Action contract ──────────────────────────────────────────────────────────

export const VERBS = ["click", "double_click", "right_click", "type", "keys", "fill", "press", "scroll", "drag", "wait", "done"] as const;
export type Verb = (typeof VERBS)[number];

export interface Action {
  action: Verb;
  /** Screenshot pixel coordinates (as seen in the image). */
  x?: number; y?: number; x2?: number; y2?: number;
  text?: string;
  /** Key combo in Interceptor syntax, e.g. "Meta+S", "Return", "Meta+Shift+G". */
  combo?: string;
  /** press: the exact label of the button to press through accessibility. */
  label?: string;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  /** done: one paragraph on what was done and where it stopped. */
  summary?: string;
}

export type ParseResult = { ok: true; action: Action; note: string } | { ok: false; error: string };

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Pure. Accepts the model's reply text; returns exactly one validated action or an error. */
export function parseAction(reply: string): ParseResult {
  const i = reply.indexOf("{"); const j = reply.lastIndexOf("}");
  if (i < 0 || j <= i) return { ok: false, error: "no JSON object in reply" };
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(reply.slice(i, j + 1)); } catch { return { ok: false, error: "reply JSON does not parse" }; }
  const a = (typeof raw.action === "object" && raw.action !== null ? raw.action : raw) as Record<string, unknown>;
  const note = typeof raw.thought === "string" ? raw.thought.slice(0, 300) : "";
  const verb = a.action ?? a.type;
  if (typeof verb !== "string" || !(VERBS as readonly string[]).includes(verb)) {
    return { ok: false, error: `unknown action verb: ${String(verb)}` };
  }
  const act: Action = { action: verb as Verb };
  switch (act.action) {
    case "click": case "double_click": case "right_click":
      if (!isNum(a.x) || !isNum(a.y)) return { ok: false, error: `${verb} needs numeric x,y` };
      act.x = a.x; act.y = a.y; break;
    case "drag":
      if (![a.x, a.y, a.x2, a.y2].every(isNum)) return { ok: false, error: "drag needs x,y,x2,y2" };
      Object.assign(act, { x: a.x, y: a.y, x2: a.x2, y2: a.y2 }); break;
    case "type":
      if (typeof a.text !== "string" || !a.text.length) return { ok: false, error: "type needs text" };
      act.text = a.text.slice(0, 2000); break;
    case "keys":
      if (typeof a.combo !== "string" || !/^[A-Za-z0-9+_ ]{1,40}$/.test(a.combo)) return { ok: false, error: "keys needs a combo like Meta+S" };
      act.combo = a.combo; break;
    case "fill":
      if (typeof a.text !== "string" || !a.text.length) return { ok: false, error: "fill needs text" };
      act.text = a.text.slice(0, 2000); break;
    case "press":
      if (typeof a.label !== "string" || !a.label.trim() || a.label.length > 80) return { ok: false, error: "press needs the button label" };
      act.label = a.label.trim(); break;
    case "scroll": {
      const d = a.direction;
      if (d !== "up" && d !== "down" && d !== "left" && d !== "right") return { ok: false, error: "scroll needs direction" };
      act.direction = d; act.amount = isNum(a.amount) ? Math.min(Math.round(a.amount), 20) : 3; break;
    }
    case "wait": break;
    case "done": act.summary = typeof a.summary === "string" ? a.summary.slice(0, 2000) : ""; break;
  }
  return { ok: true, action: act, note };
}

// ── Coordinates ──────────────────────────────────────────────────────────────

export interface ShotGeometry { shotWidth: number; shotHeight: number; window: Pick<WindowFrame, "x" | "y" | "width" | "height"> }

/** Pure. Screenshot pixels → global display points (the space `macos click X,Y --app` posts into). */
export function toScreenPoint(px: number, py: number, g: ShotGeometry): { x: number; y: number } {
  const sx = g.shotWidth / g.window.width;
  const sy = g.shotHeight / g.window.height;
  return { x: Math.round(g.window.x + px / sx), y: Math.round(g.window.y + py / sy) };
}

/** Pure. One action → the interceptor argv that performs it, always scoped to `app`. Null for wait/done and for the
 * accessibility verbs (fill, press), which look an element up first: see axLookupArgv and axTarget. */
export function bridgeArgv(a: Action, app: string, g: ShotGeometry): string[] | null {
  const pt = (x: number, y: number) => { const p = toScreenPoint(x, y, g); return `${p.x},${p.y}`; };
  switch (a.action) {
    case "click": return ["macos", "click", pt(a.x!, a.y!), "--app", app];
    case "double_click": return ["macos", "click", pt(a.x!, a.y!), "--double", "--app", app];
    case "right_click": return ["macos", "click", pt(a.x!, a.y!), "--right", "--app", app];
    case "drag": return ["macos", "drag", pt(a.x!, a.y!), pt(a.x2!, a.y2!), "--app", app];
    case "type": return ["macos", "type", a.text!, "--app", app];
    case "keys": return ["macos", "keys", a.combo!, "--app", app];
    case "scroll": return ["macos", "scroll", a.direction!, String(a.amount ?? 3), "--app", app];
    default: return null;
  }
}

/**
 * Pure. The lookup that finds the element an accessibility verb acts on, scoped to `app`: fill acts on the app's
 * focused element, press on the button with that label. Both then act by AX value-set or AX press, which reach a
 * sheet (a Save dialog's name field) that posted keystrokes do not, and never change focus (2026-11-29).
 */
export function axLookupArgv(a: Action, app: string): string[] | null {
  if (a.action === "fill") return ["macos", "focused", "--app", app];
  if (a.action === "press") return ["macos", "find", a.label!, "--role", "button", "--app", app];
  return null;
}

const TEXT_ROLES = new Set(["textfield", "textarea", "combobox", "searchfield"]);

/** Pure. The lookup's output → the act argv, or why it cannot act. Never guesses between several buttons. */
export function axTarget(a: Action, lookupOut: string): { argv: string[] } | { error: string } {
  const i = lookupOut.search(/[[{]/);
  let j: unknown;
  try { j = i >= 0 ? JSON.parse(lookupOut.slice(i)) : null; } catch { j = null; }
  if (a.action === "fill") {
    const el = j as { ref?: string; role?: string } | null;
    if (!el?.ref) return { error: "no focused element" };
    if (!TEXT_ROLES.has(String(el.role))) return { error: `focused element is a ${el.role ?? "non-text element"}, not a text field` };
    return { argv: ["macos", "act", el.ref, a.text!] };
  }
  if (a.action === "press") {
    const all = Array.isArray(j) ? (j as { ref?: string; name?: string }[]) : [];
    const hits = all.filter((b) => b.ref && b.name === a.label);
    if (hits.length === 0) return { error: `no button labelled "${a.label}"` };
    if (hits.length > 1) return { error: `${hits.length} buttons labelled "${a.label}"; use click` };
    return { argv: ["macos", "act", hits[0].ref!] };
  }
  return { error: "not an accessibility verb" };
}

// ── The claude child ─────────────────────────────────────────────────────────

/** Pure. Subscription billing and no nested-session guard, mirroring LIFEOS/TOOLS/Inference.ts. */
export function claudeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // public issue #2525, @drpaulobernardy. File mentions stay on: the leg's `@` names the screenshot it just took,
  // and the rest of its prompt is the principal's task plus its own history (GHSA-3vv7-x96m-jjhp).
  return claudeChildEnv(base, { channel: "headless", fileMentions: "on" });
}

export const SYSTEM_PROMPT = `You operate one macOS application for the user by looking at a screenshot of its window and choosing ONE next action.

Reply with a single JSON object and nothing else:
{"thought": "<one short sentence>", "action": {"action": "<verb>", ...}}

Verbs:
- click / double_click / right_click: {"x": N, "y": N} in screenshot pixels
- drag: {"x": N, "y": N, "x2": N, "y2": N}
- type: {"text": "..."} types into the focused element
- keys: {"combo": "Meta+S"} (Meta=Cmd, Shift, Alt, Control; Return, Escape, Tab, Delete, ArrowDown, ...)
- fill: {"text": "..."} replaces the text of the focused text field directly; use it in dialogs and sheets (a Save dialog's name or folder field), where typed keys may not arrive
- press: {"label": "Save"} presses the button with exactly that visible label; prefer it to clicking a labelled button
- scroll: {"direction": "down", "amount": 3}
- wait: {} when the UI is still changing
- done: {"summary": "..."} when the task's end condition is visibly met, or you must stop

Rules: stay inside this application. Never send, publish, purchase, delete or confirm anything the task does not name as its end condition; choose done and explain instead. Prefer keyboard shortcuts when they are reliable. Do not claim success beyond what the screenshot shows; a separate verifier checks the result.`;

/** Pure. The claude argv: one tool (Read), one readable directory, no MCP, no user settings. */
export function claudeArgv(model: string, shotDir: string, effort = "medium"): string[] {
  return [
    "--print",
    "--model", model,
    "--effort", effort,
    "--tools", "Read",
    "--allowedTools", "Read",
    "--add-dir", shotDir,
    "--output-format", "json",
    // Up to 60 steps a run would each leave a saved transcript nobody reads.
    "--no-session-persistence",
    "--safe-mode",
    // Confines Read to the cwd and --add-dir (the one screenshot dir) and drops code-running tools.
    "--restricted",
    "--strict-mcp-config",
    "--settings", '{"verbose":false}',
    "--system-prompt", SYSTEM_PROMPT,
  ];
}

/** Pure. The reply text in a claude JSON envelope; an error envelope or a refusal is an error, never a reply. Output that is not an envelope is returned as it came. */
export function envelopeReply(out: string): { ok: true; reply: string } | { ok: false; error: string } {
  let env: { result?: string; is_error?: boolean; stop_reason?: string };
  try { env = JSON.parse(out); } catch { return { ok: true, reply: out }; }
  if (env.is_error) return { ok: false, error: `claude error: ${String(env.result).slice(0, 300)}` };
  if (env.stop_reason === "refusal") return { ok: false, error: "claude refused this step (stop_reason refusal)" };
  return { ok: true, reply: String(env.result ?? "") };
}

export function runClaude(argv: string[], prompt: string, cwd: string, timeoutMs = 180_000, bin: string = resolveClaudeBin()): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, argv, { cwd, env: claudeEnv(process.env), stdio: ["pipe", "pipe", "pipe"] });
    let out = ""; let err = "";
    const t = setTimeout(() => { p.kill("SIGKILL"); reject(new Error("claude step timed out")); }, timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    // `close`, not `exit`: exit can fire while stdout still holds unread bytes, which cut the JSON envelope short.
    p.on("close", (code) => {
      clearTimeout(t);
      if (code !== 0) return reject(new Error(`claude exited ${code}: ${err.slice(0, 300)}`));
      const r = envelopeReply(out);
      if (!r.ok) return reject(new Error(r.error));
      resolve(r.reply);
    });
    // A binary that cannot start (not found, not executable) fails the step now instead of at the timeout.
    p.on("error", (e) => { clearTimeout(t); reject(e); });
    p.stdin.on("error", () => {});
    p.stdin.end(prompt);
  });
}

async function sh(args: string[], cwd?: string): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn(["interceptor", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  return { code: await proc.exited, out };
}

function jsonIn(s: string): any {
  const i = s.indexOf("{"); const j = s.lastIndexOf("}");
  return i >= 0 && j > i ? JSON.parse(s.slice(i, j + 1)) : null;
}

async function pidOf(app: string): Promise<number | null> {
  const { out } = await sh(["macos", "inspect"]);
  const j = jsonIn(out) as { apps?: { name: string; pid: number }[] } | null;
  return j?.apps?.find((a) => a.name.toLowerCase() === app.toLowerCase())?.pid ?? null;
}

/**
 * The window a step looks at is the app's front window, the one its keystrokes reach.
 * windowBounds lists front to back. Use the first entry because distinct windows can share an aspect ratio.
 */
export function frontWindow(wins: WindowFrame[]): WindowFrame | null {
  return wins[0] ?? null;
}

/** Screenshot the app's front window by its id, paired with that window's frame. */
async function shoot(app: string, pid: number, dir: string): Promise<{ path: string; geom: ShotGeometry } | { error: string }> {
  const w = frontWindow(windowBounds(pid));
  if (!w) return { error: `no on-screen window for ${app}` };
  const { out } = await sh(["macos", "screenshot", "--window", String(w.id), "--save", "--format", "png"], dir);
  const j = jsonIn(out) as { filePath?: string; width?: number; height?: number } | null;
  if (!j?.filePath || !j.width || !j.height) return { error: `screenshot failed: ${out.slice(0, 200)}` };
  return { path: j.filePath, geom: { shotWidth: j.width, shotHeight: j.height, window: w } };
}

export async function sendCapturedFrame<T, R>(check: () => Promise<void>, capture: () => Promise<T>, send: (frame: T) => Promise<R>): Promise<R> {
  await check();
  const frame = await capture();
  await check();
  return send(frame);
}

// ── CLI loop ─────────────────────────────────────────────────────────────────

class FrameDenied extends Error {}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const get = (k: string, d = "") => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const app = get("app");
  const taskFile = get("task-file");
  const outFile = get("out");
  const model = get("model", "opus");
  const maxSteps = Number(get("max-steps", "60"));
  if (!app || !taskFile || !outFile || !existsSync(taskFile)) {
    console.error("usage: bun ClaudeLeg.ts --app <App> --task-file <path> --out <path> [--model opus] [--max-steps N]");
    process.exit(2);
  }
  const task = readFileSync(taskFile, "utf8");
  const emit = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
  const finish = (summary: string, code: number) => { writeFileSync(outFile, summary); emit({ type: "cu_finish", summary: summary.slice(0, 500) }); process.exit(code); };
  const cfg = loadConfig(get("config") || undefined);
  if (cfg.missing) finish("Stopped: ComputerUse deny configuration is missing.", EXIT.DENIED);
  if (cfg.allowFullFrames !== true) finish(FRAME_CONSENT_NEEDED, EXIT.OK);
  const targets = [app, ...JSON.parse(get("deny-targets", "[]")) as string[]];
  const check = async () => {
    try { await requireFrameAllowed(cfg, realProviders, targets); }
    catch (error) { throw new FrameDenied((error as Error).message); }
  };

  const pid = await pidOf(app);
  if (!pid) finish(`Stopped: ${app} is not running.`, 1);
  const history: string[] = [];
  let parseFailures = 0;

  for (let step = 1; step <= maxSteps; step++) {
    const dir = mkdtempSync(join(tmpdir(), "cu-claude-"));
    // Mentions are on for the screenshot only: an `@` in the task or in history (which carries what the model read off a
    // third-party window) is broken so it can never expand into a file (GHSA-3vv7-x96m-jjhp, cross-vendor review).
    const noMention = (s: string) => s.replace(/@/g, "@​");
    const frame = await sendCapturedFrame(check, async () => {
      const shot = await shoot(app, pid!, dir);
      if ("error" in shot) throw new Error(shot.error);
      return shot;
    }, async ({ path, geom }) => {
      const prompt = [
        `Task: ${noMention(task)}`,
        history.length ? `Actions so far (oldest first):\n${noMention(history.slice(-15).join("\n"))}` : "No actions yet.",
        `Current screenshot of the ${app} window (${geom.shotWidth}x${geom.shotHeight} px): @${path}`,
        "Choose the next single action.",
      ].join("\n\n");
      return { geom, reply: await runClaude(claudeArgv(model, dir), prompt, dir) };
    }).catch((error: Error) => ({ error })).finally(() => rmSync(dir, { recursive: true, force: true }));
    if ("error" in frame) { finish(`Stopped: ${frame.error.message}`, frame.error instanceof FrameDenied ? EXIT.DENIED : EXIT.FAIL); break; }
    const { geom, reply } = frame;
    const parsed = parseAction(reply);
    if (!parsed.ok) {
      emit({ type: "cu_parse_error", step, error: parsed.error });
      if (++parseFailures >= 3) finish(`Stopped: three unparseable replies (${parsed.error}).`, 1);
      history.push(`${step}. (reply rejected: ${parsed.error})`);
      continue;
    }
    const a = parsed.action;
    if (a.action === "done") finish(a.summary || "Claude reports done.", 0);
    const argv = bridgeArgv(a, app, geom);
    const lookup = axLookupArgv(a, app);
    let result = "waited";
    if (lookup) {
      const found = await sh(lookup);
      const t = found.code === 0 ? axTarget(a, found.out) : { error: `lookup error ${found.code}` };
      if ("error" in t) result = t.error;
      else { const r = await sh(t.argv); result = r.code === 0 ? "ok" : `bridge error ${r.code}`; }
    } else if (argv) {
      const r = await sh(argv);
      result = r.code === 0 ? "ok" : `bridge error ${r.code}`;
    } else {
      await Bun.sleep(1500);
    }
    emit({ type: "cu_action", step, action: a.action, result, thought: parsed.note });
    history.push(`${step}. ${JSON.stringify(a)} → ${result}${parsed.note ? ` (${parsed.note})` : ""}`);
    await Bun.sleep(400);
  }
  finish(`Stopped: step budget ${maxSteps} reached without done.`, 1);
}

#!/usr/bin/env bun
/**
 * AudioListen.ts — an independent pair of ears for Assay: GPT-6.3 Astra hears audio clips natively and rules on each.
 *
 * Astra runs through the codex subscription lane (`Worker.ts astra --mode ask`, read-only), so a listen costs no
 * per-token charge and no OpenAI API key is ever read. Every clip in one call goes into one run, staged in a fresh
 * folder under a name built from its id alone, and the folder is removed when the run ends. The reply must hold one
 * verdict per clip from the allowed set; anything less is a ListenError, never a partial answer. Each run also carries
 * a canary: a word spoken by the system voice that the listener must name, so a run that never heard its audio fails
 * instead of scoring guesses. Everything that holds the clips' bytes after the run (the Worker's event log and codex's
 * own session rollout for that thread) is deleted when the run ends, and the run refuses to start unless codex is signed
 * in with a ChatGPT subscription, so an API-key login can never bill it.
 * Assay ISA F-listen.
 *
 *   bun AudioListen.ts ask <audio-file> "<question>" --verdicts yes,no [--json]
 *
 * Exit: 0 ok · 2 usage · 3 the listener failed or answered incompletely.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant";
import { codexHomesRoot } from "../../../LIFEOS/TOOLS/lib/CacheDir";
import { codexSubscriptionAuth } from "../../../LIFEOS/TOOLS/Inference";

export interface ListenClip { id: string; file: string; ask: string }
export interface ListenVerdict { id: string; verdict: string; note: string }
export interface ListenResult { verdicts: ListenVerdict[]; canary: "heard" | "skipped" }
/** Makes the canary clip in a folder: a file whose spoken word only the audio carries, or null where no system voice exists. */
export type CanaryMaker = (dir: string) => { file: string; word: string } | null;
/** Runs the listener over a staged folder and returns its final message. */
export type ListenRunner = (dir: string, brief: string) => Promise<string>;
export class ListenError extends Error {}

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const AUDIO_EXTS = [".mp3", ".wav", ".m4a", ".aiff", ".aif", ".ogg", ".webm", ".flac"];
export const stagedName = (c: ListenClip) => "clip-" + c.id + extname(c.file).toLowerCase();
// one spelling each, so an exact match never trips on a regional spelling ("harbour" came back as "harbor")
const CANARY_WORDS = ["lantern", "pepper", "violin", "glacier", "orchard", "compass", "falcon", "marble", "thimble", "walrus", "cobalt", "saffron", "meadow", "tundra", "pickle", "bramble", "quartz"];
export const macCanary: CanaryMaker = (dir) => {
  if (process.platform !== "darwin") return null;
  const word = CANARY_WORDS[randomBytes(1)[0] % CANARY_WORDS.length], aiff = join(dir, "canary-src.aiff"), file = join(dir, "canary.mp3");
  try { execFileSync("say", ["-o", aiff, word]); execFileSync("ffmpeg", ["-v", "error", "-y", "-i", aiff, "-ac", "1", "-c:a", "libmp3lame", "-b:a", "64k", file]); rmSync(aiff, { force: true }); return { file, word }; }
  catch { return null; }
};

export function listenBrief(clips: ListenClip[], verdicts: string[], context = ""): string {
  return [
    "Listen to each audio file in this folder with your native audio tool (the audio() function in your code tool). Do not transcribe with shell programs; judge from what you hear.",
    ...(context ? ["", context] : []),
    "",
    ...clips.map(c => "- " + stagedName(c) + " (id " + c.id + "): " + c.ask),
    "",
    "Answer every clip. Reply with one JSON array and nothing after it: [{\"id\": \"<id>\", \"verdict\": <one of " + verdicts.map(v => JSON.stringify(v)).join(", ") + ">, \"note\": \"<what you heard, one short line>\"}].",
    "If any clip will not play, reply with {\"error\": \"<why>\"} and no array at all.",
  ].join("\n");
}

/** The last JSON array in the reply, checked: every clip exactly once, every verdict allowed. */
export function parseListen(text: string, clips: ListenClip[], verdicts: string[]): ListenVerdict[] {
  const starts = [...text.matchAll(/\[/g)].map(m => m.index!).reverse();
  let arr: unknown = null;
  for (const s of starts) { const e = text.lastIndexOf("]"); if (e <= s) continue; try { arr = JSON.parse(text.slice(s, e + 1)); break; } catch { /* try an earlier bracket */ } }
  if (!Array.isArray(arr)) throw new ListenError("listener reply held no JSON array");
  const want = new Set(clips.map(c => c.id)), seen = new Map<string, ListenVerdict>();
  for (const r of arr as Array<Record<string, unknown>>) {
    if (typeof r?.id !== "string" || typeof r?.verdict !== "string") throw new ListenError("listener reply has an entry without a string id and verdict");
    const id = r.id, verdict = r.verdict;
    if (!want.has(id)) throw new ListenError("listener answered a clip it was not given: " + id);
    if (!verdicts.includes(verdict)) throw new ListenError("listener gave clip " + id + " a label outside " + verdicts.join("/") + ": " + verdict);
    if (seen.has(id)) throw new ListenError("listener answered clip " + id + " twice");
    seen.set(id, { id, verdict, note: String(r?.note ?? "").slice(0, 4000) });
  }
  const missing = clips.filter(c => !seen.has(c.id)).map(c => c.id);
  if (missing.length) throw new ListenError("listener skipped " + missing.length + " clip(s): " + missing.join(", "));
  return clips.map(c => seen.get(c.id)!);
}

/** The subscription lane's command and environment: Worker.ts astra in ask mode, with every OpenAI key variable removed. */
export function astraCommand(dir: string, slug: string, env: NodeJS.ProcessEnv = process.env): { argv: string[]; env: NodeJS.ProcessEnv } {
  // No key variable reaches the run, and Bun loads no .env on the way, so the codex child can only use the subscription login.
  const clean: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(env).filter(([k]) => !/^(OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY)/.test(k))), BUN_OPTIONS: "--no-env-file" };
  return { argv: [process.execPath, join(getClaudeDir(), "LIFEOS/TOOLS/Worker.ts"), "astra", "--mode", "ask", "--effort", "medium", "--slug", slug, "--cwd", dir, "--timeout-ms", "900000"], env: clean };
}

/** Deletes what a listen run leaves holding its clips' bytes, found without trusting the run's result line (a Worker
 *  killed mid-run prints none): the run's event log, by the slug the caller chose, and every codex session rollout
 *  under the isolated homes that names the run's staging folder (a fresh mkdtemp path no other run shares). Returns the
 *  files removed. Never throws. */
export function scrubListenTraces(o: { eventsFile?: string; stagingDir?: string; homesRoot?: string }): string[] {
  const gone: string[] = [], homesRoot = o.homesRoot ?? codexHomesRoot();
  try { if (o.eventsFile && /\/MEMORY\/WORK\//.test(o.eventsFile) && existsSync(o.eventsFile)) { rmSync(o.eventsFile, { force: true }); gone.push(o.eventsFile); } } catch { /* reported by the caller's run result */ }
  if (!o.stagingDir || !existsSync(homesRoot)) return gone;
  let rels: string[] = [];
  try { rels = readdirSync(homesRoot, { recursive: true }) as string[]; } catch { return gone; }
  const recent = Date.now() - 6 * 3600_000;
  for (const rel of rels) {
    if (!/(^|\/)sessions\/.*rollout-[^/]*\.jsonl$/.test(rel)) continue;
    const f = join(homesRoot, rel);
    try { if (statSync(f).mtimeMs < recent || !readFileSync(f, "utf8").includes(o.stagingDir)) continue; rmSync(f, { force: true }); gone.push(f); } catch { /* unreadable: leave it */ }
  }
  return gone;
}

/** Refuses unless codex is signed in with a ChatGPT subscription: `codex login --with-api-key` writes the same file and
 *  bills the API, so the file existing proves nothing. */
export function subscriptionProblem(authFile = join(homedir(), ".codex", "auth.json")): string | null {
  if (!existsSync(authFile)) return "codex is not signed in (no " + authFile + "); the listener runs only on the ChatGPT subscription";
  const r = codexSubscriptionAuth(readFileSync(authFile, "utf8"), authFile);
  return r.ok ? null : r.error;
}

export function astraRunner(slug = "assay-listen", authFile?: string): ListenRunner {
  return (dir, brief) => new Promise((ok, fail) => {
    const refused = subscriptionProblem(authFile);
    if (refused) return fail(new ListenError("listener refused: " + refused));
    const runSlug = slug + "-" + randomBytes(4).toString("hex"), { argv, env } = astraCommand(dir, runSlug);
    const eventsFile = join(getClaudeDir(), "LIFEOS", "MEMORY", "WORK", runSlug, "astra-events.jsonl");
    const p = spawn(argv[0], argv.slice(1), { env, cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
    p.stdin.on("error", () => { /* an early exit closes the pipe; the close handler reports it */ });
    let out = "", err = "";
    p.stdout.on("data", d => out += d); p.stderr.on("data", d => err += d);
    p.on("error", e => fail(new ListenError("listener did not start: " + e.message)));
    p.on("close", () => {
      const line = out.trim().split("\n").reverse().find(l => l.startsWith("{"));
      let j: { verdict?: string; final_message?: string; reason?: string; events_file?: string } = {};
      try { j = line ? JSON.parse(line) : {}; } catch { /* reported below */ }
      // the event log and codex's rollout hold every clip's bytes as the model read them: they go as soon as the run ends
      scrubListenTraces({ eventsFile: j.events_file ?? eventsFile, stagingDir: dir });
      if (j.events_file && j.events_file !== eventsFile) scrubListenTraces({ eventsFile });
      if (j.verdict !== "success" || !j.final_message) return fail(new ListenError("listener run failed: " + (j.reason ?? j.verdict ?? (err.trim().split("\n").pop() || "no result line"))));
      ok(j.final_message);
    });
    p.stdin.end(brief);
  });
}

/** The context and the question every cut listen asks, shared by CutEval (the measurement) and the cut engine (the
 *  production step), so what is measured is what runs. */
export const CUT_CONTEXT = "These clips come from one raw talking-head recording before editing. Words worth cutting are false starts, a take he says again right after, fillers, stumbles and throwaway asides; words worth keeping are what he meant to say. Judge by how it sounds (hesitation, restarts, emphasis), not by the words alone.";
export const cutAsk = (words: string, from: number, to: number) =>
  "From " + from.toFixed(1) + " s to " + to.toFixed(1) + " s the speaker says \"" + words + "\". Would a careful editor cut exactly these words from the finished video, or keep them?";

/** The context, windows, question and reply parser for a stumble sweep: the listener hears a whole stretch and names
 *  every stumble, shared by the cut step (TightCut plan --listen), its measurement (CutEval listen) and the video check
 *  (voice-stumbles), so all three hear the same way. */
export const STUMBLE_CONTEXT = "These clips are stretches of one person speaking on camera. A stumble is something a careful editor would cut: a false start, a doubled word, a clipped or swallowed word, a restart, a take said twice, a spoken \"edit\" marker. Ordinary pauses, emphasis and natural speech are not stumbles.";
export const stumbleAsk = (from: number, seconds: number) =>
  "A " + Math.round(seconds) + " s stretch starting at " + from.toFixed(1) + " s of the recording. Verdict stumble if you hear any, else clean. In the note list every stumble as <second>s “<only the words an editor would remove>”, separated by semicolons, seconds counted from the start of this clip; leave the note empty when clean.";
/** Consecutive stretches of at most `max` seconds covering the whole recording. Pure. */
export function sweepWindows(seconds: number, max = 600): Array<[number, number]> {
  if (!(seconds > 0)) return [];
  const n = Math.ceil(seconds / max), len = seconds / n;
  return Array.from({ length: n }, (_, k) => [+(k * len).toFixed(2), k === n - 1 ? seconds : +((k + 1) * len).toFixed(2)] as [number, number]);
}
/** A stumble the listener named: its second (and end, for a range) within the clip, and the words it quoted. */
export interface Stumble { at: number; to?: number; quote: string }
/** Reads a sweep note ("35s “a… a larger”; 171–177s “amazingly… amazingly” then restart"). A part with no second is skipped. Pure. */
export function parseStumbles(note: string): Stumble[] {
  // A stumble is a second (or range) followed by a quote; a part with no quote names nothing to place, and a semicolon
  // inside a quote stays inside it.
  const out: Stumble[] = [];
  for (const m of note.matchAll(/(?<![\d:.\-−])(\d+(?:\.\d+)?)\s*(?:[-–—]\s*(\d+(?:\.\d+)?))?\s*s\b[^“"\d;]{0,40}[“"]([^”"]+)[”"]/g)) {
    const quote = m[3].trim();
    if (quote) out.push({ at: Number(m[1]), ...(m[2] ? { to: Number(m[2]) } : {}), quote });
  }
  return out;
}

export async function listen(clips: ListenClip[], verdicts: string[], o: { context?: string; runner?: ListenRunner; slug?: string; canary?: CanaryMaker } = {}): Promise<ListenResult> {
  invariant(clips.length > 0, "listen needs at least one clip");
  invariant(verdicts.length >= 2, "listen needs at least two verdicts to choose from");
  invariant(new Set(clips.map(c => c.id)).size === clips.length, "clip ids must be unique");
  for (const c of clips) {
    invariant(ID.test(c.id) && !c.id.startsWith("canary"), "clip id must be short lowercase letters, digits and dashes, not starting with canary: " + c.id);
    if (!AUDIO_EXTS.includes(extname(c.file).toLowerCase())) throw new ListenError("not an audio file the listener takes (" + AUDIO_EXTS.join(" ") + "): " + c.file);
    if (!existsSync(c.file)) throw new ListenError("clip file not found: " + c.file);
    if (statSync(c.file).size === 0) throw new ListenError("clip file is empty: " + c.file);
  }
  const dir = mkdtempSync(join(tmpdir(), "assay-listen-"));
  try {
    for (const c of clips) copyFileSync(c.file, join(dir, stagedName(c)));
    const canary = (o.canary ?? macCanary)(dir), cid = "canary" + randomBytes(2).toString("hex");
    // A test may pass a canary maker that makes none; the real one must make its clip, or the run could pass unheard.
    if (!canary && !o.canary) throw new ListenError("listener refused: the canary clip could not be made (the system voice or ffmpeg failed), so a hearing could not be proven");
    const all = canary ? [...clips, { id: cid, file: canary.file, ask: "A check clip: write the one word you hear in the note; any verdict." }] : clips;
    if (canary && canary.file !== join(dir, stagedName(all[all.length - 1]))) { copyFileSync(canary.file, join(dir, stagedName(all[all.length - 1]))); rmSync(canary.file, { force: true }); }
    const reply = await (o.runner ?? astraRunner(o.slug))(dir, listenBrief(all, verdicts, o.context));
    const got = parseListen(reply, all, verdicts);
    if (canary) {
      const heard = got.find(v => v.id === cid)!.note.toLowerCase();
      const said = (heard.match(/[a-z]+/g) ?? []) as string[];
      // the word itself, and no other canary word beside it, so a list of guesses cannot pass
      if (!said.includes(canary.word.toLowerCase()) || said.some(w => w !== canary.word.toLowerCase() && CANARY_WORDS.includes(w))) throw new ListenError("listener did not hear its audio: the canary said \"" + canary.word + "\", the listener wrote \"" + heard.slice(0, 80) + "\"");
    }
    return { verdicts: got.filter(v => v.id !== cid), canary: canary ? "heard" : "skipped" };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const a = process.argv.slice(2), flag = (k: string) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  if (a[0] !== "ask" || !a[1] || !a[2] || !flag("--verdicts")) { console.error('usage: AudioListen.ts ask <audio-file> "<question>" --verdicts a,b [--json]'); process.exit(2); }
  try {
    const r = await listen([{ id: "a", file: resolve(a[1]), ask: a[2] }], flag("--verdicts")!.split(",").map(s => s.trim()).filter(Boolean));
    const v = r.verdicts[0];
    console.log(a.includes("--json") ? JSON.stringify({ ...v, canary: r.canary }) : v.verdict + " · " + v.note + " (canary " + r.canary + ")");
  } catch (e) { console.error(String((e as Error).message)); process.exit(e instanceof ListenError ? 3 : 2); }
}

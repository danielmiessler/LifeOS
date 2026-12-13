#!/usr/bin/env bun
/**
 * DjSet.ts — watches a DJ set video and reports how much real DJ work is happening.
 *
 *   bun skills/DJSet/Tools/DjSet.ts rate <url|file> [flags]     full run: fetch, measure, observe, rate, report
 *   bun skills/DJSet/Tools/DjSet.ts score <run-dir>             re-rate saved observations (no model call, no cost)
 *
 * Flags for `rate`:
 *   --windows <n>        how many stretches to watch closely (default 8)
 *   --window-secs <s>    length of each (default 60)
 *   --start <s> --end <s>  analyse only this part of the video (seconds)
 *   --model <alias>      observing model, a CROSS_VENDOR alias (default: the registry's strongest Google model)
 *   --witness <alias|none>  second model that reads the silent footage on its own (default: another Google model)
 *   --fps <n>            frames a second the models see (default 4; 1 misreads which control a hand is on)
 *   --quick              4 windows, no witness, no combined pass
 *   --no-research        skip the web lookup of what the gear automates
 *   --public-material    attest that this URL points to public media
 *   --out <dir>          where the run is written (default: a folder under the system temp dir)
 *   --keep-media         keep the downloaded video and the clips
 *   --json               print result.json to stdout instead of the summary
 *
 * Exit codes: 0 rated, 1 usage or fetch error, 2 a required tool (yt-dlp, ffmpeg) or the Google key is missing, 3 a model pass failed.
 *
 * How it works: observations are taken separately and joined in code (Score.ts), so no model is asked for a rating.
 * (1) ffmpeg measures level changes in the low, mid and high bands. (2) A model listens to the audio alone and logs mix
 * events. (3) One or two models watch the footage with the sound removed and log which control each hand touched.
 * (4) The mixer's level meters are read off the pixels and checked against the audio (Meters.ts); a model only says
 * where they are. A fifth, combined pass records what a model seeing and hearing together reports, and rates nothing.
 * Env: GOOGLE_API_KEY (the Assay video transport reads it). Needs yt-dlp for URLs and ffmpeg/ffprobe.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { CROSS_VENDOR, STRONGEST, isRetiredArgonModel } from "../../../LIFEOS/TOOLS/models.ts";
import { assertVideoJudgeReady, judgeVideo } from "../../../LIFEOS/ASSAY/VideoJudge.ts";
import { channelsAt, litPixels, MIN_PULSE, pulse, readableBox, syncTest, toPixelBox, type Box, type MeterTrace } from "./Meters.ts";
import { AUDIO_KINDS, CONTROL_CLASSES, changePoints, pickWindows, scoreSet, type Action, type AudioEvent, type AudioKind, type ChangePoint, type ControlClass, type GearState, type JointReading, type Result, type SetObs, type Span, type VideoLog, type WindowObs } from "./Score.ts";

type Flags = { windows: number; windowSecs: number; start?: number; end?: number; model: string; witness: string | null; fps: number; quick: boolean; research: boolean; out?: string; keepMedia: boolean; json: boolean; publicMaterial: boolean };
type Gear = { items: { role: string; make_and_model: string; how_identified: string; seen: string }[]; camera: string; sync_lights: "lit" | "unlit" | "not_readable"; software: string };
type MeterLoc = { meters: { label: string; box_2d: number[] }[] };
type Run = { source: { input: string; url: string | null; title: string; uploader: string; duration: number; offset: number }; models: { observer: string; witness: string | null; fps: number }; gear: Gear | null; gearNotes: { text: string; sources: string[] } | null; obs: SetObs; tokens: number; seconds: number };

const fail = (code: number, msg: string): never => { console.error(msg); process.exit(code); };
const log = (m: string) => console.error(`[djset] ${m}`);
const hms = (s: number) => { const t = Math.max(0, Math.round(s)); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), x = t % 60; return `${h ? `${h}:` : ""}${String(m).padStart(h ? 2 : 1, "0")}:${String(x).padStart(2, "0")}`; };
const run = (cmd: string, args: string[], maxBuffer = 64 * 1024 * 1024) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
const has = (cmd: string) => { try { execFileSync("which", [cmd], { stdio: "ignore" }); return true; } catch { return false; } };
const modelId = (alias: string) => CROSS_VENDOR[alias] ?? alias;

export function parseFlags(argv: string[]): { src: string; flags: Flags } {
  const flags: Flags = { windows: 8, windowSecs: 60, model: STRONGEST.google, witness: "auto", fps: 4, quick: false, research: true, keepMedia: false, json: false, publicMaterial: false };
  let src = "";
  const num = (v: string | undefined, name: string) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) fail(1, `${name} needs a number`); return n; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--windows") flags.windows = Math.max(1, Math.round(num(argv[++i], a)));
    else if (a === "--window-secs") flags.windowSecs = Math.max(20, num(argv[++i], a));
    else if (a === "--start") flags.start = num(argv[++i], a);
    else if (a === "--end") flags.end = num(argv[++i], a);
    else if (a === "--model") flags.model = argv[++i] ?? "";
    else if (a === "--witness") flags.witness = argv[++i] === "none" ? null : argv[i];
    else if (a === "--fps") flags.fps = num(argv[++i], a);
    else if (a === "--quick") flags.quick = true;
    else if (a === "--no-research") flags.research = false;
    else if (a === "--out") flags.out = argv[++i];
    else if (a === "--keep-media") flags.keepMedia = true;
    else if (a === "--json") flags.json = true;
    else if (a === "--public-material") flags.publicMaterial = true;
    else if (a.startsWith("--")) fail(1, `unknown flag ${a}`);
    else src = a;
  }
  if (flags.quick) { flags.windows = Math.min(flags.windows, 4); flags.witness = null; }
  if (flags.witness === "auto") flags.witness = ["carbon", "gemini"].find((k) => CROSS_VENDOR[k] && modelId(k) !== modelId(flags.model)) ?? null;
  for (const model of [flags.model, flags.witness]) {
    if (model && isRetiredArgonModel(modelId(model))) fail(1, model + " is retired");
  }
  return { src, flags };
}

// ── Media ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function acquire(src: string, dir: string, flags: Flags): Run["source"] & { file: string; downloaded: boolean } {
  const offset = flags.start ?? 0;
  if (!/^https?:\/\//i.test(src)) {
    const file = resolve(src);
    if (!existsSync(file)) fail(1, `no such file: ${file}`);
    return { input: src, url: null, title: basename(file), uploader: "", duration: 0, offset, file, downloaded: false };
  }
  let url: URL;
  try { url = new URL(src); } catch { return fail(1, `not a URL: ${src}`); }
  if (!has("yt-dlp")) fail(2, "yt-dlp is not installed (see Setup.md)");
  const meta = run("yt-dlp", ["--no-warnings", "--skip-download", "--print", "%(title)s\t%(uploader)s\t%(duration)s", url.href]).trim().split("\t");
  const file = join(dir, "source.mp4");
  const args = ["-q", "--no-warnings", "-f", "bv*[height<=720][vcodec^=avc]+ba[ext=m4a]/b[height<=720]/b", "--merge-output-format", "mp4", "-o", file];
  if (flags.start !== undefined || flags.end !== undefined) args.push("--download-sections", `*${flags.start ?? 0}-${flags.end ?? "inf"}`, "--force-keyframes-at-cuts");
  log(`downloading ${meta[0] ?? url.href}`);
  run("yt-dlp", [...args, url.href]);
  return { input: src, url: url.href, title: meta[0] ?? "", uploader: meta[1] ?? "", duration: Number(meta[2]) || 0, offset, file, downloaded: true };
}

const probeDuration = (file: string) => Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).trim());

/** Level of one band in dB, one value per `hop` seconds. Streams PCM from ffmpeg, so a two-hour set never sits in memory. */
async function bandDb(file: string, filter: string, rate: number, hop: number, from?: number, to?: number): Promise<number[]> {
  const args = ["-v", "error", ...(from !== undefined ? ["-ss", String(from)] : []), ...(to !== undefined ? ["-to", String(to)] : []), "-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-af", filter, "-f", "s16le", "-"];
  const proc = Bun.spawn(["ffmpeg", ...args], { stdout: "pipe", stderr: "ignore" });
  const per = Math.round(rate * hop);
  const out: number[] = [];
  let sum = 0, n = 0, carry: number | null = null;
  for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
    let i = 0;
    if (carry !== null && chunk.length) { const v = ((chunk[0] << 8) | carry) << 16 >> 16; sum += v * v; n++; i = 1; carry = null; if (n === per) { out.push(10 * Math.log10(sum / n / 1.07e9 + 1e-10)); sum = 0; n = 0; } }
    for (; i + 1 < chunk.length; i += 2) {
      const v = ((chunk[i + 1] << 8) | chunk[i]) << 16 >> 16;
      sum += v * v;
      if (++n === per) { out.push(10 * Math.log10(sum / n / 1.07e9 + 1e-10)); sum = 0; n = 0; }
    }
    if (i < chunk.length) carry = chunk[i];
  }
  await proc.exited;
  return out;
}

const cutClip = (file: string, start: number, dur: number, out: string) => run("ffmpeg", ["-v", "error", "-y", "-ss", String(start), "-t", String(dur), "-i", file, "-vf", "scale=-2:'min(720,ih)'", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out]);
const mute = (clip: string, out: string) => run("ffmpeg", ["-v", "error", "-y", "-i", clip, "-an", "-c:v", "copy", out]);
const audioOf = (file: string, out: string, start?: number, dur?: number) => run("ffmpeg", ["-v", "error", "-y", ...(start !== undefined ? ["-ss", String(start)] : []), ...(dur !== undefined ? ["-t", String(dur)] : []), "-i", file, "-vn", "-ac", "1", "-ar", "32000", "-c:a", "aac", "-b:a", "64k", out]);
const still = (file: string, t: number, out: string) => run("ffmpeg", ["-v", "error", "-y", "-ss", String(Math.max(0, t)), "-i", file, "-frames:v", "1", "-q:v", "3", out]);

function montage(file: string, times: number[], out: string) {
  const inputs = times.flatMap((t) => ["-ss", String(Math.max(0, t)), "-t", "2", "-i", file]);
  const graph = times.map((_, i) => `[${i}:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25[v${i}]`).join(";") + ";" + times.map((_, i) => `[v${i}]`).join("") + `concat=n=${times.length}:v=1:a=0[v]`;
  run("ffmpeg", ["-v", "error", "-y", ...inputs, "-filter_complex", graph, "-map", "[v]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", out]);
}

// ── What the models are asked to observe ─────────────────────────────────────────────────────────────────────────────

const S = { n: { type: "NUMBER" }, s: { type: "STRING" }, i: { type: "INTEGER" } };
const obj = (properties: Record<string, unknown>) => ({ type: "OBJECT", properties, required: Object.keys(properties) });
const arr = (items: unknown) => ({ type: "ARRAY", items });

const AUDIO_SCHEMA = obj({ events: arr(obj({ t_start: S.n, t_end: S.n, kind: { type: "STRING", enum: [...AUDIO_KINDS] }, description: S.s })), bpm: S.n });
const AUDIO_PROMPT = `This is audio from a DJ set. Log every audible change that a DJ's mixing could cause, in time order. Times are seconds from the start of this audio.
Kinds: incoming_track_audible (a second track becomes audible under or over the one playing), bass_swap (the low end changes from one track to the other), outgoing_track_gone (the earlier track is no longer audible), bass_cut, bass_return, eq_change, filter_sweep, effect (echo, reverb, delay, flanger and similar added on top), loop_or_roll (a short section repeating), cut_or_chop (sound switched in or out sharply), scratch, tempo_change, volume_change, beats_out_of_phase (two kick drums audibly flamming against each other), key_clash (two tracks audibly out of tune with each other).
Log only what you hear. A change that is plainly part of one track's own arrangement (its breakdown, its build, its drop) is not an event. Give the tempo in BPM when it is steady, otherwise 0.`;

const VIDEO_SCHEMA = obj({
  actions: arr(obj({ t_start: S.n, t_end: S.n, hand: S.s, unit: S.s, control_class: { type: "STRING", enum: [...CONTROL_CLASSES] }, control: S.s, motion: S.s })),
  visible: arr(obj({ t_start: S.n, t_end: S.n })),
  decks_running: S.i, meters_active: S.i, displays_lit: { type: "STRING", enum: ["yes", "no", "unknown"] },
});
const videoPrompt = (gear: string) => `This is footage of a DJ at their equipment with the sound removed. Report only what is visible. Times are seconds from the start of this clip.${gear ? `\nEquipment in view, identified earlier: ${gear}.` : ""}
actions: every moment a hand touches or moves a control, in time order. Give the hand (left, right), the unit (left deck, mixer, right deck, controller, laptop, other), the control class, exactly which control (for example "channel 2 LOW EQ knob"), and what the hand did (turn, slide up, slide down, press, tap, nudge, spin back, hold, rest on). A hand in the air, clapping, pointing, or resting off the equipment is not an action.
visible: the spans of the clip in which the mixer and deck controls are in frame clearly enough to tell which control a hand is on. Leave out any span where the camera is on the crowd or the DJ's face, is too far away, or the controls are hidden.
decks_running: how many decks are visibly running, meaning a platter turning with a record on it or a display whose waveform or time counter is advancing. meters_active: how many mixer channel level meters are visibly moving. Use -1 for either when this footage does not show it. displays_lit: whether the players' and mixer's displays and lights are on.`;

const JOINT_SCHEMA = obj({
  couplings: arr(obj({ t: S.n, control: S.s, sound: S.s })),
  sound_without_hands: arr(obj({ t: S.n, sound: S.s, hands: S.s })),
  moves_without_sound: arr(obj({ t: S.n, control: S.s })),
  picture_matches_sound: { type: "STRING", enum: ["yes", "no", "cannot_tell"] },
});
const JOINT_PROMPT = `Watch and listen to this clip of a DJ at their equipment. Times are seconds from the start of the clip. List only what you can both see and hear.
couplings: moments where a hand visibly moves a control and the sound changes with it. Name the control and the change.
sound_without_hands: moments where the mix audibly changes in a way a DJ would cause (a second track arriving, the bass changing over, an echo or filter coming in, a sharp cut) while the controls are in frame and no hand is on them. Say where the hands were.
moves_without_sound: moments where a hand clearly turns or slides a mixer control and nothing in the sound changes.
picture_matches_sound: whether the picture and the sound belong to the same moment, going by the DJ's movement, the crowd, and any visible level meters or waveforms moving in time with the music.`;

const GEAR_SCHEMA = obj({
  items: arr(obj({ role: S.s, make_and_model: S.s, how_identified: { type: "STRING", enum: ["read_on_unit", "recognised_by_layout", "guess"] }, seen: S.s })),
  camera: S.s, sync_lights: { type: "STRING", enum: ["lit", "unlit", "not_readable"] }, software: S.s,
});
const GEAR_PROMPT = `These are short moments from one DJ set video. List each piece of DJ equipment in view: its role (player, turntable, mixer, controller, laptop, effects unit, other), its make and model as exactly as the footage allows, how you identified it (read_on_unit when a name or model number is legible, recognised_by_layout, or guess), and what you saw that identifies it.
camera: one line on where the camera is and whether the hands and controls can be seen.
sync_lights: whether a SYNC or BEAT SYNC indicator is visibly lit on any player.
software: any DJ software visible on a laptop screen, or an empty string.`;

const METER_SCHEMA = obj({ meters: arr(obj({ label: S.s, box_2d: arr(S.i) })) });
const METER_PROMPT = `This is one frame of a DJ's equipment. Find the mixer's level meters: the vertical columns of small LED segments that show audio level. Return one entry per meter: label "master" for the master output meter (often two columns side by side; return one box around both), and "channel 1", "channel 2" and so on for each channel's own meter, numbered as printed on the mixer. box_2d is [ymin, xmin, ymax, xmax] on a 0 to 1000 scale of this image, drawn tightly around the LED column. Return an empty list when no level meter is visible.`;

// ── Model passes ─────────────────────────────────────────────────────────────────────────────────────────────────────

let tokens = 0;
async function observe<T>(file: string, mimeType: string, prompt: string, schema: Record<string, unknown>, model: string, label: string, publicMaterial: boolean, fps?: number): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await judgeVideo(file, { prompt, schema, model: modelId(model), mimeType, fps, caller: "DJSet", publicMaterial, displayName: `djset-${label}` });
      tokens += r.usage?.totalTokenCount ?? 0;
      return r.parsed as T;
    } catch (e) { last = e; log(`${label}: attempt ${attempt + 1} failed: ${String((e as Error).message).slice(0, 160)}`); await Bun.sleep(3000 * (attempt + 1)); }
  }
  throw new Error(`${label} failed three times: ${(last as Error)?.message}`);
}

async function pool<T>(jobs: (() => Promise<T>)[], width: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, async () => { while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); } }));
  return out;
}

const clamp = (t: unknown, dur: number) => Math.min(dur, Math.max(0, Number(t) || 0));
const toEvents = (raw: any, dur: number, shift = 0): AudioEvent[] => (raw?.events ?? []).filter((e: any) => AUDIO_KINDS.includes(e.kind)).map((e: any) => ({ t0: shift + clamp(e.t_start, dur), t1: shift + Math.max(clamp(e.t_start, dur), clamp(e.t_end, dur)), kind: e.kind as AudioKind, note: String(e.description ?? "") }));
function toVideoLog(raw: any, dur: number): VideoLog {
  const actions: Action[] = (raw?.actions ?? []).filter((a: any) => CONTROL_CLASSES.includes(a.control_class)).map((a: any) => ({ t0: clamp(a.t_start, dur), t1: Math.max(clamp(a.t_start, dur), clamp(a.t_end, dur)), hand: String(a.hand ?? ""), unit: String(a.unit ?? ""), cls: a.control_class as ControlClass, control: String(a.control ?? ""), motion: String(a.motion ?? "") }));
  const visible: Span[] = (raw?.visible ?? []).map((s: any) => ({ t0: clamp(s.t_start, dur), t1: clamp(s.t_end, dur) })).filter((s: Span) => s.t1 > s.t0);
  const state: GearState = { decks_running: Number.isInteger(raw?.decks_running) ? raw.decks_running : -1, meters_active: Number.isInteger(raw?.meters_active) ? raw.meters_active : -1, displays_lit: ["yes", "no"].includes(raw?.displays_lit) ? raw.displays_lit : "unknown" };
  return { actions, visible, state };
}
const toJoint = (raw: any, dur: number): JointReading => ({
  couplings: (raw?.couplings ?? []).map((c: any) => ({ t: clamp(c.t, dur), control: String(c.control ?? ""), sound: String(c.sound ?? "") })),
  sound_without_hands: (raw?.sound_without_hands ?? []).map((c: any) => ({ t: clamp(c.t, dur), sound: String(c.sound ?? ""), hands: String(c.hands ?? "") })),
  moves_without_sound: (raw?.moves_without_sound ?? []).map((c: any) => ({ t: clamp(c.t, dur), control: String(c.control ?? "") })),
  picture_matches_sound: ["yes", "no"].includes(raw?.picture_matches_sound) ? raw.picture_matches_sound : "cannot_tell",
});

/** Cite the provider's reported title without making a request to its URL. */
export function sourceTitle(uri: string, title: string): string {
  if (title) return title;
  try { return new URL(uri).hostname; } catch { return "Unknown source"; }
}

export function isPublicMaterial(source: string, attested: boolean): boolean {
  return attested && /^https?:\/\//i.test(source);
}

/** Meter traces at `rate` frames a second over [from, to) of the file: lit LED pixels per meter box per frame. */
async function readMeters(file: string, boxes: Box[], rate: number, from?: number, to?: number): Promise<MeterTrace[]> {
  const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w)), y1 = Math.max(...boxes.map((b) => b.y + b.h));
  const W = x1 - x0, H = y1 - y0, frame = W * H * 3;
  const args = ["-v", "error", ...(from !== undefined ? ["-ss", String(from)] : []), ...(to !== undefined ? ["-to", String(to)] : []), "-i", file, "-an", "-vf", `crop=${W}:${H}:${x0}:${y0},fps=${rate}`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"];
  const proc = Bun.spawn(["ffmpeg", ...args], { stdout: "pipe", stderr: "ignore" });
  const traces: MeterTrace[] = boxes.map((b) => ({ label: b.label, lit: [] }));
  const buf = new Uint8Array(frame); let fill = 0;
  for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
    let off = 0;
    while (off < chunk.length) {
      const take = Math.min(frame - fill, chunk.length - off);
      buf.set(chunk.subarray(off, off + take), fill); fill += take; off += take;
      if (fill === frame) {
        boxes.forEach((b, k) => { let lit = 0; for (let row = b.y - y0; row < b.y - y0 + b.h; row++) { const start = (row * W + (b.x - x0)) * 3; lit += litPixels(buf, start, start + b.w * 3); } traces[k].lit.push(lit); });
        fill = 0;
      }
    }
  }
  await proc.exited;
  return traces;
}

async function researchGear(gear: Gear): Promise<Run["gearNotes"]> {
  const names = [...new Set(gear.items.filter((g) => g.how_identified !== "guess" && g.make_and_model.trim()).map((g) => g.make_and_model.trim()))].slice(0, 6);
  if (!names.length) return null;
  const query = `For each of these DJ products: ${names.join("; ")}. From the manufacturer's manual or product page, list in two or three short lines per product: what it can do automatically that a DJ would otherwise do by hand (beat sync, quantize, beat jump, auto beat loop, key sync or key shift, stems, auto-mix), and where its main mixing controls sit. Name the page each fact comes from.`;
  try {
    const raw = JSON.parse(run("bun", [join(import.meta.dir, "../../../LIFEOS/TOOLS/GeminiSearch.ts"), "--neon", "--json", "--max-tokens", "3000", query]));
    const cand = raw?.candidates?.[0];
    const text = (cand?.content?.parts ?? []).map((p: any) => p.text ?? "").join("").trim();
    const chunks: { uri: string; title: string }[] = (cand?.groundingMetadata?.groundingChunks ?? []).map((c: any) => ({ uri: String(c.web?.uri ?? ""), title: String(c.web?.title ?? "") })).filter((c: { uri: string }) => /^https:\/\//.test(c.uri));
    const sources = [...new Set(chunks.slice(0, 12).map((c) => sourceTitle(c.uri, c.title)))];
    return text ? { text, sources } : null;
  } catch (e) { log(`gear lookup failed: ${String((e as Error).message).slice(0, 160)}`); return null; }
}

// ── Report ───────────────────────────────────────────────────────────────────────────────────────────────────────────

function link(run_: Run, t: number): string {
  const u = run_.source.url;
  if (u && /youtube\.com|youtu\.be/.test(u)) return `[${hms(t)}](${u}${u.includes("?") ? "&" : "?"}t=${Math.floor(t)}s)`;
  return hms(t);
}
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function report(r: Run, res: Result): string {
  const a = res.authenticity, L: string[] = [];
  L.push(`# DJ set read: ${r.source.title || r.source.input}`, "");
  if (r.source.uploader) L.push(`${r.source.uploader}${r.source.url ? ` · ${r.source.url}` : ""}`, "");
  L.push(`**${a.verdict}.** Confidence ${a.confidence}.`, "");
  L.push("| Rating | Value | What it rests on |", "|---|---|---|");
  L.push(`| Authenticity | ${a.score === null ? "not rated" : `${a.score} / 100`} | ${a.required.explained} of ${a.required.explained + a.required.unexplained} visible track changes had a hand on a control that causes them; ${a.contradictions} gear-state contradictions |`);
  L.push(`| Work rate | ${res.work.score === null ? "not rated" : `${res.work.score} / 100`} | ${res.work.actionsPerMin} control actions a minute (${res.work.mixPerMin} on the mix, ${res.work.prepPerMin} preparing), hands on the gear ${pct(res.work.handsOnShare)} of the time |`);
  L.push(`| Skill | ${res.skill.score === null ? "not rated" : `${res.skill.score} / 100 · ${res.skill.tier}`} | ${res.skill.note || `${res.skill.techniques.join(", ") || "no technique seen being performed"}`} |`);
  L.push(`| View | ${pct(res.coverage.observableShare)} | of the ${hms(res.coverage.windowSecs)} watched closely showed the controls; that is ${pct(res.coverage.sampledShare)} of the ${hms(res.coverage.setSecs)} analysed |`);
  L.push("");
  if (res.skill.score !== null) L.push(`Skill parts: ${Object.entries(res.skill.parts).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(" · ")}.`, "");
  L.push("## Cross-checks", "");
  if (res.vision.witnessAgreement !== null) L.push(`- Two models read the silent footage separately and agreed on ${pct(res.vision.witnessAgreement)} of the control actions. Only agreed actions count as work.`);
  else L.push("- One model read the silent footage; no second witness ran, so every action is single-witness.");
  const em = res.vision.effectiveMoves, cp = res.vision.coupling;
  if (em.total) L.push(`- ${em.confirmed} of ${em.total} EQ, fader and filter moves came with a measured level change in the sound. Moves on a channel that is not yet in the mix measure as nothing, so this is a floor.`);
  if (cp.changePoints) L.push(`- ${cp.covered} of ${cp.changePoints} measured level changes fell while a hand was on a mix control${cp.lift !== null ? `; chance would give ${pct(cp.chance)}, so ${cp.lift}× chance` : " (hands were on the gear too much of the time for this to separate from chance)"}.`);
  if (r.obs.windows.some((w) => w.joint)) L.push(`- Seeing and hearing together, the model reported ${res.joint.couplings} moves that changed the sound, ${res.joint.soundWithoutHands} mix changes with no hand on the controls, and ${res.joint.movesWithoutSound} moves that changed nothing${res.joint.pictureMismatchWindows * 2 >= r.obs.windows.length ? `; in ${res.joint.pictureMismatchWindows} of ${r.obs.windows.length} windows the picture did not look like it belonged to the sound` : ""}. This reading is not part of any rating: a model that sees and hears together tends to report what it expects.`);
  const m = res.meters;
  if (m.sync) L.push(`- Master meter against the audio, read off the pixels: ${m.sync.verdict === "in_sync" ? "it moves with this sound" : m.sync.verdict === "out_of_sync" ? "it moves, but not with this sound" : "no clear answer"} (r ${m.sync.r} at ${m.sync.lagSecs} s, against ${m.sync.nullMean} for the same audio misaligned; z ${m.sync.z}). The boxes read are drawn in evidence/meters.jpg.`);
  if (m.transitionsRead) L.push(`- Channel meters at ${m.transitionsRead} heard track arrivals: two or more lit at ${m.twoDecks}, one lit at ${m.oneDeck}. A hand over a meter reads as unlit, so single readings mean little.`);
  if (!m.sync && !m.transitionsRead) L.push("- No mixer level meter could be read, so nothing on screen ties the hands to the sound; the authenticity reading rests on hand timing alone, which a performer turning real knobs over a recording would pass.");
  if (res.set.transitionsPerHour !== null) L.push(`- Across the audio: about ${res.set.transitionsPerHour} track changes an hour, ${res.set.flawsPerTenMin} audible clashes per ten minutes.`);
  L.push("", "## Evidence", "");
  const against = res.evidence.filter((e) => e.weight < 0), forIt = res.evidence.filter((e) => e.weight > 0);
  if (against.length) { L.push("Against a live mix:", ""); for (const e of against) L.push(`- ${link(r, e.t)} ${e.kind.replace(/_/g, " ")}: ${e.detail}`); L.push(""); }
  if (forIt.length) { L.push("For a live mix (strongest first):", ""); for (const e of [...forIt].sort((x, y) => y.weight - x.weight || x.t - y.t).slice(0, 14)) L.push(`- ${link(r, e.t)} ${e.kind.replace(/_/g, " ")}: ${e.detail}${e.status === "explained_one" ? " (one witness)" : ""}`); L.push(""); }
  if (!against.length && !forIt.length) L.push("No audible mix event could be tied to, or shown to lack, a visible action.", "");
  L.push("## Gear", "");
  if (r.gear) {
    for (const g of r.gear.items) L.push(`- ${g.role}: ${g.make_and_model} (${g.how_identified.replace(/_/g, " ")}: ${g.seen})`);
    L.push("", `Camera: ${r.gear.camera} Sync lights: ${r.gear.sync_lights.replace(/_/g, " ")}.${r.gear.software ? ` Software: ${r.gear.software}.` : ""}`, "");
  } else L.push("Not identified.", "");
  if (r.gearNotes) { L.push("What this gear automates (looked up, not from the footage):", "", r.gearNotes.text, ""); if (r.gearNotes.sources.length) { L.push("Sources:", ""); for (const s of r.gearNotes.sources) L.push(`- ${s}`); L.push(""); } }
  L.push("## How to read this", "");
  L.push(`Watched ${r.obs.windows.length} stretches of ${hms(r.obs.windows[0]?.dur ?? 0)} at ${r.models.fps} frames a second with ${modelId(r.models.observer)}${r.models.witness ? ` and ${modelId(r.models.witness)}` : ""}; ${r.tokens.toLocaleString()} tokens, ${hms(r.seconds)}. The numbers come from a fixed scoring table applied to what the models saw and heard separately; they are comparable between runs of this tool and have not been calibrated against a panel of DJs. A camera that never shows the controls gives no rating, and a performer who mimes the right control at the right moment would pass.`);
  return L.join("\n") + "\n";
}

function summary(r: Run, res: Result, dir: string): string {
  const a = res.authenticity;
  return [`${r.source.title || r.source.input}: ${a.verdict} (confidence ${a.confidence})`,
    `Authenticity ${a.score ?? "n/a"} · Work rate ${res.work.score ?? "n/a"} · Skill ${res.skill.score ?? "n/a"}${res.skill.score !== null ? ` (${res.skill.tier})` : ""} · View ${pct(res.coverage.observableShare)}`,
    `Report: ${join(dir, "report.md")}`].join("\n");
}

// ── Commands ─────────────────────────────────────────────────────────────────────────────────────────────────────────

async function rate(src: string, flags: Flags) {
  const t0 = Date.now();
  if (!src) fail(1, "usage: DjSet.ts rate <url|file> [flags]");
  for (const tool of ["ffmpeg", "ffprobe"]) if (!has(tool)) fail(2, `${tool} is not installed (see Setup.md)`);
  const publicMaterial = isPublicMaterial(src, flags.publicMaterial);
  try { assertVideoJudgeReady({ model: modelId(flags.model), caller: "DJSet", publicMaterial }); } catch (e) { fail(2, (e as Error).message); }
  const dir = resolve(flags.out ?? join(tmpdir(), "djset", `${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 8)}`));
  mkdirSync(join(dir, "clips"), { recursive: true });
  mkdirSync(join(dir, "evidence"), { recursive: true });

  const source = acquire(src, dir, flags);
  const file = source.file;
  const localFrom = source.downloaded ? undefined : flags.start, localTo = source.downloaded ? undefined : flags.end;
  const fileDur = probeDuration(file);
  const base = localFrom ?? 0;                                   // seconds into `file` where the analysed range starts
  const duration = (localTo ?? fileDur) - base;
  if (!(duration > 20)) fail(1, `the analysed range is ${duration.toFixed(0)} s; at least 20 s is needed`);
  log(`analysing ${hms(duration)} of ${source.title}`);

  // 1. Signal measurement.
  const hop = 0.5;
  const [low, mid, high] = await Promise.all([
    bandDb(file, "lowpass=f=160", 8000, hop, localFrom, localTo),
    bandDb(file, "highpass=f=300,lowpass=f=2500", 8000, hop, localFrom, localTo),
    bandDb(file, "highpass=f=5000", 22050, hop, localFrom, localTo),
  ]);
  const changes: ChangePoint[] = [...changePoints(low, hop, "low"), ...changePoints(mid, hop, "mid"), ...changePoints(high, hop, "high")].sort((a, b) => a.t - b.t);
  log(`measured ${changes.length} level changes`);

  // 2. The whole audio, heard alone.
  const chunkSecs = 600, chunks = Math.max(1, Math.ceil(duration / chunkSecs));
  const fullEvents = (await pool(Array.from({ length: chunks }, (_, i) => async () => {
    const start = i * chunkSecs, len = Math.min(chunkSecs, duration - start);
    if (len < 5) return [] as AudioEvent[];
    const out = join(dir, "clips", `audio-${i}.m4a`);
    audioOf(file, out, base + start, len);
    return toEvents(await observe<any>(out, "audio/mp4", AUDIO_PROMPT, AUDIO_SCHEMA, flags.model, `audio-${i}`, publicMaterial), len, start);
  }), 4)).flat();
  log(`heard ${fullEvents.length} mix events across the audio`);

  // 3. Where to look closely, and what the gear is.
  const picks = pickWindows(duration, fullEvents, changes, flags.windows, flags.windowSecs);
  const gearClip = join(dir, "clips", "gear.mp4");
  montage(file, picks.slice(0, 6).map((p) => base + p.start + Math.min(flags.windowSecs, duration - p.start) / 2), gearClip);
  const gear = await observe<Gear>(gearClip, "video/mp4", GEAR_PROMPT, GEAR_SCHEMA, flags.model, "gear", publicMaterial, 1).catch((e) => { log(String(e.message)); return null; });
  const gearLine = gear ? gear.items.map((g) => `${g.role}: ${g.make_and_model}`).join("; ") : "";
  const gearNotesP = gear && flags.research ? researchGear(gear) : Promise.resolve(null);
  log(`watching ${picks.length} windows${gearLine ? ` · ${gearLine}` : ""}`);

  // 4a. The meters: where they are (one model call on a still), then read off the pixels for the whole range.
  const meterP = (async () => {
    try {
      const [vw, vh] = run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file]).trim().split(",").map(Number);
      const at = base + (picks[0]?.start ?? 0) + 5, shot = join(dir, "clips", "meters.jpg");
      still(file, at, shot);
      const loc = await observe<MeterLoc>(shot, "image/jpeg", METER_PROMPT, METER_SCHEMA, flags.model, "meters", publicMaterial);
      const boxes = (loc.meters ?? []).map((m) => toPixelBox(String(m.label).toLowerCase().trim(), m.box_2d ?? [], vw, vh)).filter((b): b is Box => b !== null);
      if (!boxes.length) { log("no level meters in frame"); return null; }
      const draw = boxes.map((b) => `drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=magenta@0.9:t=2`).join(",");
      run("ffmpeg", ["-v", "error", "-y", "-i", shot, "-vf", draw, join(dir, "evidence", "meters.jpg")]);
      const RATE = 10;
      const [traces, env] = await Promise.all([readMeters(file, boxes, RATE, localFrom, localTo), bandDb(file, "anull", 8000, 1 / RATE, localFrom, localTo)]);
      const box = (label: string) => boxes.find((b) => b.label === label)!;
      const master = traces.find((t) => t.label.includes("master"));
      // A channel counts only when its box is big enough to read and its trace pulses with a beat at some point in the set.
      const channels = traces.filter((t) => /channel|ch\s*\d/.test(t.label) && readableBox(box(t.label)) && pulse(t.lit, RATE) >= MIN_PULSE);
      const driver = master ?? (channels.length ? { label: "channels", lit: channels[0].lit.map((_, i) => channels.reduce((a, c) => a + (c.lit[i] ?? 0), 0)) } : null);
      const driverReadable = master ? readableBox(box(master.label)) : channels.length > 0;
      const sync = driver ? syncTest(driver.lit, env, RATE, driverReadable) : null;
      const arrivals = fullEvents.filter((e) => e.kind === "incoming_track_audible").map((e) => e.t0 + 1);
      const readings = channels.length >= 2 ? channelsAt(channels, arrivals, RATE) : [];
      writeFileSync(join(dir, "meters.json"), JSON.stringify({ rate: RATE, boxes, envelope: env.map((x) => +x.toFixed(1)), traces }));
      log(`meters: ${boxes.map((b) => b.label).join(", ")} · sync ${sync?.verdict ?? "n/a"}${sync ? ` (r ${sync.r}, null ${sync.nullMean}, pulse ${sync.pulse}, lag ${sync.lagSecs})` : ""} · readable channels ${channels.map((c) => c.label).join(", ") || "none"}`);
      return { sync, channels: readings, boxes };
    } catch (e) { log(`meter read failed: ${String((e as Error).message).slice(0, 160)}`); return null; }
  })();

  // 4. Each window: silent footage (one or two witnesses), audio alone, and both together.
  const windows = await pool(picks.map((p, i) => async (): Promise<WindowObs> => {
    const dur = Math.min(flags.windowSecs, duration - p.start);
    const clip = join(dir, "clips", `w${i}.mp4`), silent = join(dir, "clips", `w${i}-silent.mp4`), sound = join(dir, "clips", `w${i}.m4a`);
    cutClip(file, base + p.start, dur, clip); mute(clip, silent); audioOf(clip, sound);
    const [a, b, au, j] = await Promise.all([
      observe<any>(silent, "video/mp4", videoPrompt(gearLine), VIDEO_SCHEMA, flags.model, `w${i}-video`, publicMaterial, flags.fps),
      flags.witness ? observe<any>(silent, "video/mp4", videoPrompt(gearLine), VIDEO_SCHEMA, flags.witness, `w${i}-witness`, publicMaterial, flags.fps) : Promise.resolve(null),
      observe<any>(sound, "audio/mp4", AUDIO_PROMPT, AUDIO_SCHEMA, flags.model, `w${i}-audio`, publicMaterial),
      flags.quick ? Promise.resolve(null) : observe<any>(clip, "video/mp4", JOINT_PROMPT, JOINT_SCHEMA, flags.model, `w${i}-joint`, publicMaterial, flags.fps),
    ]);
    log(`window ${i + 1}/${picks.length} at ${hms(source.offset + p.start)} done`);
    return { start: p.start, dur, role: p.role, videoA: toVideoLog(a, dur), videoB: b ? toVideoLog(b, dur) : null, audio: toEvents(au, dur), joint: j ? toJoint(j, dur) : null,
      changes: changes.filter((c) => c.t >= p.start && c.t <= p.start + dur).map((c) => ({ ...c, t: +(c.t - p.start).toFixed(1) })) };
  }), 3).catch((e) => fail(3, (e as Error).message));

  const meters = await meterP;
  const obs: SetObs = { duration, offset: source.offset, fullAudio: { events: fullEvents, analysedSecs: duration }, windows, syncLit: gear?.sync_lights ?? "not_readable", ...(meters ? { meters: { sync: meters.sync, channels: meters.channels } } : {}) };
  const { file: _f, downloaded: _d, ...src_ } = source;
  const result: Run = { source: { ...src_, duration }, models: { observer: flags.model, witness: flags.witness, fps: flags.fps }, gear, gearNotes: await gearNotesP, obs, tokens, seconds: (Date.now() - t0) / 1000 };
  const res = scoreSet(obs);

  // A frame for every moment that counts against a live mix, so the claim can be looked at.
  for (const e of res.evidence.filter((x) => x.weight < 0).slice(0, 12)) { try { still(file, base + e.t - source.offset, join(dir, "evidence", `against-${String(Math.round(e.t)).padStart(5, "0")}s.jpg`)); } catch { /* a missing frame never blocks the report */ } }
  writeOut(dir, result, res);
  if (!flags.keepMedia) { rmSync(join(dir, "clips"), { recursive: true, force: true }); if (source.downloaded) rmSync(file, { force: true }); }
  console.log(flags.json ? JSON.stringify({ dir, result: res }, null, 2) : summary(result, res, dir));
}

function writeOut(dir: string, r: Run, res: Result) {
  writeFileSync(join(dir, "observations.json"), JSON.stringify(r, null, 1));
  writeFileSync(join(dir, "result.json"), JSON.stringify(res, null, 2));
  writeFileSync(join(dir, "report.md"), report(r, res));
}

function rescore(dir: string, json: boolean) {
  const p = join(resolve(dir), "observations.json");
  if (!dir || !existsSync(p) || !statSync(p).isFile()) fail(1, "usage: DjSet.ts score <run-dir>  (a folder holding observations.json)");
  const r = JSON.parse(readFileSync(p, "utf8")) as Run;
  const res = scoreSet(r.obs);
  writeOut(resolve(dir), r, res);
  console.log(json ? JSON.stringify({ dir: resolve(dir), result: res }, null, 2) : summary(r, res, resolve(dir)));
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") { console.log(readFileSync(import.meta.path, "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*\n?/, "").replace(/^ \* ?/gm, "")); process.exit(cmd ? 0 : 1); }
  const { src, flags } = parseFlags(rest);
  if (cmd === "rate") await rate(src, flags);
  else if (cmd === "score") rescore(src, flags.json);
  else fail(1, `unknown command ${cmd}; use rate or score`);
}

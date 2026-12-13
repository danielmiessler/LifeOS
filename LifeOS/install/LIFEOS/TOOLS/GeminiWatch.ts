#!/usr/bin/env bun
/**
 * GeminiWatch — watch and listen to a PUBLIC YouTube video with Gemini and return
 * a near-verbatim transcript plus what is on screen and what the framing leaves out.
 *
 * This is the watch path the Video-bearing content rule names (PREFERENCES
 * § Video-bearing content), for inputs that are already a public YouTube URL: Gemini
 * reads the URL directly, nothing is downloaded or uploaded. A local video file (an
 * X post's video, a downloaded clip) goes through watchFile, which uploads it with the same
 * Files API pattern as VideoPiiGate and deletes the upload afterwards.
 *
 * Harvest uses it as the fallback when `fabric -y` cannot get captions for a video.
 *
 * Data classification excludes secret values. In URL mode the request sends the URL.
 *
 * Usage:  bun LIFEOS/TOOLS/GeminiWatch.ts <youtube-url> [--out <file>]
 * Env:    GOOGLE_API_KEY from ~/.claude/.env; the key rides the x-goog-api-key header only.
 */
import "./LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CROSS_VENDOR } from "./models";
import { getClaudeDir } from "./Paths";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { agyAllowed, agyCall, noteKeyCall, PLAN_FILE_LIMIT_BYTES } from "./lib/AgyCall";
import { agyBin } from "./lib/AgyHome";
import { notServed, planCatalog, planModelFor } from "./lib/AgyCatalog";
import { addTokens, geminiApiTokens, keyBlockedReason, type PlanFailure, type Tokens } from "./lib/WorkerRun";

const API = "https://generativelanguage.googleapis.com";
// Use low media resolution to keep long videos within the context window.
const TIMEOUT_MS = 30 * 60_000;
// Per-request bounds for the short Files API calls (the upload body and the watch pass keep TIMEOUT_MS).
const START_TIMEOUT_MS = 2 * 60_000;   // upload start: one small POST that returns the upload URL
const POLL_TIMEOUT_MS = 30_000;        // files.get status poll
const DELETE_TIMEOUT_MS = 30_000;      // files.delete cleanup
// Gemini's documented estimate for static video at low resolution, including audio.
// https://ai.google.dev/gemini-api/docs/video-understanding#technical-details-video
const LOW_RES_VIDEO_TOKENS_PER_SEC = 91;
// A pass well below the expected volume of speech likely summarized the video.
// Responses can differ for the same request, so retry a short result once.
const MIN_CHARS_PER_MINUTE = 300;

const PROMPT = `Watch and listen to this entire video. Produce:

1. A near-verbatim transcript of the whole video, with speaker labels and [mm:ss] timestamps every paragraph. Do not summarize or skip sections; cover start to finish.
2. A VISUALS section: anything shown on screen (demos, slides, code, UIs) that the speech does not capture, with timestamps.
3. A CONTENT BEYOND THE FRAMING section: concrete claims, product details, techniques, numbers, and opinions stated in the video that a title or description would not reveal.

Plain text output.`;

function loadKey(): string {
  try {
    for (const line of readFileSync(join(getClaudeDir(), ".env"), "utf-8").split("\n")) {
      const m = line.match(/^GOOGLE_API_KEY=(.*)$/);
      if (m) return m[1].trim().replace(/^["']|["']$/g, "");
    }
  } catch { /* fall through to process.env */ }
  return process.env.GOOGLE_API_KEY ?? "";
}

export function isYoutubeUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^www\.|^m\./, "");
    return h === "youtube.com" || h === "youtu.be";
  } catch {
    return false;
  }
}

function canonicalYoutubeUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return url;
  const host = parsed.hostname.replace(/^www\.|^m\./, "");
  const id = host === "youtu.be"
    ? parsed.pathname.match(/^\/([^/]+)\/?$/)?.[1]
    : parsed.pathname === "/watch"
      ? parsed.searchParams.get("v")
      : parsed.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)\/?$/)?.[1];
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://www.youtube.com/watch?v=${id}` : url;
}

export type WatchResult = { text: string; model: string; videoTokens: number | null; finishReason: string | null };

/** True when a pass is too short to be a transcript of a video this long (unknown length never counts as short). */
export function looksSummarized(res: Pick<WatchResult, "text" | "videoTokens">): boolean {
  if (!res.videoTokens) return false;
  const minutes = res.videoTokens / LOW_RES_VIDEO_TOKENS_PER_SEC / 60;
  return res.text.length < minutes * MIN_CHARS_PER_MINUTE;
}

/**
 * Watch one public YouTube video, retrying once when the first pass summarized, and
 * return the longer pass. Throws on a missing key, an API error, or an empty answer.
 */
export async function watchYoutube(url: string): Promise<WatchResult> {
  if (!isYoutubeUrl(url)) throw new Error(`not a YouTube URL: ${url}`);
  // Fetch the video with yt-dlp so the Antigravity plan can read the file (Router ISA F36).
  const dl = downloadForPlan(url);
  let fallback: PlanFailure;
  if ("file" in dl) {
    try {
      const plan = await watchOnPlan(dl.file);
      if (plan.served) return plan.result;
      fallback = plan;
    } finally { dl.cleanup(); }
  } else fallback = dl;
  const blocked = keyBlockedReason(fallback);
  if (blocked) throw new Error(blocked);
  const key = loadKey();
  if (!key) throw new Error("GOOGLE_API_KEY missing from ~/.claude/.env");
  const started = Date.now();
  let tokens: Tokens | null = null;
  try {
    return await watchWithRetry({ fileUri: canonicalYoutubeUrl(url) }, key, (usage) => { tokens = addTokens(tokens, usage); });
  } finally {
    noteKeyCall("GeminiWatch", CROSS_VENDOR.gemini, fallback.code, fallback.reason, Date.now() - started, tokens);
  }
}

/**
 * Watch one local video file (an X post's video, a downloaded clip, a private recording)
 * through the Files API: upload, wait for ACTIVE, watch, and always delete the upload.
 * Same upload pattern as VideoPiiGate. Same data class as the header: a private recording
 * may go (Google is a trusted vendor), but never a file that shows secret values.
 */
export async function watchFile(file: string, mimeType = "video/mp4"): Promise<WatchResult> {
  const plan = await watchOnPlan(file);
  if (plan.served) return plan.result;
  const blocked = keyBlockedReason(plan);
  if (blocked) throw new Error(blocked);
  const key = loadKey();
  if (!key) throw new Error("GOOGLE_API_KEY missing from ~/.claude/.env");
  const started = Date.now();
  let tokens: Tokens | null = null;
  try {
    return await watchUploadedFile(file, mimeType, key, (usage) => { tokens = addTokens(tokens, usage); });
  } finally {
    noteKeyCall("GeminiWatch", CROSS_VENDOR.gemini, plan.code, plan.reason, Date.now() - started, tokens);
  }
}

async function watchUploadedFile(file: string, mimeType: string, key: string, onUsage: (tokens: Tokens | null) => void): Promise<WatchResult> {
  const H = { "x-goog-api-key": key };
  const size = statSync(file).size;
  const start = await fetch(`${API}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      ...H,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(size),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: "gemini-watch" } }),
    signal: AbortSignal.timeout(START_TIMEOUT_MS),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!start.ok || !uploadUrl) throw new Error(`Gemini upload start failed: HTTP ${start.status}`);
  const up = await fetch(uploadUrl, {
    method: "POST",
    headers: { ...H, "Content-Length": String(size), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: Bun.file(file),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    timeout: false,
  } as RequestInit);
  const info = (await up.json()) as any;
  const name: string | undefined = info?.file?.name;
  const uri: string | undefined = info?.file?.uri;
  if (!up.ok || !name || !uri) throw new Error(`Gemini upload failed: HTTP ${up.status}`);
  try {
    const t0 = Date.now();
    for (;;) {
      const f = (await (await fetch(`${API}/v1beta/${name}`, { headers: H, signal: AbortSignal.timeout(POLL_TIMEOUT_MS) })).json()) as any;
      if (f.state === "ACTIVE") break;
      if (f.state === "FAILED") throw new Error("Gemini file processing FAILED");
      if (Date.now() - t0 > TIMEOUT_MS) throw new Error(`Gemini file not ACTIVE after ${TIMEOUT_MS / 1000}s`);
      await Bun.sleep(3000);
    }
    return await watchWithRetry({ mimeType, fileUri: uri }, key, onUsage);
  } finally {
    await fetch(`${API}/v1beta/${name}`, { method: "DELETE", headers: H, signal: AbortSignal.timeout(DELETE_TIMEOUT_MS) }).catch(() => {});
  }
}

/** Seconds of media in a file by ffprobe, or null when it cannot tell. */
function durationSec(file: string): number | null {
  try { const s = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { encoding: "utf8", timeout: 30_000 }).trim()); return Number.isFinite(s) && s > 0 ? s : null; } catch { return null; }
}

/** A public YouTube video fetched to a scratch file for the plan, at most 720p, or why it could not be. */
function downloadForPlan(url: string): { file: string; cleanup: () => void } | PlanFailure {
  const off = agyAllowed();
  if (off) return off;
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "gemini-watch-"));
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* the OS clears it */ } };
  try {
    execFileSync("yt-dlp", ["-q", "--no-playlist", "-f", "b[height<=720][ext=mp4]/bv*[height<=720]+ba/b", "--merge-output-format", "mp4", "-o", join(dir, "video.%(ext)s"), url], { stdio: "ignore", timeout: 20 * 60_000 });
    const f = readdirSync(dir).find((n) => n.startsWith("video."));
    if (!f) { cleanup(); return { code: "key-only", reason: "yt-dlp wrote no file, and only the API reads a video URL itself" }; }
    return { file: join(dir, f), cleanup };
  } catch (e) { cleanup(); return { code: "key-only", reason: `yt-dlp could not fetch it (${(e as Error).message.split("\n")[0]}), and only the API reads a video URL itself` }; }
}

/** What it takes to hand a video to the plan: nothing, a re-encode, or it cannot be done (Router R365). */
export type PlanFit = { kind: "asis" } | { kind: "encode"; args: string[]; videoKbps: number } | { kind: "cannot"; code: "file-too-large"; reason: string };

const FIT_AUDIO_KBPS = 64;
// Below this a 540p picture stops being readable, so a longer video goes to the key instead.
const FIT_MIN_VIDEO_KBPS = 24;

/**
 * How a video gets under the plan's read limit. The watch reads about a frame a second at low resolution, so 540p at
 * 12 frames a second loses nothing it would see; the bitrate is sized from the length to land at 80% of the limit.
 * A video too long for that (about two hours), or one whose length ffprobe cannot read, is not encoded at all. Pure.
 */
export function planFit(sizeBytes: number, secs: number | null, src: string, dst: string, threads = 2): PlanFit {
  if (sizeBytes <= PLAN_FILE_LIMIT_BYTES) return { kind: "asis" };
  const mb = (sizeBytes / 1e6).toFixed(1);
  if (!secs) return { kind: "cannot", code: "file-too-large", reason: `the video is ${mb} MB, over the plan's 100 MB read limit, and its length could not be read to size a re-encode` };
  const videoKbps = Math.min(1500, Math.floor((PLAN_FILE_LIMIT_BYTES * 0.8 * 8) / secs / 1000) - FIT_AUDIO_KBPS);
  if (videoKbps < FIT_MIN_VIDEO_KBPS) return { kind: "cannot", code: "file-too-large", reason: `the video is ${mb} MB and ${Math.round(secs / 60)} minutes long, too long to re-encode under the plan's 100 MB read limit` };
  // -threads after -i caps the encoder; before it, it would only cap the decoder.
  const args = ["-y", "-loglevel", "error", "-i", src, "-vf", "scale=-2:'min(540,ih)'", "-r", "12", "-c:v", "libx264", "-preset", "veryfast", "-threads", String(threads),
    "-b:v", `${videoKbps}k`, "-maxrate", `${videoKbps}k`, "-bufsize", `${videoKbps * 2}k`, "-c:a", "aac", "-b:a", `${FIT_AUDIO_KBPS}k`, "-ac", "1", dst];
  return { kind: "encode", args, videoKbps };
}

/** The file the plan can read: the file itself when it fits, a re-encoded copy when it is over the limit, or why not. */
function fitForPlan(file: string, secs: number | null): { file: string; cleanup: () => void } | PlanFailure {
  let dir = "";
  let size: number;
  try { size = statSync(file).size; } catch (e) { return { code: "setup-failed", reason: `the file size could not be read (${(e as Error).message.split("\n")[0]})` }; }
  if (size <= PLAN_FILE_LIMIT_BYTES) return { file, cleanup: () => {} };
  const cleanup = () => { if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* the OS clears it */ } } };
  try {
    dir = mkdtempSync(join(realpathSync(tmpdir()), "gemini-fit-"));
    const dst = join(dir, "video.mp4");
    // A quarter of the cores for the encoder, without moving this whole process to background priority.
    const fit = planFit(size, secs, file, dst, Math.max(2, Math.floor(availableParallelism() / 4)));
    if (fit.kind === "cannot") { cleanup(); return { code: fit.code, reason: fit.reason }; }
    if (fit.kind === "asis") { cleanup(); return { file, cleanup: () => {} }; }
    execFileSync("ffmpeg", fit.args, { stdio: "ignore", timeout: 20 * 60_000 });
    const out = statSync(dst).size;
    if (out > PLAN_FILE_LIMIT_BYTES) { cleanup(); return { code: "file-too-large", reason: `the video is still ${(out / 1e6).toFixed(1)} MB after re-encoding, over the plan's 100 MB read limit` }; }
    console.error(`GeminiWatch: ${(size / 1e6).toFixed(1)} MB is over the plan's read limit, re-encoded to ${(out / 1e6).toFixed(1)} MB`);
    return { file: dst, cleanup };
  } catch (e) { cleanup(); return { code: "file-too-large", reason: `the file could not be fitted to the plan's 100 MB read limit (${(e as Error).message.split("\n")[0]})` }; }
}

/** One watch on the Antigravity plan, retried once when it reads as a summary of a video this long. */
async function watchOnPlan(file: string): Promise<{ served: true; result: WatchResult } | ({ served: false } & PlanFailure)> {
  // No re-encode for a plan that cannot run: off for this process, or agy not installed.
  const off = agyAllowed();
  if (off) return { served: false, ...off };
  // A model the plan does not serve goes to its key path before any re-encode is spent on it.
  const catalog = await planCatalog();
  if (!planModelFor(CROSS_VENDOR.gemini, "medium", catalog?.ids ?? null)) return { served: false, code: "model-not-on-plan", reason: notServed(CROSS_VENDOR.gemini, catalog) ?? `the plan does not serve ${CROSS_VENDOR.gemini}` };
  if (!agyBin()) return { served: false, code: "not-installed", reason: "agy (Antigravity's CLI) is not installed" };
  const secs = durationSec(file);
  const videoTokens = secs ? Math.round(secs * LOW_RES_VIDEO_TOKENS_PER_SEC) : null;
  const fit = fitForPlan(file, secs);
  if ("reason" in fit) return { served: false, ...fit };
  try {
    const once = async () => agyCall({ caller: "GeminiWatch", model: CROSS_VENDOR.gemini, level: "medium", prompt: PROMPT, files: [fit.file], timeoutMs: TIMEOUT_MS });
    const first = await once();
    if (!first.served) return first;
    let best: WatchResult = { text: first.text, model: first.model, videoTokens, finishReason: "STOP" };
    if (looksSummarized(best)) {
      console.error(`GeminiWatch: ${best.text.length} chars looks summarized for ${secs?.toFixed(0)} s, retrying once on the plan`);
      const second = await once();
      if (second.served && second.text.length > best.text.length) best = { ...best, text: second.text };
    }
    return { served: true, result: best };
  } finally { fit.cleanup(); }
}

async function watchWithRetry(fileData: { fileUri: string; mimeType?: string }, key: string, onUsage: (tokens: Tokens | null) => void): Promise<WatchResult> {
  const first = await watchOnce(fileData, key, onUsage);
  if (!looksSummarized(first)) return first;
  console.error(`GeminiWatch: ${first.text.length} chars looks summarized for ${first.videoTokens} video tokens, retrying once`);
  const second = await watchOnce(fileData, key, onUsage);
  return second.text.length > first.text.length ? second : first;
}

async function watchOnce(fileData: { fileUri: string; mimeType?: string }, key: string, onUsage: (tokens: Tokens | null) => void): Promise<WatchResult> {
  const model = CROSS_VENDOR.gemini;
  const r = await fetch(`${API}/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ fileData }, { text: PROMPT }] }],
      generationConfig: { temperature: 0, mediaResolution: "MEDIA_RESOLUTION_LOW", maxOutputTokens: 65536 },
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    // Bun's fetch aborts on its own at about five minutes unless told not to, and a
    // long video's watch pass takes longer than that; the signal above is the real bound.
    timeout: false,
  } as RequestInit);
  const data = (await r.json()) as any;
  onUsage(geminiApiTokens(data.usageMetadata));
  if (!r.ok || data.error) throw new Error(`Gemini watch failed: ${data.error?.message ?? `HTTP ${r.status}`}`);
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts ?? []).map((p: any) => p.text ?? "").join("").trim();
  if (!text) throw new Error(`Gemini watch returned no text (finish: ${cand?.finishReason ?? "none"})`);
  const video = (data.usageMetadata?.promptTokensDetails ?? []).find((d: any) => d.modality === "VIDEO");
  return { text, model, videoTokens: video?.tokenCount ?? null, finishReason: cand?.finishReason ?? null };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const url = args.find((a) => !a.startsWith("--"));
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? args[outIdx + 1] : null;
  if (!url) {
    console.error("usage: bun LIFEOS/TOOLS/GeminiWatch.ts <youtube-url> [--out <file>]");
    process.exit(2);
  }
  try {
    const res = await watchYoutube(url);
    if (out) writeFileSync(out, res.text);
    else process.stdout.write(res.text + "\n");
    console.error(JSON.stringify({ model: res.model, chars: res.text.length, videoTokens: res.videoTokens, finish: res.finishReason }));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

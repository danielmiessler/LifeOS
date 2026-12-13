#!/usr/bin/env bun
/**
 * Transcribe.ts — the one speech-to-text path for Align (recordings), Clean (recordings) and Verify (speech).
 *
 *   bun Transcribe.ts <file.wav> --out <dir> [--words] [--quality fast|accurate] [--json]
 *
 * mlx_whisper on the Apple GPU first (PATH, else ~/.local/bin/mlx_whisper), model mlx-community/whisper-large-v3-turbo
 * or env VIDEOESSAY_MLX_MODEL. The CPU openai-whisper CLI (small.en for "accurate", base.en for "fast", threads from
 * CpuBudget) runs only when mlx_whisper is missing or exits non-zero, and says so. Both write the same JSON
 * (segments[].words[]{word,start,end}), normalised here to { text, words }. A result is cached in `outDir` by the
 * wav's sha256, engine-independent, so a re-run of the same audio costs nothing. Every engine run has a bounded
 * timeout and a failure throws with the stderr tail.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { checkThreads } from "../../../LIFEOS/TOOLS/CpuBudget.ts";
import type { Word } from "./Lib.ts";

export type Engine = "mlx" | "cpu";
export type Quality = "fast" | "accurate";
export const MLX_MODEL = "mlx-community/whisper-large-v3-turbo";
export const CPU_MODELS: Record<Quality, string> = { accurate: "small.en", fast: "base.en" };
export const TRANSCRIBE_TIMEOUT_MS = 10 * 60 * 1000;

export interface TranscribeOptions {
  /** Where the engine output and the cache live. */
  outDir: string;
  /** Word timings wanted (Align, Clean); false for text only (Verify). */
  words: boolean;
  /** Picks the CPU fallback's model; default "accurate" with words, "fast" without. mlx always runs MLX_MODEL. */
  quality?: Quality;
  /** A CPU whisper model name in place of the quality's (the --whisper-model / --model flags). */
  cpuModel?: string;
  timeoutMs?: number;
}
export interface Transcript { text: string; words: Word[]; engine: Engine; model: string; seconds: number; cached: boolean }

export interface SpawnResult { code: number | null; err: string; timedOut: boolean }
/** What transcribe reaches outside itself, injectable for tests. */
export interface TranscribeDeps {
  which?: (cmd: string) => string | null;
  isFile?: (path: string) => boolean;
  spawn?: (cmd: string[], timeoutMs: number) => Promise<SpawnResult>;
  env?: Record<string, string | undefined>;
  log?: (s: string) => void;
}

/** Run a command to its end or its timeout (then SIGKILL), keeping stderr. */
export async function spawnBounded(cmd: string[], timeoutMs: number): Promise<SpawnResult> {
  const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; p.kill("SIGKILL"); }, timeoutMs);
  try {
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    return { code: timedOut ? null : code, err, timedOut };
  } finally { clearTimeout(timer); }
}

/** The mlx_whisper binary, or null when it is not installed. */
export function mlxBinary(deps: TranscribeDeps = {}): string | null {
  const which = deps.which ?? ((c: string) => Bun.which(c));
  const isFile = deps.isFile ?? existsSync;
  const found = which("mlx_whisper");
  if (found) return found;
  const local = join(homedir(), ".local", "bin", "mlx_whisper");
  return isFile(local) ? local : null;
}

export async function fileSha256(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

interface WhisperJson { text?: unknown; segments?: { text?: unknown; words?: { word?: unknown; start?: unknown; end?: unknown }[] }[] }

/** The engines' shared JSON as { text, words }; throws on a shape neither engine writes. */
export function normalizeWhisperJson(raw: unknown): { text: string; words: Word[] } {
  const j = raw as WhisperJson;
  if (!j || typeof j !== "object" || !Array.isArray(j.segments)) throw new Error("whisper JSON has no segments array");
  const words: Word[] = [];
  for (const s of j.segments) for (const w of s.words ?? []) {
    if (typeof w.word !== "string" || typeof w.start !== "number" || typeof w.end !== "number") throw new Error("whisper JSON word is not {word, start, end}");
    const t = w.word.trim();
    if (t) words.push({ w: t, s: w.start, e: w.end });
  }
  const text = typeof j.text === "string" ? j.text : j.segments.map((s) => (typeof s.text === "string" ? s.text : "")).join("");
  return { text: text.trim(), words };
}

function engineCommand(engine: Engine, bin: string, wav: string, dir: string, model: string, words: boolean): string[] {
  if (engine === "mlx") return [bin, wav, "--model", model, "--language", "en", "--word-timestamps", words ? "True" : "False", "--output-format", "json", "--output-dir", dir, "--verbose", "False"];
  return [bin, wav, "--threads", String(checkThreads()), "--model", model, "--language", "en", "--word_timestamps", words ? "True" : "False", "--output_format", "json", "--output_dir", dir, "--fp16", "False", "--verbose", "False"];
}

const tail = (s: string) => s.trim().split("\n").slice(-6).join("\n").slice(-600);

/**
 * Transcribe `wav` with mlx_whisper, falling back to CPU whisper only when mlx is missing or fails. Cached by the
 * wav's sha256 (and whether words were asked for) in `o.outDir`.
 */
export async function transcribe(wav: string, o: TranscribeOptions, deps: TranscribeDeps = {}): Promise<Transcript> {
  const log = deps.log ?? ((s: string) => console.error(s));
  const spawn = deps.spawn ?? spawnBounded;
  const env = deps.env ?? process.env;
  invariant(existsSync(wav), `transcribe: no audio at ${wav}`);
  mkdirSync(o.outDir, { recursive: true });
  const sha = await fileSha256(wav);
  const cachePath = join(o.outDir, `${basename(wav, extname(wav))}.${sha.slice(0, 16)}.${o.words ? "words" : "text"}.transcript.json`);
  if (existsSync(cachePath)) {
    const hit = JSON.parse(readFileSync(cachePath, "utf8")) as Transcript & { sha256?: string };
    if (hit.sha256 === sha && typeof hit.text === "string" && Array.isArray(hit.words)) return { text: hit.text, words: hit.words, engine: hit.engine, model: hit.model, seconds: hit.seconds, cached: true };
  }
  const timeoutMs = o.timeoutMs ?? TRANSCRIBE_TIMEOUT_MS;
  const quality = o.quality ?? (o.words ? "accurate" : "fast");
  const mlx = mlxBinary(deps);
  const plan: { engine: Engine; bin: string; model: string }[] = [];
  if (mlx) plan.push({ engine: "mlx", bin: mlx, model: env.VIDEOESSAY_MLX_MODEL || MLX_MODEL });
  else log("transcribe: mlx_whisper is not installed; using CPU whisper");
  plan.push({ engine: "cpu", bin: (deps.which ?? ((c: string) => Bun.which(c)))("whisper") ?? "whisper", model: o.cpuModel ?? CPU_MODELS[quality] });
  const failures: string[] = [];
  for (const step of plan) {
    const dir = join(o.outDir, `${step.engine}-${sha.slice(0, 16)}`);
    mkdirSync(dir, { recursive: true });
    const json = join(dir, `${basename(wav, extname(wav))}.json`);
    const t0 = performance.now();
    const r = await spawn(engineCommand(step.engine, step.bin, wav, dir, step.model, o.words), timeoutMs);
    const seconds = Math.round((performance.now() - t0) / 100) / 10;
    const why = r.timedOut ? `timed out after ${timeoutMs} ms` : r.code !== 0 ? `exited ${r.code}` : !existsSync(json) ? "wrote no JSON" : null;
    if (why) {
      failures.push(`${step.engine} (${step.model}) ${why}: ${tail(r.err)}`);
      if (step.engine === "mlx") log(`transcribe: mlx_whisper ${why}; falling back to CPU whisper (${tail(r.err)})`);
      continue;
    }
    const { text, words } = normalizeWhisperJson(JSON.parse(readFileSync(json, "utf8")));
    const result: Transcript = { text, words, engine: step.engine, model: step.model, seconds, cached: false };
    invariant(words.every((w) => Number.isFinite(w.s) && Number.isFinite(w.e) && w.e >= w.s), `${step.engine} transcript of ${wav} has a word with no finite, ordered timing`);
    const tmp = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...result, sha256: sha, wav }, null, 2));
    renameSync(tmp, cachePath);
    return result;
  }
  throw new Error(`transcription of ${wav} failed on every engine:\n${failures.join("\n")}`);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const wav = argv.find((a, i) => !a.startsWith("--") && !["--out", "--quality"].includes(argv[i - 1] ?? ""));
  const at = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const out = at("--out"), quality = at("--quality");
  if (!wav || !out || (quality && quality !== "fast" && quality !== "accurate")) {
    console.error("usage: Transcribe.ts <file.wav> --out <dir> [--words] [--quality fast|accurate] [--json]");
    process.exit(2);
  }
  const t = await transcribe(wav, { outDir: out, words: argv.includes("--words"), ...(quality ? { quality: quality as Quality } : {}) });
  if (argv.includes("--json")) console.log(JSON.stringify(t));
  else console.log(`${t.engine} ${t.model} · ${t.seconds}s${t.cached ? " (cached)" : ""} · ${t.words.length} words · ${t.text.length} chars`);
}

#!/usr/bin/env bun
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


/**
 * generate - Image Generation CLI
 *
 * Generate branded images with Nano Banana (the default; Nano Banana 3 today), Nano Banana Pro, or Flux. Model ids
 * come from CROSS_VENDOR in models.ts, and what each model accepts comes from the manifest in ImageModels.ts, which
 * also holds the one client for Google's image models. The tool ships Google and Flux only (OpenAI image models were removed 2026-07-30); which vendors an
 * install allows is a preference in the Art USER PREFERENCES.md § Vendors.
 *
 * Follows llcli pattern for deterministic, composable CLI design.
 *
 * Usage:
 *   generate --model nano-banana --prompt "..." --size 2K --aspect-ratio 16:9 --output /tmp/image.png
 *
 * @see ~/.claude/skills/Art/SKILL.md
 */

import "../../../LIFEOS/TOOLS/LoadSecrets.ts"; // keys from the secrets file, not Bun's automatic dotenv load (#3286)
import Replicate from "replicate";
import { CROSS_VENDOR } from "../../../LIFEOS/TOOLS/models";
import {
  IMAGE_MODELS, IMAGE_MODEL_NAMES, DEFAULT_IMAGE_MODEL, isImageModel, checkImageRequest, alphaPromptConflicts, googleImage,
  imageFormatOf, imageRunCostUsd, googleUploadFile, googleDeleteFile,
  type ImageModelName, type ThinkingLevel, type GoogleImageInput, type GoogleVideoInput, type ImageBackground,
} from "../../../LIFEOS/TOOLS/ImageModels";
import { getClaudeDir } from "../../../LIFEOS/TOOLS/Paths";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { request as httpsRequest } from "node:https";
import { getDAName } from "../../../hooks/lib/identity";
import { loadContract, verify, type IntentContract } from "../../../LIFEOS/TOOLS/IntentContract";
import { existsSync as existsSyncFs, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";

// ============================================================================
// Install settings (USER extension)
// ============================================================================

/**
 * Per-install settings live in
 * <configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Art/ArtConfig.json
 * (configRoot = $CLAUDE_CONFIG_DIR, else ~/.claude; LIFEOS_ART_USER_DIR points at
 * another directory, for tests). Keys: thumbnailGround, signature {fontFile,
 * fontName, fill}, contractOverrides {<Intent>: {mandates?, bans?}}, and
 * variants {<name>: {contractOverrides}} selected with --variant <name>.
 * File absent: the shipped defaults below apply. File present but a key missing:
 * the default applies and a warning names the file and key.
 */
export const ART_USER_DIR = process.env.LIFEOS_ART_USER_DIR
  || resolve(getClaudeDir(), "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Art");
export const ART_CONFIG_PATH = resolve(ART_USER_DIR, "ArtConfig.json");

type ContractOverride = { mandates?: string[]; bans?: string[] };
interface ArtConfig {
  thumbnailGround?: string;
  signature?: { fontFile?: string; fontName?: string; fill?: string };
  contractOverrides?: Record<string, ContractOverride>;
  variants?: Record<string, { contractOverrides?: Record<string, ContractOverride> }>;
}

const SHIPPED = {
  thumbnailGround: "#F5F5F0",
  signature: {
    fontFile: "/System/Library/Fonts/Supplemental/SignPainter.ttc",
    fontName: "SignPainter-HouseScript",
    fill: "rgba(55,45,38,0.55)",
  },
};

let artConfigCache: ArtConfig | null | undefined;
function artConfig(): ArtConfig | null {
  if (artConfigCache !== undefined) return artConfigCache;
  if (!existsSyncFs(ART_CONFIG_PATH)) return (artConfigCache = null);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(ART_CONFIG_PATH, "utf8"));
  } catch (error) {
    throw new CLIError(`${ART_CONFIG_PATH} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A present file holding null, an array or a scalar is broken, never "no file": falling back would drop every override silently.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CLIError(`${ART_CONFIG_PATH} must hold a JSON object of Art settings, got ${parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed}`);
  }
  return (artConfigCache = parsed as ArtConfig);
}

function artSetting<K extends keyof typeof SHIPPED>(key: K): (typeof SHIPPED)[K] {
  const cfg = artConfig();
  if (!cfg) return SHIPPED[key];
  const value = cfg[key];
  if (value === undefined) {
    console.warn(`[Generate] ${ART_CONFIG_PATH} has no "${key}" key; using the shipped default.`);
    return SHIPPED[key];
  }
  if (typeof SHIPPED[key] === "object") return { ...(SHIPPED[key] as object), ...(value as object) } as (typeof SHIPPED)[K];
  return value as (typeof SHIPPED)[K];
}

/** Apply the install's contract overrides (base, then --variant) to an intent contract. */
export function applyContractOverrides(contract: IntentContract | undefined, intent: string | undefined, variant?: string): IntentContract | undefined {
  const cfg = artConfig();
  if (variant && !cfg?.variants?.[variant]) {
    throw new CLIError(`--variant "${variant}" is not defined under "variants" in ${ART_CONFIG_PATH}.`);
  }
  if (!contract || !intent) return contract;
  const layers = [cfg?.contractOverrides?.[intent], variant ? cfg?.variants?.[variant]?.contractOverrides?.[intent] : undefined];
  let out = contract;
  for (const layer of layers) {
    if (!layer) continue;
    out = {
      ...out,
      ...(layer.mandates ? { mandates: layer.mandates } : {}),
      ...(layer.bans ? { bans: [...(out.bans ?? []), ...layer.bans] } : {}),
    };
  }
  return out;
}

// ============================================================================
// Environment Loading
// ============================================================================

/**
 * Load environment variables from ${LIFEOS_DIR}/.env
 * This ensures API keys are available regardless of how the CLI is invoked
 */
async function loadEnv(): Promise<void> {
  // The canonical .env lives at ~/.claude/.env — LIFEOS_DIR often points at the
  // ~/.claude/LIFEOS SUBdirectory, which has no .env, and the silent catch made
  // present keys invisible (public issue #1515, @xmasyx). Try LIFEOS_DIR first,
  // then the canonical location; load the first that exists.
  const candidates = Array.from(new Set([
    ...(process.env.LIFEOS_DIR ? [resolve(process.env.LIFEOS_DIR, '.env')] : []),
    resolve(getClaudeDir(), '.env'),
  ]));
  for (const envPath of candidates) {
    let envContent: string;
    try {
      envContent = await readFile(envPath, 'utf-8');
    } catch {
      continue; // not here — try the next candidate
    }
    for (const line of envContent.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex === -1) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      let value = trimmed.slice(eqIndex + 1).trim();
      // Remove surrounding quotes if present
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      // Only set if not already defined (allow overrides from shell)
      if (!process.env[key]) {
        process.env[key] = value;
      }
    }
    break; // loaded one — done
  }

  // Canonical key aliases — the user's .env may use _OPTIN suffix variants for some
  // providers (data-usage opt-in keys). Tools that look up the bare name
  // must transparently get the OPTIN value when no bare key is set.
  // Add new aliases here when a provider has a suffix variant in the env.
  const aliases: Record<string, string> = {
  };
  for (const [bare, suffixed] of Object.entries(aliases)) {
    if (!process.env[bare] && process.env[suffixed]) {
      process.env[bare] = process.env[suffixed];
    }
  }
}

// ============================================================================
// Types
// ============================================================================

type Model = ImageModelName;
type ReplicateSize = "1:1" | "16:9" | "3:2" | "2:3" | "3:4" | "4:3" | "4:5" | "5:4" | "9:16" | "21:9";
type GeminiSize = "1K" | "2K" | "4K" | "8K";
type Size = ReplicateSize | GeminiSize;

interface CLIArgs {
  slug?: string; // Blog-post identity used to resolve intent artifacts
  dryRun?: boolean; // Validate all gates, then stop before loading credentials or calling APIs
  model: Model;
  prompt: string;
  size: Size;
  output: string;
  creativeVariations?: number;
  aspectRatio?: string; // For the Google models, whose --size is a resolution tier
  transparent?: boolean; // Enable transparent background
  referenceImages?: string[]; // Reference image paths (Google models) - up to 14 total
  thinking?: ThinkingLevel; // Nano Banana's thinking level: latency and cost against layout care
  mask?: string; // Binary PNG mask: white is editable, black is preserved; the single --reference-image is the base
  grounding?: boolean; // Let the model search the web before drawing
  svg?: boolean; // Layered SVG with live text, plus its flattened PNG preview
  matting?: "native" | "rembg"; // How a transparent ground is made; native where the model has it
  nativeAlpha?: boolean; // Derived: this run asks the model itself for an RGBA image
  removeBg?: boolean; // Remove background after generation using local rembg
  addBg?: string; // Add background color (hex) to transparent image
  thumbnail?: boolean; // Generate additional thumbnail on ArtConfig.json thumbnailGround (listing thumbnail, not the social card)
  intent?: string; // Name of the Art intent that constructed this call (REQUIRED unless freeformConfirmed or intentFile)
  intentFile?: string; // Absolute/tilde path to a named intent .md living OUTSIDE Art (e.g. another skill's Intents/) — satisfies intent discipline after an existence check
  freeformConfirmed?: boolean; // Explicit opt-out of intent discipline — logged to stderr
  variant?: string; // ArtConfig.json variants.<name> layered over the base contract overrides
  signature?: boolean; // Stamp the required DA-name signature (auto-on for Essay/blog-header; --no-signature opts out)
  videos?: string[]; // --video: public YouTube URLs or local video files, read as context (Nano Banana 3)
  videoSources?: VideoSource[]; // Derived: --video values after their checks
  videoStart?: number; // --video-start: clip window start in seconds, applied to every --video
  videoEnd?: number; // --video-end: clip window end in seconds
  continueId?: string; // --continue: a stored interaction to continue (previousInteractionId)
  keep?: boolean; // --keep: store this interaction on the vendor's side so a later run can --continue it
  imageSearch?: boolean; // --image-search: image search inside grounding
  seed?: number; // --seed: fixes the sampling seed (Google models)
}

// ============================================================================
// Configuration
// ============================================================================

const DEFAULTS = {
  model: DEFAULT_IMAGE_MODEL as Model,
  size: "2K" as Size,
  // LIFEOS_DOWNLOADS_DIR overrides ~/Downloads when set (public PR #1535, @anikinsasha)
  output: `${process.env.LIFEOS_DOWNLOADS_DIR || `${process.env.HOME}/Downloads`}/generated-image.png`,
};

// Essay/TechnicalDiagrams images must be landscape after trimming so they fill the post column.
const MIN_PAGE_WIDTH_ASPECT = 1.4;


// ============================================================================
// Error Handling
// ============================================================================

class CLIError extends Error {
  constructor(message: string, public exitCode: number = 1) {
    super(message);
    this.name = "CLIError";
  }
}

function handleError(error: unknown): never {
  if (error instanceof CLIError) {
    console.error(`❌ Error: ${error.message}`);
    process.exit(error.exitCode);
  }

  if (error instanceof Error) {
    console.error(`❌ Unexpected error: ${error.message}`);
    console.error(error.stack);
    process.exit(1);
  }

  console.error(`❌ Unknown error:`, error);
  process.exit(1);
}

/**
 * Save provider image data with the file extension its bytes call for. Every provider
 * result (downloaded, blob or inline base64) passes through here before it is written or
 * post-processed, so bytes that match no PNG, JPEG, WebP, GIF or HEIC/HEIF signature are
 * refused here and never reach disk or ImageMagick. Returns the final path (it differs
 * from the requested one when the bytes are another format than its extension says).
 */
/**
 * A path beside `path`, with the file name's extension replaced by `suffix`. Only the file name counts, never a dot
 * in a directory name, and a name with no extension gets the suffix appended, so the result is always a sibling.
 */
export function siblingPath(path: string, suffix: string): string {
  const ext = extname(path);
  return (ext ? path.slice(0, -ext.length) : path) + suffix;
}

export async function saveImage(data: Buffer | Uint8Array, requestedPath: string): Promise<string> {
  const buffer = data instanceof Buffer ? data : Buffer.from(data);
  const detected = imageFormatOf(buffer);
  if (!detected) {
    throw new CLIError(
      `The image provider returned ${buffer.length} bytes that match no PNG, JPEG, WebP, GIF or HEIC signature; refusing to save or post-process them.`
    );
  }
  // The image is already paid for by now, so a missing output folder is created, never a failed save.
  await mkdir(dirname(requestedPath), { recursive: true });
  const requestedExt = extname(requestedPath).toLowerCase();
  if (requestedExt && requestedExt !== detected.ext) {
    const correctedPath = siblingPath(requestedPath, detected.ext);
    console.warn(`⚠️ API returned ${detected.format.toUpperCase()} data (requested ${requestedExt.slice(1).toUpperCase()}). Saving as ${correctedPath}`);
    await writeFile(correctedPath, buffer);
    return correctedPath;
  }
  await writeFile(requestedPath, buffer);
  return requestedPath;
}

/**
 * MIME type of a reference image, decided from its bytes alone (magic bytes). The file
 * extension is never trusted: a file whose contents are not a PNG, JPEG, WebP, GIF or
 * HEIC/HEIF image is refused before anything is uploaded, whatever it is named.
 */
export function referenceImageMime(data: Buffer | Uint8Array, filePath: string): string {
  const detected = imageFormatOf(data);
  if (!detected) {
    throw new CLIError(
      `Reference image ${filePath} is not an image (its bytes match no PNG, JPEG, WebP, GIF or HEIC signature); refusing to upload it.`
    );
  }
  return detected.mime;
}

// ============================================================================
// Video input and the other Nano Banana 3 request fields (shared with the video pipeline's generator)
// ============================================================================

/** The most videos one request carries. */
export const MAX_VIDEOS = 10;
/** The Files API takes a file up to 2 GB. */
export const MAX_VIDEO_BYTES = 2 * 1024 ** 3;

/** A checked --video value: a public YouTube link the model reads in place, or a local file to upload. */
export type VideoSource = { kind: "youtube"; uri: string } | { kind: "file"; path: string; mimeType: string };

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
/** ftyp brands that mark a still image (HEIF family, AVIF), so an ISO-BMFF file with one is never taken for a video. */
const IMAGE_FTYP_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "heif", "avif", "avis"]);

/** True for a value written as a link (a scheme, or a bare www host) rather than a path. */
function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^www\./i.test(value);
}

/** The canonical link for a public YouTube video (watch?v=<id> or youtu.be/<id>), or null for anything else. Pure. */
export function youtubeVideoUri(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname === "www.youtube.com" && url.pathname === "/watch") {
    const id = url.searchParams.get("v") ?? "";
    return YOUTUBE_ID.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
  }
  if (url.hostname === "youtu.be") {
    const id = url.pathname.slice(1);
    return YOUTUBE_ID.test(id) ? `https://youtu.be/${id}` : null;
  }
  return null;
}

/**
 * The video MIME type a buffer's own bytes call for (never its file name), or null when they are not a video: an
 * ISO-BMFF "ftyp" box whose brand is not a still-image brand, or the WebM/Matroska EBML header 1A 45 DF A3. Pure.
 */
export function videoMimeOf(data: Buffer | Uint8Array): string | null {
  if (data.length < 12) return null;
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return "video/webm";
  if (data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
    const brand = String.fromCharCode(data[8]!, data[9]!, data[10]!, data[11]!);
    if (IMAGE_FTYP_BRANDS.has(brand)) return null;
    if (brand === "qt  ") return "video/quicktime";
    if (brand.startsWith("3gp")) return "video/3gpp";
    // shortcut: an audio-only MP4 (M4A) also passes and the vendor refuses it at upload; sniff the tracks if that bites.
    return "video/mp4";
  }
  return null;
}

/** The first bytes of a file, enough for videoMimeOf, without reading a multi-gigabyte video. */
function fileHead(path: string): Buffer {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(32);
    const n = readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Every problem with the --video values and the clip window, plus the sources that passed. Reads only file headers. */
export function checkVideoInputs(values: string[], window: { start?: number; end?: number }): { problems: string[]; sources: VideoSource[] } {
  const problems: string[] = [];
  const sources: VideoSource[] = [];
  if (values.length === 0) {
    if (window.start !== undefined || window.end !== undefined) problems.push("--video-start and --video-end need at least one --video.");
    return { problems, sources };
  }
  if (values.length > MAX_VIDEOS) problems.push(`Too many --video inputs: ${values.length}. Maximum is ${MAX_VIDEOS}.`);
  if (window.start !== undefined && window.end !== undefined && window.end <= window.start) {
    problems.push(`--video-end (${window.end}) must be after --video-start (${window.start}).`);
  }
  for (const value of values) {
    if (looksLikeUrl(value)) {
      const uri = youtubeVideoUri(value);
      if (uri) sources.push({ kind: "youtube", uri });
      else problems.push(`--video ${value}: only a public YouTube link is accepted (https://www.youtube.com/watch?v=<id> or https://youtu.be/<id>); download any other video and pass the file.`);
      continue;
    }
    let size: number;
    try {
      const st = statSync(value);
      if (!st.isFile()) { problems.push(`--video ${value}: not a file.`); continue; }
      size = st.size;
    } catch {
      problems.push(`--video ${value}: file not found (a YouTube link must start with https://).`);
      continue;
    }
    if (size > MAX_VIDEO_BYTES) { problems.push(`--video ${value}: ${size} bytes is over the 2 GB limit; cut it shorter first.`); continue; }
    const mimeType = videoMimeOf(fileHead(value));
    if (!mimeType) { problems.push(`--video ${value} is not a video (its bytes are not MP4/MOV or WebM/Matroska); refusing to upload it.`); continue; }
    sources.push({ kind: "file", path: value, mimeType });
  }
  return { problems, sources };
}

/** A non-negative number of seconds from a flag value. */
export function parseSeconds(flag: string, value: string): number {
  if (!/^\d+(\.\d+)?$/.test(value)) throw new CLIError(`Invalid ${flag}: ${value}. Must be a non-negative number of seconds.`);
  return Number(value);
}

/** The largest seed the vendor takes: the field is a signed 32-bit integer. */
export const MAX_SEED = 2_147_483_647;

/** A seed from a flag value: an integer from 0 to MAX_SEED. */
export function parseSeed(value: string): number {
  const seed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(seed) || seed > MAX_SEED) throw new CLIError(`Invalid seed: ${value}. Must be an integer from 0 to ${MAX_SEED}.`);
  return seed;
}

/** An interaction id from --continue: one token, no spaces; the vendor decides whether it exists. */
export function parseInteractionId(value: string): string {
  if (/\s/.test(value) || value.length > 512) throw new CLIError("Invalid --continue: pass the interaction id printed by an earlier --keep run.");
  return value;
}

/** What --seed needs beyond the manifest check: only Google's models take it. */
export function seedProblem(model: ImageModelName, seed: number | undefined): string | null {
  if (seed === undefined || IMAGE_MODELS[model].provider === "google") return null;
  const having = IMAGE_MODEL_NAMES.filter((n) => IMAGE_MODELS[n].provider === "google").join(", ");
  return `--seed is not supported with --model ${model}; use ${having}.`;
}

/** The vendor calls the video helpers make; injected so a test needs no network. */
export interface VideoIo { upload: typeof googleUploadFile; remove: typeof googleDeleteFile }
const GOOGLE_VIDEO_IO: VideoIo = { upload: googleUploadFile, remove: googleDeleteFile };

/**
 * Run `run` with the checked videos ready as model input. A local file is uploaded first and the vendor's copy is
 * deleted in a finally block whether the request succeeded or not (the vendor keeps files 48 hours otherwise). A
 * failed delete warns on stderr and never hides the request's own result or error.
 */
export async function withGoogleVideos<T>(
  sources: VideoSource[], window: { start?: number; end?: number }, apiKey: string,
  run: (videos: GoogleVideoInput[]) => Promise<T>, io: VideoIo = GOOGLE_VIDEO_IO,
): Promise<T> {
  const uploaded: string[] = [];
  try {
    const videos: GoogleVideoInput[] = [];
    const clip = { ...(window.start !== undefined ? { startSeconds: window.start } : {}), ...(window.end !== undefined ? { endSeconds: window.end } : {}) };
    for (const [i, source] of sources.entries()) {
      if (source.kind === "youtube") {
        videos.push({ uri: source.uri, ...clip });
        continue;
      }
      console.log(`⬆️  Uploading video ${i + 1} of ${sources.length}...`);
      const file = await io.upload(await readFile(source.path), source.mimeType, `video-input-${i + 1}`, apiKey);
      uploaded.push(file.name);
      videos.push({ uri: file.uri, mimeType: file.mimeType, ...clip });
    }
    return await run(videos);
  } finally {
    for (const name of uploaded) {
      const gone = await io.remove(name, apiKey).catch(() => false);
      if (!gone) console.warn(`⚠️ Could not delete the uploaded video ${name}; the vendor removes it within 48 hours.`);
    }
  }
}

/**
 * Run every variation of one generation with the run's videos uploaded once and shared. All variations settle before
 * the uploads are deleted, so a failed variation cannot end the process while a sibling's upload is still on the
 * vendor's side; the first failure is then rethrown.
 */
export async function runVariations<T>(
  count: number, sources: VideoSource[], window: { start?: number; end?: number }, apiKey: string,
  one: (index: number, videos: GoogleVideoInput[]) => Promise<T>, io: VideoIo = GOOGLE_VIDEO_IO,
): Promise<T[]> {
  if (!Number.isInteger(count) || count < 1) throw new CLIError(`a run makes at least one image, got ${count}`);
  return withGoogleVideos(sources, window, apiKey, async (videos) => {
    // Each call starts inside a promise, so one that throws at once still lets the others finish before any upload is deleted.
    const settled = await Promise.allSettled(Array.from({ length: count }, (_, i) => Promise.resolve().then(() => one(i + 1, videos))));
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (failed) throw failed.reason;
    return settled.map((s) => (s as PromiseFulfilledResult<T>).value);
  }, io);
}

/** What shapes a Google request's frame: the flags that name an aspect ratio or a ground, and --continue. */
export interface FramingFlags { aspectRatio?: string; nativeAlpha?: boolean; transparent?: boolean; removeBg?: boolean; thumbnail?: boolean; continueId?: string }

/**
 * The aspect ratio and ground a request sends. A new run defaults to 16:9 and an opaque ground. A --continue turn
 * sends neither unless a flag names one, so it keeps the earlier turn's shape and ground (an explicit "opaque" would
 * flatten a transparent turn, vendor guide § background).
 */
export function googleFraming(model: ImageModelName, f: FramingFlags): { aspectRatio?: string; background?: ImageBackground } {
  const spec = IMAGE_MODELS[model];
  const continuing = f.continueId !== undefined;
  const aspectRatio = f.aspectRatio ?? (spec.sizeKind === "resolution" && !continuing ? "16:9" : undefined);
  if (!spec.features.nativeAlpha) return { aspectRatio };
  const groundAsked = f.transparent === true || f.removeBg === true || f.thumbnail === true;
  if (f.nativeAlpha) return { aspectRatio, background: "transparent" };
  return continuing && !groundAsked ? { aspectRatio } : { aspectRatio, background: "opaque" };
}

// ============================================================================
// Provider-URL download guard
// ============================================================================

const MAX_IMAGE_REDIRECTS = 3;
const IMAGE_FETCH_TIMEOUT_MS = 120_000;
const HOST_RESOLVE_TIMEOUT_MS = 10_000;

/** Every address a hostname resolves to. Injected into fetchProviderImage so tests stay offline. */
export type HostResolver = (host: string) => Promise<string[]>;

/** The system resolver (getaddrinfo, as fetch uses), every A and AAAA answer, bounded by a timeout. */
export const systemResolver: HostResolver = async (host) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`DNS lookup timed out after ${HOST_RESOLVE_TIMEOUT_MS} ms`)), HOST_RESOLVE_TIMEOUT_MS);
  });
  try {
    const answers = await Promise.race([lookup(host, { all: true, verbatim: true }), timeout]);
    return answers.map((a) => a.address);
  } finally {
    clearTimeout(timer);
  }
};

function ipv4Blocked(ip: string): boolean {
  const [a, b = NaN] = ip.split(".").map(Number);
  return (
    a === 0 ||                                  // 0.0.0.0/8 "this network"
    a === 10 ||                                 // 10/8 private
    a === 127 ||                                // loopback
    (a === 100 && b >= 64 && b <= 127) ||       // 100.64/10 CGNAT
    (a === 169 && b === 254) ||                 // link-local
    (a === 172 && b >= 16 && b <= 31) ||        // 172.16/12 private
    (a === 192 && b === 168)                    // 192.168/16 private
  );
}

type Ipv6Groups = [number, number, number, number, number, number, number, number];

function isIpv6Groups(groups: number[]): groups is Ipv6Groups {
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff);
}

/** Expand an IPv6 literal to its eight 16-bit groups; null when it does not parse. */
function ipv6Groups(ip: string): Ipv6Groups | null {
  let s = ip;
  const tail: number[] = [];
  const v4 = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    // The pattern guarantees both captures and four dotted parts.
    const [, prefix = "", dotted = ""] = v4;
    const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = dotted.split(".").map(Number);
    tail.push((o0 << 8) | o1, (o2 << 8) | o3);
    s = prefix.endsWith("::") ? prefix : prefix.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (h: string) => (h ? h.split(":").map((g) => parseInt(g, 16)) : []);
  const [first = "", second = ""] = halves;
  const head = parse(first);
  const rest = halves.length === 2 ? parse(second) : [];
  const fill = 8 - head.length - rest.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups: number[] = [...head, ...Array<number>(fill).fill(0), ...rest, ...tail];
  return isIpv6Groups(groups) ? groups : null;
}

function ipv6Blocked(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return true; // an IPv6 literal we cannot read is never fetched
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
  if (g.every((x) => x === 0)) return true;                                   // ::
  if (g.slice(0, 7).every((x) => x === 0) && g7 === 1) return true;           // ::1 loopback
  if ((g0 & 0xfe00) === 0xfc00) return true;                                  // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true;                                  // fe80::/10 link-local
  const embeddedV4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) carry an IPv4 address in the last 32 bits.
  if (g.slice(0, 5).every((x) => x === 0) && (g5 === 0xffff || g5 === 0)) return ipv4Blocked(embeddedV4);
  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) carries one in the last 32 bits too.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return ipv4Blocked(embeddedV4);
  return false;
}

/** True when a resolved IP address falls in a range imageUrlRefusal refuses; anything that is not an IP address is refused too. */
export function resolvedAddressBlocked(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return ipv4Blocked(address);
  if (family === 6) return ipv6Blocked(address.replace(/%.*$/, ""));
  return true;
}

/**
 * Why a provider-returned image URL may not be fetched, or null when it may: only https,
 * and never localhost or an IP literal in a private, loopback, link-local or CGNAT range.
 */
export function imageUrlRefusal(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not a valid URL";
  }
  if (url.protocol !== "https:") return `scheme ${url.protocol} is not https`;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "no host";
  if (host === "localhost" || host.endsWith(".localhost")) return `host ${host} is local`;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return ipv4Blocked(host) ? `host ${host} is a private or local address` : null;
  if (host.startsWith("[") && host.endsWith("]")) return ipv6Blocked(host.slice(1, -1)) ? `host ${host} is a private or local address` : null;
  return null;
}

/** An address a hop was checked against; the connection for that hop goes to the checked addresses and nowhere else. */
export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Opens one hop: connect only to an address in `pinned` (never empty, every one checked),
 * never a fresh DNS answer, while TLS verifies the certificate against the URL's hostname
 * and the Host header stays that hostname. Injected into fetchProviderImage so tests need
 * no network.
 */
export type ImageConnector = (
  url: string,
  init: { redirect: "manual"; signal: AbortSignal; pinned: PinnedAddress[] }
) => Promise<Response>;

/**
 * The addresses a URL's host may be fetched at, in resolver order, or why it may not:
 * refused when the lookup fails, returns nothing, or returns ANY address in a refused
 * range. IP literals were already judged by imageUrlRefusal and pin to themselves
 * without a lookup.
 */
async function pinnedAddressesFor(raw: string, resolveHost: HostResolver): Promise<{ pinned: PinnedAddress[] } | { refusal: string }> {
  const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  const literal = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const literalFamily = isIP(literal);
  if (literalFamily === 4 || literalFamily === 6) return { pinned: [{ address: literal, family: literalFamily }] };
  let addresses: string[];
  try {
    addresses = await resolveHost(host);
  } catch (err) {
    return { refusal: `host ${host} did not resolve (${err instanceof Error ? err.message : String(err)})` };
  }
  if (addresses.length === 0) return { refusal: `host ${host} resolved to no address` };
  const blocked = addresses.filter(resolvedAddressBlocked);
  if (blocked.length) return { refusal: `host ${host} resolves to a private or local address (${blocked.join(", ")})` };
  const pinned: PinnedAddress[] = [];
  for (const address of addresses) {
    // resolvedAddressBlocked refuses anything isIP rejects, so every survivor has a family.
    const family = isIP(address);
    if (family !== 4 && family !== 6) return { refusal: `host ${host} resolved to ${address}, which is not an IP address` };
    pinned.push({ address, family });
  }
  return { pinned };
}

/**
 * The production ImageConnector: node:https with a lookup override that answers every
 * lookup with the checked addresses only (all of them for an `all` lookup, so Bun's
 * connect can fall back from an unreachable IPv6 answer to IPv4; the first otherwise),
 * so the socket goes where the check looked. `servername` (SNI and certificate
 * verification) and the Host header stay the URL's hostname.
 */
export const pinnedHttpsConnector: ImageConnector = (raw, { signal, pinned }) =>
  new Promise<Response>((resolvePromise, reject) => {
    const url = new URL(raw);
    if (url.protocol !== "https:") {
      reject(new CLIError(`pinnedHttpsConnector only speaks https, not ${url.protocol}`));
      return;
    }
    const [first] = pinned;
    if (first === undefined) {
      reject(new CLIError(`pinnedHttpsConnector was given no checked address for ${url.host}`));
      return;
    }
    const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    const lookup: LookupFunction = (_host, options, callback) => {
      if (options.all) callback(null, pinned.map(({ address, family }) => ({ address, family })));
      else callback(null, first.address, first.family);
    };
    const req = httpsRequest(
      {
        host: hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        // SNI may not carry an IP literal; for a literal, Node verifies the certificate against the IP itself.
        ...(isIP(hostname) ? {} : { servername: hostname }),
        headers: { host: url.host },
        lookup,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("close", () => {
          if (!res.complete) reject(new CLIError(`Provider image connection to ${url.host} closed before the response finished`));
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
          }
          const nullBody = status === 204 || status === 205 || status === 304;
          try {
            resolvePromise(new Response(nullBody ? null : Buffer.concat(chunks), { status, headers }));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("error", reject);
    req.end();
  });

/**
 * Download an image from a provider-returned URL. Every hop, the first and each redirect
 * (followed by hand, at most MAX_IMAGE_REDIRECTS), must pass imageUrlRefusal and, for a
 * hostname, resolve only to public addresses; the hop then connects only to the addresses
 * that were checked (no second lookup a rebinding DNS answer could change). A non-2xx
 * answer or a refused hop throws.
 */
export async function fetchProviderImage(
  raw: string,
  connect: ImageConnector = pinnedHttpsConnector,
  resolveHost: HostResolver = systemResolver
): Promise<Buffer> {
  let current = raw;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    const refusal = imageUrlRefusal(current);
    if (refusal) throw new CLIError(`Refusing to download the provider image from ${current}: ${refusal}`);
    const target = await pinnedAddressesFor(current, resolveHost);
    if ("refusal" in target) throw new CLIError(`Refusing to download the provider image from ${current}: ${target.refusal}`);
    const resp = await connect(current, { redirect: "manual", signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS), pinned: target.pinned });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) throw new CLIError(`Provider image URL ${current} redirected (${resp.status}) with no Location`);
      current = new URL(location, current).href;
      continue;
    }
    if (!resp.ok) throw new CLIError(`Provider image download failed: HTTP ${resp.status} from ${current}`);
    return Buffer.from(await resp.arrayBuffer());
  }
  throw new CLIError(`Provider image URL ${raw} redirected more than ${MAX_IMAGE_REDIRECTS} times`);
}

// ============================================================================
// Help Text
// ============================================================================

// LifeOS directory for documentation paths
const LIFEOS_DIR = process.env.LIFEOS_DIR || getClaudeDir();

function showHelp(): void {
  console.log(`
generate - Image Generation CLI

Generate branded images with Nano Banana (the default), Nano Banana Pro, or Flux.
Which model id each name runs is in LIFEOS/TOOLS/models.ts, and what each accepts is in LIFEOS/TOOLS/ImageModels.ts.
How to prompt each one: skills/Art/References/Models/. OpenAI image models and the dual-provider "compare" mode
were removed 2026-07-30; the vendors an install allows are listed in the Art USER PREFERENCES.md § Vendors.

USAGE:
  generate --model <model> --prompt "<prompt>" [OPTIONS]

REQUIRED:
  --prompt <text>      Image generation prompt (quote if contains spaces)

OPTIONS:
  --slug <slug>       Blog-post slug for intent contract artifacts
  --dry-run           Validate arguments and contracts; stop before credentials/API access
  --model <model>            nano-banana (default), nano-banana-pro, flux
  --size <size>              nano-banana: 1K, 2K, 4K, 8K (resolution) — DEFAULT 2K
                             nano-banana-pro: 1K, 2K, 4K
                             flux: the aspect ratio (1:1, 16:9, 3:2, 2:3, 3:4, 4:3, 4:5, 5:4, 9:16, 21:9)
  --aspect-ratio <ratio>     Aspect ratio for nano-banana and nano-banana-pro (default 16:9)
                             1:1, 2:3, 3:2, 3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9; nano-banana adds 1:4, 4:1, 1:8, 8:1
  --thinking <level>         nano-banana only: minimal (drafts, seconds), medium (default), high (dense layouts,
                             many labels). Thought tokens are billed, so high roughly doubles the image's price
  --grounding                Let the model search the web first (nano-banana, nano-banana-pro, flux): real places,
                             current facts, named products. Off by default
  --mask <png>               nano-banana only: edit inside a binary PNG mask (white editable, black preserved) of the
                             same pixel size as the single --reference-image, which is the base image
  --svg                      nano-banana only: return a layered SVG with live text beside its PNG preview
  --video <url|file>         nano-banana only: read a video as context (public YouTube link or local video file, up to 2 GB); repeat up to 10 times
  --video-start <seconds>    Start of the clip the model reads, applied to every --video
  --video-end <seconds>      End of the clip the model reads, applied to every --video
  --continue <id>            Continue an earlier run kept with --keep: its images and prompt are the context, so no --reference-image is needed;
                             it keeps that run's aspect ratio and ground unless --aspect-ratio, --transparent, --remove-bg or --thumbnail is given
  --keep                     Store this run on the vendor's side (55 days) and print "Interaction: <id>" for a later --continue
  --image-search             nano-banana only: add image search to grounding (implies --grounding)
  --seed <n>                 Fix the sampling seed, an integer from 0 to 2147483647 (nano-banana, nano-banana-pro)
  --matting <native|rembg>   How a transparent ground is made. nano-banana returns its own RGBA image (native, the
                             default there); rembg is the local cut, the only path on the other models
  --output <path>            Output file path (default: /tmp/generated-image.png)
  --reference-image <path>   Reference image for style/character consistency (nano-banana, nano-banana-pro)
                             Can specify MULTIPLE times for improved consistency
                             Accepts: PNG, JPEG, WebP, GIF, HEIC images (decided from the file's bytes)
                             Limits: 14 total. nano-banana 4 characters + 10 objects; nano-banana-pro 5 + 6 + 3 style
  --transparent              Transparent ground. nano-banana makes it natively; elsewhere this only adds prompt text
  --remove-bg                Transparent ground: native on nano-banana, a local rembg cut on the other models
  --add-bg <hex>             Add background color to a transparent image (e.g., "#F5F5F0")
                             Useful for creating listing thumbnails from transparent images
  --thumbnail                Generate BOTH transparent AND thumbnail versions for blog headers
                             Creates: output.png (transparent) + output-thumb.png (ArtConfig.json thumbnailGround background)
                             Automatically enables --remove-bg
  --no-signature             Skip the "${getDAName()}" signature stamp (auto-on for Essay/--thumbnail headers)
  --signature                Force the "${getDAName()}" signature stamp on (bottom-right, SignPainter-HouseScript cursive)
  --upscale <image>          Finishing mode: enlarge an existing image, keeping its composition
                             [--size 2K|4K|8K] (default 4K) [--output <path>]; 8K needs an input of at least 2K
  --sign <png>               Finishing mode: stamp the signature on an existing image in place (ArtConfig.json signature), then exit
  --print-setting thumbnailGround
                             Finishing mode: print the configured listing-thumbnail ground (#rrggbb), then exit
  --creative-variations <n>  Generate N variations (appends -v1, -v2, etc. to output filename)
                             Use with the be-creative skill for true prompt diversity
                             CLI mode: generates N images with same prompt (tests model variability)
  --help, -h                 Show this help message

EXAMPLES:
  # Blog header on the default model (16:9, 2K), transparent inline plus listing thumbnail
  generate --intent=Essay --slug my-post --prompt "..." --size 2K --aspect-ratio 16:9 --thumbnail

  # A fast draft: 1K at minimal thinking returns in seconds
  generate --prompt "..." --size 1K --thinking minimal

  # A label-dense diagram: high thinking, or --svg for text that stays editable
  generate --prompt "..." --thinking high
  generate --prompt "..." --svg --output /tmp/diagram.png

  # Change one region and nothing else
  generate --prompt "Replace the mug inside the masked area with..." --reference-image base.png --mask mask.png

  # Enlarge a finished image
  generate --upscale /tmp/header.png --size 4K

  # Nano Banana Pro, for a series locked to style references
  generate --model nano-banana-pro --prompt "..." --reference-image style.png --size 2K --aspect-ratio 16:9

  # Square image with Flux
  generate --model flux --prompt "Minimal geometric art..." --size 1:1 --output /tmp/header.png

  # Three rolls of the same prompt
  generate --prompt "..." --creative-variations 3 --output /tmp/essay.png

NOTE: For true creative diversity with different prompts, use the creative intent which
integrates the be-creative skill. CLI creative mode generates multiple images with the SAME prompt.

ENVIRONMENT VARIABLES:
  GOOGLE_API_KEY       Required for nano-banana (the default model) and nano-banana-pro
  REPLICATE_API_TOKEN  Required for flux
  REMBG_BIN            Optional override for rembg binary path (default: ~/.local/bin/rembg)

ERROR CODES:
  0  Success
  1  General error (invalid arguments, API error, file write error)

MORE INFO:
  Documentation: ${LIFEOS_DIR}/skills/Art/SKILL.md
  Source: ${LIFEOS_DIR}/skills/Art/Tools/Generate.ts
`);
  process.exit(0);
}

// ============================================================================
// Intent Discipline Gate
// ============================================================================

/**
 * Enforce that callers either name the Art intent that produced this
 * invocation OR explicitly opt out via --freeform-confirmed.
 *
 * Background: the Art skill's "ALWAYS RUN A NAMED INTENT" doctrine used
 * to live in markdown only and was silently ignored.
 * This gate is the code substitute for that doctrine.
 *
 * Behavior:
 *   --intent=<name>          → validate <name>.md exists, allow.
 *   --intent <name>          → same.
 *   --intent-file=<path>     → a named intent living OUTSIDE Art (another
 *                                skill's Intents/*.md, e.g. video-production skill's VideoThumbnail).
 *                                Validate the file exists, log it, allow. Added
 *                                2026-08-28 when the thumbnail intents moved to
 *                                video skill and external callers lost their Art-local name.
 *   --freeform-confirmed       → log explicit opt-out to stderr, allow.
 *   neither                 → exit 1 with the intent lookup table.
 *   --intent=<bad-name>   → exit 1 listing valid intent names.
 */
function enforceIntentDiscipline(parsed: Partial<CLIArgs>): void {
  const intentsDir = resolve(import.meta.dir, '../Intents');
  if (parsed.intent && parsed.intentFile) {
    throw new CLIError('Pass only one of --intent and --intent-file.');
  }
  let availableIntents: string[] = [];
  try {
    // readdirSync via Bun.readdirSync isn't a thing; use Node fs sync via dynamic
    // require to avoid adding a top-level import that would pull in fs at load.
    const fs = require("node:fs") as typeof import("node:fs");
    availableIntents = fs
      .readdirSync(intentsDir)
      .filter((f: string) => f.endsWith(".md"))
      .map((f: string) => f.replace(/\.md$/, ""))
      .sort();
  } catch (err) {
    // If the intents dir is gone, the skill is broken in a bigger way;
    // don't try to fix that here, but don't block on it either.
    process.stderr.write(
      `[Generate] WARNING: intents dir not readable at ${intentsDir} — skipping intent validation\n`
    );
    return;
  }

  if (parsed.intentFile) {
    const fs = require("node:fs") as typeof import("node:fs");
    const resolved = parsed.intentFile.replace(/^~(?=\/)/, process.env.HOME ?? "~");
    if (!fs.existsSync(resolved) || !resolved.endsWith(".md")) {
      process.stderr.write(
        `[Generate] REFUSED — --intent-file "${parsed.intentFile}" does not exist or is not a .md intent.\n`
      );
      process.exit(1);
    }
    process.stderr.write(
      `[Generate] External named intent: ${resolved} (logged for audit; intent discipline satisfied by --intent-file).\n`
    );
    return;
  }

  if (parsed.freeformConfirmed) {
    process.stderr.write(
      `[Generate] FREEFORM mode confirmed by caller (--freeform-confirmed). ` +
        `This is logged for audit. The Art skill's named intents ` +
        `(${availableIntents.join(", ")}) are the recommended path; ` +
        `freeform output quality has historically been rejected.\n`
    );
    if (!parsed.intent) return;
  }

  if (!parsed.intent) {
    const lines = [
      "",
      "═══════════════════════════════════════════════════════════════════════════",
      "  Generate.ts REFUSED — caller did not name an intent.",
      "═══════════════════════════════════════════════════════════════════════════",
      "",
      "  The Art skill requires every image generation to run through a named",
      "  intent. Freeform prompts have a documented rejection rate of ~100%.",
      "",
      "  Pass ONE of:",
      "    --intent=<name>          (recommended)",
      "    --freeform-confirmed       (explicit opt-out, logged for audit)",
      "",
      "  Available intents:",
      ...availableIntents.map(
        (w) => `    --intent=${w.padEnd(28)} → ${intentsDir}/${w}.md`
      ),
      "",
      "  Read the matching intent file FIRST. Each one encodes the",
      "  prompt template, palette, composition rules, and validation gate",
      "  that the bare model fails to honor without them.",
      "",
      "═══════════════════════════════════════════════════════════════════════════",
      "",
    ];
    process.stderr.write(lines.join("\n"));
    process.exit(1);
  }

  // Validate the named intent actually exists on disk.
  if (!availableIntents.includes(parsed.intent)) {
    const lines = [
      "",
      `[Generate] REFUSED — intent "${parsed.intent}" not found.`,
      "",
      "Available intents:",
      ...availableIntents.map((w) => `  --intent=${w}`),
      "",
    ];
    process.stderr.write(lines.join("\n"));
    process.exit(1);
  }
}

// ============================================================================
// Argument Parsing
// ============================================================================

function parseArgs(argv: string[]): CLIArgs {
  const args = argv.slice(2);

  // Check for help flag
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    showHelp();
  }

  const parsed: Partial<CLIArgs> = {
    model: DEFAULTS.model,
    output: DEFAULTS.output,
  };

  // Collect reference images into array
  const referenceImages: string[] = [];

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];

    if (!flag.startsWith("--")) {
      throw new CLIError(`Invalid flag: ${flag}. Flags must start with --`);
    }

    // --workflow and --procedure (and their -file forms) are the older names; they still work.
    const key = flag.slice(2).replace(/^(?:workflow|procedure)(?=$|=|-file)/, "intent");

    if (key === "dry-run") {
      parsed.dryRun = true;
      continue;
    }

    // Handle boolean flags (no value)
    if (key === "transparent") {
      parsed.transparent = true;
      continue;
    }
    if (key === "remove-bg") {
      parsed.removeBg = true;
      continue;
    }
    if (key === "grounding") {
      parsed.grounding = true;
      continue;
    }
    if (key === "svg") {
      parsed.svg = true;
      continue;
    }
    if (key === "keep") {
      parsed.keep = true;
      continue;
    }
    if (key === "image-search") {
      parsed.imageSearch = true;
      continue;
    }
    if (key === "thumbnail") {
      parsed.thumbnail = true;
      parsed.removeBg = true; // Thumbnail mode requires remove-bg
      continue;
    }
    if (key === "signature") {
      parsed.signature = true;
      continue;
    }
    if (key === "no-signature") {
      parsed.signature = false;
      continue;
    }
    if (key === "freeform-confirmed") {
      parsed.freeformConfirmed = true;
      continue;
    }

    // --intent=<name> (one-token form) — split here so it doesn't fall into the
    // value-required branch below.
    if (key.startsWith("variant=")) {
      parsed.variant = key.slice("variant=".length);
      continue;
    }
    if (key.startsWith("intent-file=")) {
      parsed.intentFile = key.slice("intent-file=".length);
      continue;
    }
    if (key.startsWith("intent=")) {
      parsed.intent = key.slice("intent=".length);
      continue;
    }

    // Handle flags with values
    const value = args[i + 1];
    if (!value || value.startsWith("--")) {
      throw new CLIError(`Missing value for flag: ${flag}`);
    }

    switch (key) {
      case "slug":
        parsed.slug = value;
        i++;
        break;
      case "intent-file":
        parsed.intentFile = value;
        i++;
        break;
      case "model":
        if (!isImageModel(value)) {
          if (value === "gpt-image-1" || value === "gpt-image-2" || value === "compare") {
            throw new CLIError(
              `${value} was removed from Generate.ts (2026-07-30). Use --model ${DEFAULT_IMAGE_MODEL} (the default); the vendors this install allows are in ${ART_USER_DIR}/PREFERENCES.md § Vendors.`
            );
          }
          throw new CLIError(`Invalid model: ${value}. Must be: ${IMAGE_MODEL_NAMES.join(", ")}`);
        }
        parsed.model = value;
        i++; // Skip next arg (value)
        break;
      case "prompt":
        parsed.prompt = value;
        i++; // Skip next arg (value)
        break;
      case "size":
        parsed.size = value as Size;
        i++; // Skip next arg (value)
        break;
      case "aspect-ratio":
        parsed.aspectRatio = value;
        i++; // Skip next arg (value)
        break;
      case "thinking":
        parsed.thinking = value as ThinkingLevel;
        i++;
        break;
      case "mask":
        parsed.mask = value;
        i++;
        break;
      case "video":
        (parsed.videos ??= []).push(value);
        i++;
        break;
      case "video-start":
        parsed.videoStart = parseSeconds("--video-start", value);
        i++;
        break;
      case "video-end":
        parsed.videoEnd = parseSeconds("--video-end", value);
        i++;
        break;
      case "continue":
        parsed.continueId = parseInteractionId(value);
        i++;
        break;
      case "seed":
        parsed.seed = parseSeed(value);
        i++;
        break;
      case "matting":
        if (value !== "native" && value !== "rembg") throw new CLIError(`Invalid matting: ${value}. Must be: native, rembg`);
        parsed.matting = value;
        i++;
        break;
      case "output":
        parsed.output = value;
        i++; // Skip next arg (value)
        break;
      case "reference-image":
        // Collect multiple reference images into array
        referenceImages.push(value);
        i++; // Skip next arg (value)
        break;
      case "creative-variations":
        const variations = parseInt(value, 10);
        if (isNaN(variations) || variations < 1 || variations > 10) {
          throw new CLIError(`Invalid creative-variations: ${value}. Must be 1-10`);
        }
        parsed.creativeVariations = variations;
        i++; // Skip next arg (value)
        break;
      case "add-bg":
        // Validate hex color format
        if (!/^#[0-9A-Fa-f]{6}$/.test(value)) {
          throw new CLIError(`Invalid hex color: ${value}. Must be in format #RRGGBB (e.g., #F5F5F0)`);
        }
        parsed.addBg = value;
        i++; // Skip next arg (value)
        break;
      case "variant":
        parsed.variant = value;
        i++;
        break;
      case "intent":
        // --intent <name> two-token form (the --intent=<name> one-token
        // form is handled earlier, before this value-required branch)
        parsed.intent = value;
        i++;
        break;
      default:
        throw new CLIError(`Unknown flag: ${flag}`);
    }
  }

  // Assign collected reference images if any
  if (referenceImages.length > 0) {
    parsed.referenceImages = referenceImages;
  }

  // Validate required arguments
  if (!parsed.prompt) {
    throw new CLIError("Missing required argument: --prompt");
  }

  if (!parsed.model) {
    throw new CLIError("Missing required argument: --model");
  }

  // ──────────────────────────────────────────────────────────────────────
  // INTENT DISCIPLINE GATE (the load-bearing line)
  //
  // The Art skill's "ALWAYS RUN A NAMED INTENT" doctrine lives HERE, in code, because
  // stated in markdown alone it is silently ignored. Callers must name the intent that
  // produced this call, or explicitly opt out with --freeform-confirmed.
  // ──────────────────────────────────────────────────────────────────────
  enforceIntentDiscipline(parsed);

  // Everything a model accepts lives in the manifest (LIFEOS/TOOLS/ImageModels.ts): sizes, aspect ratios,
  // reference limits and features. A flag the model lacks is refused here, before any credential loads.
  const spec = IMAGE_MODELS[parsed.model];
  if (!parsed.size) parsed.size = spec.defaultSize as Size;
  parsed.aspectRatio = googleFraming(parsed.model, parsed).aspectRatio;
  // A transparent ground comes from the model itself where it can make one; --matting rembg keeps the local cut.
  const wantsAlpha = parsed.removeBg === true || parsed.transparent === true;
  if (parsed.matting === "native" && !spec.features.nativeAlpha) {
    throw new CLIError(`--matting native is not supported with --model ${parsed.model}; it has no native transparency. Use ${IMAGE_MODEL_NAMES.filter((n) => IMAGE_MODELS[n].features.nativeAlpha).join(", ")}.`);
  }
  parsed.nativeAlpha = wantsAlpha && spec.features.nativeAlpha && parsed.matting !== "rembg" && !parsed.svg;
  // --matting rembg is a request for the local cut, so it cuts under --transparent too.
  if (parsed.matting === "rembg" && parsed.transparent) parsed.removeBg = true;
  const problems = checkImageRequest(parsed.model, {
    size: parsed.size,
    aspectRatio: parsed.aspectRatio,
    referenceCount: parsed.referenceImages?.length ?? 0,
    thinking: parsed.thinking,
    mask: parsed.mask !== undefined,
    svg: parsed.svg,
    grounding: parsed.grounding || parsed.imageSearch,
    videoInput: (parsed.videos?.length ?? 0) > 0,
    multiTurn: parsed.continueId !== undefined || parsed.keep,
    imageSearch: parsed.imageSearch,
  });
  const seedIssue = seedProblem(parsed.model, parsed.seed);
  if (seedIssue) problems.push(seedIssue);
  const videoCheck = checkVideoInputs(parsed.videos ?? [], { start: parsed.videoStart, end: parsed.videoEnd });
  problems.push(...videoCheck.problems);
  parsed.videoSources = videoCheck.sources;
  if (parsed.svg && wantsAlpha) problems.push("--svg returns an SVG and its preview; it cannot be combined with --remove-bg, --thumbnail or --transparent.");
  if (parsed.mask !== undefined && !existsSyncFs(parsed.mask)) problems.push(`--mask: file not found: ${parsed.mask}`);
  if (problems.length) throw new CLIError(problems.join("\n"));

  return parsed as CLIArgs;
}

// ============================================================================
// Prompt Enhancement
// ============================================================================

function enhancePromptForTransparency(prompt: string): string {
  const transparencyPrefix = "CRITICAL: Transparent background (PNG with alpha channel) - NO background color, pure transparency. Object floating in transparent space. ";
  return transparencyPrefix + prompt;
}

// ============================================================================
// Background Removal
// ============================================================================

import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

const execFileAsync = promisify(execFile);
/** ImageMagick on a large image finishes in seconds; two minutes means it hung. */
const IMAGE_TOOL_TIMEOUT_MS = 120_000;

/**
 * Run an ImageMagick tool with an argument array, never a shell string: a path or
 * config value is one argv entry, so `$(...)`, backticks and quotes in a file name stay
 * part of the name (review 2026-10-29). Returns stdout.
 */
async function runImageTool(bin: "magick" | "identify", args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(bin, args, { timeout: IMAGE_TOOL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  return stdout.toString();
}

/**
 * An image path as ImageMagick should see it: absolute, so a name that begins with
 * `-` is never read as an option and a leading `|cmd`, `msl:` or other coder prefix is
 * never read as a pipe or format (both are only recognised at the start of the argument).
 */
const imageArg = (p: string): string => resolve(p);

// ============================================================================
// Background Operations
// ============================================================================

/**
 * Add a solid background color to a transparent PNG image
 * Uses ImageMagick to composite the transparent image onto a colored background
 */
async function addBackgroundColor(inputPath: string, outputPath: string, hexColor: string): Promise<void> {
  console.log(`🎨 Adding background color ${hexColor} to image...`);

  // Use ImageMagick to composite the transparent image onto a colored background
  // -background sets the fill color, -flatten composites onto that background
  try {
    await runImageTool("magick", [imageArg(inputPath), "-background", hexColor, "-flatten", imageArg(outputPath)]);
    console.log(`✅ Thumbnail saved to ${outputPath}`);
  } catch (error) {
    throw new CLIError(`Failed to add background color: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Stamp the REQUIRED DA-name signature on a blog-header/essay image, in place.
 * Use the configured assistant name and cursive signature style from ArtConfig.json. A small mark
 * inside the lower-right of the art reads as a signature. Stamp the main output before the thumbnail
 * is derived so both versions carry it.
 * Pointsize scales with image width so it reads at any resolution.
 */
async function stampDaSignature(imagePath: string): Promise<void> {
  // Trim to the artwork FIRST (rule: Intents/Essay.md § Full page width): after this trim
  // the canvas edge IS the art edge, so SouthEast lands inside the art, never in empty canvas.
  try {
    await runImageTool("magick", [imageArg(imagePath), "-fuzz", "2%", "-trim", "+repage", imageArg(imagePath)]);
  } catch (error) {
    throw new CLIError(`Failed to trim before signing: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Size the signature at about 3% of the image width so it stays small within the artwork.
  let pointsize = 31;
  let width = 1024;
  try {
    const stdout = await runImageTool("identify", ["-format", "%w", imageArg(imagePath)]);
    const w = parseInt(stdout.trim(), 10);
    if (Number.isFinite(w) && w > 0) {
      width = w;
      pointsize = Math.max(20, Math.round(w * 0.03));
    }
  } catch {
    // Non-fatal — fall back to the 31pt default tuned for 1024px-wide headers.
  }

  const sig = artSetting("signature");
  console.log(`✍️  Stamping required "${getDAName()}" signature (bottom-right inside the art, ${sig.fontName})...`);
  // Slight CCW rotation; offset scales with width so it sits just inside the
  // art's lower-right corner at any resolution.
  const dx = Math.round(width * 0.025);
  const dy = Math.round(width * 0.02);
  // ImageMagick resolves font names only from its own type registry, which often
  // lacks macOS system fonts; the file path works whether or not it is registered.
  const signatureFont = existsSyncFs(sig.fontFile) ? sig.fontFile : sig.fontName;
  const args = [
    imageArg(imagePath), "-gravity", "SouthEast",
    "-font", signatureFont, "-pointsize", String(pointsize), "-fill", sig.fill,
    "-annotate", `352x352+${dx}+${dy}`, getDAName(), imageArg(imagePath),
  ];

  try {
    await runImageTool("magick", args);
    console.log("✅ Signature stamped");
  } catch (error) {
    throw new CLIError(
      `Failed to stamp ${getDAName()} signature: ${error instanceof Error ? error.message : String(error)}. ` +
        `The signature font ${sig.fontName} must be installed; set signature.fontFile / signature.fontName in ${ART_CONFIG_PATH} to use another.`
    );
  }
}

/** rembg downloads its model on its first run, which can take minutes. */
export const REMBG_TIMEOUT_MS = 600_000;

async function removeBackground(imagePath: string): Promise<string> {
  const home = process.env.HOME;
  if (!home) throw new CLIError("HOME not set; cannot resolve rembg binary");
  const rembgBin = process.env.REMBG_BIN || resolve(home, ".local/bin/rembg");

  const { existsSync } = await import("node:fs");
  if (!existsSync(rembgBin)) {
    throw new CLIError(
      `rembg not found at ${rembgBin}. Install: pipx install rembg (or set REMBG_BIN env var to override path).`
    );
  }

  console.log("🔲 Removing background with local rembg...");

  // rembg always emits PNG. Force the output path to .png so we don't end up
  // with PNG bytes inside a .jpg extension.
  const currentExt = extname(imagePath).toLowerCase();
  const finalPath = currentExt === ".png" ? imagePath : siblingPath(imagePath, ".png");

  // rembg truncates output before reading input, so input == output corrupts
  // the file. Always write to a temp path, then rename.
  const tempPath = siblingPath(finalPath, ".rembg-tmp.png");

  const { spawn } = await import("node:child_process");
  await new Promise<void>((resolveFn, rejectFn) => {
    const proc = spawn(rembgBin, ["i", imagePath, tempPath], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill("SIGKILL"); }, REMBG_TIMEOUT_MS);
    proc.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    proc.on("error", (err) => { clearTimeout(timer); rejectFn(new CLIError(`Failed to launch rembg: ${err.message}`)); });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolveFn();
      else if (signal && timedOut) rejectFn(new CLIError(`rembg was stopped after ${REMBG_TIMEOUT_MS / 1000} s (${signal}); run it once by hand so it can download its model, then retry`));
      else if (signal) rejectFn(new CLIError(`rembg was killed by ${signal}: ${stderr.trim() || "no output"}`));
      else rejectFn(new CLIError(`rembg exited ${code}: ${stderr.trim()}`));
    });
  });

  const { unlink, rename } = await import("node:fs/promises");
  // Drop the original (whether .jpg or the .png we're about to overwrite)
  try { await unlink(imagePath); } catch {}
  await rename(tempPath, finalPath);

  if (finalPath !== imagePath) {
    console.log(`   ↪ renamed ${currentExt} → .png (transparency requires PNG): ${finalPath}`);
  }

  // Validate output is actually PNG with alpha
  const result = await readFile(finalPath);
  const detected = imageFormatOf(result);
  if (!detected || detected.format !== "png") {
    throw new CLIError(
      `rembg produced non-PNG output (got ${detected?.format ?? "unknown"}). Transparency requires PNG.`
    );
  }

  console.log("✅ Background removed successfully");
  return finalPath;
}

// ============================================================================
// Image Generation
// ============================================================================

/**
 * A Replicate client whose run() returns output URLs as plain strings. With the SDK's
 * default FileOutput, each output URL is fetched through the SDK's own fetch the moment
 * the FileOutput is built (a ReadableStream start()), before and around every check in
 * fetchProviderImage; with strings, the only download is the guarded one.
 */
export function replicateClient(token: string): Replicate {
  return new Replicate({ auth: token, useFileOutput: false });
}

/** Bytes of a base64 `data:` URL, decoded locally; saveImage still checks they are an image. */
function dataUrlBytes(url: string): Buffer {
  const m = url.match(/^data:[^,;]*(?:;[^,;]*)*;base64,(.*)$/s);
  if (!m || m[1] === undefined) throw new CLIError("Replicate returned a data: URL that is not base64");
  return Buffer.from(m[1], "base64");
}

/**
 * Image bytes from one Replicate run() output. A URL, whether a string or a FileOutput's
 * url(), always goes through `fetchImage` (fetchProviderImage): a FileOutput's blob() is
 * never read, since that downloads with none of the guard's checks. A base64 `data:` URL
 * is decoded locally, raw bytes pass through, and any other shape throws.
 */
export async function replicateOutputBytes(
  raw: unknown,
  fetchImage: (url: string) => Promise<Buffer> = (url) => fetchProviderImage(url)
): Promise<Buffer> {
  // A model may return its one image inside a list (Nano Banana 2.1 does at some sizes, 2026-12-04).
  const result: unknown = Array.isArray(raw) ? raw[0] : raw;
  let url: string | undefined;
  if (typeof result === "string") url = result;
  else if (result !== null && typeof result === "object" && typeof (result as { url?: unknown }).url === "function") {
    url = String((result as { url: () => URL | string }).url());
  }
  if (url !== undefined) return url.startsWith("data:") ? dataUrlBytes(url) : fetchImage(url);
  if (result instanceof Uint8Array) return Buffer.from(result);
  throw new CLIError(`Replicate returned an output this code does not read (${result === null ? "null" : typeof result})`);
}

async function generateWithFlux(prompt: string, size: ReplicateSize, output: string, grounding = false): Promise<string> {
  const token = process.env.REPLICATE_API_TOKEN;
  if (!token) {
    throw new CLIError("Missing environment variable: REPLICATE_API_TOKEN");
  }

  const replicate = replicateClient(token);

  console.log(`🎨 Generating with Flux (${CROSS_VENDOR.fluxImage})...`);

  const raw = await replicate.run(CROSS_VENDOR.fluxImage as `${string}/${string}`, {
    input: {
      prompt,
      aspect_ratio: size,
      output_format: "png",
      output_quality: 95,
      // Flux 3 researches the prompt on the web by default; off unless --grounding asks, so a run is self-contained.
      grounding,
    },
  });

  const imageData = await replicateOutputBytes(raw);

  // An image is never a few bytes: a response shape this code missed must fail here, never save a broken file.
  if (!imageData || imageData.length < 1024) throw new CLIError(`Replicate returned no image data (${imageData?.length ?? 0} bytes); the output shape was not recognized`);
  const finalPath = await saveImage(imageData, output);
  console.log(`✅ Image saved to ${finalPath}`);
  return finalPath;
}

/** Dollars a Google image run cost at list price: the image by size, plus thought tokens at the text rate. */
function googleRunCost(model: Model, size: string, thoughtTokens: number, images: number): string {
  const usd = imageRunCostUsd(model, size, thoughtTokens, images);
  return usd === undefined ? "" : ` · about $${usd.toFixed(3)}`;
}

/**
 * One image from a Google model (Nano Banana or Nano Banana Pro) through the shared client. Reference images ride as
 * inputs; with --mask the single reference is the base image and the mask limits the edit to its white pixels. With
 * --svg the model returns a layered SVG and its flattened preview, saved beside each other.
 */
async function generateWithGoogle(args: CLIArgs, prompt: string, output: string, videos: GoogleVideoInput[], apiKey: string): Promise<string> {
  const spec = IMAGE_MODELS[args.model];
  const framing = googleFraming(args.model, args);
  const images: GoogleImageInput[] = [];
  for (const referenceImage of args.referenceImages ?? []) {
    const bytes = await readFile(referenceImage);
    // MIME type from the file's bytes alone; a non-image is refused before upload
    images.push({ bytes, mimeType: referenceImageMime(bytes, referenceImage), ...(args.mask ? { role: "base_image" as const } : {}) });
  }
  if (args.mask) {
    const bytes = await readFile(args.mask);
    if (referenceImageMime(bytes, args.mask) !== "image/png") throw new CLIError(`--mask must be a PNG: ${args.mask}`);
    images.push({ bytes, mimeType: "image/png", role: "mask" });
  }
  const thinking = spec.thinking.length ? args.thinking ?? spec.defaultThinking : undefined;
  const notes = [
    `${args.size} ${framing.aspectRatio ?? "aspect of the continued turn"}`,
    thinking ? `thinking ${thinking}` : "",
    args.nativeAlpha ? "transparent ground" : "",
    images.length ? `${images.length} input image(s)` : "",
    args.mask ? "mask edit" : "",
    args.svg ? "layered SVG" : "",
    args.grounding || args.imageSearch ? "search grounding" : "",
    args.imageSearch ? "image search" : "",
    videos.length ? `${videos.length} video input(s)` : "",
    args.continueId ? "continuing an earlier interaction" : "",
    args.seed !== undefined ? `seed ${args.seed}` : "",
  ].filter(Boolean).join(", ");
  console.log(`🍌 Generating with ${spec.label} (${CROSS_VENDOR[spec.lane]}): ${notes}...`);

  let result;
  try {
    // The videos were uploaded once for the whole run (runVariations), which deletes them when every request has ended.
    result = await googleImage({
      model: args.model,
      prompt,
      images,
      videos,
      size: args.size,
      aspectRatio: framing.aspectRatio,
      background: framing.background,
      mimeType: "image/png",
      thinking,
      task: args.svg ? "svg_layering" : undefined,
      grounding: args.grounding || args.imageSearch,
      imageSearch: args.imageSearch,
      previousInteractionId: args.continueId,
      store: args.keep === true,
      seed: args.seed,
      apiKey,
    });
  } catch (error) {
    throw new CLIError(error instanceof Error ? error.message : String(error));
  }
  console.log(`   ${(result.ms / 1000).toFixed(0)} s, ${result.usage.thoughtTokens} thought tokens${googleRunCost(args.model, args.size, result.usage.thoughtTokens, 1)}`);
  if (args.keep) {
    if (result.interactionId) console.log(`Interaction: ${result.interactionId}`);
    else console.warn("⚠️ --keep was set but the vendor returned no interaction id; a later --continue has nothing to continue.");
  }

  if (args.svg) {
    const svg = result.images.find((i) => i.mimeType === "image/svg+xml");
    const preview = result.images.find((i) => i.mimeType !== "image/svg+xml");
    if (!svg) throw new CLIError(`${spec.label} returned no SVG for --svg`);
    const svgPath = siblingPath(output, ".svg");
    await writeFile(svgPath, svg.bytes);
    console.log(`✅ Layered SVG saved to ${svgPath}`);
    if (!preview) return svgPath;
    const previewPath = await saveImage(preview.bytes, output);
    console.log(`✅ Preview saved to ${previewPath}`);
    return previewPath;
  }
  const finalPath = await saveImage(result.images[0]!.bytes, output);
  console.log(`✅ Image saved to ${finalPath}`);
  return finalPath;
}

/** One image from whichever model the run named; the videos are already uploaded for the run. */
function generateOne(args: CLIArgs, prompt: string, output: string, videos: GoogleVideoInput[], apiKey: string): Promise<string> {
  if (IMAGE_MODELS[args.model].provider === "google") return generateWithGoogle(args, prompt, output, videos, apiKey);
  return generateWithFlux(prompt, args.size as ReplicateSize, output, args.grounding === true);
}

/** The Google key, for a run on a Google model; empty for a model that needs none. */
function googleKeyFor(model: ImageModelName): string {
  if (IMAGE_MODELS[model].provider !== "google") return "";
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new CLIError("Missing environment variable: GOOGLE_API_KEY");
  return apiKey;
}

/**
 * Post-generation steps shared by single and --creative-variations runs:
 * background removal, --add-bg, the DA-name signature, the page-width check and
 * the listing thumbnail. Returns the final path (rembg may rename .jpg to .png).
 */
export async function postProcess(path: string, args: Pick<CLIArgs, "svg" | "removeBg" | "nativeAlpha" | "addBg" | "thumbnail" | "intent" | "signature">): Promise<string> {
  // An SVG run ends at the files the model returned: the SVG is the provider's markup and is never handed to an
  // image tool, and its preview is a preview.
  if (args.svg) return path;
  let out = path;
  // Remove background if requested (use actual output path)
  // May return a renamed path (e.g., .jpg → .png) since rembg returns PNG.
  // A run that asked the model for an RGBA image already has its transparent ground; only the matting path cuts.
  if (args.removeBg && !args.nativeAlpha) {
    out = await removeBackground(out);
  }

  // Add background color if requested (standalone mode)
  if (args.addBg && !args.thumbnail) {
    // For standalone --add-bg, modify the image in place
    const tempPath = siblingPath(out, "-temp.png");
    await addBackgroundColor(out, tempPath, args.addBg);
    // Replace original with the one with background
    const { rename } = await import("node:fs/promises");
    await rename(tempPath, out);
  }

  // Stamp the REQUIRED DA-name signature on essay/blog-header images.
  // Auto-on for the Essay intent and for any --thumbnail (blog-header) run;
  // --signature forces on, --no-signature opts out. Runs AFTER bg ops but
  // BEFORE the thumbnail is derived so the signature is on BOTH versions.
  // TechnicalDiagrams is signed too (Intents/TechnicalDiagrams.md).
  const pageWidthIntent = args.intent === "Essay" || args.intent === "TechnicalDiagrams";
  const signatureDefault = pageWidthIntent || args.thumbnail === true;
  const stampSignature = args.signature ?? signatureDefault;
  if (stampSignature) {
    await stampDaSignature(out);
  }

  // Essay and technical images render at the full width of the post column
  // (Intents/Essay.md § Full page width). A trimmed result narrower than landscape shows up as
  // a thin figure with open space beside it, so it fails here and gets regenerated.
  if (pageWidthIntent) {
    const stdout = await runImageTool("identify", ["-format", "%w %h", imageArg(out)]);
    const [w = 0, h = 1] = stdout.trim().split(" ").map(Number);
    if (w / h < MIN_PAGE_WIDTH_ASPECT) {
      throw new CLIError(
        `${out} is ${w}x${h} after trimming (aspect ${(w / h).toFixed(2)}); ` +
          `${args.intent} images must fill the page width (aspect ≥ ${MIN_PAGE_WIDTH_ASPECT}). ` +
          `Regenerate at --aspect-ratio 16:9 with the subject spanning the full frame width.`
      );
    }
  }

  // Generate thumbnail with background color if requested (blog header mode)
  if (args.thumbnail) {
    const thumbPath = siblingPath(out, "-thumb.png");
    // Listing-thumbnail ground: ArtConfig.json "thumbnailGround" (the destination page colour).
    await addBackgroundColor(out, thumbPath, artSetting("thumbnailGround"));
    console.log(`\n📸 Blog header mode: Created both versions`);
    console.log(`   Transparent: ${out}`);
    console.log(`   Thumbnail:   ${thumbPath}`);
  }
  return out;
}

// ============================================================================
// Main
// ============================================================================

/**
 * --upscale <image> [--size 2K|4K|8K] [--output <path>]: enlarge an existing image on the default model, keeping its
 * composition and aspect ratio. The model takes the image alone (a prompt is refused by the API), and 8K needs an
 * input of at least 2K, so a smaller image goes to 2K first.
 */
async function runUpscale(input: string | undefined, rest: string[]): Promise<boolean> {
  if (!input || input.startsWith("--")) throw new CLIError("--upscale takes the image to enlarge");
  if (!existsSyncFs(input)) throw new CLIError(`--upscale: file not found: ${input}`);
  let size = "4K";
  let output = siblingPath(input, "-upscaled.png");
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1];
    if (!value) throw new CLIError(`Missing value for flag: ${rest[i]}`);
    if (rest[i] === "--size") size = value;
    else if (rest[i] === "--output") output = value;
    else throw new CLIError(`--upscale takes only --size and --output, got ${rest[i]}. It always runs on ${DEFAULT_IMAGE_MODEL}, the model that upscales.`);
  }
  const model = DEFAULT_IMAGE_MODEL;
  const problems = checkImageRequest(model, { upscale: true });
  if (!["2K", "4K", "8K"].includes(size)) problems.push(`Invalid size for --upscale: ${size}. Must be: 2K, 4K, 8K`);
  if (problems.length) throw new CLIError(problems.join("\n"));
  // The input's bytes are checked before any credential loads: a non-image is refused whatever it is named.
  const bytes = await readFile(input);
  const mimeType = referenceImageMime(bytes, input);
  await loadEnv();
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new CLIError("Missing environment variable: GOOGLE_API_KEY");
  console.log(`🍌 Upscaling with ${IMAGE_MODELS[model].label} to ${size}...`);
  let result;
  try {
    result = await googleImage({ model, images: [{ bytes, mimeType }], size, mimeType: "image/png", task: "upscale", apiKey });
  } catch (error) {
    throw new CLIError(error instanceof Error ? error.message : String(error));
  }
  const finalPath = await saveImage(result.images[0]!.bytes, output);
  console.log(`✅ Upscaled image saved to ${finalPath}${googleRunCost(model, size, 0, 1)}`);
  return true;
}

/**
 * Finishing modes for an image that did not come out of a full Generate.ts run (Essay.md Step 7):
 *   --sign <png>             stamp the DA-name signature in place, exactly as a generation run does
 *   --print-setting <key>    print the install's thumbnailGround (or another string setting) from ArtConfig.json
 * Both read the same ArtConfig.json as generation, so a manual recipe never drifts from the configured values.
 * Returns true when a finishing mode ran.
 */
async function runFinishingMode(argv: string[]): Promise<boolean> {
  const [mode, value, ...rest] = argv.slice(2);
  if (mode === "--upscale") return runUpscale(value, rest);
  if (mode !== "--sign" && mode !== "--print-setting") return false;
  if (!value || rest.length) throw new CLIError(`${mode} takes exactly one argument`);
  if (mode === "--sign") {
    if (!existsSyncFs(value)) throw new CLIError(`--sign: file not found: ${value}`);
    await stampDaSignature(value);
    return true;
  }
  if (value !== "thumbnailGround") throw new CLIError(`--print-setting knows only thumbnailGround, got "${value}"`);
  const ground = artSetting("thumbnailGround");
  if (typeof ground !== "string" || !/^#[0-9a-fA-F]{6}$/.test(ground)) {
    throw new CLIError(`${ART_CONFIG_PATH}: "thumbnailGround" must be #rrggbb, got ${JSON.stringify(ground)}`);
  }
  console.log(ground);
  return true;
}

async function main(): Promise<void> {
  try {
    if (await runFinishingMode(process.argv)) return;
    const args = parseArgs(process.argv);

    // Enhance prompt for transparency if requested
    const finalPrompt = args.transparent && !args.nativeAlpha
      ? enhancePromptForTransparency(args.prompt)
      : args.prompt;
    if (args.nativeAlpha) {
      const conflicts = alphaPromptConflicts(finalPrompt);
      if (conflicts.length) {
        console.error(`⚠️  This run asks the model for a transparent ground, and the prompt describes a background (${conflicts.map((c) => `"${c}"`).join(", ")}). That leaves fringes on the edges: describe only the subject, or write "isolated on a transparent background".`);
      }
    }

    const intentPath = args.intentFile
      ? args.intentFile.replace(/^~(?=\/)/, process.env.HOME ?? "~")
      : args.intent ? resolve(import.meta.dir, '../Intents', `${args.intent}.md`) : undefined;
    const contract = applyContractOverrides(intentPath ? loadContract(intentPath) : undefined, args.intent, args.variant);
    const result = verify(contract, { slug: args.slug ?? '', cwd: process.cwd(), promptText: finalPrompt });
    if (!result.ok) throw new CLIError(`Intent contract REFUSED:\n${result.failures.map(failure => `  - ${failure}`).join('\n')}`);
    if (args.dryRun) {
      const framing = googleFraming(args.model, args);
      console.log(`[Generate] DRY RUN: argument/intent validation passed; ${contract ? 'intent contract passed' : 'no intent contract (legacy behavior)'}. Model ${args.model} (${CROSS_VENDOR[IMAGE_MODELS[args.model].lane]}); transparent ground: ${args.nativeAlpha ? 'native' : args.removeBg ? 'rembg' : 'none'}; aspect ratio sent: ${framing.aspectRatio ?? 'none'}; background sent: ${framing.background ?? 'none'}. No credentials loaded or image API called.`);
      return;
    }

    // Only load credentials after every preflight gate has passed.
    await loadEnv();

    if (args.transparent && !args.nativeAlpha) {
      console.log("🔲 Transparent background mode enabled");
      console.log("💡 Note: this model has no native transparency; the prompt asks for it and --remove-bg cuts it\n");
    }

    const n = args.creativeVariations && args.creativeVariations > 1 ? args.creativeVariations : 1;
    const apiKey = googleKeyFor(args.model);
    const window = { start: args.videoStart, end: args.videoEnd };

    // Single-model multi-image (creative-variations) path
    if (n > 1) {
      console.log(`🎨 Creative Mode: Generating ${n} variations with ${args.model}...`);
      console.log(`💡 Note: CLI mode uses same prompt for all variations (tests model variability)`);
      console.log(`   For true creative diversity, use the creative intent with be-creative skill\n`);

      const basePath = siblingPath(args.output, "");
      // In parallel, with each local video uploaded once for all of them and deleted after the last one ends.
      const actualPaths = await runVariations(n, args.videoSources ?? [], window, apiKey, (i, videos) => {
        const varOutput = `${basePath}-v${i}.png`;
        console.log(`Variation ${i}/${n}: ${varOutput}`);
        return generateOne(args, finalPrompt, varOutput, videos, apiKey);
      });
      const finished: string[] = [];
      for (const path of actualPaths) finished.push(await postProcess(path, args));
      console.log(`\n✅ Generated ${n} variations`);
      console.log(`   Files: ${finished.join(", ")}`);
      return;
    }

    // Standard single image generation — track actual output path (may differ if format corrected)
    const [actualOutput] = await runVariations(1, args.videoSources ?? [], window, apiKey, (_, videos) => generateOne(args, finalPrompt, args.output, videos, apiKey));

    await postProcess(actualOutput!, args);
  } catch (error) {
    handleError(error);
  }
}

if (import.meta.main) main();

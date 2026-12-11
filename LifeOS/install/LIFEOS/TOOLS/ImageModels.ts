/**
 * @version 1.1.0.0
 * ImageModels — what every image model in the harness accepts, and the one client for Google's image models.
 *
 * The registry (models.ts) says which model id a lane runs. This file says what that model can do: sizes, aspect
 * ratios, reference limits, features and price. Every image tool validates a request against it before a credential
 * loads, so a flag a model lacks is refused with the model that has it named. It holds what the tools accept, which
 * can be less than the vendor's model takes (the reference says where). The model references under
 * skills/Art/References/Models/ are checked against it by ImageModels.test.ts. Facts were read from the vendor pages
 * and live runs on the date in each entry's `read` field; a model move re-reads them (Upgrade Models intent).
 *
 * googleImage() calls the Gemini Interactions API (POST /v1beta/interactions), which Google documents as the default
 * API and which both Nano Banana 3 and Nano Banana Pro answer (live-probed 2026-12-08). It returns bytes and never
 * writes a file, so each tool keeps its own save, signature and delivery rules.
 */
import { CROSS_VENDOR } from "./models";

export type ImageModelName = "nano-banana" | "nano-banana-pro" | "flux";
export type ThinkingLevel = "minimal" | "medium" | "high";
export type ImageBackground = "auto" | "transparent" | "opaque";
export type ImageTask = "upscale" | "svg_layering";

export interface ImageModelSpec {
  /** CROSS_VENDOR lane that holds the model id. */
  lane: string;
  label: string;
  provider: "google" | "replicate";
  /** What --size means for this model: a resolution tier (with a separate aspect ratio) or the aspect ratio itself. */
  sizeKind: "resolution" | "aspect";
  sizes: readonly string[];
  defaultSize: string;
  aspectRatios: readonly string[];
  /** Reference images one request may carry: the total, and how the vendor splits it. */
  refs: { total: number; characters: number; objects: number; style: number };
  /** Thinking levels the caller may set; empty when the model thinks on its own with no dial. */
  thinking: readonly ThinkingLevel[];
  defaultThinking?: ThinkingLevel;
  /**
   * What the model can do beyond plain generation. The first five are flags on the generation tools; the rest are the
   * operations LIFEOS/TOOLS/ImageOps.ts runs and the request fields (layers: split an image into
   * registered layers; perception: segmentation, depth and normal maps; multiTurn: continue an earlier interaction;
   * videoInput: a video as context; imageSearch: image search inside grounding; batch: the half-price Batch API).
   */
  features: {
    nativeAlpha: boolean; mask: boolean; upscale: boolean; svg: boolean; grounding: boolean;
    layers: boolean; perception: boolean; multiTurn: boolean; videoInput: boolean; imageSearch: boolean; batch: boolean;
  };
  /** USD per output image by size, list price; thought tokens bill on top where a model has a thinking dial. */
  priceUsd: Readonly<Record<string, number>>;
  /** The model's reference under skills/Art/References/Models/. */
  reference: string;
  /** Date the facts above were read from the vendor and proven live. */
  read: string;
}

const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;

export const IMAGE_MODELS: Readonly<Record<ImageModelName, ImageModelSpec>> = {
  "nano-banana": {
    lane: "geminiImage", label: "Nano Banana 3", provider: "google", sizeKind: "resolution",
    sizes: ["1K", "2K", "4K", "8K"], defaultSize: "2K", aspectRatios: [...RATIOS, "1:4", "4:1", "1:8", "8:1"],
    refs: { total: 14, characters: 4, objects: 10, style: 0 },
    thinking: ["minimal", "medium", "high"], defaultThinking: "medium",
    features: { nativeAlpha: true, mask: true, upscale: true, svg: true, grounding: true, layers: true, perception: true, multiTurn: true, videoInput: true, imageSearch: true, batch: true },
    priceUsd: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113, "8K": 0.3402 },
    reference: "NanoBanana3.md", read: "2026-12-09",
  },
  "nano-banana-pro": {
    lane: "geminiImagePro", label: "Nano Banana Pro", provider: "google", sizeKind: "resolution",
    sizes: ["1K", "2K", "4K"], defaultSize: "2K", aspectRatios: RATIOS,
    refs: { total: 14, characters: 5, objects: 6, style: 3 },
    thinking: [],
    features: { nativeAlpha: false, mask: false, upscale: false, svg: false, grounding: true, layers: false, perception: false, multiTurn: true, videoInput: false, imageSearch: false, batch: true },
    priceUsd: { "1K": 0.134, "2K": 0.134, "4K": 0.24 },
    reference: "NanoBananaPro.md", read: "2026-12-08",
  },
  flux: {
    lane: "fluxImage", label: "Flux 3 Image", provider: "replicate", sizeKind: "aspect",
    sizes: RATIOS, defaultSize: "16:9", aspectRatios: RATIOS,
    // The model takes up to 10 reference images; the tools do not pass them yet, so the manifest holds what a tool accepts.
    refs: { total: 0, characters: 0, objects: 0, style: 0 },
    thinking: [],
    features: { nativeAlpha: false, mask: false, upscale: false, svg: false, grounding: true, layers: false, perception: false, multiTurn: false, videoInput: false, imageSearch: false, batch: false },
    priceUsd: {},
    reference: "Flux3.md", read: "2026-12-08",
  },
};

export const DEFAULT_IMAGE_MODEL: ImageModelName = "nano-banana";
export const IMAGE_MODEL_NAMES = Object.keys(IMAGE_MODELS) as ImageModelName[];

/** Every reference under skills/Art/References/Models/ carries these headings, in this order. */
export const MODEL_REFERENCE_SECTIONS = [
  "What it is", "Access and billing", "Tool contract", "Capabilities", "Prompting", "Limits and gotchas", "Measured here", "Sources",
] as const;

export function isImageModel(name: string): name is ImageModelName {
  return Object.prototype.hasOwnProperty.call(IMAGE_MODELS, name);
}

/** The model id a named image model runs today, from the registry. */
export function imageModelId(name: ImageModelName): string {
  const id = CROSS_VENDOR[IMAGE_MODELS[name].lane];
  if (!id) throw new Error(`models.ts has no lane "${IMAGE_MODELS[name].lane}" for image model "${name}"`);
  return id;
}

export interface ImageRequestShape {
  size?: string;
  aspectRatio?: string;
  referenceCount?: number;
  thinking?: string;
  nativeAlpha?: boolean;
  mask?: boolean;
  upscale?: boolean;
  svg?: boolean;
  grounding?: boolean;
  layers?: boolean;
  perception?: boolean;
  multiTurn?: boolean;
  videoInput?: boolean;
  imageSearch?: boolean;
  batch?: boolean;
}

/** The flag or command a refusal names for each feature. */
export const FEATURE_LABELS: Readonly<Record<keyof ImageModelSpec["features"], string>> = {
  nativeAlpha: "native transparency", mask: "--mask", upscale: "--upscale", svg: "--svg", grounding: "--grounding",
  layers: "layer decomposition", perception: "perception maps (segment, depth, normals)", multiTurn: "--continue",
  videoInput: "--video", imageSearch: "--image-search", batch: "batch",
};

/** The command or flag that runs each feature. A model's reference must name it for every feature the model has (ImageModels.test.ts), so a reference cannot lag the manifest. */
export const FEATURE_COMMANDS: Readonly<Record<keyof ImageModelSpec["features"], string>> = {
  nativeAlpha: "--transparent", mask: "--mask", upscale: "--upscale", svg: "--svg", grounding: "--grounding",
  layers: "ImageOps.ts layers", perception: "ImageOps.ts depth", multiTurn: "--continue", videoInput: "--video",
  imageSearch: "--image-search", batch: "ImageOps.ts batch",
};

/** Names of the models that have a feature, for a refusal that says where to go. */
function having(feature: keyof ImageModelSpec["features"]): string {
  return IMAGE_MODEL_NAMES.filter((n) => IMAGE_MODELS[n].features[feature]).join(", ") || "no model";
}

/** Everything wrong with a request for this model; empty when it can run. Pure. */
export function checkImageRequest(name: ImageModelName, r: ImageRequestShape): string[] {
  const m = IMAGE_MODELS[name];
  const problems: string[] = [];
  if (r.size !== undefined && !m.sizes.includes(r.size)) {
    const others = IMAGE_MODEL_NAMES.filter((n) => n !== name && IMAGE_MODELS[n].sizeKind === m.sizeKind && IMAGE_MODELS[n].sizes.includes(r.size!));
    const hint = m.sizeKind === "resolution" && m.aspectRatios.includes(r.size) ? ` ${name} takes the aspect ratio as --aspect-ratio.` : others.length ? ` ${r.size} is available on ${others.join(", ")}.` : "";
    problems.push(`Invalid size for ${name}: ${r.size}. Must be: ${m.sizes.join(", ")}.${hint}`);
  }
  if (r.aspectRatio !== undefined) {
    if (m.sizeKind === "aspect") problems.push(`${name} takes the aspect ratio as --size, not --aspect-ratio.`);
    else if (!m.aspectRatios.includes(r.aspectRatio)) problems.push(`Invalid aspect-ratio for ${name}: ${r.aspectRatio}. Must be: ${m.aspectRatios.join(", ")}`);
  }
  const refs = r.referenceCount ?? 0;
  if (refs > 0 && m.refs.total === 0) problems.push(`--reference-image is not supported with --model ${name}. Use ${IMAGE_MODEL_NAMES.filter((n) => IMAGE_MODELS[n].refs.total > 0).join(", ")}.`);
  else if (refs > m.refs.total) problems.push(`Too many reference images for ${name}: ${refs}. Maximum is ${m.refs.total}.`);
  if (r.thinking !== undefined && !m.thinking.includes(r.thinking as ThinkingLevel)) {
    problems.push(m.thinking.length ? `Invalid thinking level for ${name}: ${r.thinking}. Must be: ${m.thinking.join(", ")}` : `--thinking is not supported with --model ${name}; it has no thinking dial. Use ${IMAGE_MODEL_NAMES.filter((n) => IMAGE_MODELS[n].thinking.length).join(", ")}.`);
  }
  for (const feature of Object.keys(FEATURE_LABELS) as (keyof ImageModelSpec["features"])[]) {
    if (r[feature] && !m.features[feature]) problems.push(`${FEATURE_LABELS[feature]} is not supported with --model ${name}; use ${having(feature)}.`);
  }
  if (r.mask && refs !== 1) problems.push("--mask edits exactly one base image: pass it as the single --reference-image.");
  if (r.svg && (r.mask || r.upscale || r.grounding || r.nativeAlpha || r.multiTurn || r.imageSearch)) problems.push("--svg runs alone: no mask, upscale, grounding, transparency or --continue in the same request.");
  if (r.upscale && (r.grounding || r.imageSearch)) problems.push("--upscale takes images alone: no grounding in the same request.");
  return problems;
}

/** The image format a buffer's own bytes say it is (never its file name); null when they match no image signature. Pure. */
export function imageFormatOf(data: Buffer | Uint8Array): { format: string; ext: string; mime: string } | null {
  if (data.length < 12) return null;
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return { format: "png", ext: ".png", mime: "image/png" };
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { format: "jpeg", ext: ".jpg", mime: "image/jpeg" };
  if (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return { format: "webp", ext: ".webp", mime: "image/webp" };
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return { format: "gif", ext: ".gif", mime: "image/gif" };
  if (data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
    const brand = String.fromCharCode(data[8]!, data[9]!, data[10]!, data[11]!);
    if (["heic", "heix", "hevc", "hevx", "heim", "heis"].includes(brand)) return { format: "heic", ext: ".heic", mime: "image/heic" };
    if (["mif1", "msf1"].includes(brand)) return { format: "heif", ext: ".heif", mime: "image/heif" };
  }
  return null;
}

/** USD per million thought tokens, list price (vendor pricing page, read with each model's `read` date). */
const THOUGHT_RATE_USD: Readonly<Partial<Record<ImageModelName, number>>> = { "nano-banana": 7.5, "nano-banana-pro": 12 };

/** What a Google image run cost at list price: each output image by size, plus thought tokens at the text rate; undefined when the manifest holds no price for the size. Pure. */
export function imageRunCostUsd(model: ImageModelName, size: string, thoughtTokens: number, images: number, batch = false): number | undefined {
  const perImage = IMAGE_MODELS[model].priceUsd[size];
  if (perImage === undefined) return undefined;
  const usd = perImage * images + (thoughtTokens * (THOUGHT_RATE_USD[model] ?? 0)) / 1_000_000;
  return batch ? usd / 2 : usd;
}

/** Phrases that fight a transparent request and leave fringes or painted squares (vendor guidance, 2026-12-08). */
export function alphaPromptConflicts(prompt: string): string[] {
  const found = prompt.match(/checkerboard|(?:white|black|solid|plain|flat)[a-z #0-9]{0,24} background|(?<!transparent )background:\s*\S+/gi) ?? [];
  return [...new Set(found.map((s) => s.trim()))];
}

export interface GoogleImageInput { bytes: Buffer | Uint8Array; mimeType: string; role?: "base_image" | "mask" }
/** A video the model reads as context: a public YouTube URL, or the uri googleUploadFile returns. Offsets are seconds. */
export interface GoogleVideoInput { uri: string; mimeType?: string; startSeconds?: number; endSeconds?: number; fps?: number }
export interface GoogleImageRequest {
  model: ImageModelName;
  prompt?: string;
  images?: GoogleImageInput[];
  size?: string;
  aspectRatio?: string;
  background?: ImageBackground;
  /** Output MIME type; PNG is forced when the background is transparent. */
  mimeType?: "image/png" | "image/jpeg";
  thinking?: ThinkingLevel;
  task?: ImageTask;
  grounding?: boolean;
  /** Add image search to grounding (implies grounding). The vendor's terms ask a public product to show the search suggestions it returns. */
  imageSearch?: boolean;
  videos?: GoogleVideoInput[];
  /** Continue an earlier interaction that was made with store: true: its images and prompt are the context. */
  previousInteractionId?: string;
  /** Keep this interaction on the vendor's side (55 days on the paid tier) so a later turn can continue it. Off unless asked. */
  store?: boolean;
  seed?: number;
  /** Ask for text beside the image (citations, a caption, "Nothing to segment"). */
  withText?: boolean;
  apiKey: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}
export interface GoogleImageResult {
  images: { bytes: Buffer; mimeType: string }[];
  usage: { thoughtTokens: number; outputTokens: number; inputTokens: number };
  ms: number;
  modelId: string;
  /** The interaction's id; a later request continues it only when this one was made with store: true. */
  interactionId?: string;
  /** Text the model returned beside the image, joined in order. */
  text: string;
}

/** The Interactions API request body for an image request. Pure, so the shape is testable offline. */
export function googleImageBody(r: Omit<GoogleImageRequest, "apiKey" | "timeoutMs" | "fetchFn">): Record<string, unknown> {
  const spec = IMAGE_MODELS[r.model];
  if (spec.provider !== "google") throw new Error(`${r.model} is not a Google image model`);
  const input: Record<string, unknown>[] = [];
  for (const im of r.images ?? []) {
    input.push({ type: "image", mime_type: im.mimeType, data: Buffer.from(im.bytes).toString("base64"), ...(im.role ? { annotations: [{ type: "image_metadata", reference_type: im.role }] } : {}) });
  }
  for (const v of r.videos ?? []) {
    const processing: Record<string, unknown> = {};
    if (v.startSeconds !== undefined) processing.start_offset = `${v.startSeconds}s`;
    if (v.endSeconds !== undefined) processing.end_offset = `${v.endSeconds}s`;
    if (v.fps !== undefined) processing.fps = v.fps;
    input.push({ type: "video", uri: v.uri, mime_type: v.mimeType ?? "video/mp4", ...(Object.keys(processing).length ? { processing: { type: "static", ...processing } } : {}) });
  }
  if (r.prompt) input.push({ type: "text", text: r.prompt });
  const format: Record<string, unknown> = { type: "image" };
  if (r.size) format.image_size = r.size;
  if (r.aspectRatio && r.task !== "upscale") format.aspect_ratio = r.aspectRatio;
  if (r.background && spec.features.nativeAlpha) format.background = r.background;
  const mime = r.background === "transparent" ? "image/png" : r.mimeType;
  if (mime && r.task !== "svg_layering") format.mime_type = mime;
  // Stored interactions sit on the vendor's side for 55 days, so nothing is stored unless the caller wants a chain.
  const body: Record<string, unknown> = { model: imageModelId(r.model), input, response_format: r.withText ? [{ type: "text" }, format] : format, store: r.store === true };
  if (r.previousInteractionId) body.previous_interaction_id = r.previousInteractionId;
  const config: Record<string, unknown> = {};
  if (r.thinking && spec.thinking.length && r.task !== "upscale") config.thinking_level = r.thinking;
  if (r.task) config.image_config = { task: r.task };
  if (r.seed !== undefined) config.seed = r.seed;
  if (Object.keys(config).length) body.generation_config = config;
  if (r.task === "svg_layering") body.response_modalities = ["text", "image"];
  if (r.imageSearch) body.tools = [{ type: "google_search", search_types: ["web_search", "image_search"] }];
  else if (r.grounding) body.tools = [{ type: "google_search" }];
  return body;
}

/** Image blocks of an Interactions API response, in the order the model returned them. Pure. */
export function googleImageBlocks(response: unknown): { bytes: Buffer; mimeType: string }[] {
  const steps = (response as { steps?: unknown })?.steps;
  const out: { bytes: Buffer; mimeType: string }[] = [];
  for (const step of Array.isArray(steps) ? steps : []) {
    if ((step as { type?: string }).type !== "model_output") continue;
    const content = (step as { content?: unknown }).content;
    for (const block of Array.isArray(content) ? content : []) {
      const b = block as { type?: string; data?: string; mime_type?: string };
      if (b.type === "image" && typeof b.data === "string" && b.data.length > 0) out.push({ bytes: Buffer.from(b.data, "base64"), mimeType: b.mime_type ?? "image/png" });
    }
  }
  return out;
}

/** Text blocks of an Interactions API response's model output, joined in order. Pure. */
export function googleTextBlocks(response: unknown): string {
  const steps = (response as { steps?: unknown })?.steps;
  const out: string[] = [];
  for (const step of Array.isArray(steps) ? steps : []) {
    if ((step as { type?: string }).type !== "model_output") continue;
    const content = (step as { content?: unknown }).content;
    for (const block of Array.isArray(content) ? content : []) {
      const b = block as { type?: string; text?: string };
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) out.push(b.text.trim());
    }
  }
  return out.join("\n");
}

const API_ROOT = "https://generativelanguage.googleapis.com";
const INTERACTIONS_URL = `${API_ROOT}/v1beta/interactions`;

/** One image request to a Google image model. Throws with the API's own message when it refuses. */
export async function googleImage(r: GoogleImageRequest): Promise<GoogleImageResult> {
  const { apiKey, timeoutMs, fetchFn, ...rest } = r;
  const body = googleImageBody(rest);
  const started = Date.now();
  const res = await (fetchFn ?? fetch)(INTERACTIONS_URL, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json", "Api-Revision": "2026-05-20" },
    body: JSON.stringify(body),
    // 4K and 8K at high thinking, upscales and SVG take minutes (vendor: 300 s or more).
    signal: AbortSignal.timeout(timeoutMs ?? 420_000),
  });
  const json = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string }; usage?: Record<string, number> };
  if (!res.ok) throw new Error(`${IMAGE_MODELS[r.model].label} refused the request (${res.status}): ${json.error?.message ?? "no message"}`);
  const images = googleImageBlocks(json);
  const text = googleTextBlocks(json);
  // A perception request may answer in words alone ("Nothing to segment"); that is an answer, not a failure.
  if (images.length === 0 && !(r.withText && text)) throw new Error(`${IMAGE_MODELS[r.model].label} returned no image${text ? `: ${text.slice(0, 300)}` : ""}`);
  const u = json.usage ?? {};
  return { images, text, interactionId: typeof json.id === "string" ? json.id : undefined, usage: { thoughtTokens: u.total_thought_tokens ?? 0, outputTokens: u.total_output_tokens ?? 0, inputTokens: u.total_input_tokens ?? 0 }, ms: Date.now() - started, modelId: String(body.model) };
}

/** Delete a stored interaction from the vendor's side. True when it is gone. */
export async function googleDeleteInteraction(id: string, apiKey: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const res = await fetchFn(`${INTERACTIONS_URL}/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-goog-api-key": apiKey, "Api-Revision": "2026-05-20" }, signal: AbortSignal.timeout(30_000) });
  return res.ok || res.status === 404;
}

export interface GoogleFile { name: string; uri: string; state: string; mimeType: string }

/**
 * Upload a file (a video too large to inline, usually) through the Files API's resumable protocol and wait until the
 * vendor has processed it. Files are deleted by the vendor after 48 hours; googleDeleteFile removes one sooner.
 */
const GOOGLE_FILE_NAME = /^files\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

export async function googleUploadFile(bytes: Buffer | Uint8Array, mimeType: string, displayName: string, apiKey: string, opts: { fetchFn?: typeof fetch; waitMs?: number; pollMs?: number } = {}): Promise<GoogleFile> {
  const f = opts.fetchFn ?? fetch;
  const start = await f(`${API_ROOT}/upload/v1beta/files`, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start", "X-Goog-Upload-Header-Content-Length": String(bytes.byteLength), "X-Goog-Upload-Header-Content-Type": mimeType, "Content-Type": "application/json" },
    body: JSON.stringify({ file: { display_name: displayName } }),
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!start.ok || !uploadUrl) throw new Error(`Files API refused the upload (${start.status})`);
  // The video's bytes follow this address, so it must be the vendor's own origin over TLS, and no redirect may carry them elsewhere.
  if (new URL(uploadUrl).origin !== new URL(API_ROOT).origin) throw new Error("Files API returned an upload address on another origin");
  const up = await f(uploadUrl, { method: "POST", headers: { "Content-Length": String(bytes.byteLength), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" }, body: new Blob([new Uint8Array(bytes)]), redirect: "error", signal: AbortSignal.timeout(600_000) });
  const info = (await up.json().catch(() => ({}))) as { file?: { name?: string; uri?: string; state?: string; mimeType?: string }; error?: { message?: string } };
  if (!up.ok || !info.file?.name || !info.file.uri) throw new Error(`Files API upload failed (${up.status}): ${info.error?.message ?? "no message"}`);
  if (!GOOGLE_FILE_NAME.test(info.file.name)) throw new Error("Files API returned a file name of an unexpected shape");
  let file: GoogleFile = { name: info.file.name, uri: info.file.uri, state: info.file.state ?? "PROCESSING", mimeType: info.file.mimeType ?? mimeType };
  // From here the vendor holds the file. Any failure before it is handed back deletes it, because the caller never learns its name.
  try {
    const deadline = Date.now() + (opts.waitMs ?? 300_000);
    while (file.state === "PROCESSING" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 3000));
      const res = await f(`${API_ROOT}/v1beta/${file.name}`, { headers: { "x-goog-api-key": apiKey }, redirect: "error", signal: AbortSignal.timeout(30_000) });
      const j = (await res.json().catch(() => ({}))) as { state?: string; uri?: string; error?: { message?: string } };
      if (!res.ok) throw new Error(`Files API refused the status read (${res.status}): ${j.error?.message ?? "no message"}`);
      file = { ...file, state: j.state ?? file.state, uri: j.uri ?? file.uri };
    }
    if (file.state !== "ACTIVE") throw new Error(`Uploaded file ${file.name} is ${file.state}, not ACTIVE`);
  } catch (error) {
    await googleDeleteFile(file.name, apiKey, f).catch(() => false);
    throw error;
  }
  return file;
}

export async function googleDeleteFile(name: string, apiKey: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  if (!GOOGLE_FILE_NAME.test(name)) throw new Error(`not a Files API name: ${name}`);
  const res = await fetchFn(`${API_ROOT}/v1beta/${name}`, { method: "DELETE", headers: { "x-goog-api-key": apiKey }, redirect: "error", signal: AbortSignal.timeout(30_000) });
  return res.ok || res.status === 404;
}

// ---------------------------------------------------------------------------------------------------------------------
// Batch API: the same image requests at half price, answered within 24 hours (usually minutes). It speaks the older
// generateContent request shape, so a batch item is translated here and nowhere else.

export interface BatchImageItem {
  key: string;
  prompt?: string;
  images?: GoogleImageInput[];
  size?: string;
  aspectRatio?: string;
  background?: ImageBackground;
  thinking?: ThinkingLevel;
  task?: ImageTask;
}
export interface BatchImageResult { key: string; images: { bytes: Buffer; mimeType: string }[]; text: string; error?: string }
export interface BatchStatus { name: string; state: string; done: boolean; results: BatchImageResult[] }

/** The batchGenerateContent body for a set of image requests. Pure. */
export function googleBatchBody(model: ImageModelName, items: BatchImageItem[], displayName: string): Record<string, unknown> {
  const spec = IMAGE_MODELS[model];
  if (!spec.features.batch) throw new Error(`batch is not supported with --model ${model}; use ${having("batch")}.`);
  if (items.length === 0) throw new Error("a batch needs at least one request");
  const keys = new Set(items.map((i) => i.key));
  if (keys.size !== items.length) throw new Error("batch keys must be unique");
  const requests = items.map((it) => {
    const parts: Record<string, unknown>[] = [];
    for (const im of it.images ?? []) {
      parts.push({ inlineData: { mimeType: im.mimeType, data: Buffer.from(im.bytes).toString("base64") }, ...(im.role ? { image_metadata: { reference_type: im.role.toUpperCase() } } : {}) });
    }
    if (it.prompt) parts.push({ text: it.prompt });
    const imageConfig: Record<string, unknown> = {};
    if (it.size) imageConfig.imageSize = it.size;
    if (it.aspectRatio && it.task !== "upscale") imageConfig.aspectRatio = it.aspectRatio;
    if (it.background && spec.features.nativeAlpha) imageConfig.background = it.background.toUpperCase();
    if (it.task) imageConfig.task = it.task.toUpperCase();
    const generation_config: Record<string, unknown> = { responseModalities: it.task === "upscale" ? ["IMAGE"] : ["TEXT", "IMAGE"] };
    if (Object.keys(imageConfig).length) generation_config.imageConfig = imageConfig;
    if (it.thinking && spec.thinking.length && it.task !== "upscale") generation_config.thinkingConfig = { thinkingLevel: it.thinking.toUpperCase() };
    return { request: { contents: [{ parts }], generation_config }, metadata: { key: it.key } };
  });
  return { batch: { display_name: displayName, input_config: { requests: { requests } } } };
}

/** Results of a finished inline batch, wherever the API put them. Pure. */
export function googleBatchResults(status: unknown): BatchImageResult[] {
  const s = status as Record<string, any>;
  let list: unknown = s?.dest?.inlinedResponses ?? s?.response?.inlinedResponses ?? s?.metadata?.dest?.inlinedResponses ?? s?.response?.dest?.inlinedResponses;
  if (list && !Array.isArray(list) && Array.isArray((list as any).inlinedResponses)) list = (list as any).inlinedResponses;
  const out: BatchImageResult[] = [];
  (Array.isArray(list) ? list : []).forEach((entry: any, i: number) => {
    const key = String(entry?.metadata?.key ?? entry?.key ?? i);
    const parts: any[] = entry?.response?.candidates?.[0]?.content?.parts ?? [];
    const images = parts.filter((p) => typeof p?.inlineData?.data === "string" && !p.thought).map((p) => ({ bytes: Buffer.from(p.inlineData.data, "base64"), mimeType: p.inlineData.mimeType ?? "image/png" }));
    const text = parts.filter((p) => typeof p?.text === "string" && !p.thought).map((p) => p.text.trim()).filter(Boolean).join("\n");
    const error = entry?.error?.message ?? (images.length === 0 && !text ? "no image returned" : undefined);
    out.push({ key, images, text, ...(error ? { error } : {}) });
  });
  return out;
}

export async function googleBatchSubmit(model: ImageModelName, items: BatchImageItem[], displayName: string, apiKey: string, fetchFn: typeof fetch = fetch): Promise<{ name: string }> {
  const body = googleBatchBody(model, items, displayName);
  const payload = JSON.stringify(body);
  if (payload.length > 19_000_000) throw new Error("an inline batch must stay under 20 MB; split it");
  const res = await fetchFn(`${API_ROOT}/v1beta/models/${imageModelId(model)}:batchGenerateContent`, { method: "POST", headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" }, body: payload, signal: AbortSignal.timeout(120_000) });
  const json = (await res.json().catch(() => ({}))) as { name?: string; error?: { message?: string } };
  if (!res.ok || !json.name) throw new Error(`Batch API refused the job (${res.status}): ${json.error?.message ?? "no message"}`);
  return { name: json.name };
}

/** The vendor's guide names batch states JOB_STATE_*, and the live API answers BATCH_STATE_*, so a state is read by its ending. Pure. */
export function batchStateIs(state: string, ...endings: ("SUCCEEDED" | "FAILED" | "CANCELLED" | "EXPIRED")[]): boolean {
  return endings.some((e) => state.endsWith(`_${e}`));
}

export async function googleBatchGet(name: string, apiKey: string, fetchFn: typeof fetch = fetch): Promise<BatchStatus> {
  if (!/^batches\/[A-Za-z0-9_-]+$/.test(name)) throw new Error(`not a batch name: ${name}`);
  const res = await fetchFn(`${API_ROOT}/v1beta/${name}`, { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(120_000) });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) throw new Error(`Batch API refused the status read (${res.status}): ${json?.error?.message ?? "no message"}`);
  const state = String(json?.metadata?.state ?? json?.state ?? "JOB_STATE_PENDING");
  return { name, state, done: batchStateIs(state, "SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"), results: batchStateIs(state, "SUCCEEDED") ? googleBatchResults(json) : [] };
}

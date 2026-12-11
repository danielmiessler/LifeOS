/**
 * VideoRedact.ts — turn the PII gate's findings into blur boxes, from the text actually on screen.
 *
 * Why: the gate (VideoPiiGate.ts) says WHEN something sensitive is visible, never WHERE, and on a
 * screen share the where keeps moving (a window drags, a page scrolls). Placing blur boxes by hand
 * from a few viewed frames misses the frames between them. This reads every sampled frame in each
 * flagged span with OCR, finds the sensitive text by its shape, and blurs exactly those boxes for
 * exactly the samples they were seen in, padded so motion between samples stays covered.
 *
 * What counts as sensitive text (by shape, never by a list of past offenders):
 *   email · phone number · secret-shaped token (a long unbroken run of letters/digits, a key= or
 *   token= value) · street address · a domain not on the allowlist (a CRM row of real businesses),
 *   whose row (the name line above it and the thumbnail to its left) is blurred with it ·
 *   any literal needle the caller passes (a string the gate quoted).
 *
 * The output is Compose.ts overlay entries ({ blur: rect-as-fractions, at, dur }) on the video's own
 * clock. It never claims completeness: OCR misses small or stylised text, so the gate is re-run on
 * the redacted render and its findings are ruled before anything ships.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lifeosUserDir } from "../LifeosConfig";

export interface Box { x: number; y: number; w: number; h: number }
export interface OcrLine extends Box { text: string; words: Array<Box & { text: string }> }
export interface Hit extends Box { kind: string }
export interface BlurEntry { blur: { x: number; y: number; w: number; h: number }; at: number; dur: number; kind: string }

/** Common public services and an example domain. Add public demo domains in user configuration. */
export const DEFAULT_ALLOW = [
  "descript.com",
  "claude.ai", "anthropic.com", "openai.com", "chatgpt.com", "google.com", "github.com", "x.com", "youtube.com",
  "example.com",
];

/** Only configured public demo domains can extend the shipped allowlist. */
export function loadVideoRedactAllowlist(path = join(lifeosUserDir(), "CONFIG", "video-redact.json")): string[] {
  try {
    const domains: unknown = JSON.parse(readFileSync(path, "utf8")).allowDomains;
    const added = Array.isArray(domains)
      ? domains.filter((domain): domain is string => typeof domain === "string")
        .map((domain) => domain.trim().toLowerCase())
        .filter((domain) => /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain))
      : [];
    return [...DEFAULT_ALLOW, ...added];
  } catch {
    return [...DEFAULT_ALLOW];
  }
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g;
const PHONE = /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const TOKEN = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b|\b(key|token|secret|apikey|api_key|access_token)=[^\s&]+/gi;
const ADDRESS = /\b\d{2,6}\s+[A-Za-z0-9.]+(\s+[A-Za-z0-9.]+){0,3}\s+(Blvd|Boulevard|St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Way|Ct|Court|Hwy|Highway|Pkwy|Suite|Ste)\b\.?/gi;
const DOMAIN = /\b([a-z0-9][a-z0-9-]{1,62}\.)+(com|net|org|io|us|biz|co|info|ai|app|dev)\b/gi;
/** A URL (with or without scheme, tolerating an OCR space after a dot) whose path holds 10+ id-shaped
 *  characters in a row: upper-case letters and digits mixed, as ULIDs, UUIDs and tokens are. */
const URL_WITH_ID = /(https?:\/\/|\b[a-z0-9-]+\.\s?[a-z]{2,}\/)\S*?\/[^\s/]*(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9-]{10,}/g;

function allowed(domain: string, allow: string[]): boolean {
  const d = domain.toLowerCase();
  return allow.some(a => d === a || d.endsWith(`.${a}`));
}

/** The boxes of the words a regex match covers, merged. A match spans character offsets of the line
 *  text; words are joined with single spaces, so offsets map back to words exactly. */
function matchBox(line: OcrLine, start: number, end: number): Box | null {
  let pos = 0;
  const hit: Box[] = [];
  for (const w of line.words) {
    const a = pos, b = pos + w.text.length;
    if (b > start && a < end) hit.push(w);
    pos = b + 1;
  }
  return hit.length ? union(hit) : null;
}

export function union(bs: Box[]): Box {
  const x0 = Math.min(...bs.map(b => b.x)), y0 = Math.min(...bs.map(b => b.y));
  const x1 = Math.max(...bs.map(b => b.x + b.w)), y1 = Math.max(...bs.map(b => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Sensitive text on one frame's OCR lines, as pixel boxes. Pure, so the rules are testable. */
export function findSensitive(lines: OcrLine[], opts: { allow?: string[]; needles?: string[] } = {}): Hit[] {
  const allow = opts.allow ?? DEFAULT_ALLOW;
  const needles = (opts.needles ?? []).map(n => n.toLowerCase()).filter(n => n.length >= 4);
  const hits: Hit[] = [];
  lines.forEach((line, li) => {
    const add = (re: RegExp, kind: string, keep: (m: RegExpMatchArray) => boolean = () => true) => {
      for (const m of line.text.matchAll(re)) {
        if (!keep(m)) continue;
        const b = matchBox(line, m.index!, m.index! + m[0].length);
        if (b) hits.push({ ...b, kind });
      }
    };
    // A URL whose path carries a long identifier (a site id, a session, a signed link). OCR often
    // splits the id into short pieces, so the box runs from the URL to the end of its line.
    for (const m of line.text.matchAll(URL_WITH_ID)) {
      const b = matchBox(line, m.index!, line.text.length);
      if (b) hits.push({ ...b, kind: "url-id" });
    }
    add(EMAIL, "email");
    add(PHONE, "phone", m => m[0].replace(/\D/g, "").length >= 10);
    add(TOKEN, "token");
    add(ADDRESS, "address");
    const lower = line.text.toLowerCase();
    for (const n of needles) {
      for (let i = lower.indexOf(n); i >= 0; i = lower.indexOf(n, i + 1)) {
        const box = matchBox(line, i, i + n.length);
        if (box) hits.push({ ...box, kind: "needle" });
      }
    }
    for (const m of line.text.matchAll(DOMAIN)) {
      if (allowed(m[0], allow)) continue;
      if (/@/.test(line.text.slice(Math.max(0, m.index! - 1), m.index!))) continue; // part of an email, already covered
      const b = matchBox(line, m.index!, m.index! + m[0].length);
      if (!b) continue;
      // A CRM row: the business name sits on the line just above, the site thumbnail to the left.
      const above = lines.find((o, oi) => oi !== li && o.y + o.h <= b.y + 2 && b.y - (o.y + o.h) < 2.5 * b.h && o.x < b.x + b.w && o.x + o.w > b.x - 4 * b.h);
      const row = union([b, ...(above ? [above] : [])]);
      const thumb = Math.round(5 * b.h);
      hits.push({ x: Math.max(0, row.x - thumb), y: row.y - Math.round(0.6 * b.h), w: row.w + thumb, h: row.h + Math.round(1.2 * b.h), kind: "domain-row" });
    }
  });
  return hits;
}

/** Tesseract TSV → lines with word boxes, in the coordinates of the image that was read, divided by `scale`. */
export function parseTsv(tsv: string, scale = 1): OcrLine[] {
  const rows = tsv.trim().split("\n").slice(1).map(r => r.split("\t"));
  const lines = new Map<string, OcrLine>();
  for (const r of rows) {
    if (r.length < 12 || r[0] !== "5") continue;
    const text = (r[11] ?? "").trim();
    const conf = Number(r[10]);
    if (!text || conf < 0) continue;
    const [x, y, w, h] = [r[6], r[7], r[8], r[9]].map(v => Number(v) / scale);
    const key = `${r[1]}.${r[2]}.${r[3]}.${r[4]}`;
    const l = lines.get(key) ?? { text: "", words: [], x, y, w, h };
    l.words.push({ x, y, w, h, text });
    lines.set(key, l);
  }
  return [...lines.values()].map(l => ({ ...union(l.words), words: l.words, text: l.words.map(w => w.text).join(" ") }));
}

/** One sample's hits as blur entries covering half a step either side, padded in pixels, as frame fractions. */
export function toEntries(t: number, hits: Hit[], frame: { width: number; height: number }, step: number, padPx = 10): BlurEntry[] {
  return hits.map(h => {
    const x = Math.max(0, h.x - padPx), y = Math.max(0, h.y - padPx);
    const w = Math.min(frame.width - x, h.w + 2 * padPx), hh = Math.min(frame.height - y, h.h + 2 * padPx);
    return { blur: { x: x / frame.width, y: y / frame.height, w: w / frame.width, h: hh / frame.height }, at: Math.max(0, t - step / 2 - 0.25), dur: step + 0.5, kind: h.kind };
  });
}

/** Merge entries for the same region across consecutive samples into one longer entry, so a static
 *  phone number over ten minutes is one blur, not six hundred. Same region = IoU ≥ 0.5. */
export function mergeEntries(es: BlurEntry[]): BlurEntry[] {
  const iou = (a: BlurEntry["blur"], b: BlurEntry["blur"]) => {
    const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
    const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
    return i / (a.w * a.h + b.w * b.h - i);
  };
  const out: BlurEntry[] = [];
  for (const e of [...es].sort((a, b) => a.at - b.at)) {
    const open = out.find(o => o.at + o.dur >= e.at - 0.01 && iou(o.blur, e.blur) >= 0.5);
    if (open) {
      const end = Math.max(open.at + open.dur, e.at + e.dur);
      const u = union([{ ...open.blur }, { ...e.blur }]);
      open.blur = { x: u.x, y: u.y, w: u.w, h: u.h };
      open.dur = end - open.at;
    } else out.push({ ...e, blur: { ...e.blur } });
  }
  return out;
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); } }));
  return out;
}

/** Entries never run past the end of the video: a sample's window reaches half a step beyond it, and
 *  Compose refuses an overlay longer than its base. Entries that would start at or after the end are dropped. */
export function clampEntries(entries: BlurEntry[], duration: number): BlurEntry[] {
  if (!(duration > 0)) return entries;
  return entries.filter(e => e.at < duration).map(e => (e.at + e.dur > duration ? { ...e, dur: Math.round((duration - e.at) * 1000) / 1000 } : e));
}

/** The second read: grey at or below 75% brightness goes black, so faint text on white reads. */
export const CRUSH = "curves=all='0/0 0.75/0 1/1'";

function tesseract(png: string): Promise<string> {
  return new Promise((res, rej) => {
    const p = spawn("tesseract", [png, "stdout", "--psm", "11", "tsv"], { stdio: ["ignore", "pipe", "ignore"] });
    let s = ""; p.stdout.on("data", d => (s += d)); p.on("close", c => (c === 0 ? res(s) : rej(new Error(`tesseract exit ${c} on ${png}`))));
  });
}

export interface RedactOpts { spans: Array<{ start: number; end: number }>; fps?: number; upscale?: number; allow?: string[]; needles?: string[]; workers?: number; log?: (s: string) => void }

// Match Proof's media input policy: demuxers that open other inputs are excluded.
const MEDIA_INPUT_GUARD = ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,flv,ogg,wav,mp3,aac,flac,image2,png_pipe,jpeg_pipe,gif,webp_pipe,bmp_pipe,tiff_pipe"];

/** OCR every sampled frame of each span and return merged blur entries on the video's clock. */
export async function redactMap(video: string, opts: RedactOpts): Promise<{ entries: BlurEntry[]; samples: number; hits: number }> {
  const input = realpathSync(video);
  if (!statSync(input).isFile()) throw new Error("redaction input must be a local regular media file");
  const allow = opts.allow ?? loadVideoRedactAllowlist();
  const fps = opts.fps ?? 1, up = opts.upscale ?? 2, step = 1 / fps, log = opts.log ?? (() => {});
  const probeAll = JSON.parse(execFileSync("ffprobe", ["-v", "error", ...MEDIA_INPUT_GUARD, "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", input]).toString());
  if (!probeAll.streams?.length) throw new Error("redaction input must contain a supported video stream");
  const probe = { ...probeAll.streams[0], duration: Number(probeAll.format?.duration) };
  const frame = { width: +probe.width, height: +probe.height };
  const all: BlurEntry[] = [];
  let samples = 0, hits = 0;
  for (const s of opts.spans) {
    const dir = mkdtempSync(join(tmpdir(), "redact-"));
    try {
      const start = Math.max(0, s.start), dur = Math.max(step, s.end - start);
      // OCR the original frame and a high-contrast copy to pick up faint text on light backgrounds.
      execFileSync("ffmpeg", ["-v", "error", "-ss", String(start), "-t", String(dur), ...MEDIA_INPUT_GUARD, "-i", input, "-filter_complex", `fps=${fps},scale=iw*${up}:ih*${up}:flags=lanczos,split=2[a][b];[b]format=gray,${CRUSH}[c]`, "-map", "[a]", join(dir, "f%05d.png"), "-map", "[c]", join(dir, "g%05d.png")]);
      const files = readdirSync(dir).filter(f => f.startsWith("f") && f.endsWith(".png")).sort();
      const per = await pool(files, opts.workers ?? 6, async f => {
        const i = Number(f.slice(1, 6)) - 1;
        const t = start + i * step + step / 2;
        const lines = [...parseTsv(await tesseract(join(dir, f)), up), ...parseTsv(await tesseract(join(dir, "g" + f.slice(1))), up)];
        const found = findSensitive(lines, { allow, needles: opts.needles });
        return toEntries(t, found, frame, step);
      });
      samples += files.length;
      for (const p of per) { hits += p.length; all.push(...p); }
      log(`  span ${start.toFixed(0)}–${(start + dur).toFixed(0)} s: ${files.length} samples, ${per.flat().length} hits`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  return { entries: clampEntries(mergeEntries(all), probe.duration), samples, hits };
}

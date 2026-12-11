/**
 * VisualSubject — what an eval-stage rubric must SEE, read from its subject. Pure parsing and path resolution, no model
 * call, so the Bunker rubric child can tell a visual subject from text before it loads any judge.
 *
 * A subject is visual when it is, or prints, one of:
 *   a manifest   {"root"?: "<dir>", "clips": [{"id"?, "video"|"mp4"?, "sheets"|"images"|"frames"?: [...]}, ...]}
 *                (a clip with "creature" and "name" is named "<creature>/<name>"; paths are relative to "root", else to
 *                the folder of the file the subject reads, else to the ISA's folder);
 *   one clip     {"video"|"mp4"?, "sheets"|"images"|"frames"?} at the top level;
 *   media paths  a JSON array of image or video paths, or one path per line; each path is its own clip;
 *   media itself `cat <file.png|file.mp4> ...` or a bare media path, read as the files, never as text.
 * Every path must resolve, after symlinks, inside the folder the caller confines it to (the ISA's folder): a subject never
 * sends a file from elsewhere to a judge. The judging itself is VisualRubric.ts.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';

export const VIDEO_EXT = /\.(mp4|m4v|mov|webm)$/i;
export const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
export const isVideoPath = (p: string): boolean => VIDEO_EXT.test(p.trim());
export const isImagePath = (p: string): boolean => IMAGE_EXT.test(p.trim());
export const isMediaPath = (p: string): boolean => isVideoPath(p) || isImagePath(p);

/**
 * One thing to judge. kind "clip" moves (a video, its frame sheets, or both); kind "image" is a still judged as it is;
 * kind "set" is several images a subject names together (`cat a.png b.png`), seen side by side in that order.
 */
export interface ClipSpec { id: string; kind: 'clip' | 'image' | 'set'; video?: string; sheets: string[] }
export interface ParsedVisual { root?: string; clips: ClipSpec[] }
/** A clip whose files resolved; `missing` names why it cannot be seen, and such a clip reads unavailable. */
export interface VisualClip extends ClipSpec { missing?: string }
export interface VisualSubject { clips: VisualClip[] }

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const strs = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]).map((x) => x.trim()).filter(Boolean) : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** The fields that make an object a clip. */
const MEDIA_KEYS = ['video', 'mp4', 'sheets', 'images', 'frames'] as const;

function clipOf(raw: Record<string, unknown>, n: number): ClipSpec | { error: string } {
  const creature = str(raw.creature), name = str(raw.name);
  const id = str(raw.id) ?? (creature && name ? `${creature}/${name}` : undefined) ?? name ?? str(raw.clip) ?? `clip-${n}`;
  const video = str(raw.video) ?? str(raw.mp4);
  const sheets = strs(raw.sheets) ?? strs(raw.images) ?? strs(raw.frames) ?? [];
  if (video && !isVideoPath(video)) return { error: `clip "${id}": video "${video}" is not a video file (${VIDEO_EXT.source})` };
  const bad = sheets.find((s) => !isImagePath(s));
  if (bad) return { error: `clip "${id}": sheet "${bad}" is not an image file (${IMAGE_EXT.source})` };
  if (!video && !sheets.length) return { error: `clip "${id}" names no video and no frame sheets, so nothing could see it` };
  return { id, kind: 'clip', ...(video ? { video } : {}), sheets };
}

/** Media paths, each its own clip: a video is a moving clip, an image a still. */
export function clipsOfPaths(paths: string[]): ParsedVisual {
  const used = new Map<string, number>();
  return {
    clips: paths.map((p) => {
      const base = basename(p);
      const k = (used.get(base) ?? 0) + 1;
      used.set(base, k);
      const id = k > 1 ? `${base}#${k}` : base;
      return isVideoPath(p) ? { id, kind: 'clip' as const, video: p, sheets: [] } : { id, kind: 'image' as const, sheets: [p] };
    }),
  };
}

/**
 * A subject's printed output → the clips it names; null when the output is not a visual subject (it is graded as text).
 * A manifest that is visual in shape but broken returns { error }, never null, so it is never handed to a text judge.
 */
export function parseVisualText(output: string): ParsedVisual | { error: string } | null {
  const text = output.trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) {
    let j: unknown;
    try { j = JSON.parse(text); } catch { return null; }
    if (Array.isArray(j)) {
      const paths = strs(j);
      return paths && paths.length && paths.every(isMediaPath) ? clipsOfPaths(paths) : null;
    }
    if (!isRecord(j)) return null;
    const root = str(j.root);
    const mediaKeys = (c: unknown) => isRecord(c) && MEDIA_KEYS.some((k) => k in c);
    if (Array.isArray(j.clips)) {
      // A "clips" list is a manifest only when its entries carry media keys; anything else is ordinary JSON, graded as text.
      if (j.clips.length && !j.clips.some(mediaKeys)) return null;
      if (!j.clips.length) return { error: 'the manifest lists no clips' };
      const clips: ClipSpec[] = [];
      for (const [i, c] of j.clips.entries()) {
        if (!isRecord(c)) return { error: `manifest clip ${i + 1} is not an object` };
        const clip = clipOf(c, i + 1);
        if ('error' in clip) return clip;
        clips.push(clip);
      }
      const ids = clips.map((c) => c.id);
      const dup = ids.find((id, i) => ids.indexOf(id) !== i);
      if (dup) return { error: `two manifest clips are both named "${dup}"` };
      return { ...(root ? { root } : {}), clips };
    }
    if (!mediaKeys(j)) return null;
    // One clip at the top level is ambiguous JSON unless its fields are media paths, so a mismatch is text, not an error.
    const clip = clipOf(j, 1);
    return 'error' in clip ? null : { ...(root ? { root } : {}), clips: [clip] };
  }
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.every(isMediaPath) ? clipsOfPaths(lines) : null;
}

/**
 * Media a subject names itself, as clips: each video its own clip, one image a still, and several images one set seen
 * together, since a subject that names them in one command is one thing to judge (a page beside its references).
 */
export function clipsOfDirect(paths: string[]): ParsedVisual {
  const videos = paths.filter(isVideoPath), images = paths.filter((p) => !isVideoPath(p));
  const clips = clipsOfPaths(videos).clips;
  if (images.length === 1) clips.push(...clipsOfPaths(images).clips);
  else if (images.length > 1) clips.push({ id: images.map((p) => basename(p)).join(' + '), kind: 'set', sheets: images });
  return { clips };
}

/** The media a subject names itself (`cat a.png b.mp4`, or a bare media path), to read as files; null otherwise. Pure. */
export function directMediaOf(subject: string): string[] | null {
  const tokens = subject.trim().split(/\s+/).filter(Boolean);
  const operands = tokens[0] === 'cat' ? tokens.slice(1) : tokens.length === 1 ? tokens : [];
  return operands.length && operands.every(isMediaPath) ? operands : null;
}

/** The file a subject reads (`cat <file>` or a bare path), whose folder a manifest's relative paths start from. Pure. */
export function subjectFileOf(subject: string): string | null {
  const tokens = subject.trim().split(/\s+/).filter(Boolean);
  if (tokens[0] === 'cat' && tokens.length === 2) return tokens[1]!;
  if (tokens.length === 1 && /[/.]/.test(tokens[0]!) && !tokens[0]!.includes('://')) return tokens[0]!;
  return null;
}

/** True when `path` (already real) is `root` or under it. */
function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Resolve every path a parsed subject names. A path that resolves outside `confineTo` (symlinks followed first) throws:
 * that is a refused subject, not an unseen clip. A file that does not exist marks its clip `missing`.
 */
export function resolveVisualSubject(parsed: ParsedVisual, o: { baseDir: string; confineTo: string }): VisualSubject {
  const confine = realpathSync(o.confineTo);
  const base = parsed.root ? (isAbsolute(parsed.root) ? parsed.root : resolve(o.baseDir, parsed.root)) : o.baseDir;
  const one = (p: string): { path?: string; missing?: string } => {
    const abs = isAbsolute(p) ? p : resolve(base, p);
    if (!existsSync(abs)) {
      // A path that cannot be read still may not point outside: check its nearest existing parent.
      let parent = dirname(abs);
      while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
      if (!inside(realpathSync(parent), confine)) throw new Error(`subject path "${p}" resolves outside the ISA's folder`);
      return { missing: `${p} does not exist` };
    }
    const real = realpathSync(abs);
    if (!inside(real, confine)) throw new Error(`subject path "${p}" resolves outside the ISA's folder`);
    if (!statSync(real).isFile()) return { missing: `${p} is not a file` };
    return { path: real };
  };
  return {
    clips: parsed.clips.map((c) => {
      const missing: string[] = [];
      const video = c.video ? one(c.video) : undefined;
      if (video?.missing) missing.push(video.missing);
      const sheets = c.sheets.map(one);
      for (const s of sheets) if (s.missing) missing.push(s.missing);
      return {
        id: c.id, kind: c.kind,
        ...(video?.path ? { video: video.path } : {}),
        sheets: sheets.flatMap((s) => (s.path ? [s.path] : [])),
        ...(missing.length ? { missing: missing.join('; ') } : {}),
      };
    }),
  };
}

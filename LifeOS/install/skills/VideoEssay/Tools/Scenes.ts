/**
 * Scenes.ts — the animated scenes: inserts that act a mechanism out instead of stating it (the HyperFrames port the
 * meaning layer queues a `concept` for). Each scene keeps building while the voice talks: pieces type, grow, unfold,
 * travel and dock on the words that name them, so the picture changes the way the argument does (Assay video eval:
 * motion-share ≥ 50%, no still over 4 s). Moves that grow content (a line typed, a panel unfolding, a card wiping in)
 * carry the motion; a small sprite moving alone never does, so it only ever rides on top of a growth.
 *
 * Seven scenes, each general enough for any lesson about files, agents and tools:
 * - tree      a folder tree that builds row by row, each row's note writing in beside it
 * - editor    a file whose lines type in, scrolling as it grows
 * - terminal  an agent session: your lines, its streamed reply, and the installed skill that lights by itself
 * - stack     a column of skills where only one unfolds, stage by stage (progressive disclosure)
 * - sort      a messy note whose fragments lift off and land in a clean summary
 * - fanout    one folder copied out along lines to every tool that reads it
 * - grow      a file that gains a line at every miss while the model under it is swapped out
 *
 * Text that is file content, a name or a command is set in the code face inside <code> (its literal case is right);
 * labels are captions (upper case); a closing statement takes the sentence role. Bundled with PageVisuals for the
 * browser: no clock, no network, no randomness; every frame depends only on t.
 */
import type { SceneVisual } from "./CompositionTypes.ts";
import { cueOf, frameBox, framingAt, MOTION, moveSeconds, progress, SWAP, type Framing, type SpokenWord } from "./Motion.ts";
import { at, css, finish, h, inkRects, insertRoot, keepOut, mixColor, narrowRight, placeBlock, reveal, setAttrs, svg, text, typeStyle, union, type Env, type Insert, type Style } from "./PageVisuals.ts";
import { FILL, FRAME, GRID, OPTICAL, SAFE } from "./Theme.ts";

// ---------- timing ----------

/** Scene timing constants (seconds, px at 1080p). */
export const SCENE = {
  /** A typed line takes this long per character, clamped to [typeMin, typeMax]. */
  typePerChar: 0.026, typeMin: 0.28, typeMax: 0.85,
  /** Uncued pieces never crowd closer than this. */
  gap: 0.2,
  /** The build window ends this far into the beat (of its length before the swap) when nothing later is cued. */
  windowEnd: 0.86,
  /** A row or card slides this far as it enters. */
  slide: 40,
  unfold: 0.62,
  travel: 0.7,
  scroll: 0.45,
  panelRadius: 16,
  panelPad: 44,
  codeSize: 40,
} as const;

/** How long a line of n characters takes to type. */
export const typeSeconds = (n: number): number => Math.min(SCENE.typeMax, Math.max(SCENE.typeMin, n * SCENE.typePerChar));

/**
 * A time for each piece, in order. A piece the narration names (its `cue` phrase, searched after the previous piece's
 * time) builds on that word; the rest are spaced evenly between their cued neighbours, from the scene's start to the end
 * of its build window. Never before the insert may start, never so late it is still moving at the cut, at least
 * `gap` apart, on the frame grid. `cued` says which times came from a spoken word (only those carry data-ve-reveal).
 */
export function schedule(env: Pick<Env, "start" | "seconds" | "fps" | "words">, cues: readonly (string | undefined)[], o: { end?: number; gap?: number; tail?: number } = {}): { t: number; cued: boolean }[] {
  const tail = o.tail ?? 0.4;
  const latest = Math.max(env.start, env.seconds - SWAP - tail);
  const end = Math.min(latest, o.end ?? Math.max(env.start + 0.6, (env.seconds - SWAP) * SCENE.windowEnd));
  // A long build in a short beat packs tighter rather than piling its last pieces on the cut.
  const gap = Math.min(o.gap ?? SCENE.gap, (end - env.start) / Math.max(1, cues.length));
  const raw: (number | undefined)[] = [];
  let after = -Infinity;
  for (const c of cues) {
    const s = c ? cueOf(c, env.words as SpokenWord[], after + 0.01) : undefined; // strictly after: a repeated word cues the next piece
    const ok = s !== undefined && s >= env.start - 1e-6 && s <= latest;
    raw.push(ok ? s : undefined);
    if (ok) after = s!;
  }
  const out: number[] = new Array(cues.length);
  const n = cues.length;
  let i = 0;
  while (i < n) {
    if (raw[i] !== undefined) { out[i] = raw[i]!; i++; continue; }
    let j = i;
    while (j < n && raw[j] === undefined) j++;
    const k = j - i;
    const a = i === 0 ? env.start : out[i - 1];
    const b = j < n ? raw[j]! : end;
    for (let m = 0; m < k; m++) {
      if (i === 0 && j < n) out[i + m] = a + ((b - a) * m) / k;
      else if (i === 0) out[i + m] = k === 1 ? a : a + ((b - a) * m) / (k - 1);
      else if (j < n) out[i + m] = a + ((b - a) * (m + 1)) / (k + 1);
      else out[i + m] = a + ((b - a) * (m + 1)) / k;
    }
    i = j;
  }
  const snap = (t: number) => Math.ceil(t * env.fps - 1e-6) / env.fps + 0; // + 0 turns a -0 into 0
  for (let m = 0; m < n; m++) {
    let t = Math.max(env.start, out[m]);
    if (m > 0) t = Math.max(t, out[m - 1] + (raw[m] !== undefined ? 0 : gap));
    out[m] = Math.min(latest, snap(t));
  }
  return out.map((t, m) => ({ t, cued: raw[m] !== undefined }));
}

/** A left-to-right write: the piece is revealed by a clip that opens across it. Settled, it carries no clip at all. */
export function wipeStyle(t: number, r: number, dur: number): Style {
  const p = progress(t, r, dur, "draw");
  return { clipPath: p >= 1 ? "none" : `inset(0 ${((1 - p) * 100).toFixed(2)}% 0 0)`, visibility: p > 0 ? "visible" : "hidden" };
}
/** A slide-in from the left with a fade. */
function slideStyle(t: number, r: number, dur: number = MOTION.enterBlock, dx: number = -SCENE.slide, dy = 0): Style {
  const p = progress(t, r, dur, "enter");
  return { opacity: p, transform: `translate(${((1 - p) * dx).toFixed(2)}px, ${((1 - p) * dy).toFixed(2)}px)`, visibility: p > 0 ? "visible" : "hidden" };
}

// ---------- pieces ----------

const code = (content: string, color: string, size: number = SCENE.codeSize, extra: Style = {}): HTMLElement =>
  h("code", { ...typeStyle("code", color), fontSize: size, lineHeight: 1.45, whiteSpace: "pre", display: "block", ...extra }, content);

/** A flat panel on the code ground (the house's one container), counted as ink. */
function panel(env: Env, extra: Style = {}, ...children: (Node | null)[]): HTMLElement {
  const el = h("div", { position: "relative", background: env.ink.codeGround, borderRadius: SCENE.panelRadius, boxSizing: "border-box", ...extra }, ...children);
  el.setAttribute("data-ink", "");
  return el;
}

/** A folder or file outline, stroked in `color`. */
function icon(kind: "folder" | "file", color: string, size: number): SVGElement {
  const s = size, w = 3;
  const path = kind === "folder"
    ? `M ${w} ${s * 0.22} L ${s * 0.38} ${s * 0.22} L ${s * 0.46} ${s * 0.32} L ${s - w} ${s * 0.32} L ${s - w} ${s * 0.84} L ${w} ${s * 0.84} Z`
    : `M ${s * 0.2} ${w} L ${s * 0.62} ${w} L ${s * 0.82} ${s * 0.22} L ${s * 0.82} ${s - w} L ${s * 0.2} ${s - w} Z M ${s * 0.62} ${w} L ${s * 0.62} ${s * 0.22} L ${s * 0.82} ${s * 0.22}`;
  return svg("svg", { width: s, height: s, viewBox: `0 0 ${s} ${s}`, style: "flex: none; overflow: visible" },
    svg("path", { d: path, fill: "none", stroke: color, "stroke-width": w, "stroke-linejoin": "round" }));
}

/** Colour a line of a SKILL.md-like file: frontmatter fences and list marks secondary, keys accent, the rest ink. */
function fileLine(line: string, env: Env, size: number): HTMLElement {
  const I = env.ink;
  const el = h("code", { ...typeStyle("code", I.ink), fontSize: size, lineHeight: 1.45, whiteSpace: "pre", display: "block", minHeight: size * 1.45 });
  const key = line.match(/^(\s*)([A-Za-z][\w-]*):(\s.*|$)/);
  if (/^---\s*$/.test(line)) el.append(h("span", { color: I.secondary }, line));
  else if (key) el.append(h("span", {}, key[1]), h("span", { color: I.accent }, `${key[2]}:`), h("span", {}, key[3]));
  else if (/^\s*[-*] /.test(line)) { const m = line.match(/^(\s*[-*] )(.*)$/)!; el.append(h("span", { color: I.secondary }, m[1]), h("span", {}, m[2])); }
  else if (/^#+ /.test(line)) el.append(h("span", { color: I.accent }, line));
  else el.append(h("span", {}, line || " "));
  return el;
}

/** The insert shell every scene shares: a full-width block, laid out on its settled frame and centred by placeBlock. */
/**
 * A scene whose build would still be running at the cut (a chapter card took the first seconds, or the beat is short)
 * is never cut mid-move: everything after its last spoken cue (`cued`) runs faster, just enough to settle a frame
 * before the swap, so cued pieces keep their words and the settled frame is the whole picture. A sparse scene (a
 * two-row tree) grows, to 1.5x at most, until its ink meets the house floor of 55% of the grid width or safe height.
 *
 * The camera is the diagram's (ISC-51): it opens close on the first piece (`focus`, in build order) and pulls back
 * as each one arrives, one brisk move per arrival (Motion.ts moveSeconds), so the build reads as one move that lands on the
 * rest view as the last piece does. A held card reads as a still; a build the camera follows reads as motion.
 */
function sceneInsert(env: Env, id: string, type: string, block: HTMLElement, first: number, settle: number, cued: readonly number[], paint: (t: number) => void, layout?: () => void, focus: readonly { t: number; el: Element }[] = []): Insert {
  const limit = env.seconds - SWAP - 1 / env.fps;
  const pivot = Math.max(first, ...cued.filter((c) => c <= limit));
  const warp = settle > limit && limit > pivot + 0.2 ? (settle - pivot) / (limit - pivot) : 1;
  const tw = (t: number) => (warp === 1 || t <= pivot ? t : pivot + (t - pivot) * warp);
  const s = warp === 1 ? Math.min(Math.max(first, settle), limit) : limit;
  const ins = finish(insertRoot(id, type, block), block, first, Math.max(first, s), () => {
    paint(1e6);
    layout?.();
    const inner = block.firstElementChild as HTMLElement;
    css(inner, { transform: "none" });
    const u = union(inkRects(block));
    const fw = FILL.points.either * GRID.width + 4, fh = FILL.points.either * SAFE.h + 4;
    if (u.w > 0 && u.w < fw && u.h < fh) css(inner, { transform: `scale(${Math.min(1.5, fw / u.w, fh / u.h).toFixed(4)})`, transformOrigin: "top center" });
    placeBlock(block);
  }, (t) => paint(tw(t)));
  return followCamera(ins, env, () => focus, tw);
}

/**
 * The follow camera, for any insert that builds in pieces (the diagram's camera, ISC-51, made general): it opens close
 * on the first piece and pulls back as each one arrives, one brisk move per arrival (Motion.ts moveSeconds), so the build reads
 * as one move that lands on the rest view as the last piece does. A held card reads as a still; a build the camera
 * follows reads as motion. Keys are measured on the settled, placed frame (each piece's ink unioned with every piece
 * before it), the rest view is the placed frame itself, and the camera is never still moving at settle. `time` maps
 * frame time onto the insert's own clock (a scene's warp).
 *
 * An insert that arrives in one piece (a quote, a title, two sides spoken together) lands with a short pull-back
 * instead (`CAMERA.land` close to the rest view over `CAMERA.landSeconds`), so it never pops in dead still. Once it
 * settles, every insert is toured, never held, the way a screenshot is: the camera pushes in on its ink centre at the
 * house tour rate (MOTION.tourRate, fast enough to read as a move, not drift) until the ink would leave the
 * graphics-safe box left of the badge, or `CAMERA.pushMax`.
 */
export const CAMERA = { land: 1.1, landSeconds: 1.2, pushMax: 1.15, pushMin: 1.025, margin: 48, rest: 0.8, holdMin: 1.2, holdRate: 0.016, holdMax: 0.08 } as const;
/**
 * A build hold's breath: the extra zoom `dt` seconds into a hold of `hold` seconds, a sine bump from 0 back to 0. Its
 * size grows with the hold (`CAMERA.holdRate` a second, to `holdMax`), so its peak speed stays near 5% a second,
 * past the 4% the video eval set reads as drift.
 */
export function holdBump(dt: number, hold: number): number {
  if (hold < CAMERA.holdMin || dt <= 0 || dt >= hold) return 0;
  const a = Math.min(CAMERA.holdMax, CAMERA.holdRate * hold);
  return a * Math.sin((Math.PI * dt) / hold) ** 2;
}
/**
 * The settled tour's zoom at `dt` seconds past settle: in at the house tour rate to `max`, a short rest, back out at
 * the same rate, a short rest, and again, so a long hold is never a still longer than `CAMERA.rest` (the video eval set
 * reads 4 s still as a held frame). A push too small to read as a move (under `CAMERA.pushMin`) is no push.
 */
export function tourScale(dt: number, max: number): number {
  if (dt <= 0 || max < CAMERA.pushMin) return 1;
  const leg = (max - 1) / MOTION.tourRate, cycle = 2 * (leg + CAMERA.rest);
  const u = dt % cycle;
  if (u < leg) return 1 + MOTION.tourRate * u;
  if (u < leg + CAMERA.rest) return max;
  if (u < 2 * leg + CAMERA.rest) return max - MOTION.tourRate * (u - leg - CAMERA.rest);
  return 1;
}
export function followCamera(ins: Insert, env: Env, focus: () => readonly { t: number; el: Element }[], time: (t: number) => number = (t) => t, o: { land?: boolean } = {}): Insert {
  if ((ins as { camera?: boolean }).camera) return ins;
  (ins as { camera?: boolean }).camera = true;
  let keys: { t: number; f: Framing }[] = [];
  let at0 = { dx: 0, dy: 0 };
  let push = { cx: 0, cy: 0, max: 1 };
  const about = (cx: number, cy: number, k: number): Framing => ({ s: k, tx: cx - k * cx, ty: cy - k * cy });
  const layout0 = ins.layout, update0 = ins.update;
  // An insert whose build would overrun its beat (a diagram's nodes in a short beat) runs faster after the beat's last
  // spoken word, just enough to settle a frame before the swap: pieces cued to words keep their words.
  let over = (t: number) => t;
  ins.layout = () => {
    layout0();
    {
      const limit = env.seconds - SWAP - 1 / env.fps;
      const lastWord = env.words.length ? env.words[env.words.length - 1].s : ins.first;
      const pivot = Math.max(ins.first, Math.min(lastWord, limit - 0.25));
      if (ins.settle > limit + 1e-6 && limit > pivot + 0.2) {
        const k = (ins.settle - pivot) / (limit - pivot);
        over = (t) => (t <= pivot ? t : pivot + (t - pivot) * k);
        ins.settle = limit;
        ins.el.dataset.veSettle = limit.toFixed(3);
      }
    }
    const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(ins.block.style.transform);
    at0 = m ? { dx: Number(m[1]), dy: Number(m[2]) } : { dx: 0, dy: 0 };
    const avail = { x: SAFE.x, y: SAFE.y, w: narrowRight() - SAFE.x, h: SAFE.h };
    const pad = (r: { x: number; y: number; w: number; h: number }) => ({ x: r.x - 24, y: r.y - 24, w: r.w + 48, h: r.h + 48 });
    const shown: { x: number; y: number; w: number; h: number }[] = [];
    keys = [];
    for (const fc of [...focus()].sort((x, y) => x.t - y.t)) {
      const ink = inkRects(fc.el);
      if (!ink.length) continue;
      shown.push(pad(union(ink)));
      // A box the camera cannot close on (as wide as the room) holds the rest view: frameBox would otherwise pan it off the edge.
      const fb = frameBox(union(shown), avail, MOTION.diagramClose);
      const f = fb.s > 1.001 ? fb : { s: 1, tx: 0, ty: 0 };
      if (keys.length && fc.t - keys[keys.length - 1].t < 1 / env.fps) keys[keys.length - 1] = { t: keys[keys.length - 1].t, f };
      else keys.push({ t: fc.t, f });
    }
    if (keys.length) keys[keys.length - 1] = { t: Math.min(keys[keys.length - 1].t, ins.settle), f: { s: 1, tx: 0, ty: 0 } };
    const rest = union(inkRects(ins.block));
    const cx = rest.x + rest.w / 2, cy = rest.y + rest.h / 2;
    const limit = env.seconds - SWAP - 1 / env.fps;
    if (keys.length < 2 && rest.w > 0 && o.land !== false) {
      // One piece: land with a pull-back, and settle only once it has landed.
      const end = Math.min(limit, ins.first + CAMERA.landSeconds);
      if (end > ins.first + 0.3) {
        keys = [{ t: ins.first, f: about(cx, cy, CAMERA.land) }, { t: end, f: { s: 1, tx: 0, ty: 0 } }];
        if (ins.settle < end) { ins.settle = end; ins.el.dataset.veSettle = end.toFixed(3); }
      }
    }
    // The push grows the ink about an anchor while it moves, as far as the frame less `CAMERA.margin` allows and never
    // into the badge keep-out (the settled frame, which the layout checks read, stays in the graphics-safe box). The
    // anchor is the ink's centre, or whichever of its corners and edge midpoints leaves the most room: ink beside the
    // badge pushes in about its lower right, growing away from it.
    const room = (lo: number, hi: number, c: number, a: number, b: number) => Math.min(c - lo > 0 && c - a > 0 ? (c - lo) / (c - a) : Infinity, hi - c > 0 && b - c > 0 ? (hi - c) / (b - c) : Infinity);
    const M = CAMERA.margin, K = keepOut();
    const x1 = rest.x + rest.w, y1 = rest.y + rest.h;
    const rects = inkRects(ins.block);
    // Clear of the keep-out, piece by piece (the union box can overlap the badge corner where no ink is): each grown ink
    // rect must stay left of the keep-out or above it. Only rects right of and below the anchor can grow into it.
    const clearOf = (ax: number, ay: number) => Math.min(Infinity, ...rects.map((r) => {
      const rx = r.x + r.w, ry = r.y + r.h;
      if (rx <= ax || ry <= ay) return Infinity;
      return Math.max(rx < K.x ? (K.x - 1 - ax) / (rx - ax) : 1, ry < K.y ? (K.y - 1 - ay) / (ry - ay) : 1);
    }));
    const kOf = (ax: number, ay: number) => Math.min(CAMERA.pushMax, room(M, FRAME.w - M, ax, rest.x, x1), room(M, FRAME.h - M, ay, rest.y, y1), clearOf(ax, ay));
    const anchors = [[cx, cy], [rest.x, rest.y], [x1, rest.y], [rest.x, y1], [x1, y1], [cx, rest.y], [cx, y1], [rest.x, cy], [x1, cy]];
    let best = { ax: cx, ay: cy, k: kOf(cx, cy) };
    for (const [ax, ay] of anchors.slice(1)) { const k = kOf(ax, ay); if (k > best.k + 0.01) best = { ax, ay, k }; }
    const k = best.k;
    push = { cx: best.ax, cy: best.ay, max: rest.w > 0 && k > 1 ? k : 1 };
    // The plan, readable on the page (Preview and the audit read it): key times and scales, and the settled push.
    ins.block.dataset.veCamera = JSON.stringify({ keys: keys.map((q) => [Number(q.t.toFixed(3)), Number(q.f.s.toFixed(3))]), push: Number(push.max.toFixed(3)) });
  };
  ins.update = (t0: number) => {
    const t = over(t0);
    update0(t);
    const tt = time(t);
    if (keys.length < 2 && push.max <= 1) return;
    let f = keys.length >= 2 ? framingAt(keys, tt) : { s: 1, tx: 0, ty: 0 };
    // A hold inside the build (the move to a piece done, the next piece not yet due) breathes: in and back out about
    // the frame's optical centre, landing exactly when the next move starts, so no build ever sits still.
    for (let i = 0; i + 1 < keys.length; i++) {
      const a = keys[i], b = keys[i + 1];
      if (tt < a.t || tt >= b.t) continue;
      const from = a.t + moveSeconds(a.f, b.f, b.t - a.t), hold = b.t - from;
      if (hold >= CAMERA.holdMin && tt > from) {
        const k = 1 + holdBump(tt - from, hold);
        f = { s: k * f.s, tx: k * f.tx + OPTICAL.x * (1 - k), ty: k * f.ty + OPTICAL.y * (1 - k) };
      }
      break;
    }
    const settled = time(over(ins.settle)); // the settle frame on the insert's own clock (a warped scene runs ahead)
    if (tt > settled && push.max > 1) f = about(push.cx, push.cy, tourScale(tt - settled, push.max));
    css(ins.block, { transform: `translate(${(f.s * at0.dx + f.tx).toFixed(2)}px, ${(f.s * at0.dy + f.ty).toFixed(2)}px) scale(${f.s.toFixed(5)})`, transformOrigin: "0 0" });
  };
  return ins;
}
/** The block of a scene: full width, its content in one wrapper that the fill floor may scale. */
const blockOf = (...children: (Node | null)[]): HTMLElement => h("div", { position: "absolute", left: 0, top: 0, width: FRAME.w, display: "flex", justifyContent: "center", alignItems: "flex-start" }, h("div", { position: "relative" }, ...children));
const ownWords = (s: string): string[] => s.toLowerCase().split(/\s+/).map((w) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")).filter((w) => w.length >= 3);
/**
 * data-ve-reveal only where the cue names the piece's own text. The sync check binds a labelled piece to the word that
 * names it; a piece timed by some other phrase ("paste" for a pasted note) shows nothing the voice names, so it carries
 * no label and is unconstrained.
 */
function mark(el: Element, label: string): void {
  const own = new Set(ownWords(el.textContent ?? ""));
  if (ownWords(label).some((w) => own.has(w))) reveal(el, label);
}
const cuedTimes = (...xs: ({ t: number; cued: boolean } | null | undefined)[]): number[] => xs.filter((x): x is { t: number; cued: boolean } => !!x && x.cued).map((x) => x.t);

/** An exit for a piece leaving mid-scene (a caption replaced by the next). */
function outStyle(t: number, x: number): Style {
  const p = progress(t, x, MOTION.exit, "exit");
  return p <= 0 ? {} : { opacity: 1 - p, transform: `translateY(${(p * MOTION.fall).toFixed(2)}px)`, visibility: p < 1 ? "visible" : "hidden" };
}

// ---------- tree ----------

type TreeV = Extract<SceneVisual, { type: "tree" }>;
const ROW = 88, INDENT = 72, ICON = 52;

function treeInsert(env: Env, id: string, v: TreeV): Insert {
  const I = env.ink;
  const times = schedule(env, v.items.map((it) => it.cue ?? it.name));
  const noteTimes = v.items.map((it, i) => {
    if (!it.note) return null;
    const c = cueOf(it.noteCue ?? it.note, env.words as SpokenWord[], times[i].t);
    const r = c !== undefined ? at(env, c, 0) : times[i].t + 0.45;
    return { t: Math.max(times[i].t + 0.3, r), cued: c !== undefined };
  });
  const rows = v.items.map((it, i) => {
    const name = code(it.name, it.key ? I.ink : I.ink, 50);
    const ic = icon(it.dir ? "folder" : "file", it.key ? I.accent : I.secondary, ICON);
    // The elbow from the parent's icon: down from the row above, then across into this icon.
    const elbow = it.depth > 0 ? svg("svg", { width: INDENT, height: ROW, style: `position: absolute; left: ${(it.depth - 1) * INDENT + ICON / 2 - 1.5}px; top: ${-ROW / 2}px; overflow: visible` },
      svg("path", { d: `M 0 ${ROW * 0.42} L 0 ${ROW} L ${INDENT - ICON / 2 - 8} ${ROW}`, fill: "none", stroke: I.rule, "stroke-width": 3, pathLength: 1, "stroke-dasharray": 1 })) : null;
    const band = it.key ? h("div", { position: "absolute", left: it.depth * INDENT - 16, right: -24, top: 10, bottom: 10, borderRadius: 8, background: env.highlight, opacity: 0.22 }) : null;
    const label = h("div", { position: "relative", display: "flex", alignItems: "center", gap: 20, height: ROW, paddingLeft: it.depth * INDENT }, band, elbow, ic, name);
    if (times[i].cued) mark(name, it.cue ?? it.name);
    const note = it.note ? text("edge", it.note, it.key ? I.accent : I.secondary, { whiteSpace: "nowrap" }) : null;
    if (note && noteTimes[i]?.cued) mark(note, it.note!);
    const noteCell = h("div", { display: "flex", alignItems: "center", height: ROW }, note);
    return { it, label, name, ic, elbow, band, note, noteCell };
  });
  const grid = h("div", { display: "grid", gridTemplateColumns: "auto auto", columnGap: 120, alignItems: "center" }, ...rows.flatMap((r) => [r.label, r.noteCell]));
  const caption = v.caption ? text("edge", v.caption, I.secondary, { marginBottom: 40 }) : null;
  const capAt = v.caption ? at(env, cueOf(v.caption, env.words as SpokenWord[]), env.start) : 0;
  if (caption && cueOf(v.caption!, env.words as SpokenWord[]) !== undefined) mark(caption, v.caption!);
  // The tree sits in a file-browser panel, as an editor or a terminal does: a scene's arrival is a new picture.
  const col = panel(env, { display: "flex", flexDirection: "column", alignItems: "flex-start", padding: "40px 64px 40px 48px" }, caption, grid);
  const block = blockOf(col);
  const ends = rows.map((r, i) => Math.max(times[i].t + typeSeconds(r.it.name.length), noteTimes[i] ? noteTimes[i]!.t + typeSeconds(r.it.note!.length) : 0, r.it.key ? times[i].t + 0.5 + MOTION.highlight * 2 : 0));
  const paint = (t: number) => {
    css(col, slideStyle(t, Math.min(times[0].t, caption ? capAt : Infinity) - 0.1, MOTION.enterBlock, 0, 24));
    if (caption) css(caption, wipeStyle(t, capAt, typeSeconds(v.caption!.length)));
    rows.forEach((r, i) => {
      const r0 = times[i].t;
      css(r.label, slideStyle(t, r0, MOTION.enterBlock));
      css(r.name, wipeStyle(t, r0 + 0.08, typeSeconds(r.it.name.length)));
      if (r.elbow) { const p = progress(t, r0 - 0.1, 0.35, "draw"); setAttrs(r.elbow.firstChild as Element, { "stroke-dashoffset": (1 - p).toFixed(4) }); }
      if (r.band) css(r.band, wipeStyle(t, r0 + 0.5, MOTION.highlight * 2));
      if (r.note && noteTimes[i]) css(r.note, wipeStyle(t, noteTimes[i]!.t, typeSeconds(r.it.note!.length)));
    });
  };
  return sceneInsert(env, id, "tree", block, Math.min(times[0].t, caption ? capAt : Infinity), Math.max(...ends), [...cuedTimes(...times, ...noteTimes), ...(caption && cueOf(v.caption!, env.words as SpokenWord[]) !== undefined ? [capAt] : [])], paint, undefined, rows.map((r, i) => ({ t: times[i].t, el: r.label })));
}

// ---------- editor ----------

type EditorV = Extract<SceneVisual, { type: "editor" }>;
const LH = SCENE.codeSize * 1.45;

/** A file panel: a header (icon and file name over a rule) above a body whose lines type in; returns its pieces. */
function filePanel(env: Env, file: string, width: number, bodyLines: number) {
  const I = env.ink;
  const head = h("div", { display: "flex", alignItems: "center", gap: 16, paddingBottom: 20, marginBottom: 24, borderBottom: `2px solid ${I.rule}` }, icon("file", I.secondary, 40), code(file, I.secondary, 34));
  const lines = h("div", { position: "relative" });
  const view = h("div", { position: "relative", overflow: "hidden", height: bodyLines * LH });
  view.append(lines);
  const card = panel(env, { width, padding: SCENE.panelPad }, head, view);
  return { card, head, lines, view };
}

/** The editor's widest line in columns, capped at the measure the frame allows. */
const colsOf = (lines: readonly string[]) => Math.max(...lines.map((l) => l.length), 24);
const panelWidth = (cols: number, min = 1040, max = 1380) => Math.min(max, Math.max(min, Math.ceil(cols * SCENE.codeSize * 0.6) + 2 * SCENE.panelPad + 8));
const MAX_BODY = Math.floor((SAFE.h - 60 - 2 * SCENE.panelPad - 100) / LH);

function editorInsert(env: Env, id: string, v: EditorV): Insert {
  const I = env.ink;
  const visible = Math.min(v.lines.length, MAX_BODY);
  const { card, lines } = filePanel(env, v.file, panelWidth(colsOf(v.lines)), visible);
  const cues = v.lines.map((_, i) => v.cues?.[i] ?? undefined);
  const times = schedule(env, cues);
  const hl = new Set(v.highlight ?? []);
  const rows = v.lines.map((l, i) => {
    const el = fileLine(l, env, SCENE.codeSize);
    const band = hl.has(i + 1) ? h("div", { position: "absolute", left: 0, right: 0, top: 2, bottom: 2, borderRadius: 6, background: env.highlight, opacity: 0.25 }) : null;
    const row = h("div", { position: "relative" }, band, el);
    if (times[i].cued && l.trim()) mark(el, v.cues![i]!);
    lines.append(row);
    return { el, band, len: l.length, r: times[i].t };
  });
  const caption = v.caption ? text("edge", v.caption, I.secondary, { marginTop: 32 }) : null;
  const capCue = v.caption ? cueOf(v.caption, env.words as SpokenWord[]) : undefined;
  const capAt = capCue !== undefined ? at(env, capCue, 0) : rows[rows.length - 1].r + 0.4;
  if (caption && capCue !== undefined) mark(caption, v.caption!);
  const col = h("div", { display: "flex", flexDirection: "column", alignItems: "center" }, card, caption);
  const block = blockOf(col);
  const settle = Math.max(...rows.map((r) => r.r + typeSeconds(r.len) + (r.band ? MOTION.highlight * 2 : 0)), caption ? capAt + MOTION.enterLine : 0);
  const paint = (t: number) => {
    let shown = 0;
    rows.forEach((r, i) => {
      css(r.el, r.len ? wipeStyle(t, r.r, typeSeconds(r.len)) : { visibility: t >= r.r ? "visible" : "hidden" });
      if (r.band) css(r.band, wipeStyle(t, r.r + typeSeconds(r.len), MOTION.highlight * 2));
      if (t >= r.r) shown = i + 1;
    });
    // Scroll: the newest line stays in view, the body sliding up one line as each line past the view arrives.
    let y = 0;
    for (let i = visible; i < rows.length; i++) y += progress(t, rows[i].r - 0.05, SCENE.scroll, "camera") * LH;
    const gone = Math.floor(y / LH + 1e-6);
    rows.forEach((r, i) => css(r.el.parentElement!, { display: i < gone ? "none" : "block" }));
    css(lines, { transform: `translateY(${(-(y - gone * LH)).toFixed(2)}px)` });
    void shown;
    if (caption) css(caption, slideStyle(t, capAt, MOTION.enterLine, 0, 16));
  };
  return sceneInsert(env, id, "editor", block, rows[0].r, settle, [...cuedTimes(...times), ...(capCue !== undefined ? [capAt] : [])], paint, undefined, rows.map((r) => ({ t: r.r, el: r.el })));
}

// ---------- terminal ----------

type TerminalV = Extract<SceneVisual, { type: "terminal" }>;
const TERM_SIZE = 38, TLH = TERM_SIZE * 1.45;

function terminalInsert(env: Env, id: string, v: TerminalV): Insert {
  const I = env.ink;
  const turnTimes = schedule(env, v.turns.map((tu) => tu.cue));
  type L = { el: HTMLElement; r: number; len: number; dur: number };
  const all: L[] = [];
  const body = h("div", { position: "relative" });
  v.turns.forEach((tu, k) => {
    const nextT = k + 1 < v.turns.length ? turnTimes[k + 1].t : (env.seconds - SWAP) * SCENE.windowEnd;
    const room = Math.max(0.3, nextT - turnTimes[k].t - 0.15);
    const step = Math.min(0.42, room / Math.max(1, tu.lines.length));
    tu.lines.forEach((ln, j) => {
      const color = tu.from === "you" ? I.ink : tu.from === "skill" ? I.accent : tu.from === "note" ? I.secondary : I.ink;
      const glyph = tu.from === "you" ? "> " : tu.from === "skill" ? "● " : tu.from === "ai" ? (j === 0 ? "⏺ " : "  ") : "  ";
      const el = h("code", { ...typeStyle("code", color), fontSize: TERM_SIZE, lineHeight: 1.45, whiteSpace: "pre-wrap", display: "block", paddingLeft: "2ch", textIndent: "-2ch", marginTop: j === 0 && k > 0 ? 18 : 0 },
        h("span", { color: tu.from === "you" ? I.accent : tu.from === "skill" ? I.accent : I.secondary }, glyph), ln);
      if (j === 0 && turnTimes[k].cued && tu.cue) mark(el, tu.cue);
      body.append(el);
      const r = turnTimes[k].t + j * step;
      all.push({ el, r, len: ln.length + 2, dur: tu.from === "you" ? typeSeconds(ln.length) : Math.min(step * 0.9 + 0.05, typeSeconds(ln.length)) });
    });
  });
  const viewLines = v.viewLines ?? 9;
  const view = h("div", { position: "relative", overflow: "hidden", height: viewLines * TLH + 18 * Math.min(v.turns.length - 1, 3) });
  view.append(body);
  const title = h("div", { display: "flex", alignItems: "center", gap: 14, paddingBottom: 18, marginBottom: 22, borderBottom: `2px solid ${I.rule}` },
    h("div", { width: 14, height: 14, borderRadius: 7, background: I.accent }), text("edge", v.title, I.secondary));
  // The installed skills along the bottom: dim, until one lights by itself.
  let skills: { row: HTMLElement; items: HTMLElement[]; bar: HTMLElement; r: number; cued: boolean } | null = null;
  if (v.skills) {
    const items = v.skills.names.map((n) => code(n, I.secondary, 30, { display: "inline-block" }));
    const bar = h("div", { position: "absolute", left: 0, right: 0, bottom: -10, height: 4, background: I.accent, transformOrigin: "left center" });
    const lit = items[v.skills.lit];
    const litWrap = h("div", { position: "relative", display: "inline-block" }, lit, bar);
    const row = h("div", { display: "flex", gap: 40, alignItems: "center", marginTop: 26, paddingTop: 22, borderTop: `2px solid ${I.rule}`, flexWrap: "wrap" },
      text("kicker", v.skills.label ?? "Installed skills", I.secondary), ...items.map((it, i) => (i === v.skills!.lit ? litWrap : it)));
    const c = v.skills.cue ? cueOf(v.skills.cue, env.words as SpokenWord[]) : undefined;
    const r = c !== undefined ? at(env, c, 0) : (all.find((l) => l.el.textContent?.startsWith("●"))?.r ?? turnTimes[turnTimes.length - 1].t);
    if (c !== undefined) mark(lit, v.skills.cue!);
    skills = { row, items, bar, r, cued: c !== undefined };
  }
  const card = panel(env, { width: panelWidth(Math.max(...v.turns.flatMap((tu) => tu.lines.map((l) => l.length + 2))) * (TERM_SIZE / SCENE.codeSize), 1100, 1380), padding: SCENE.panelPad }, title, view, skills?.row ?? null);
  const block = blockOf(card);
  const settle = Math.max(...all.map((l) => l.r + l.dur), skills ? skills.r + 0.6 : 0);
  // Which lines are past the view: the body scrolls one line height for each, as it arrives.
  const lineTops: number[] = [], lineH: number[] = [];
  const paint = (t: number) => {
    all.forEach((l) => css(l.el, wipeStyle(t, l.r, l.dur)));
    if (lineTops.length) {
      let y = 0;
      const limit = parseFloat(view.style.height);
      all.forEach((l, i) => { const over = lineTops[i] + lineH[i] - limit; if (over > 0) y = Math.max(y, over * progress(t, l.r - 0.05, SCENE.scroll, "camera")); });
      let gone = 0;
      while (gone < all.length - 1 && lineTops[gone + 1] <= y + 1e-6) gone++;
      all.forEach((l, i) => css(l.el, { display: i < gone ? "none" : "block" }));
      css(body, { transform: `translateY(${(-(y - lineTops[gone])).toFixed(2)}px)` });
    }
    if (skills) {
      skills.items.forEach((it, i) => css(it, { color: i === v.skills!.lit ? mixColor(I.secondary, I.accent, progress(t, skills!.r, 0.4, "enter")) : I.secondary }));
      const p = progress(t, skills.r + 0.1, 0.5, "draw");
      css(skills.bar, { transform: `scaleX(${p.toFixed(4)})`, visibility: p > 0 ? "visible" : "hidden" });
    }
  };
  return sceneInsert(env, id, "terminal", block, all[0].r, settle, [...cuedTimes(...turnTimes), ...(skills?.cued ? [skills.r] : [])], paint, () => {
    css(body, { transform: "none" });
    all.forEach((l) => css(l.el, { display: "block" }));
    lineTops.length = 0;
    lineH.length = 0;
    all.forEach((l) => { lineTops.push(l.el.offsetTop - (parseFloat(l.el.style.marginTop) || 0)); lineH.push(l.el.offsetHeight + (parseFloat(l.el.style.marginTop) || 0)); });
    paint(1e6);
  }, all.map((l) => ({ t: l.r, el: l.el })));
}

// ---------- stack ----------

type StackV = Extract<SceneVisual, { type: "stack" }>;
const STRIP = 58, STRIP_GAP = 12;

function stackInsert(env: Env, id: string, v: StackV): Insert {
  const I = env.ink;
  const stageTimes = schedule(env, v.stages.map((s) => s.cue));
  const strips = v.skills.map((name, i) => {
    const lit = i === v.lit;
    const nameEl = code(name, lit ? I.ink : I.ink, 32, { flex: "none" });
    const desc = h("div", { flex: 1, height: 10, borderRadius: 5, background: I.rule, marginLeft: 28 });
    desc.setAttribute("data-ink", "");
    const head = h("div", { display: "flex", alignItems: "center", height: STRIP, padding: "0 24px" }, nameEl, desc);
    const panels = lit ? v.stages.flatMap((s, k) => (k > 0 && s.panel ? [{ s, k }] : [])).map(({ s, k }) => {
      const label = s.panel ? text("edge", s.panel, I.accent) : null;
      const bars = Array.from({ length: s.lines ?? 3 }, (_, k) => { const b = h("div", { height: 10, borderRadius: 5, background: I.rule, width: `${88 - k * 17}%`, marginTop: 18 }); b.setAttribute("data-ink", ""); return b; });
      const inner = h("div", { padding: "18px 24px 26px" }, label, ...bars);
      const wrap = h("div", { overflow: "hidden", height: 0, borderTop: `2px solid ${I.rule}` }, inner);
      return { wrap, inner, label, k };
    }) : [];
    const card = panel(env, { width: 820, marginTop: i ? STRIP_GAP : 0, borderRadius: 10, border: `2px solid ${lit ? I.rule : "transparent"}` }, head, ...panels.map((p) => p.wrap));
    return { card, name, lit, panels, nameEl };
  });
  const capEls = v.stages.map((s, k) => { const c = text("edge", s.caption, k === 0 ? I.secondary : I.accent, { position: "absolute", left: 0, top: 0, width: 520, whiteSpace: "normal" }); if (stageTimes[k].cued && s.cue) mark(c, s.cue); return c; });
  const capBox = h("div", { position: "relative", width: 520, height: 200 }, ...capEls);
  const tag = text("kicker", v.tag, I.secondary, { width: 520, marginTop: 24 });
  const brace = h("div", { position: "absolute", left: -48, top: 0, width: 4, background: I.rule, borderRadius: 2 });
  brace.setAttribute("data-ink", "");
  const right = h("div", { position: "relative", display: "flex", flexDirection: "column", justifyContent: "center", marginLeft: 96, alignSelf: "stretch" }, brace, capBox, tag);
  const column = h("div", { display: "flex", flexDirection: "column" }, ...strips.map((s) => s.card));
  const block = blockOf(h("div", { display: "flex", alignItems: "flex-start" }, column, right));
  const litStrip = strips[v.lit];
  const panelH: number[] = [];
  const cascade = (i: number) => stageTimes[0].t + i * 0.12;
  const panelEnd = Math.max(0, ...v.stages.map((st, k) => (k > 0 && st.panel ? stageTimes[k].t + 0.55 + typeSeconds(st.panel.length) : 0)));
  const settle = Math.max(cascade(strips.length - 1) + MOTION.enterBlock, stageTimes[stageTimes.length - 1].t + 0.35 + SCENE.unfold, panelEnd, cascade(strips.length - 1) + typeSeconds(v.tag.length));
  const paint = (t: number) => {
    strips.forEach((s, i) => {
      css(s.card, slideStyle(t, cascade(i), MOTION.enterBlock));
      if (s.lit) {
        const g = progress(t, stageTimes[1]?.t ?? Infinity, 0.4, "enter");
        css(s.card, { borderColor: mixColor(I.codeGround, I.accent, g), background: mixColor(I.codeGround, I.accent, g * 0.12) });
      }
    });
    litStrip.panels.forEach((p, j) => {
      const r = stageTimes[p.k].t + 0.35;
      const q = progress(t, r, SCENE.unfold, "draw");
      css(p.wrap, { height: (panelH[j] ?? 0) * q, visibility: q > 0 ? "visible" : "hidden", borderTopColor: q > 0 ? I.rule : "transparent" });
      if (p.label) css(p.label, wipeStyle(t, r + 0.2, typeSeconds(p.label.textContent!.length)));
    });
    capEls.forEach((c, k) => {
      const r = stageTimes[k].t, x = k + 1 < capEls.length ? stageTimes[k + 1].t - MOTION.exit : Infinity;
      css(c, t < x ? wipeStyle(t, r, typeSeconds(v.stages[k].caption.length)) : outStyle(t, x));
    });
    css(tag, wipeStyle(t, cascade(strips.length - 1), typeSeconds(v.tag.length)));
    const all = strips.length * (STRIP + STRIP_GAP);
    css(brace, { height: Math.min(all, all * progress(t, stageTimes[0].t + 0.2, 0.8, "draw")) });
  };
  return sceneInsert(env, id, "stack", block, stageTimes[0].t, settle, cuedTimes(...stageTimes), paint, () => {
    litStrip.panels.forEach((p, k) => { css(p.wrap, { height: "auto" }); panelH[k] = p.wrap.scrollHeight || p.inner.offsetHeight; });
    paint(1e6);
    // The brace runs the length of the closed column only (the strips, not the opened panels).
    css(brace, { height: strips.length * (STRIP + STRIP_GAP) - STRIP_GAP });
  }, [...strips.map((st, i) => ({ t: cascade(i), el: st.card })), ...v.stages.slice(1).map((_, k) => ({ t: stageTimes[k + 1].t + 0.35, el: litStrip.card }))]);
}

// ---------- sort ----------

type SortV = Extract<SceneVisual, { type: "sort" }>;
const SORT_SIZE = 33;

function sortInsert(env: Env, id: string, v: SortV): Insert {
  const I = env.ink;
  const noteItems = v.note.items.map((s) => code(s, I.ink, SORT_SIZE, { whiteSpace: "pre-wrap", marginTop: 16 }));
  const note = panel(env, { width: 540, padding: 36, transform: "rotate(-1.5deg)" }, text("edge", v.note.title, I.secondary), ...noteItems);
  const targets = v.summary.sections.flatMap((sec) => sec.items.map((it) => ({ sec, it })));
  const noteTimes = schedule(env, v.note.items, { gap: 0.3 });
  v.note.items.forEach((it, i) => { if (noteTimes[i].cued) mark(noteItems[i], it); });
  const lastNote = noteTimes[noteTimes.length - 1].t + typeSeconds(v.note.items[v.note.items.length - 1].length);
  const times = schedule({ ...env, start: Math.max(env.start, lastNote) }, targets.map((x) => x.it.cue ?? x.it.text), { gap: 0.6 });
  const slots = targets.map(({ it }, k) => {
    const el = code(it.text, it.flag ? I.accent : I.ink, SORT_SIZE, { whiteSpace: "pre-wrap" });
    const flag = it.flag ? svg("svg", { width: 30, height: 34, viewBox: "0 0 30 34", style: "flex: none; margin-top: 6px" }, svg("path", { d: "M 4 32 L 4 3 L 26 9 L 4 16", fill: "none", stroke: I.accent, "stroke-width": 3, "stroke-linejoin": "round" })) : null;
    const row = h("div", { display: "flex", gap: 14, alignItems: "flex-start", marginTop: 12 }, flag, el);
    if (times[k].cued) mark(el, it.cue ?? it.text);
    return { row, el, flag, r: times[k].t, from: it.from };
  });
  let k = 0;
  const sections = v.summary.sections.map((sec) => {
    const label = text("edge", sec.label, I.secondary, { marginTop: 28 });
    const rows = sec.items.map(() => slots[k++].row);
    return { label, rows, el: h("div", {}, label, ...rows) };
  });
  const summary = panel(env, { width: 640, padding: 36 }, text("edge", v.summary.title, I.accent), ...sections.map((s) => s.el));
  const stamp = v.stamp ? text("heading", v.stamp.text, I.accent, { padding: "10px 28px", border: `4px solid ${I.accent}`, borderRadius: 10, display: "inline-block" }) : null;
  const stampCue = v.stamp?.cue ? cueOf(v.stamp.cue, env.words as SpokenWord[]) : undefined;
  const stampAt = stampCue !== undefined ? at(env, stampCue, 0) : slots[slots.length - 1].r + SCENE.travel + 0.3;
  if (stamp && stampCue !== undefined) mark(stamp, v.stamp!.cue!);
  // Ghosts: a copy of each source fragment that lifts off the note and travels to its slot.
  const ghosts = slots.map((s) => { const g = code(v.note.items[s.from], I.ink, SORT_SIZE, { whiteSpace: "pre-wrap", position: "absolute", left: 0, top: 0, width: 470 }); return g; });
  const ghostLayer = h("div", { position: "absolute", left: 0, top: 0, width: 0, height: 0 }, ...ghosts);
  const cards = h("div", { position: "relative", display: "flex", gap: 72, alignItems: "flex-start" }, note, summary, ghostLayer);
  const col = h("div", { display: "flex", flexDirection: "column", alignItems: "center", gap: 40 }, cards, stamp);
  const block = blockOf(col);
  const geo: { sx: number; sy: number; tx: number; ty: number }[] = [];
  const intro = env.start;
  const settle = Math.max(slots[slots.length - 1].r + SCENE.travel + typeSeconds(20), stamp ? stampAt + 0.5 : 0);
  const paint = (t: number) => {
    css(note, { ...slideStyle(t, intro, MOTION.enterBlock), transform: `rotate(-1.5deg) translateX(${((1 - progress(t, intro, MOTION.enterBlock, "enter")) * -SCENE.slide).toFixed(2)}px)` });
    noteItems.forEach((el, i) => {
      const r = noteTimes[i].t;
      const used = slots.filter((s) => s.from === i);
      const gone = used.length ? Math.max(...used.map((s) => progress(t, s.r, 0.3, "enter"))) : 0;
      const flying = used.some((s) => t >= s.r && t < s.r + SCENE.travel);
      css(el, { ...wipeStyle(t, r, typeSeconds(v.note.items[i].length)), color: mixColor(I.ink, I.secondary, gone), textDecoration: gone >= 1 ? "line-through" : "none", textDecorationColor: I.secondary, ...(flying ? { visibility: "hidden" } : {}) });
    });
    css(summary, slideStyle(t, intro + 0.2, MOTION.enterBlock, SCENE.slide));
    sections.forEach((s) => css(s.label, wipeStyle(t, intro + 0.5, 0.4)));
    slots.forEach((s, i) => {
      const land = s.r + SCENE.travel;
      css(s.el, wipeStyle(t, land - 0.1, typeSeconds(s.el.textContent!.length) * 0.7));
      if (s.flag) css(s.flag as unknown as HTMLElement, { opacity: progress(t, land + 0.2, 0.3, "enter"), visibility: t >= land + 0.2 ? "visible" : "hidden" });
      const g = geo[i];
      const p = progress(t, s.r, SCENE.travel, "draw");
      const on = t >= s.r && t < land + 0.05 && !!g;
      css(ghosts[i], on ? { display: "block", opacity: 1 - Math.max(0, (p - 0.75) / 0.25), transform: `translate(${(g.sx + (g.tx - g.sx) * p).toFixed(1)}px, ${(g.sy + (g.ty - g.sy) * p - Math.sin(p * Math.PI) * 40).toFixed(1)}px)`, color: I.ink } : { display: "none" });
    });
    if (stamp) { const p = progress(t, stampAt, 0.42, "enter"); css(stamp, { opacity: p, transform: `rotate(-3deg) scale(${(1.25 - 0.25 * p).toFixed(4)})`, visibility: p > 0 ? "visible" : "hidden" }); }
  };
  return sceneInsert(env, id, "sort", block, intro, settle, [...cuedTimes(...times), ...(stampCue !== undefined ? [stampAt] : [])], paint, () => {
    // Ghost paths, in the cards' own px: from each source fragment to its slot (measured unrotated, settled).
    const base = cards.getBoundingClientRect();
    const k = cards.offsetWidth > 0 ? base.width / cards.offsetWidth : 1;
    geo.length = 0;
    slots.forEach((s) => {
      const a = noteItems[s.from].getBoundingClientRect(), b = s.el.getBoundingClientRect();
      geo.push({ sx: (a.left - base.left) / k, sy: (a.top - base.top) / k, tx: (b.left - base.left) / k, ty: (b.top - base.top) / k });
    });
  }, [...noteItems.map((el, i) => ({ t: noteTimes[i].t, el })), ...slots.map((sl) => ({ t: sl.r + SCENE.travel, el: sl.row }))]);
}

// ---------- fanout ----------

type FanoutV = Extract<SceneVisual, { type: "fanout" }>;
const FAN = { w: 1360, h: 620, cx: 250, cy: 330, card: { x: 760, w: 600, h: 92, pitch: 128 }, icon: 150 } as const;

function fanoutInsert(env: Env, id: string, v: FanoutV): Insert {
  const I = env.ink;
  const n = v.targets.length;
  const top0 = FAN.cy - ((n - 1) * FAN.card.pitch) / 2;
  const times = schedule(env, v.targets.map((x) => x.cue ?? x.label), { gap: 0.55 });
  const stage = h("div", { position: "relative", width: FAN.w, height: FAN.h });
  const lines = svg("svg", { width: FAN.w, height: FAN.h, viewBox: `0 0 ${FAN.w} ${FAN.h}`, style: "position: absolute; left: 0; top: 0; overflow: visible" });
  stage.append(lines);
  const origin = h("div", { position: "absolute", left: FAN.cx - FAN.icon / 2, top: FAN.cy - FAN.icon / 2 - 30, display: "flex", flexDirection: "column", alignItems: "center", width: FAN.icon },
    icon("folder", I.accent, FAN.icon), code(v.center, I.ink, 34, { marginTop: 4 }));
  stage.append(origin);
  const sx = FAN.cx + FAN.icon / 2 + 10, sy = FAN.cy - 20;
  const legs = v.targets.map((tg, i) => {
    const y = top0 + i * FAN.card.pitch;
    const ex = FAN.card.x - 12, ey = y;
    const d = `M ${sx} ${sy} C ${sx + 220} ${sy}, ${ex - 220} ${ey}, ${ex} ${ey}`;
    const path = svg("path", { d, fill: "none", stroke: I.connector, "stroke-width": 3, pathLength: 1, "stroke-dasharray": 1, "stroke-dashoffset": 1 });
    lines.append(path);
    const label = text("edge", tg.label, I.ink, { whiteSpace: "nowrap" });
    const card = panel(env, { position: "absolute", left: FAN.card.x, top: y - FAN.card.h / 2, width: FAN.card.w, height: FAN.card.h, display: "flex", alignItems: "center", gap: 20, padding: "0 28px", borderRadius: 12 },
      icon("folder", I.secondary, 46), label);
    const copy = h("div", { position: "absolute", left: 0, top: 0 }, icon("folder", I.accent, 56));
    stage.append(card, copy);
    if (times[i].cued) mark(label, tg.cue ?? tg.label);
    return { path, card, copy, label, d, r: times[i].t, ex, ey };
  });
  const banner = text("kicker", v.banner, I.secondary, { marginBottom: 28 });
  const bannerCue = cueOf(v.banner, env.words as SpokenWord[]);
  const bannerAt = bannerCue !== undefined ? at(env, bannerCue, 0) : env.start;
  if (bannerCue !== undefined) mark(banner, v.banner);
  const line = v.line ? text("sentence", v.line, I.ink, { marginTop: 36, textAlign: "center", maxWidth: 1300 }) : null;
  const lineCue = v.line ? cueOf(v.line, env.words as SpokenWord[]) : undefined;
  const lineAt = lineCue !== undefined ? at(env, lineCue, 0) : legs[legs.length - 1].r + SCENE.travel + 0.3;
  if (line && lineCue !== undefined) mark(line, v.line!);
  const block = blockOf(h("div", { display: "flex", flexDirection: "column", alignItems: "center" }, banner, stage, line));
  // A point along a leg's cubic, for the travelling copy.
  const bez = (lg: (typeof legs)[number], p: number) => {
    const P = [[sx, sy], [sx + 220, sy], [lg.ex - 220, lg.ey], [lg.ex, lg.ey]];
    const u = 1 - p;
    const c = [u * u * u, 3 * u * u * p, 3 * u * p * p, p * p * p];
    return [c.reduce((a, k, j) => a + k * P[j][0], 0), c.reduce((a, k, j) => a + k * P[j][1], 0)];
  };
  const settle = Math.max(legs[legs.length - 1].r + SCENE.travel + 0.5, line ? lineAt + MOTION.enterLine : 0);
  const paint = (t: number) => {
    css(banner, wipeStyle(t, bannerAt, typeSeconds(v.banner.length)));
    css(origin, slideStyle(t, env.start, MOTION.enterBlock, 0, 24));
    legs.forEach((lg) => {
      const p = progress(t, lg.r, SCENE.travel, "draw");
      setAttrs(lg.path, { "stroke-dashoffset": (1 - p).toFixed(4), visibility: p > 0 ? "visible" : "hidden" });
      const [x, y] = bez(lg, p);
      css(lg.copy, { transform: `translate(${(x - 28).toFixed(1)}px, ${(y - 28).toFixed(1)}px)`, visibility: p > 0 && p < 1 ? "visible" : "hidden" });
      css(lg.card, wipeStyle(t, lg.r + SCENE.travel - 0.15, 0.5));
    });
    if (line) css(line, slideStyle(t, lineAt, MOTION.enterLine, 0, 20));
  };
  return sceneInsert(env, id, "fanout", block, Math.min(env.start, bannerAt), settle, [...cuedTimes(...times), ...(bannerCue !== undefined ? [bannerAt] : []), ...(lineCue !== undefined ? [lineAt] : [])], paint, undefined, [{ t: env.start, el: origin }, ...legs.map((lg) => ({ t: lg.r + SCENE.travel, el: lg.card }))]);
}

// ---------- grow ----------

type GrowV = Extract<SceneVisual, { type: "grow" }>;

function growInsert(env: Env, id: string, v: GrowV): Insert {
  const I = env.ink;
  const total = v.lines.length + v.adds.length;
  const width = panelWidth(colsOf([...v.lines, ...v.adds.map((a) => a.text)]), 900, 980);
  const { card, lines } = filePanel(env, v.file, width, Math.min(total, MAX_BODY - 2));
  const view = lines.parentElement!;
  const base = v.lines.map((l) => { const el = fileLine(l, env, SCENE.codeSize); lines.append(el); return el; });
  // The adds arrive faster as the weeks go by: the given cues where spoken, else a quickening spread.
  const addTimes = schedule(env, v.adds.map((a) => a.cue), { gap: 0.5 });
  const adds = v.adds.map((a, i) => {
    const el = fileLine(a.text, env, SCENE.codeSize);
    const miss = svg("svg", { width: 34, height: 34, viewBox: "0 0 34 34", style: "position: absolute; left: -66px; top: 10px" },
      svg("path", { d: "M 6 6 L 28 28 M 28 6 L 6 28", stroke: I.accent, "stroke-width": 4, "stroke-linecap": "round", fill: "none" }));
    const row = h("div", { position: "relative" }, miss, el);
    lines.append(row);
    if (addTimes[i].cued) mark(el, a.cue!);
    return { el, miss, row, r: addTimes[i].t };
  });
  const modelTimes = schedule(env, v.models.map((m) => m.cue), { gap: 0.8 });
  const models = v.models.map((m, i) => {
    const el = panel(env, { position: i === 0 ? "relative" : "absolute", left: 0, top: 0, width, height: 104, display: "flex", alignItems: "center", justifyContent: "center", border: `2px solid ${I.rule}`, background: "transparent" }, text("edge", m.label, I.secondary));
    return { el, r: modelTimes[i].t };
  });
  const modelBox = h("div", { position: "relative", marginTop: 28, width, height: 104, overflow: "hidden" }, ...models.map((m) => m.el));
  const capTimes = schedule(env, (v.captions ?? []).map((c) => c.cue));
  const caps = (v.captions ?? []).map((c, i) => { const el = text("edge", c.text, i === (v.captions!.length - 1) ? I.accent : I.secondary, { position: "absolute", left: 0, top: 0, width: 400, whiteSpace: "normal" }); if (capTimes[i].cued && c.cue) mark(el, c.cue); return el; });
  const capBox = h("div", { position: "relative", width: 400, height: 420, marginLeft: 72 }, ...caps);
  const left = h("div", { display: "flex", flexDirection: "column", paddingLeft: 66 }, card, modelBox);
  const block = blockOf(h("div", { display: "flex", alignItems: "center" }, left, capBox));
  const settle = Math.max(...adds.map((a) => a.r + 0.35 + typeSeconds(a.el.textContent!.length)), ...models.map((m) => m.r + 0.7), ...caps.map((_, i) => capTimes[i].t + 0.5));
  const viewH = (n: number) => n * LH;
  const paint = (t: number) => {
    css(card, slideStyle(t, env.start, MOTION.enterBlock, 0, 24));
    base.forEach((el, i) => css(el, wipeStyle(t, env.start + 0.15 + i * 0.12, 0.3)));
    let grown = 0;
    adds.forEach((a) => {
      const g = progress(t, a.r, 0.3, "draw");
      grown += g;
      css(a.row, { height: LH * g, overflow: "visible", visibility: g > 0 ? "visible" : "hidden" });
      css(a.el, wipeStyle(t, a.r + 0.3, typeSeconds(a.el.textContent!.length)));
      const m = progress(t, a.r - 0.05, 0.25, "enter");
      css(a.miss as unknown as HTMLElement, { opacity: m, visibility: m > 0 ? "visible" : "hidden" });
    });
    css(view, { height: viewH(Math.min(MAX_BODY - 2, v.lines.length + grown)) });
    models.forEach((m, i) => {
      const inP = i === 0 ? progress(t, env.start, MOTION.enterBlock, "enter") : progress(t, m.r, 0.7, "draw");
      const outP = i + 1 < models.length ? progress(t, models[i + 1].r, 0.7, "draw") : 0;
      const x = i === 0 ? -outP * (width + 40) : (1 - inP) * (width + 40) - outP * (width + 40);
      // A model not on stage leaves the layout, so its ink never counts toward the settled frame's centre.
      const on = inP > 0 && outP < 1;
      css(m.el, { transform: `translateX(${x.toFixed(1)}px)`, opacity: i === 0 ? inP : 1, display: on ? "flex" : "none" });
    });
    caps.forEach((c, i) => {
      const x = i + 1 < caps.length ? capTimes[i + 1].t - MOTION.exit : Infinity;
      css(c, t < x ? wipeStyle(t, capTimes[i].t, typeSeconds(c.textContent!.length)) : outStyle(t, x));
    });
  };
  return sceneInsert(env, id, "grow", block, env.start, settle, cuedTimes(...addTimes, ...modelTimes, ...capTimes), paint, undefined, [{ t: env.start, el: card }, ...adds.map((a) => ({ t: a.r, el: a.row }))]);
}

// ---------- dispatch ----------

export const SCENE_TYPES = ["tree", "editor", "terminal", "stack", "sort", "fanout", "grow"] as const;
export const isSceneType = (t: string): t is SceneVisual["type"] => (SCENE_TYPES as readonly string[]).includes(t);

/** The phrases a scene builds on, for Page's cue planning (insertCues). */
export function sceneLabels(v: SceneVisual): string[] {
  switch (v.type) {
    case "tree": return v.items.map((it) => it.cue ?? it.name);
    case "editor": return (v.cues ?? []).filter((c): c is string => !!c);
    case "terminal": return v.turns.map((tu) => tu.cue).filter((c): c is string => !!c);
    case "stack": return v.stages.map((s) => s.cue).filter((c): c is string => !!c);
    case "sort": return v.summary.sections.flatMap((s) => s.items.map((it) => it.cue ?? it.text));
    case "fanout": return v.targets.map((x) => x.cue ?? x.label);
    case "grow": return v.adds.map((a) => a.cue).filter((c): c is string => !!c);
  }
}

export function sceneInsertOf(env: Env, id: string, v: SceneVisual): Insert {
  switch (v.type) {
    case "tree": return treeInsert(env, id, v);
    case "editor": return editorInsert(env, id, v);
    case "terminal": return terminalInsert(env, id, v);
    case "stack": return stackInsert(env, id, v);
    case "sort": return sortInsert(env, id, v);
    case "fanout": return fanoutInsert(env, id, v);
    case "grow": return growInsert(env, id, v);
  }
}

/**
 * Theme.ts — the video essay's design system as constants: the face roles, the default paper and dark palettes
 * (Config.json `colors` overrides them), the frame grid, the badge copy defaults (Config.json `badge` overrides them),
 * and the badge geometry Verify shares. References/Style.md describes this file and quotes its numbers literally.
 * Browser-safe: no node imports.
 */

// ---------- faces ----------

/**
 * Every face the composition sets, keyed by the id Config.json `fonts` maps to a font file. `family` is the internal
 * name the page registers the embedded file under (a role name, never the font's own name); `role` says what kind of
 * cut belongs there. Each id is its own embedded family, except that the three body-serif cuts share one family by
 * weight and style, so nothing is ever synthesized and a missing file can never quietly borrow a neighbour.
 */
export const FACES = {
  serif: { family: "Essay Serif", weight: 400, style: "normal", role: "body serif, regular" },
  serifBold: { family: "Essay Serif", weight: 700, style: "normal", role: "body serif, bold" },
  serifItalic: { family: "Essay Serif", weight: 400, style: "italic", role: "body serif, italic" },
  serifTabBold: { family: "Essay Serif Tab", weight: 700, style: "normal", role: "body serif with tabular lining figures, bold" },
  figures: { family: "Essay Figures", weight: 600, style: "normal", role: "display face for large figures, semibold" },
  sans: { family: "Essay Sans", weight: 400, style: "normal", role: "sans, regular" },
  sansBold: { family: "Essay Sans", weight: 700, style: "normal", role: "sans, bold" },
  caption: { family: "Essay Caption", weight: 400, style: "normal", role: "the site's caption face: captions, edge labels, sources, attributions" },
  sansTab: { family: "Essay Sans Tab", weight: 400, style: "normal", role: "sans with tabular figures" },
  caps: { family: "Essay Small Caps", weight: 400, style: "normal", role: "small-caps sans: lowercase source renders as small caps" },
  kicker: { family: "Essay Caps Tab", weight: 400, style: "normal", role: "condensed all-caps face with tabular figures" },
  kickerBold: { family: "Essay Caps", weight: 700, style: "normal", role: "condensed all-caps face, bold" },
  display: { family: "Essay Caps Narrow", weight: 400, style: "normal", role: "narrow all-caps display face for headings" },
  cite: { family: "Essay Caps Condensed", weight: 400, style: "normal", role: "condensed all-caps face for attributions" },
  quote: { family: "Essay Quote", weight: 400, style: "normal", role: "serif for quotations" },
  mono: { family: "Essay Mono", weight: 400, style: "normal", role: "monospace for code" },
} as const satisfies Record<string, { family: string; weight: number; style: "normal" | "italic"; role: string }>;
export type FaceId = keyof typeof FACES;
export const FACE_IDS = Object.keys(FACES) as FaceId[];
export const isFaceId = (v: string): v is FaceId => Object.prototype.hasOwnProperty.call(FACES, v);
/** A face as the page's font gate checks it: no file path, only what CSS resolves. */
export interface StagedFace { id: FaceId; family: string; weight: number; style: "normal" | "italic" }
export const stagedFaces = (): StagedFace[] => FACE_IDS.map((id) => ({ id, family: FACES[id].family, weight: FACES[id].weight, style: FACES[id].style }));

/** A CSS font-family value for a face: the embedded family alone, never a system fallback behind it. */
export const family = (id: FaceId): string => `"${FACES[id].family}"`;

/**
 * Type roles at 1080p. `tracking` is in em and `features` is the font-feature-settings value.
 * `house` names the role resolved from HyperFrames `TypeRoles.json`. Verify checks the
 * rendered face and case against that role.
 * `transform` is applied to the source text: "title" is Title Case (houseTitleCase), and nothing is ever set in all
 * lowercase. Code keeps its literal case.
 */
export type HouseRole = "display" | "kicker" | "body" | "caption" | "code" | "serif";
export interface TypeRole { face: FaceId; house: HouseRole; size: number; leading: number; tracking: number; features?: string; transform?: "uppercase" | "title" }
export const TYPE = {
  title: { face: "display", house: "display", size: 132, leading: 1.02, tracking: 0, transform: "title" },
  subtitle: { face: "sans", house: "body", size: 54, leading: 1.25, tracking: 0, transform: "title" },
  heading: { face: "display", house: "display", size: 80, leading: 1.05, tracking: 0, transform: "title" },
  sentence: { face: "sans", house: "body", size: 60, leading: 1.2, tracking: 0, transform: "title" },
  sentenceBold: { face: "sansBold", house: "body", size: 60, leading: 1.2, tracking: 0, transform: "title" },
  claim: { face: "sans", house: "body", size: 68, leading: 1.2, tracking: 0, transform: "title" },
  compareText: { face: "sans", house: "body", size: 68, leading: 1.2, tracking: 0, transform: "title" },
  hero: { face: "display", house: "display", size: 340, leading: 0.9, tracking: -0.01, features: '"lnum" 1, "tnum" 1', transform: "title" },
  figure: { face: "display", house: "display", size: 150, leading: 0.9, tracking: 0, features: '"lnum" 1, "tnum" 1', transform: "title" },
  tick: { face: "mono", house: "code", size: 40, leading: 1, tracking: 0, transform: "uppercase" },
  kicker: { face: "caps", house: "kicker", size: 40, leading: 1.1, tracking: 0.12, transform: "uppercase" },
  edge: { face: "caption", house: "caption", size: 46, leading: 1.05, tracking: 0.04, transform: "uppercase" },
  quote: { face: "quote", house: "serif", size: 67, leading: 1.3, tracking: 0, features: '"onum" 1' },
  quoteSmall: { face: "quote", house: "serif", size: 56, leading: 1.3, tracking: 0, features: '"onum" 1' },
  quoteGlyph: { face: "quote", house: "serif", size: 119, leading: 1, tracking: 0 },
  cite: { face: "caption", house: "caption", size: 46, leading: 1.1, tracking: 0.04, transform: "uppercase" },
  source: { face: "caption", house: "caption", size: 44, leading: 1.05, tracking: 0.04, transform: "uppercase" },
  code: { face: "mono", house: "code", size: 44, leading: 1.45, tracking: 0 },
  numeral: { face: "display", house: "display", size: 158, leading: 1, tracking: 0, features: '"lnum" 1', transform: "title" },
} as const satisfies Record<string, TypeRole>;

const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "if", "in", "nor", "of", "off", "on", "or", "per", "so", "the", "to", "up", "via", "vs", "yet"]);
/**
 * Title Case for the house "title" roles: every word capitalized except short function words that are neither first,
 * last nor after a colon or dash; a word that already carries a capital past its first letter (LifeOS, AI, GitHub) or a
 * digit keeps its spelling.
 */
export function houseTitleCase(s: string): string {
  const words = s.split(/(\s+)/);
  const real = words.map((w, i) => (/\S/.test(w) ? i : -1)).filter((i) => i >= 0);
  const first = real[0], last = real[real.length - 1];
  let afterBreak = false;
  return words.map((w, i) => {
    if (!/\S/.test(w)) return w;
    const lead = w.match(/^[^A-Za-z0-9]*/)![0];
    const core = w.slice(lead.length);
    const bare = core.replace(/[^A-Za-z'’]+$/, "").toLowerCase();
    const forceCap = i === first || i === last || afterBreak;
    afterBreak = /[:—–]$/.test(w) || w === "—" || w === "–";
    if (/[A-Z]/.test(core.slice(1)) || /\d/.test(core)) return w;
    if (!forceCap && SMALL_WORDS.has(bare)) return lead + core.toLowerCase();
    return lead + core.charAt(0).toUpperCase() + core.slice(1).toLowerCase();
  }).join("");
}
export type TypeName = keyof typeof TYPE;

// ---------- palette ----------

/**
 * The ink tokens (Style.md § Colour). Voice mode sets them on the capture's own paper (sampled at build); essay mode on
 * flat dark ground. Dimmed elements go to solid `secondary`, never to alpha. A frame carries at most one `accent`.
 */
export interface Ink { ground: string; ink: string; secondary: string; muted: string; rule: string; connector: string; accent: string; codeGround: string }
export type PaperInk = Omit<Ink, "ground" | "codeGround">;
/**
 * Every colour a render takes from config (Config.json `colors`, each key optional): `accent` is the brand colour (the
 * badge signals, the essay ring, the progress line, the thumbnail border, and what Verify's presence check measures);
 * `highlight` is the reading highlight, multiplied onto the paper, and the tint of highlighted code lines; `paper` is
 * the ground voice mode falls back to when a run has no post capture to sample; `paperInk` and `darkInk` are the ink
 * tokens on paper (voice) and on the dark ground (essay).
 */
export interface Palette { accent: string; highlight: string; paper: string; paperInk: PaperInk; darkInk: Ink }
/** The palette when Config.json sets no `colors`: neutral greys with a teal accent and a yellow marker. */
export const DEFAULT_PALETTE: Palette = {
  accent: "#0D9488",
  highlight: "#FACC15",
  paper: "#F3F1EA",
  paperInk: { ink: "#1C1B19", secondary: "#6B6A63", muted: "#7A776C", rule: "#B9B8AB", connector: "#2A2824", accent: "#0F766E" },
  darkInk: { ground: "#0C0C0D", ink: "#EDEDE8", secondary: "#9E9E98", muted: "#67675F", rule: "#3B3B38", connector: "#CFCFC9", accent: "#2DD4BF", codeGround: "#171717" },
};
const PAPER_INK_KEYS = ["ink", "secondary", "muted", "rule", "connector", "accent"] as const;
const DARK_INK_KEYS = ["ground", ...PAPER_INK_KEYS, "codeGround"] as const;
const HEX = /^#[0-9a-f]{6}$/i;

/**
 * Config.json `colors` merged over DEFAULT_PALETTE, every key optional. Each value must be `#rrggbb`; anything else
 * (a name, a short hex, an unknown key) is a config error, so a typo never renders in a fallback colour.
 */
export function resolvePalette(raw: unknown): Palette {
  if (raw === undefined || raw === null) return DEFAULT_PALETTE;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Config.json colors must be an object, got ${JSON.stringify(raw)}`);
  const problems: string[] = [];
  const pick = (from: Record<string, unknown>, keys: readonly string[], base: Record<string, string>, where: string): Record<string, string> => {
    const out = { ...base };
    for (const [k, v] of Object.entries(from)) {
      if (!keys.includes(k)) { problems.push(`${where}.${k} is not a colour key (keys: ${keys.join(", ")})`); continue; }
      if (typeof v !== "string" || !HEX.test(v.trim())) { problems.push(`${where}.${k} must be #rrggbb, got ${JSON.stringify(v)}`); continue; }
      out[k] = v.trim().toUpperCase();
    }
    return out;
  };
  const obj = (v: unknown, where: string): Record<string, unknown> => {
    if (v === undefined) return {};
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    problems.push(`${where} must be an object`);
    return {};
  };
  const { paperInk, darkInk, ...top } = raw as Record<string, unknown>;
  const flat = pick(top, ["accent", "highlight", "paper"], { accent: DEFAULT_PALETTE.accent, highlight: DEFAULT_PALETTE.highlight, paper: DEFAULT_PALETTE.paper }, "colors");
  const palette: Palette = {
    accent: flat.accent, highlight: flat.highlight, paper: flat.paper,
    paperInk: pick(obj(paperInk, "colors.paperInk"), PAPER_INK_KEYS, { ...DEFAULT_PALETTE.paperInk }, "colors.paperInk") as unknown as PaperInk,
    darkInk: pick(obj(darkInk, "colors.darkInk"), DARK_INK_KEYS, { ...DEFAULT_PALETTE.darkInk }, "colors.darkInk") as unknown as Ink,
  };
  if (problems.length) throw new Error(`Config.json colors:\n- ${problems.join("\n- ")}`);
  return palette;
}

/** The reading highlight's shape: its colour is the palette's `highlight`, at this opacity, multiplied onto the paper. */
export const HIGHLIGHT = { opacity: 0.3, radius: 4, padX: 8, padY: 4 } as const;
/** The code block's ground on paper: this many L* darker than the paper it sits on. */
export const CODE_GROUND_DARKEN = 4;

// ---------- frame ----------

export interface Rect { x: number; y: number; w: number; h: number }
export const FRAME = { w: 1920, h: 1080 } as const;
/** Graphics-safe box (SMPTE ST 2046-1 / EBU R95). */
export const SAFE: Rect = { x: 96, y: 54, w: 1728, h: 972 };
/** Twelve 104 px columns with 40 px gutters. */
export const GRID = { x0: 116, x1: 1804, width: 1688, col: 104, gutter: 40, columns: 12 } as const;
/** Where a block's ink centroid lands (the optical centre, a little above the geometric one), and how far it may sit from it. */
export const OPTICAL = { x: 960, y: 508, tolX: 38, tolY: 32 } as const;
/**
 * Badge avoidance by collision: a block that meets the keep-out first rises (at most `maxLift`, never above
 * `minTop`), then re-lays with its right extent `pad` left of the keep-out (x 1559 in voice mode). Never a reserved column.
 */
export const COLLISION = { pad: 24, maxLift: 32, minTop: 96 } as const;

/** Fill targets on the settled ink box, as fractions of GRID.width and SAFE.h: an insert owns its frame, never floats small in it. */
export const FILL = {
  stat: { heroCap: 0.21, height: 0.45 },
  compareNumeric: { width: 0.9 },
  compareText: { width: 0.85 },
  diagram: { width: 0.8, height: 0.4 },
  points: { either: 0.55 },
  quote: { measureMin: 1100, measureMax: 1400 },
  title: { width: 0.55 },
  race: { width: 0.85 },
  code: { width: 0.6 },
  capture: { width: 0.75, height: 0.8 },
} as const;

/**
 * Voice mode: the post column on screen. Body lands at up to `bodyPx`; the column plus `margin` image px each side fits
 * the safe width. Paper edges over the page: `topFade` is solid to its first y and clear by its second, so a line
 * leaving the top recedes rather than being sliced; `footFade` fades in from its first y and is solid from its second
 * down, so no page ink runs behind the badge; the page's own end fades to paper over `endRamp` px below its last
 * narrated line.
 *
 * Text must read crisp and enough of the post must be on screen, so the page is captured at 3 image px per CSS px (Capture.ts POST_CAPTURE_SCALE)
 * and `maxScale` 1 means the camera only ever shrinks page pixels, never enlarges them (Verify `readscale` fails a
 * run above it). The column is at most 1200 px wide, centred (right edge 1560, 1568 with the highlight pad). The byline
 * plate starts at x 1396, so the page fades to paper by `footFade` 844–878, solid from the plate's top edge: about 12
 * lines on screen, body text near 40 px. The spoken sentence rides the band 240–780, entering at 300.
 */
export const READ = { bodyPx: 40, column: 1200, margin: 64, band: [240, 780] as const, anchor: 300, topFade: [16, 110] as const, footFade: [844, 878] as const, endRamp: 24, maxScale: 1 } as const;

/**
 * The badge designs voice mode can wear (Config.json presenter.badge); each is a Presence variant. "byline" is the
 * default: a one-row plate bottom-right (portrait, the label as a kicker, the configured lines, the voice trace, the
 * credit band), drawn at frame scale in its own box. The card designs (a–e and "d-dark", the Strike tile on a
 * near-black tile, sharing D's rects) draw in a 360x400 design space scaled into the card box; they keep rendering for
 * runs that name them.
 */
export const BADGE_VARIANTS = ["byline", "a", "b", "c", "d", "e", "d-dark"] as const;
export type BadgeVariant = (typeof BADGE_VARIANTS)[number];
export const DEFAULT_BADGE: BadgeVariant = "byline";
/** The card designs: drawn in the 360x400 design space and scaled into VOICE_LAYOUT.badge.card. */
export const CARD_BADGES = ["a", "b", "c", "d", "e", "d-dark"] as const satisfies readonly BadgeVariant[];
export const isCardBadge = (v: BadgeVariant): boolean => v !== "byline";

export function isBadgeVariant(v: unknown): v is BadgeVariant {
  return typeof v === "string" && (BADGE_VARIANTS as readonly string[]).includes(v);
}

/**
 * The possessive the badge's read-by line uses for the author ("READ BY <READER> · <POSSESSIVE> AI"). Config.json
 * `possessive` sets it ("his", "her", "their"); unset means this neutral default. Lives here, with no node imports,
 * because the page (PagePresence) and the tools (Setup) both use it.
 */
export const DEFAULT_POSSESSIVE = "their";

/** A configured possessive, lowercased: one short word, or the default when unset. Anything else is a config error. */
export function normalizePossessive(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_POSSESSIVE;
  if (typeof raw !== "string" || !/^[A-Za-z]{2,6}$/.test(raw.trim())) {
    throw new Error(`Config.json possessive must be one short word such as "his", "her" or "their", got ${JSON.stringify(raw)}`);
  }
  return raw.trim().toLowerCase();
}

/**
 * The words a voice badge prints for one narrator, from Config.json `badge` (each key optional). `lines` are the
 * byline's one or two lines, set as written (no case transform) with `{LABEL}` replaced by the label in title case;
 * the voice trace sits after the last one. `header` is the strike tile's header band and `wordsLine` the card
 * designs' headline ({LABEL} filled, uppercased). `andNot` and `struck` are an optional claim the card designs draw
 * crossed out: unset (the default) means no strike is drawn anywhere. Lives here, with no node imports, because the page
 * (PagePresence) and the tools (Setup) both use it.
 */
export interface BadgeCopy { header: string; lines: string[]; andNot?: string; struck?: string; wordsLine: string }
/** The narrators a badge speaks for (Lib NARRATORS; repeated here because this file has no node imports). */
export type BadgeNarrator = "clone" | "recorded" | "da";
/** The generic lines per narrator when Config.json sets none: no name, no claim struck. */
export const DEFAULT_BADGE_LINES: Readonly<Record<BadgeNarrator, readonly string[]>> = {
  clone: ["Written by me.", "Read in my cloned voice."],
  recorded: ["Written by me.", "Read in my own voice."],
  da: ["Written by {LABEL}.", "Read by an AI voice."],
};
export const DEFAULT_BADGE_COPY: BadgeCopy = { header: "VIDEO ESSAY", lines: [...DEFAULT_BADGE_LINES.clone], wordsLine: "{LABEL}'S OWN WORDS" };
/** The longest badge copy line that still fits the narrowest design at its smallest fitted size. */
export const BADGE_COPY_MAX_CHARS = 24;
/** The byline holds this many lines (two rows beside the portrait). */
export const BADGE_MAX_LINES = 2;
const BADGE_KEYS = ["header", "lines", "recordedLines", "daLines", "andNot", "struck", "wordsLine"] as const;

/**
 * Config.json `badge` for one narrator's runs, over the defaults. `lines` is a list (a clone run's lines) or an object
 * keyed by narrator; `recordedLines` and `daLines` set the other narrators' lines. Every line is 1 to
 * BADGE_COPY_MAX_CHARS characters, at most BADGE_MAX_LINES of them; an empty, over-long or unknown entry is a config
 * error, so a typo never renders. An unset narrator (a run from before the narrator field) reads as recorded.
 */
export function resolveBadgeCopy(raw: unknown, narrator?: BadgeNarrator): BadgeCopy {
  const who: BadgeNarrator = narrator ?? "recorded";
  const lines: Record<BadgeNarrator, string[]> = { clone: [...DEFAULT_BADGE_LINES.clone], recorded: [...DEFAULT_BADGE_LINES.recorded], da: [...DEFAULT_BADGE_LINES.da] };
  const base: BadgeCopy = { header: DEFAULT_BADGE_COPY.header, lines: lines[who], wordsLine: DEFAULT_BADGE_COPY.wordsLine };
  if (raw === undefined || raw === null) return base;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Config.json badge must be an object, got ${JSON.stringify(raw)}`);
  const problems: string[] = [];
  const line = (v: unknown, where: string): string | undefined => {
    const text = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "";
    if (!text || text.length > BADGE_COPY_MAX_CHARS) { problems.push(`${where} must be 1 to ${BADGE_COPY_MAX_CHARS} characters, got ${JSON.stringify(v)}`); return undefined; }
    return text;
  };
  const list = (v: unknown, where: string): string[] | undefined => {
    if (!Array.isArray(v) || v.length < 1 || v.length > BADGE_MAX_LINES) { problems.push(`${where} must be a list of 1 to ${BADGE_MAX_LINES} lines, got ${JSON.stringify(v)}`); return undefined; }
    const out = v.map((x, i) => line(x, `${where}[${i}]`));
    return out.every((x): x is string => x !== undefined) ? out : undefined;
  };
  const out: BadgeCopy = { ...base };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(BADGE_KEYS as readonly string[]).includes(k)) { problems.push(`badge.${k} is not a badge key (keys: ${BADGE_KEYS.join(", ")})`); continue; }
    if (k === "lines") {
      if (Array.isArray(v)) { const l = list(v, "badge.lines"); if (l) lines.clone = l; continue; }
      if (!v || typeof v !== "object") { problems.push(`badge.lines must be a list of lines or an object keyed by narrator (clone, recorded, da), got ${JSON.stringify(v)}`); continue; }
      for (const [n, nv] of Object.entries(v as Record<string, unknown>)) {
        if (n !== "clone" && n !== "recorded" && n !== "da") { problems.push(`badge.lines.${n} is not a narrator (clone, recorded, da)`); continue; }
        const l = list(nv, `badge.lines.${n}`);
        if (l) lines[n] = l;
      }
      continue;
    }
    if (k === "recordedLines" || k === "daLines") { const l = list(v, `badge.${k}`); if (l) lines[k === "recordedLines" ? "recorded" : "da"] = l; continue; }
    const text = line(v, `badge.${k}`);
    if (text === undefined) continue;
    if (k === "wordsLine" && !text.includes("{LABEL}")) { problems.push(`badge.wordsLine must contain {LABEL}, got ${JSON.stringify(v)}`); continue; }
    if (k === "wordsLine") out.wordsLine = text.split("{LABEL}").map((s) => s.toUpperCase()).join("{LABEL}");
    else out[k as "header" | "andNot" | "struck"] = text.toUpperCase();
  }
  if (problems.length) throw new Error(`Config.json badge:\n- ${problems.join("\n- ")}`);
  out.lines = lines[who];
  return out;
}

/** Every narrator's copy, resolved: what the setup check runs, so a bad line for any narrator fails before a render. */
export const resolveAllBadgeCopy = (raw: unknown): Record<BadgeNarrator, BadgeCopy> =>
  ({ clone: resolveBadgeCopy(raw, "clone"), recorded: resolveBadgeCopy(raw, "recorded"), da: resolveBadgeCopy(raw, "da") });

/** A label as the byline's lines name it: title case ("ALEX" → "Alex"). */
export const labelWord = (label: string): string => label.trim().toLowerCase().replace(/(^|[\s'-])([a-z])/g, (_m: string, a: string, b: string) => a + b.toUpperCase());
/** The byline lines with {LABEL} filled. */
export const bylineLines = (copy: BadgeCopy, label: string): string[] => copy.lines.map((l) => l.split("{LABEL}").join(labelWord(label)));

/**
 * The author reads their own words: the DA reads a post the DA wrote (badge label and reader name the same). Lives here,
 * with no node imports, because the page (PagePresence) and the tools (Describe) both decide on it.
 */
export const isSelfRead = (label: string | undefined, reader: string | undefined): boolean =>
  !!label?.trim() && !!reader?.trim() && label.trim().toUpperCase() === reader.trim().toUpperCase();

/**
 * The ground each design's credit sits on. B's credit band sits on its dark glass; dark D's on its near-black tile. The
 * byline follows the frame's ground (BYLINE skins); on the paper voice runs read on, light.
 */
export const BADGE_GROUND: Record<BadgeVariant, "light" | "dark"> = { byline: "light", a: "light", b: "dark", c: "light", d: "light", e: "light", "d-dark": "dark" };

/** The plate fill both lower plates (the byline and the disclaimer) take on a paper ground. */
export const PLATE_PAPER = "#F1EBDD";
/** The foot line both plates stand on: their bottom edge, the graphics-safe bottom. */
export const PLATE_FOOT = 1026;

/**
 * The byline (Style.md § Badge), frame px at 1080p. Its plate is VOICE_LAYOUT.badge.box with signals.byline and
 * credits.byline; the rects here are plate-local. `trace`: 13 bars 2 px wide on a 5 px pitch, height floor + rise ×
 * level, release smoothing with time constant `release` s. `fade` is the skin cross-fade at a ground change.
 * `creditRule` is the credit band's top rule per skin. A wide line steps down 1 px at a time to `line.min`.
 */
export const BYLINE = {
  radius: 6,
  portrait: { x: 12, y: 12, w: 124, h: 124, radius: 4 },
  kicker: { x: 156, y: 19, w: 259, h: 20, size: 17, leading: 20, tracking: 0.16 },
  lines: [{ x: 156, y: 45, w: 259, h: 31 }, { x: 156, y: 76, w: 259, h: 31 }] as readonly Rect[],
  line: { size: 27, leading: 31, min: 22, traceGap: 12 },
  trace: { bars: 13, barW: 2, pitch: 5, rx: 1, floor: 3, rise: 19, gain: 9, release: 0.12 },
  credit: { size: 15, leading: 18, tracking: 0.12, padTop: 7 },
  creditRule: { paper: "#CFC8B8", dark: "#2C2A34" },
  fade: 0.3,
} as const;

/** The channel mark (Compose.ts index.html): bottom-left, 32 px in, 72 px tall and at most 160 px wide. */
export const CORNER_LOGO_RECT: Rect = { x: 32, y: FRAME.h - 32 - 72, w: 160, h: 72 };
export const CORNER_LOGO_OPACITY = 0.6;

/**
 * Voice-mode frame geometry (1920x1080). The post page fills the frame with no browser chrome. The presenter's badge floats over it in `box`, bottom-right; every variant
 * draws inside that box. Each variant's audio signal lives in `signals[variant]` (badge-local pixels, clear of
 * the portrait and of any text colour the measure would count), painted in `color`: PagePresence.ts places the
 * signal from these numbers and Verify.ts crops exactly this rect, so the render and the check cannot drift.
 * `credits[variant]` is the band (badge-local, clear of the signal) that carries the DA's read-by line on DA-read runs
 * and the design's own footer line on recorded runs; on clone runs it stays empty (no vendor credit, PagePresence creditContent).
 * `clearance` is the air kept between the highlighted sentence and the badge's top edge.
 */
export const VOICE_LAYOUT = {
  badge: {
    /**
     * The default design's plate (the byline), at frame scale: right edge 1824, bottom PLATE_FOOT. KEEP_OUT derives from
     * this box. `signals.byline` and `credits.byline` are plate-local pixels at scale 1.
     */
    scale: 1,
    box: { x: 1396, y: 878, w: 428, h: 148 } as Rect,
    /**
     * The card designs (a–e, d-dark) draw in a 360x400 design space scaled by `card.scale` into `card.box`, anchored at
     * the frame's bottom-right (right edge 1888, bottom 1048); their `signals` and `credits` are design-space pixels.
     */
    card: { scale: 0.78, box: { x: 1888 - Math.round(360 * 0.78), y: 1048 - Math.round(400 * 0.78), w: Math.round(360 * 0.78), h: Math.round(400 * 0.78) } as Rect },
    clearance: 28,
    signals: {
      byline: { x: 353, y: 82, w: 62, h: 22 },
      a: { x: 30, y: 280, w: 300, h: 40 },
      b: { x: 312, y: 70, w: 36, h: 164 },
      c: { x: 46, y: 226, w: 268, h: 34 },
      d: { x: 30, y: 296, w: 300, h: 30 },
      e: { x: 22, y: 294, w: 312, h: 38 },
      "d-dark": { x: 30, y: 296, w: 300, h: 30 },
    } as Record<BadgeVariant, Rect>,
    credits: {
      byline: { x: 156, y: 116, w: 259, h: 26 },
      a: { x: 30, y: 326, w: 300, h: 48 },
      b: { x: 12, y: 244, w: 336, h: 48 },
      c: { x: 30, y: 322, w: 300, h: 48 },
      d: { x: 16, y: 334, w: 328, h: 48 },
      e: { x: 18, y: 342, w: 316, h: 48 },
      "d-dark": { x: 16, y: 334, w: 328, h: 48 },
    } as Record<BadgeVariant, Rect>,
  },
} as const;

/** A card design's credit band unit: every card's band (VOICE_LAYOUT.badge.credits) is 3 × this tall. */
export const CREDIT_BAND_UNIT = 16;

/**
 * The disclaimer a voice run opens on (Style.md § Disclaimer lower-third): one line on an opaque plate, bottom-centre,
 * standing on PLATE_FOOT. The run's configured text (Config.json `disclaimer.<narrator>`, required for a clone run,
 * optional for the others) is set exactly as written, in the house serif role (sentence case, regular weight only): the
 * run-in head up to and including the first ": " in `headFace` (the serif italic), the tail in `tailFace` (the serif
 * regular; no colon, the whole text is tail), at `size` px, measured in the face each run draws in; the plate is `padL` + mark + `gap` + text + `padR` wide, centred on `centreX`, at most
 * `maxW`. Too wide, the type steps down `step` px to `minSize`, then sets two balanced lines (`two`).
 *
 * Whole on frame 0 with no entrance, held to `hold` s; then the ink lifts (`inkLift` s, rising `rise` px) and the
 * paper goes (`paperDelay` after the hold, over `paperOut` s) on `curve`, hidden from `hold + exit`. It is an overlay:
 * the narration, word timings, page, highlight and every beat keep their times underneath it.
 *
 * The mark is drawn, never a glyph: a `disc` circle in a `box`-unit square with a `tick` stroke through `check`
 * (stroke `stroke` units, round caps and joins), `mark` px across. The same green on both skins clears 3:1 on each
 * plate and on both raw grounds. `maxChars` bounds the configured text.
 */
export const DISCLAIMER = {
  hold: 4.5,
  inkLift: 0.3,
  rise: 6,
  paperDelay: 4 / 30,
  paperOut: 14 / 30,
  exit: 18 / 30,
  curve: [0.4, 0, 0.2, 1] as const,
  size: 32,
  minSize: 26,
  step: 2,
  two: { size: 30, leading: 34, h: 104 },
  h: 80,
  padL: 18,
  padR: 30,
  gap: 16,
  padTop: 2,
  radius: 6,
  centreX: 960,
  maxW: 776,
  mark: 44,
  box: 100,
  check: [[29, 52], [44, 67], [72, 36]] as readonly (readonly [number, number])[],
  stroke: 9,
  disc: "#178A43",
  tick: "#FFFDF7",
  maxChars: 80,
  headFace: "serifItalic",
  tailFace: "serif",
} as const satisfies { headFace: FaceId; tailFace: FaceId } & Record<string, unknown>;

/** The widest, tallest plate the disclaimer can draw: the fit rule's limit, centred on x 960 and standing on PLATE_FOOT. */
export const DISCLAIMER_PLATE_MAX: Rect = { x: DISCLAIMER.centreX - DISCLAIMER.maxW / 2, y: PLATE_FOOT - DISCLAIMER.two.h, w: DISCLAIMER.maxW, h: DISCLAIMER.two.h };

/**
 * The disclaimer keep-out D for scenes and inserts: the largest plate grown by COLLISION.pad, clipped to SAFE (ink may
 * not leave SAFE anyway). It is reserved over disclaimerWindow only; backgrounds may run under it. It never meets
 * KEEP_OUT or CORNER_LOGO_RECT (Disclaimer.test.ts).
 */
export const DISCLAIMER_ZONE: Rect = (() => {
  const p = DISCLAIMER_PLATE_MAX, pad = COLLISION.pad;
  const y = p.y - pad;
  return { x: p.x - pad, y, w: p.w + 2 * pad, h: SAFE.y + SAFE.h - y };
})();

/**
 * When the disclaimer is on screen, in composition seconds: from frame 0 to the hold plus its exit. The hold is cut
 * short only when the whole composition is shorter, so the plate is still gone before the last frame.
 */
export function disclaimerWindow(totalSeconds: number): { from: 0; to: number } {
  const hold = Math.max(0, Math.min(DISCLAIMER.hold, totalSeconds - DISCLAIMER.exit));
  return { from: 0, to: hold + DISCLAIMER.exit };
}

/** Where a variant draws: the byline's plate at scale 1, or the card box with its design-space scale. */
export function badgeGeometry(variant: BadgeVariant): { box: Rect; scale: number } {
  const b = VOICE_LAYOUT.badge;
  return isCardBadge(variant) ? { box: b.card.box, scale: b.card.scale } : { box: b.box, scale: b.scale };
}

/** A variant's signal rect in frame pixels. */
export function badgeSignalRect(variant: BadgeVariant): Rect {
  const { box, scale } = badgeGeometry(variant);
  const s = VOICE_LAYOUT.badge.signals[variant];
  return { x: Math.round(box.x + s.x * scale), y: Math.round(box.y + s.y * scale), w: Math.round(s.w * scale), h: Math.round(s.h * scale) };
}


/** The badge keep-out K: the badge box grown by COLLISION.pad, to the frame's edge. No insert ink meets it. */
export const KEEP_OUT: Rect = (() => {
  const b = VOICE_LAYOUT.badge.box;
  const x = b.x - COLLISION.pad, y = b.y - COLLISION.pad;
  return { x, y, w: FRAME.w - x, h: FRAME.h - y };
})();

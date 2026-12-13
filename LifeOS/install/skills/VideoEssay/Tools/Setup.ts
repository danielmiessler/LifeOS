#!/usr/bin/env bun
/**
 * Setup.ts — one-time (idempotent) preparation of the essay composition (rendered on HyperFrames).
 *
 *   bun Setup.ts [--check]
 *
 * Installs the Tools dependencies (shiki), checks that every configured face is on disk, and provisions the pinned
 * HyperFrames CLI and its headless browser through the shared seam (LIFEOS/TOOLS/HyperFrames). Fonts and the avatar
 * come from the user zone via CUSTOMIZATIONS/SKILLS/VideoEssay/Config.json:
 *   { "fonts": { "<face id>": "<path.otf>", … one per Theme FACES id }, "avatar": "<path.png>",
 *     "presenter": { "avatar": "<path.png|.jpg>", "label": "<NAME>", "badge": "byline" | "a".."e" | "d-dark" }, "possessive": "his" | "her" | "their",
 *     "narrators": { "da": { "avatar": "<path.png>", "label": "<NAME>", "reader": "<DA NAME>", "badge": "...", "seed": 1, "takes": 3 } },
 *     "colors": { "accent": "#rrggbb", … Theme Palette keys }, "badge": { "lines": ["…", "…"], "recordedLines": ["…"], "daLines": ["…"] },
 *     "disclaimer": { "clone": "…", "da": "…", "recorded": "…" } }
 * Font files are never copied: Compose embeds each one straight from its configured path as a data URI, so no font file
 * lands in either git repo. A missing face is an error, never a fallback. `presenter` is voice mode's
 * corner: the author's portrait and label in place of the DA's. `narrators.da` is the corner and the take
 * settings of a run the DA reads aloud (run.json narrator "da"); every field is optional.
 */
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadLifeosConfig, lifeosUserDir, PRINCIPAL_VOICE_DEFAULT_TAKES, PRINCIPAL_VOICE_MAX_TAKES } from "../../../LIFEOS/TOOLS/LifeosConfig.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { ensureInstalled } from "../../../LIFEOS/TOOLS/HyperFrames/HyperFrames.ts";
import { compositionDir, configuredFaces, hasFlag, isNarrator, loadPalette, loadSkillConfig, NARRATORS, publicDir, resolveConfigPath, skipParagraphPatterns, type Narrator, type SkillConfig } from "./Lib.ts";
import { BADGE_VARIANTS, DEFAULT_BADGE, DISCLAIMER, isBadgeVariant, normalizePossessive, resolveAllBadgeCopy, type BadgeVariant } from "./Theme.ts";

export const loadConfig = loadSkillConfig;

/** The user-zone directory that holds Config.json; relative paths in the config resolve against it. */
export function skillConfigDir(): string {
  return join(lifeosUserDir(), "CUSTOMIZATIONS", "SKILLS", "VideoEssay");
}

export function avatarPath(cfg: SkillConfig = loadConfig()): string {
  return cfg.avatar ? configPath(cfg.avatar) : join(lifeosUserDir(), "DIGITAL_ASSISTANT", "DA_IDENTITY_AVATAR.png");
}

/** The channel mark drawn bottom-left on every video (Config.json cornerLogo), or undefined when none is configured. */
export function cornerLogoPath(cfg: SkillConfig = loadConfig()): string | undefined {
  return cfg.cornerLogo ? configPath(cfg.cornerLogo) : undefined;
}

/** A config path as written, through the one resolver the fonts use: "~/" expands, absolute kept, relative resolved against the config dir. */
function configPath(p: string): string {
  return resolveConfigPath(p, skillConfigDir());
}

/** The first word of the user's name (LIFEOS_CONFIG `principal.name`), uppercased: the label when none is configured. */
const firstNameLabel = (name: string): string => name.trim().split(/\s+/)[0].toUpperCase();

/** Voice mode's corner: who is reading, and which badge design the author wears. */
export interface Presenter { avatar: string; label: string; badge: BadgeVariant }
type PresenterConfig = SkillConfig & { presenter?: { avatar?: string; label?: string; badge?: unknown } };

/** A portrait file the page can draw: a PNG or a JPEG (Chrome reads either, whatever the staged name). */
export const PORTRAIT_FILE = /\.(png|jpe?g)$/i;

/**
 * The author's portrait and label, from Config.json `presenter`. The avatar (a .png or .jpg) may be relative to the
 * config dir. The label falls back to the first name of LIFEOS_CONFIG `principal.name`, uppercased; the skill
 * tree never carries a name. Undefined when no portrait is configured.
 */
export function presenterConfig(cfg: PresenterConfig = loadConfig(), principalName: () => string = () => loadLifeosConfig().principal.name): Presenter | undefined {
  const avatar = cfg.presenter?.avatar;
  if (!avatar) return undefined;
  if (!PORTRAIT_FILE.test(avatar)) throw new Error(`Config.json presenter.avatar must be a .png or .jpg portrait, got ${JSON.stringify(avatar)}`);
  const label = cfg.presenter?.label?.trim() || firstNameLabel(principalName());
  if (!label) throw new Error("presenter label resolved empty: set Config.json presenter.label or LIFEOS_CONFIG principal.name");
  const badge = cfg.presenter?.badge ?? DEFAULT_BADGE;
  if (!isBadgeVariant(badge)) throw new Error(`Config.json presenter.badge must be one of ${BADGE_VARIANTS.join(", ")}, got ${JSON.stringify(badge)}`);
  return { avatar: configPath(avatar), label, badge };
}

/**
 * A run the DA reads aloud (run.json narrator "da"): its corner and its take settings. `label` is still the author,
 * because the words are the author's; `reader` is the DA, named on the badge's read-by line, with `possessive`
 * (Config.json `possessive`, default "their") saying whose AI it is; `seed` and `takes` drive the
 * best-of-N read, because the DA's presenter voice profile carries no seed of its own.
 */
export interface DaNarrator extends Presenter { reader: string; possessive: string; seed: number; takes: number }
/** The base seed of a DA read when Config.json narrators.da.seed is unset; take i reads on seed + i. */
export const DA_NARRATOR_DEFAULT_SEED = 1;
type DaNarratorConfig = PresenterConfig & { narrators?: { da?: { avatar?: string; label?: string; reader?: string; badge?: unknown; seed?: unknown; takes?: unknown } } };
export interface Identity { principalName: string; daName: string }
const liveIdentity = (): Identity => { const c = loadLifeosConfig(); return { principalName: c.principal.name, daName: c.da.displayName ?? c.da.name }; };

/**
 * Config.json `narrators.da`, every field optional: the portrait falls back to the DA avatar (Config `avatar`, then
 * the identity default), the author label to `presenter.label` and then the first word of `principal.name`, the reader to the
 * DA's display name from LIFEOS_CONFIG, the badge to `presenter.badge`, the seed to DA_NARRATOR_DEFAULT_SEED and the
 * take count to the clone's default, the possessive to Config.json `possessive` (default "their"). Names come from config, never from the skill tree. Throws on an unknown badge,
 * a seed outside the voice synthesizer's range, or a take count outside [1, max].
 */
export function daNarratorConfig(cfg: DaNarratorConfig = loadConfig(), identity: () => Identity = liveIdentity): DaNarrator {
  const da = cfg.narrators?.da ?? {};
  const avatar = da.avatar ? configPath(da.avatar) : avatarPath(cfg);
  const configuredLabel = da.label?.trim() || cfg.presenter?.label?.trim();
  const configuredReader = da.reader?.trim();
  const who = configuredLabel && configuredReader ? undefined : identity();
  const label = configuredLabel || firstNameLabel(who!.principalName);
  const reader = (configuredReader || who!.daName.trim()).toUpperCase();
  if (!label || !reader) throw new Error("DA narrator label or reader resolved empty: set Config.json narrators.da.label/reader or LIFEOS_CONFIG principal.name / da.name");
  const badge = da.badge ?? cfg.presenter?.badge ?? DEFAULT_BADGE;
  if (!isBadgeVariant(badge)) throw new Error(`Config.json narrators.da.badge must be one of ${BADGE_VARIANTS.join(", ")}, got ${JSON.stringify(badge)}`);
  // Badge C is the stamp that reads "100% HUMAN" on a real recording (a clone run reads "AI CLONE"); a DA-read run is refused the design.
  if (badge === "c") throw new Error(`badge "c" prints 100% HUMAN and cannot be used for DA narration: set Config.json narrators.da.badge (or presenter.badge) to one of ${BADGE_VARIANTS.filter((v) => v !== "c").join(", ")}`);
  const seed = da.seed ?? DA_NARRATOR_DEFAULT_SEED;
  if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error(`Config.json narrators.da.seed must be an integer in [0, 4294967295], got ${JSON.stringify(seed)}`);
  const takes = da.takes ?? PRINCIPAL_VOICE_DEFAULT_TAKES;
  if (typeof takes !== "number" || !Number.isInteger(takes) || takes < 1 || takes > PRINCIPAL_VOICE_MAX_TAKES) throw new Error(`Config.json narrators.da.takes must be an integer in [1, ${PRINCIPAL_VOICE_MAX_TAKES}], got ${JSON.stringify(takes)}`);
  return { avatar, label, reader, possessive: normalizePossessive(cfg.possessive), badge, seed, takes };
}

/** The disclaimer card's text per narrator (Config.json `disclaimer`): each a template that may use {LABEL}, every key optional. */
export type Disclaimers = Partial<Record<Narrator, string>>;

/**
 * Config.json `disclaimer`, validated: an object whose keys are narrators (recorded, clone, da), each a non-empty line of
 * at most Theme DISCLAIMER.maxChars characters (whitespace collapsed). There is no default text: an unset key means that
 * narrator's runs open on no card (a clone run is then refused at ingest and at build, runDisclaimer). Anything else is a config error.
 */
export function resolveDisclaimers(raw: unknown): Disclaimers {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Config.json disclaimer must be an object keyed by narrator (${NARRATORS.join(", ")}), got ${JSON.stringify(raw)}`);
  const out: Disclaimers = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isNarrator(k)) { problems.push(`disclaimer.${k} is not a narrator (narrators: ${NARRATORS.join(", ")})`); continue; }
    const text = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : "";
    if (!text || text.length > DISCLAIMER.maxChars) { problems.push(`disclaimer.${k} must be 1 to ${DISCLAIMER.maxChars} characters, got ${JSON.stringify(v)}`); continue; }
    out[k] = text;
  }
  if (problems.length) throw new Error(`Config.json disclaimer:\n- ${problems.join("\n- ")}`);
  return out;
}

/** The disclaimer texts from Config.json. Throws on a malformed entry. */
export function loadDisclaimers(cfg: SkillConfig = loadConfig()): Disclaimers {
  return resolveDisclaimers(cfg.disclaimer);
}

/**
 * The text a voice run's disclaimer card shows: the narrator's configured template with {LABEL} replaced by the badge
 * label, or undefined when that narrator has none (recorded and DA runs open on the page as before). A clone run always
 * opens on the card, so a clone run with no Config.json `disclaimer.clone` is refused before anything is staged.
 */
export function runDisclaimer(narrator: Narrator | undefined, label: string, disclaimers: Disclaimers): string | undefined {
  invariant(narrator !== "clone" || disclaimers.clone !== undefined, "a clone-narrated voice run opens on its disclaimer card, and Config.json disclaimer.clone is not set: add the card's text there (LIFEOS/USER/CUSTOMIZATIONS/SKILLS/VideoEssay/Config.json, Setup.md field table)");
  const template = narrator ? disclaimers[narrator] : undefined;
  if (template === undefined) return undefined;
  const text = template.split("{LABEL}").join(label.trim());
  if (text.length > DISCLAIMER.maxChars) throw new Error(`Config.json disclaimer.${narrator} is ${text.length} characters once {LABEL} is filled in, over the ${DISCLAIMER.maxChars} the card holds`);
  return text;
}

async function sh(cmd: string[], cwd: string): Promise<void> {
  const p = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  const code = await p.exited;
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed (${code})`);
}

function portraitStat(path: string) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? stat : undefined;
}

/** A PNG's or JPEG's pixel size, read from its header (PNG IHDR, JPEG start-of-frame); undefined for any other bytes. */
export function imageSize(bytes: Uint8Array): { w: number; h: number } | undefined {
  const be16 = (i: number) => (bytes[i] << 8) | bytes[i + 1];
  const be32 = (i: number) => ((bytes[i] << 24) >>> 0) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3];
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { w: be32(16), h: be32(20) };
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC), carry the frame size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { w: be16(i + 7), h: be16(i + 5) };
    i += 2 + be16(i + 2);
  }
  return undefined;
}

/** The smallest side a portrait may have, and the aspect range it must sit in (the badge draws it square, object-fit cover). */
export const PORTRAIT_MIN_PX = 256;
export const PORTRAIT_ASPECT = [0.8, 1.25] as const;

/** Why a portrait file cannot be drawn on the badge, or undefined when it can: missing, unreadable, too small or too far from square. */
export function portraitProblem(path: string, label: string): string | undefined {
  if (!portraitStat(path)) return `${label} file not found: ${path}`;
  if (!PORTRAIT_FILE.test(path)) return `${label} must be a .png or .jpg: ${path}`;
  const size = imageSize(new Uint8Array(readFileSync(path)));
  if (!size) return `${label} is not a readable PNG or JPEG: ${path}`;
  if (size.w < PORTRAIT_MIN_PX || size.h < PORTRAIT_MIN_PX) return `${label} is ${size.w}x${size.h}, under the ${PORTRAIT_MIN_PX} px a side the badge needs: ${path}`;
  const aspect = size.w / size.h;
  if (aspect < PORTRAIT_ASPECT[0] || aspect > PORTRAIT_ASPECT[1]) return `${label} is ${size.w}x${size.h} (aspect ${aspect.toFixed(2)}), outside ${PORTRAIT_ASPECT[0]}–${PORTRAIT_ASPECT[1]}: crop it nearer square: ${path}`;
  return undefined;
}

const MISSING_MAGICK = "ImageMagick (magick) is required. Install it as described in skills/VideoEssay/Setup.md.";

/** A cut-out of the avatar for the thumbnail (cached in the gitignored public/). Opaque avatars go through rembg once. */
export async function ensureAvatarCut(src: string = avatarPath(), outName = "avatar-cut.png"): Promise<string> {
  const portrait = portraitStat(src);
  if (!portrait) throw new Error(`DA avatar file not found: ${src}. Set Config.json avatar or provide the default portrait.`);
  const out = join(publicDir(), outName);
  const cut = portraitStat(out);
  if (cut && cut.mtimeMs >= portrait.mtimeMs) return out;
  const magick = Bun.which("magick");
  if (!magick) throw new Error(MISSING_MAGICK);
  const probe = Bun.spawn([magick, src, "-format", "%[opaque]", "info:"], { stdout: "pipe", stderr: "ignore" });
  const [code, opacity] = await Promise.all([probe.exited, new Response(probe.stdout).text()]);
  if (code !== 0) throw new Error(`ImageMagick could not read DA avatar ${src} (exit ${code})`);
  const opaque = opacity.trim() === "True";
  if (!opaque) { copyFileSync(src, out); return out; }
  await removeBackground(src, out);
  return out;
}

/**
 * Cuts the background out of `src` into `out` with the optional rembg tool. A missing tool (Bun.spawn throws ENOENT
 * before any exit code exists) or a failed run falls back to a copy of the opaque image, so the thumbnail still renders.
 * Returns true when a real cut-out was written. `bin` is injectable so tests can name a tool that is not installed.
 */
export async function removeBackground(src: string, out: string, bin = "rembg"): Promise<boolean> {
  let code = 1;
  try {
    const p = Bun.spawn([bin, "i", src, out], { stdout: "ignore", stderr: "pipe" });
    code = await p.exited;
  } catch {
    code = -1;
  }
  if (code === 0 && existsSync(out)) return true;
  console.warn(`${bin} unavailable or failed; thumbnail uses the opaque avatar`);
  copyFileSync(src, out);
  return false;
}

export async function setup(opts: { check?: boolean } = {}): Promise<{ fonts: string[] }> {
  const comp = compositionDir();
  // Throws naming every missing face or file: there is no system fallback to degrade to.
  const cfg = loadConfig();
  const faces = configuredFaces(cfg);
  // Throw on a malformed colour, badge line (any narrator's) or skip pattern before anything installs or renders.
  loadPalette(cfg);
  resolveAllBadgeCopy(cfg.badge);
  const disclaimers = loadDisclaimers(cfg);
  skipParagraphPatterns(cfg);
  const avatar = avatarPath(cfg);
  const presenter = presenterConfig(cfg);
  const daNarrator = daNarratorConfig(cfg);
  const portraits = [{ path: avatar, label: "DA avatar" }];
  if (presenter) portraits.push({ path: presenter.avatar, label: "Presenter avatar" });
  if (daNarrator.avatar !== avatar) portraits.push({ path: daNarrator.avatar, label: "DA narrator avatar" });
  const problems = portraits.map(({ path, label }) => portraitProblem(path, label)).filter((p): p is string => p !== undefined);
  const dependenciesInstalled = existsSync(join(comp, "node_modules", "shiki"));
  if (opts.check && !dependenciesInstalled) problems.push("Tools dependencies not installed. Run Setup.ts without --check to install them.");
  if (!Bun.which("magick")) problems.push(MISSING_MAGICK);
  // The clone voice is set up but its card has no text: every clone run would be refused at ingest (runDisclaimer). With
  // no readable LIFEOS_CONFIG there is no clone voice to check here (essay and DA runs need none); Ingest still refuses.
  const cloneVoice = (() => { try { return Boolean(loadLifeosConfig().principal.voice); } catch { return false; } })();
  if (cloneVoice && !disclaimers.clone) problems.push("Config.json disclaimer.clone is not set, and the clone voice ([principal.voice] in LIFEOS_CONFIG.toml) is: a clone run opens on its disclaimer card and is refused without its text (Setup.md field table).");
  if (problems.length) throw new Error(problems.join("\n"));

  if (!opts.check) {
    if (!dependenciesInstalled) await sh(["bun", "install"], comp);
    await ensureInstalled();
    await ensureAvatarCut();
  }
  const presenterState = presenter?.label ?? "not configured (voice mode unavailable)";
  console.log(`✓ composition ready · fonts: ${faces.length} faces · avatar: found · presenter: ${presenterState} · DA narrator: ${daNarrator.reader} reads ${daNarrator.label}'s words`);
  return { fonts: faces.map((f) => f.id) };
}

if (import.meta.main) {
  try {
    await setup({ check: hasFlag(process.argv.slice(2), "--check") });
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

#!/usr/bin/env bun
/**
 * @version 1.0.3.23
 * LifeosConfig.ts — typed user-config loader.
 *
 * The INTERFACE between SYSTEM code (this file ships in every LifeOS release) and
 * USER data (the actual values, sourced from LIFEOS/USER/CONFIG/LIFEOS_CONFIG.toml).
 *
 * Doctrine: system code reads identity, voice IDs, integration credentials,
 * and path roots through `loadLifeosConfig()`. No system file directly opens
 * any file under LIFEOS/USER/ for these values — the path-rooting happens here.
 *
 * Format decision (ISC-56.1): TOML.
 *   - Zero new dependencies (Bun 1.3+ native TOML via require()).
 *   - Human-editable with sections, comments, multi-line strings.
 *   - PULSE.user.toml already in user-config dir as precedent.
 *
 * See: LIFEOS/DOCUMENTATION/SystemUserBoundary.md § "The four allowed access patterns".
 */

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { getLifeosDir } from "./Paths";   // the one resolver for install roots (public issue #1665, @rogdex24)
import { homedir } from "node:os";
import { invariant } from "./Invariant";

// Expand leading `~` (and `~/`) to the user's home directory. node:fs APIs do
// not expand tildes, so any path returned from this loader must be absolute.
function expandHome(p: string): string {
  if (!p) return p;
  if (p === "~") return DEFAULT_HOME;
  if (p.startsWith("~/")) return resolve(DEFAULT_HOME, p.slice(2));
  return p;
}

// ─────────── Types ───────────

export interface LifeosPrincipal {
  name: string;
  pronunciation?: string;
  timezone: string;
  hometown?: string;
  voiceCloneId?: string;
  // ISO 4217 code (e.g. "JPY", "EUR"). Optional — consumers (currently just
  // Pulse's Finances tab) default to "USD" when unset, so existing TOML files
  // need no edit.
  // ported from public PR #1777, @takanorinishida
  currency?: string;
  /** [principal.voice]: the one synthesis profile for the principal's voice clone. The voice id lives in env, never here. */
  voice?: LifeosPrincipalVoice;
  /** `confirmed = true`: `name` is the principal's real answer even though it equals the scaffold default. Public PR #2577, @JuckZ. */
  confirmed?: boolean;
}

/** Every field is required once the table exists: a partial profile is exactly the per-tool drift it replaces. */
export interface LifeosPrincipalVoice {
  modelId: string;
  stability: number;
  similarityBoost: number;
  style: number;
  useSpeakerBoost: boolean;
  /** ElevenLabs `seed`: an integer in [0, 4294967295] for best-effort deterministic sampling. */
  seed: number;
  /** Candidate takes per clone read (`takes`, default 3): each on its own seed, the steadiest kept. An integer in [1, 10]. */
  takes: number;
  /** A pace direction ElevenTTS performs on every paragraph in this voice (`pace`), e.g. "speaking a little faster". Optional: v4 ignores speed, so pace is performed, never stretched. */
  pace?: string;
  /** The line a long read in this cloned voice opens with (`disclosure`): the words are the principal's, the voice is an AI version of theirs. Optional. */
  disclosure?: string;
}

export interface LifeosVoiceSettings {
  /** The ElevenLabs voice id (`voice_id`) this profile speaks in, or "" when the profile names none (that voice is off). Callers also pass it to pick the profile. */
  voiceId: string;
  voiceName?: string;
  /** Playback gain, 0–1. ElevenLabs audio already peaks near full scale, so anything above 1.0 clips (2026-10-29). */
  volume?: number;
  /** ElevenLabs voice_settings; unset fields take the API defaults. */
  stability?: number;
  similarityBoost?: number;
  style?: number;
  useSpeakerBoost?: boolean;
  /** How this voice is delivered (`pace`): `<register> | untagged: <manner>`. The register rides on every line's opening direction, the manner only on lines with no direction of its own (ElevenPace.parsePace). v4 ignores speed, so pace is performed, never stretched (2026-10-29). */
  pace?: string;
}

export interface LifeosDa {
  name: string;
  fullName?: string;
  displayName?: string;
  color?: string;
  /** Every [da.voices.*] section, normalized. `main` is always present (its voiceId is "" when no voice is set); other profiles (presenter, …) are optional. */
  voices: { main: LifeosVoiceSettings } & Record<string, LifeosVoiceSettings | undefined>;
  /**
   * Set when [da.voices.main] names no voice_id: voice is off, and this says how to turn it on. Absent when the main voice
   * is configured. An install upgraded from 8.761.0 carries a Fish-era (retired 2026-10-29) [da.voices.main] (fish_reference_id, no voice_id);
   * it loads with voice off rather than failing the whole config (Release losi-67c32ea, defect A).
   */
  voiceUnconfigured?: string;
  /** `confirmed = true`: `name` is the DA's real name even though it equals the scaffold default ("Aria"). Public PR #2577, @JuckZ. */
  confirmed?: boolean;
}

export interface LifeosIntegrations {
  google?: { credentialsFile?: string };
  cloudflare?: { accountId?: string; tokenEnvVar?: string };
  [key: string]: unknown;
}

export interface LifeosPaths {
  userDir: string;
  // memoryDir was removed 2026-07-18 (public issue #1526, @christauff): declared
  // since inception but never consumed — the memory root is derived by
  // hooks/lib/paths.ts getMemoryDir(), and a dead config knob that LOOKS live
  // is worse than no knob.
  projectsDir: string;
}

export interface LifeosLauncher {
  startInConfigRoot: boolean;
  subscriptionOnly: boolean;
  /** This config root is a LifeOS source checkout updated with git, so `lifeos update` refuses to overlay it. */
  updateWithGit: boolean;
}

/** `[prompt_processing]`: `followup_model = false` stops PromptProcessing's model request on follow-up prompts (public issue #3283). */
export interface LifeosPromptProcessing {
  followupModel: boolean;
}

/**
 * `[micro_integrity]`: `writable_prefixes`, the config-root paths MicroIntegrity may rewrite (an allow list on top of
 * its protected names, public issue #3284). null when unset: every unprotected doc is writable, as before.
 */
export interface LifeosMicroIntegrity {
  writablePrefixes: string[] | null;
}

export interface LifeosConfig {
  principal: LifeosPrincipal;
  da: LifeosDa;
  integrations: LifeosIntegrations;
  paths: LifeosPaths;
  launcher: LifeosLauncher;
  promptProcessing: LifeosPromptProcessing;
  microIntegrity: LifeosMicroIntegrity;
}

// ─────────── Resolution ───────────

const DEFAULT_HOME = process.env.HOME || homedir();
// The config root is resolved per call by Paths.ts getLifeosDir(), so CLAUDE_CONFIG_DIR and the other
// isolation overrides apply to the TOML location too (public issue #2457, @jdrolls).
const defaultUserDir = (): string => join(getLifeosDir(), "USER");
const defaultConfigPath = (): string => join(defaultUserDir(), "CONFIG", "LIFEOS_CONFIG.toml");

/** The config path loadLifeosConfig() reads when no path is passed. */
export function lifeosConfigPath(): string {
  return process.env.LIFEOS_CONFIG_PATH ?? defaultConfigPath();
}

/** A writable prefix: relative, forward slashes, no control or line-separator character, and no empty, `.` or `..` segment (a trailing slash is allowed). */
export function isValidWritablePrefix(p: unknown): p is string {
  if (typeof p !== "string" || p === "" || p.startsWith("/") || p.includes("\\")) return false;
  if ([...p].some((ch) => { const c = ch.codePointAt(0)!; return c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029; })) return false;
  const segs = (p.endsWith("/") ? p.slice(0, -1) : p).split("/");
  return segs.every((s) => s !== "" && s !== "." && s !== "..");
}

let cache: { config: LifeosConfig; mtime: number; path: string } | null = null;

export function loadLifeosConfig(opts: { path?: string; force?: boolean } = {}): LifeosConfig {
  const path = opts.path ?? lifeosConfigPath();
  // require() below parses a .toml path as data and runs any other path as code. The path can come from the
  // environment, which a .env in a hostile working directory sets, so only a .toml path is ever loaded.
  if (!path.endsWith(".toml")) throw new Error(`LifeosConfig: the config path must end in .toml, got ${path}`);

  if (!existsSync(path)) {
    throw new Error(
      `LifeosConfig: config file not found at ${path}. ` +
        `Create it (see LIFEOS/USER/CONFIG/README.md) or set LIFEOS_CONFIG_PATH.`,
    );
  }

  const mtime = statSync(path).mtimeMs;
  if (!opts.force && cache && cache.path === path && cache.mtime === mtime) {
    return cache.config;
  }

  // Invalidate Bun's require cache so re-reads pick up mtime changes.
  try {
    const resolved = require.resolve(path);
    delete require.cache[resolved];
  } catch {
    // require.resolve can throw on first read; safe to ignore.
  }

  // Bun 1.3+ parses TOML via require() at any path ending in .toml.
  const raw = require(path) as unknown;
  const validated = validateAndNormalize(raw, path);
  cache = { config: validated, mtime, path };
  return validated;
}

export function clearLifeosConfigCache(): void {
  cache = null;
}

/**
 * Convenience helper for the most common consumer pattern: "give me the user
 * directory, fall back to the conventional location on fresh installs."
 * Used by Banner tools, hooks/lib/identity, and any other
 * system module that needs to compose paths under the user zone.
 */
export function lifeosUserDir(): string {
  try {
    return loadLifeosConfig().paths.userDir;
  } catch {
    return defaultUserDir();
  }
}

// ─────────── Validation ───────────

function validateAndNormalize(raw: unknown, path: string): LifeosConfig {
  if (!raw || typeof raw !== "object") {
    throw new Error(`LifeosConfig: ${path} did not parse to an object`);
  }
  const root = raw as Record<string, any>;

  const launcher: unknown = root.launcher ?? {};
  if (!isTable(launcher)) {
    throw new Error(`LifeosConfig: [launcher] must be a table — see ${path}`);
  }
  for (const key of ["start_in_config_root", "subscription_only", "update_with_git"]) {
    if (launcher[key] !== undefined && typeof launcher[key] !== "boolean") {
      throw new Error(`LifeosConfig: [launcher] ${key} must be true or false — see ${path}`);
    }
  }

  const promptProcessing: unknown = root.prompt_processing ?? root.promptProcessing ?? {};
  if (!isTable(promptProcessing)) {
    throw new Error(`LifeosConfig: [prompt_processing] must be a table — see ${path}`);
  }
  const followupModel: unknown = promptProcessing.followup_model ?? promptProcessing.followupModel;
  if (followupModel !== undefined && typeof followupModel !== "boolean") {
    throw new Error(`LifeosConfig: [prompt_processing] followup_model must be true or false — see ${path}`);
  }

  const microIntegrity: unknown = root.micro_integrity ?? root.microIntegrity ?? {};
  if (!isTable(microIntegrity)) {
    throw new Error(`LifeosConfig: [micro_integrity] must be a table — see ${path}`);
  }
  const writablePrefixes: unknown = microIntegrity.writable_prefixes ?? microIntegrity.writablePrefixes;
  if (writablePrefixes !== undefined && (!Array.isArray(writablePrefixes) || !writablePrefixes.every(isValidWritablePrefix))) {
    throw new Error(`LifeosConfig: [micro_integrity] writable_prefixes must be a list of relative paths with no empty, "." or ".." part — see ${path}`);
  }

  const principal = root.principal ?? {};
  if (typeof principal.name !== "string" || !principal.name) {
    throw new Error(`LifeosConfig: [principal] requires a non-empty name — see ${path}`);
  }
  if (typeof principal.timezone !== "string" || !principal.timezone) {
    throw new Error(`LifeosConfig: [principal] requires a non-empty timezone — see ${path}`);
  }

  const da = root.da ?? {};
  if (typeof da.name !== "string" || !da.name) {
    throw new Error(`LifeosConfig: [da] requires a non-empty name — see ${path}`);
  }
  for (const [section, table] of [["principal", principal], ["da", da]] as const) {
    if (table.confirmed !== undefined && typeof table.confirmed !== "boolean") {
      throw new Error(`LifeosConfig: [${section}] confirmed must be true or false — see ${path}`);
    }
  }
  const daVoices = da.voices ?? {};
  if (!isTable(daVoices)) {
    throw new Error(`LifeosConfig: [da.voices] must be a table of voice profiles — see ${path}`);
  }
  // ElevenLabs is the voice engine, and voice is optional: a main voice with no voice_id (absent, or the Fish-era
  // fish_reference_id an 8.761.0 install carries; Fish retired 2026-10-29) loads with voice off and says how to turn it on. Identity, paths and
  // integrations never fail because of voice. A voice_id of the wrong type is a value the principal wrote, so it fails loud.
  const rawMain: unknown = daVoices.main;
  if (rawMain !== undefined && !isTable(rawMain)) {
    throw new Error(`LifeosConfig: [da.voices.main] must be a table — see ${path}`);
  }
  const mainVoice = rawMain as Record<string, any> | undefined; // narrowed by the check above
  const mainId: unknown = mainVoice?.voice_id ?? mainVoice?.voiceId;
  if (mainId !== undefined && typeof mainId !== "string") {
    throw new Error(`LifeosConfig: [da.voices.main] voice_id must be a string (the ElevenLabs voice id) — see ${path}`);
  }
  const voiceUnconfigured = typeof mainId === "string" && mainId.trim().length > 0 ? undefined : mainVoiceUnconfigured(path, mainVoice);

  return {
    principal: {
      name: principal.name,
      pronunciation: principal.pronunciation,
      timezone: principal.timezone,
      hometown: principal.hometown,
      voiceCloneId: principal.voice_clone_id ?? principal.voiceCloneId,
      currency: principal.currency,
      voice: principal.voice === undefined ? undefined : normalizePrincipalVoice(principal.voice, path),
      confirmed: principal.confirmed === true ? true : undefined,
    },
    da: {
      name: da.name,
      fullName: da.full_name ?? da.fullName,
      displayName: da.display_name ?? da.displayName,
      color: da.color,
      confirmed: da.confirmed === true ? true : undefined,
      voices: {
        ...Object.fromEntries(
          Object.entries(daVoices)
            .filter(([, v]) => isTable(v))
            .map(([k, v]) => [k, normalizeVoice(v)]),
        ),
        main: normalizeVoice(mainVoice ?? {}),
      },
      ...(voiceUnconfigured === undefined ? {} : { voiceUnconfigured }),
    },
    integrations: {
      ...root.integrations,
      // Normalize snake_case TOML keys like the principal/da fields above. The
      // spread stays FIRST — spreading after would clobber the normalized shape
      // with the raw TOML object (credentials_file vs credentialsFile).
      google: root.integrations?.google
        ? {
            ...root.integrations.google,
            credentialsFile:
              root.integrations.google.credentials_file ?? root.integrations.google.credentialsFile,
          }
        : undefined,
      cloudflare: root.integrations?.cloudflare,
    },
    promptProcessing: { followupModel: followupModel ?? true },
    microIntegrity: { writablePrefixes: writablePrefixes === undefined ? null : [...(writablePrefixes as string[])] },
    launcher: {
      startInConfigRoot: launcher.start_in_config_root ?? false,
      subscriptionOnly: launcher.subscription_only ?? false,
      updateWithGit: launcher.update_with_git ?? false,
    },
    paths: {
      // public issue #1665, @rogdex24: respect CLAUDE_CONFIG_DIR and LIFEOS_SKILLS_DIR overrides
      // before falling back to TOML values or hardcoded defaults. This allows project-scoped installs
      // to keep their data isolated from the global ~/.claude tree.
      //
      // The derivation itself lives in ONE place: Paths.ts getLifeosDir(), which
      // already orders CLAUDE_CONFIG_DIR above LIFEOS_SKILLS_DIR above LIFEOS_DIR
      // and returns <configRoot>/LIFEOS. Re-deriving it here disagreed with that
      // resolver on both counts — it read LIFEOS_SKILLS_DIR as the USER parent
      // (<skills>/USER instead of <configRoot>/LIFEOS/USER) and preferred it over
      // CLAUDE_CONFIG_DIR — so the two halves of an isolated install pointed at
      // different USER trees.
      userDir: expandHome(
        process.env.CLAUDE_CONFIG_DIR || process.env.LIFEOS_SKILLS_DIR
          ? join(getLifeosDir(), "USER")
          : root.paths?.userDir ?? root.paths?.user_dir ?? defaultUserDir(),
      ),
      projectsDir: expandHome(
        root.paths?.projectsDir ?? root.paths?.projects_dir ?? resolve(DEFAULT_HOME, "Projects"),
      ),
    },
  };
}

export const PRINCIPAL_VOICE_DEFAULT_TAKES = 3;
/** Ten takes of a 10,000-character post is 100,000 characters; anything past that is a typo, not a choice. */
export const PRINCIPAL_VOICE_MAX_TAKES = 10;

/** [principal.voice] → typed profile. Fails loud on a missing or out-of-range field; the voice id is refused outright. */
export function normalizePrincipalVoice(v: unknown, path: string): LifeosPrincipalVoice {
  invariant(v !== null && typeof v === "object" && !Array.isArray(v), `[principal.voice] must be a table — see ${path}`);
  const t = v as Record<string, unknown>;
  invariant(t.voice_id === undefined && t.voiceId === undefined, `[principal.voice] must not hold a voice_id; it lives in env as ELEVENLABS_PRINCIPAL_VOICE_ID — see ${path}`);
  const unit = (key: string, camel: string): number => {
    const n = t[key] ?? t[camel];
    invariant(typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1, `[principal.voice] ${key} must be a number in [0, 1] — see ${path}`);
    return n;
  };
  const modelId = t.model_id ?? t.modelId;
  invariant(typeof modelId === "string" && modelId.trim().length > 0, `[principal.voice] requires a model_id — see ${path}`);
  const useSpeakerBoost = t.use_speaker_boost ?? t.useSpeakerBoost;
  invariant(typeof useSpeakerBoost === "boolean", `[principal.voice] use_speaker_boost must be true or false — see ${path}`);
  const seed = t.seed;
  invariant(typeof seed === "number" && Number.isInteger(seed) && seed >= 0 && seed <= 4294967295, `[principal.voice] seed must be an integer in [0, 4294967295] — see ${path}`);
  // The one optional field: how many candidate takes to buy is a cost dial, not part of the voice, so absent means the default.
  const takes = t.takes ?? PRINCIPAL_VOICE_DEFAULT_TAKES;
  invariant(typeof takes === "number" && Number.isInteger(takes) && takes >= 1 && takes <= PRINCIPAL_VOICE_MAX_TAKES, `[principal.voice] takes must be an integer in [1, ${PRINCIPAL_VOICE_MAX_TAKES}] — see ${path}`);
  const pace = t.pace;
  const disclosure = t.disclosure;
  invariant(disclosure === undefined || (typeof disclosure === "string" && disclosure.trim().length > 0), `[principal.voice] disclosure must be a non-empty string when set — see ${path}`);
  invariant(pace === undefined || (typeof pace === "string" && pace.trim().length > 0), `[principal.voice] pace must be a non-empty string when set — see ${path}`);
  return { modelId, stability: unit("stability", "stability"), similarityBoost: unit("similarity_boost", "similarityBoost"), style: unit("style", "style"), useSpeakerBoost, seed, takes, ...(typeof pace === "string" ? { pace: pace.trim() } : {}), ...(typeof disclosure === "string" ? { disclosure: disclosure.trim() } : {}) };
}

function isTable(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Why voice is off when [da.voices.main] names no voice_id, and the step that turns it on. */
export function mainVoiceUnconfigured(path: string, mainVoice: Record<string, unknown> | undefined): string {
  const fish = mainVoice !== undefined && (mainVoice.fish_reference_id !== undefined || mainVoice.fishReferenceId !== undefined); // Fish retired 2026-10-29: detects an old config only
  const why = fish
    ? "[da.voices.main] still names a Fish Audio voice (fish_reference_id); Fish was retired 2026-10-29 and ElevenLabs needs a voice_id, so voice is off"
    : "[da.voices.main] names no ElevenLabs voice_id, so voice is off";
  return `LifeosConfig: ${why}. To turn voice on: set voice_id under [da.voices.main] in ${path} to an ElevenLabs voice id (the LifeOS Interview sets it), then: bun LIFEOS/TOOLS/Secrets.ts set ELEVENLABS_API_KEY`;
}

function normalizeVoice(v: Record<string, any>): LifeosVoiceSettings {
  const id: unknown = v.voice_id ?? v.voiceId;
  return {
    voiceId: typeof id === "string" ? id.trim() : "",
    voiceName: v.voice_name ?? v.voiceName,
    volume: v.volume,
    stability: v.stability,
    similarityBoost: v.similarity_boost ?? v.similarityBoost,
    style: v.style,
    useSpeakerBoost: v.use_speaker_boost ?? v.useSpeakerBoost,
    pace: v.pace,
  };
}

// ─────────── CLI entry ───────────

if (import.meta.main) {
  try {
    const cfg = loadLifeosConfig();
    if (cfg.da.voiceUnconfigured) console.error(cfg.da.voiceUnconfigured);
    console.log(JSON.stringify(cfg, null, 2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

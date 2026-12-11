/**
 * route-label.ts — the one vocabulary for "which model, from which provider, doing what": the
 * ⑂ ROUTER line the plugin draws on each model switch, the lane tags CodexProgress and the herdr
 * agents row print, and the provider of any model id (FUNCTIONHOOKS ISA ISC-54/56). The router pick
 * line, the 🔀 ROUTED block and the route-trail rows were retired with the routing machinery (2026-11-10).
 *
 * PURE CORE: no imports. The LifeOSHooks plugin carries a byte-identical copy under
 * skills/LifeOSHooks/hooks/lib/ (scripts/SyncCores.ts moves it; tests/parity.test.ts holds
 * it equal); everything else imports this source directly.
 */

export type Vendor = "OpenAI" | "Anthropic" | "Google" | "xAI" | "Perplexity" | "Replicate" | "Suno" | "Cloudflare" | "ElevenLabs" | "Local" | "unknown";

/** The provider behind a model id. Codenames only; never a pinned id. */
export function vendorOf(model: string | null | undefined): Vendor {
  const m = (model ?? "").toLowerCase();
  if (!m) return "unknown";
  if (m.startsWith("claude")) return "Anthropic";
  if (m.startsWith("gpt") || m.startsWith("whisper") || /^o\d/.test(m)) return "OpenAI";
  if (m.startsWith("gemini")) return "Google";
  if (m.startsWith("grok")) return "xAI";
  if (m.startsWith("sonar")) return "Perplexity";
  if (/^[a-z0-9-]+\/[a-z0-9._-]+$/.test(m)) return "Replicate"; // owner/model is a Replicate slug
  if (m.startsWith("chirp-")) return "Suno";
  if (m.startsWith("@cf/")) return "Cloudflare"; // Workers AI ids, e.g. Assay's clef-omni engine
  if (/^(qwen|nemotron|inkling)/.test(m)) return "Local"; // open-weight models on our own Ollama hosts (LocalModel.ts, CROSS_VENDOR.local, 2026-10-29)
  if (m.startsWith("eleven_")) return "ElevenLabs"; // ElevenLabs voice models, {{DA_NAME}}'s performed closer (CROSS_VENDOR.elevenFast, 2026-10-29)
  return "unknown";
}

/** Three-or-four-letter tag for the compact surfaces (band, 🔀 row). */
export function vendorTag(vendor: Vendor): string {
  switch (vendor) {
    case "OpenAI": return "oai";
    case "Anthropic": return "ant";
    case "Google": return "google";
    case "xAI": return "xai";
    case "Cloudflare": return "cf";
    case "ElevenLabs": return "11l";
    case "Local": return "loc";
    case "Perplexity": return "pplx";
    case "Replicate": return "rep";
    case "Suno": return "suno";
    default: return "?";
  }
}

/** The provider's dot. Emoji carry their own colour, so it survives the dim transcript log rows. */
export function vendorGlyph(vendor: Vendor): string {
  switch (vendor) {
    case "OpenAI": return "🟢";
    case "Anthropic": return "🟠";
    case "Google": return "🔵";
    case "xAI": return "⚪";
    case "Cloudflare": return "🟡";
    default: return "◌";
  }
}

/** A four-cell meter for a work-ladder level or a reasoning effort: `▰▱▱▱` low … `▰▰▰▰` max or xhigh (Router R70); empty for an unknown level. */
export function levelMeter(level: string | null | undefined): string {
  const l = (level ?? "").toLowerCase();
  const n = ["low", "medium", "high", "max"].indexOf(l === "xhigh" ? "max" : l) + 1;
  return n ? "▰".repeat(n) + "▱".repeat(4 - n) : "";
}

/**
 * The short lane name: a codex lane by its id's codename suffix (`gpt-6-astra` → `astra`,
 * `gpt-<version>-sol` → `sol`), a Claude id by its tier (`claude-sonnet-N` → `sonnet`),
 * anything else as given.
 */
export function laneShort(model: string): string {
  const m = model.toLowerCase().replace(/-20\d{2}(?:-?\d{2}){2}$/, "");
  if (m.startsWith("gpt-")) return m.split("-").pop() || m;
  for (const tier of ["fable", "opus", "sonnet", "haiku"]) if (m.includes(tier)) return tier;
  return model;
}

const CODENAME_LANES = new Set(["astra", "sol"]);
const CLAUDE_TIER_LANES = new Set(["fable", "opus", "sonnet", "haiku"]);

/** Blank terminal and bidi controls while preserving the spacing of display labels. */
export function blankLabelControls(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ");
}

/**
 * The display form of a lane: `laneShort`'s result, capitalized when it names a codex
 * codename or a Claude tier (`gpt-6-astra` → `Astra`, `claude-sonnet-N` → `Sonnet`); any
 * other id (a raw vendor model id, an unrecognized string) is drawn with controls blanked.
 * Callers use `laneShort` for registry lookups and comparisons.
 */
export function laneName(model: string): string {
  const short = laneShort(model);
  const key = short.toLowerCase();
  if (CODENAME_LANES.has(key) || CLAUDE_TIER_LANES.has(key)) return key.charAt(0).toUpperCase() + key.slice(1);
  return blankLabelControls(short);
}

/** `oai:Astra`, `ant:Sonnet`, `google:gemini-N`, `xai:grok-N`. Display only. */
export function laneLabel(model: string): string {
  return `${vendorTag(vendorOf(model))}:${laneName(model)}`;
}

/** The agent's type name for display, with terminal controls blanked. */
export function displayName(type: string): string {
  return blankLabelControls(type);
}

/** Every dispatch draws 🤖 (the advisor's 🧠 retired with the agent, 2026-09-10). */
export function agentGlyph(_type: string): string {
  return "🤖";
}

/**
 * `🟢 Astra` — the provider dot and the lane it resolved to. The dot names the provider, so the word
 * is not repeated.
 */
export function laneCell(model: string): string {
  return `${vendorGlyph(vendorOf(model))} ${laneName(model)}`;
}

/**
 * The head every routing line opens with: who was dispatched, and onto what.
 *
 * Agents are named for the model they run, so `Astra ➜ 🟢 Astra` would print the
 * same name twice and say nothing with the arrow. The arrow draws only when it carries
 * information — a generic type (`general-purpose ➜ 🟠 Opus`) or a name that does not
 * match its lane. A name that IS its lane draws as the lane alone.
 */
export function agentLane(type: string, model: string): string {
  const name = displayName(type);
  const cell = laneCell(model);
  return name.toLowerCase() === laneName(model).toLowerCase() ? cell : `${name} ➜ ${cell}`;
}

/**
 * `Astra`, or `general-purpose⇢oai:Sol` — a running delegate's name joined to the lane it was
 * routed onto, and only when the lane says something the name does not. The one naming rule the
 * band roster and herdr's agents row both use, so a delegate reads the same in both places and
 * an OpenAI lane is visible wherever the worker is named.
 */
export function agentLaneTag(type: string, lane?: string | null): string {
  const shown = displayName(type);
  const label = blankLabelControls(lane ?? "");
  const tail = label.split(":").pop() ?? "";
  return label && tail.toLowerCase() !== shown.toLowerCase() ? `${shown}⇢${label}` : shown;
}

/** One line of task text for a routing surface: newlines folded, trimmed to `max` with an ellipsis. */
export function clip(text: string | null | undefined, max = 72): string {
  const one = blankLabelControls(text ?? "").replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  return one.slice(0, Math.max(1, max - 1)).trimEnd() + "…";
}

/** Terminal columns a string occupies: emoji and other wide code points count 2, the rest 1. */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0xfe0f || c === 0x200d) continue; // variation selector, ZWJ
    w += c >= 0x1f000 || (c >= 0x2600 && c <= 0x27bf) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) ? 2 : 1;
  }
  return w;
}

/** The label block occupies twelve terminal columns before the separator. */
function paddedLabel(label: string): string {
  return `${label}${" ".repeat(Math.max(1, 12 - displayWidth(label)))}▸`;
}

/** Clip a line to `cols` terminal columns with a trailing ellipsis (statusline rows never pass the frame). */
export function fitWidth(s: string, cols: number): string {
  if (cols <= 0 || displayWidth(s) <= cols) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > cols - 1) break;
    out += ch; w += cw;
  }
  return out.trimEnd() + "…";
}

export interface DispatchLineOpts {
  /** Work-ladder level resolved by the caller from the registry. */
  level?: string;
  background?: boolean;
  /** The dispatch's description: what this model was asked to do. */
  task?: string;
}

/**
 * The reason a switch is made, in plain words, from the dispatch description (Router ISA R251). A
 * leading "for" is dropped so the line never reads "for for", and a lane tag like `build:F3 api`
 * reads as words (`build F3 api`). No description draws "no reason given", so a missing reason shows.
 */
export function switchReason(task: string | null | undefined): string {
  const t = blankLabelControls(task ?? "").replace(/"/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^for\s+/i, "")
    .replace(/^([a-z][\w-]*):(?=\S)/i, "$1 ");
  return t ? clip(t) : "no reason given";
}

/**
 * The dispatch line: one line per model switch, a prefix, the model and the reason (Router ISA R251,
 * 2026-11-09): `Switching to 🟠 Fable for the architecture plan` for a Fable think leg, `Delegating to
 * 🟠 Sonnet for the build` for any other lane. A generic agent type rides in parentheses after the
 * lane, then the resolved level and the background state.
 */
export function dispatchLine(type: string, model: string, opts: DispatchLineOpts = {}): string {
  const lane = laneName(model);
  const verb = lane.toLowerCase() === "fable" ? "Switching to" : "Delegating to";
  const name = displayName(type);
  const who = name.toLowerCase() === lane.toLowerCase() ? laneCell(model) : `${laneCell(model)} (${name})`;
  const parts = [`${verb} ${who} for ${switchReason(opts.task)}`];
  const meter = levelMeter(opts.level);
  if (meter) parts.push(`${meter} ${opts.level!.toUpperCase()}`);
  if (opts.background) parts.push("⏳ background");
  return `${paddedLabel("⑂ ROUTER")} ${parts.join(" · ")}`;
}

/**
 * ISC-58: the dispatch key the helper carries into its run record (`LIFEOS_DISPATCH_ID`), so
 * a run binds to ITS dispatch instead of to "the same agent inside a time window". The raw id
 * is `<session>::<description>`; quotes and newlines are dropped so it survives a shell export.
 */
export function dispatchKey(rawId: string): string {
  return rawId.replace(/['\n\r]/g, "");
}

/** The shell prefix the plugin puts before a wrapper's helper command (ISC-58). */
export function dispatchExport(rawId: string): string {
  return `export LIFEOS_DISPATCH_ID='${dispatchKey(rawId)}'; `;
}

/** What the dispatch line's level meter needs from the registry; the bridge `codex-lanes` reply carries all three (hooks/lib/router-pick.ts). */
export interface RouterLevels {
  /** Lower-cased lane → work-ladder level, from `WORK_LADDER` (`sol` → `high`). */
  lanes: Record<string, string>;
  /** Claude tier → level, from `EFFORT_MODEL` (`fable` → `max`). */
  tiers: Record<string, string>;
  /** Lower-cased lane → the model id it resolves to, for the vendor name. */
  models: Record<string, string>;
}

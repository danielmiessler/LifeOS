/**
 * Who made a model (Pulse ISA F41, ISC-791).
 *
 * One resolver for every /agents view: Activity's lanes, Unified's stage and cards, the Native and Team member cards,
 * the vendor runs and the Kanban cards all call vendorOf() and draw VendorMark (src/components/ui/VendorMark.tsx)
 * from the answer, so a model is credited to its maker in one place only.
 *
 * Input is whatever the page holds for a model: a full id (`claude-sonnet-5-5`, `gpt-6.2-sol`, `gemini-4-neon`,
 * `grok-4.7`, `qwen3.8-flash-next`), a tier or agent alias (`opus`, `Sol`, `neon`), a provider-prefixed id
 * (`us.anthropic.claude-opus-5-5`, `openai/gpt-6`, `ollama/qwen3`), the `[1m]` context suffix, or a label as people say
 * it (`Sonnet 5.5`, `GPT 6.2 Sol`). The ids and aliases are the ones LIFEOS/TOOLS/models.ts (CURRENT, CROSS_VENDOR) and
 * agents/*.md name. A model it does not know is "unknown", never a guessed brand.
 *
 * Pure and free of node imports: it runs in the browser bundle and under bun test.
 */

export type Vendor = "anthropic" | "openai" | "google" | "xai" | "local" | "unknown";

export const VENDORS: readonly Vendor[] = ["anthropic", "openai", "google", "xai", "local", "unknown"];

/** What the maker is called in a tooltip or an accessible name. */
export const VENDOR_NAME: Record<Vendor, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  local: "Local model",
  unknown: "Maker not known",
};

/**
 * The first word of a model id (its leading letters) → its maker. A word names a model family (`claude`, `gpt`,
 * `gemini`, `grok`, `qwen`) or an agent or tier we run (`opus`, `sol`, `neon`). Anything not listed is unknown.
 */
const HEAD: Readonly<Record<string, Vendor>> = {
  // Anthropic: the Claude family and its tier aliases
  claude: "anthropic", fable: "anthropic", fablethink: "anthropic", opus: "anthropic", sonnet: "anthropic", haiku: "anthropic",
  // OpenAI: GPT ids, the Codex lane and the agents named for its models
  gpt: "openai", codex: "openai", sol: "openai", astra: "openai", luna: "openai", terra: "openai", chatgpt: "openai",
  // Google: Gemini ids and the Gemini 4 agents
  gemini: "google", gemma: "google", neon: "google", carbon: "google", argon: "google",
  // xAI
  grok: "xai",
  // Local: open weights we run on our own boxes
  qwen: "local", inkling: "local", nemotron: "local",
};

/** A provider prefix names the maker (or the box) before the model name does. */
const PREFIX: ReadonlyArray<readonly [RegExp, Vendor]> = [
  [/^(?:anthropic|bedrock)[/.]/, "anthropic"],
  [/^openai[/.]/, "openai"],
  [/^(?:google|models)[/.]/, "google"],
  [/^(?:xai|x-ai)[/.]/, "xai"],
  [/^(?:ollama|local|mlx-community|lmstudio)[/.]/, "local"],
];

/** The maker of a model, from its id, alias or label. Null, empty and anything unlisted is "unknown". */
export function vendorOf(model: string | null | undefined): Vendor {
  if (typeof model !== "string") return "unknown";
  let id = model.trim().toLowerCase().replace(/\[[^\]]*\]$/, "").replace(/^(?:us|eu|apac|global)\./, "");
  if (!id) return "unknown";
  for (const [prefix, vendor] of PREFIX) if (prefix.test(id)) return vendor;
  // `openai/gpt-6` style ids the table above did not name: look at what follows the last slash.
  id = id.slice(id.lastIndexOf("/") + 1);
  // OpenAI's reasoning ids are a letter and a digit (`o3`, `o4-mini`); every other family starts with a word.
  if (/^o\d/.test(id)) return "openai";
  const head = /^[a-z]+/.exec(id)?.[0];
  return (head && HEAD[head]) || "unknown";
}

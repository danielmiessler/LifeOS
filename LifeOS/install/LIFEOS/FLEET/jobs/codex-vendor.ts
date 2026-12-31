/**
 * Model vendors a Codex run reaches with an API key instead of a Codex login. The key stays on the Coordinator: a run
 * there gets it in its environment, and a run on another machine goes through the broker with a one-run grant.
 * This file is staged beside the box supervisor, so it imports nothing.
 * `turnMs` is how long one model turn may stay silent; a long-context model can think for many minutes before it answers.
 * Codex has no catalog entry for these models and falls back to small defaults, so each vendor's window is set here.
 */
const VENDORS = {
  morph: { name: "Morph", models: "morph-", base: "https://api.morphllm.com/v1", key: "MORPH_API_KEY", window: 1_048_576, compactAt: 400_000, turnMs: 300_000 },
  subq: { name: "SubQ", models: "subq-savant-", base: "https://api.subq.ai/v1", key: "SUBQ_API_KEY", window: 4_000_000, compactAt: 3_000_000, turnMs: 1_800_000 },
} as const;

export type VendorId = keyof typeof VENDORS;
export const VENDOR_IDS = Object.keys(VENDORS) as VendorId[];
export const vendorOf = (model: string): VendorId | undefined => VENDOR_IDS.find(id => model.startsWith(VENDORS[id].models));
export const vendorName = (id: VendorId): string => VENDORS[id].name;
export const vendorKeyName = (id: VendorId): string => VENDORS[id].key;
export const vendorOrigin = (id: VendorId): string => new URL(VENDORS[id].base).origin;
export const vendorResponsesPath = (id: VendorId): string => new URL(VENDORS[id].base).pathname + "/responses";
export const vendorTurnMs = (id: VendorId): number => VENDORS[id].turnMs;
export const vendorGrantEnv = (id: VendorId): string => `FLEET_${id.toUpperCase()}_GRANT`;

/** Sent to the vendor. One per process, which is one run, so every turn shares it. Keep it random: a value derived from
 *  the run or its work would tell the vendor what that is. */
const SESSION_ID = crypto.randomUUID();

/** Codex provider arguments: straight to the vendor, or through the box's relay when `relay` names one. */
export function vendorCodexConfig(id: VendorId, relay?: string): readonly string[] {
  const v = VENDORS[id];
  const base = relay ? `${relay}/${id}${new URL(v.base).pathname}` : v.base;
  const auth = relay ? `env_http_headers={"x-fleet-grant"="${vendorGrantEnv(id)}"}` : `env_key="${v.key}"`;
  return [
    "-c", `model_provider="${id}"`,
    "-c", `model_providers.${id}={name="${v.name}",base_url="${base}",${auth},http_headers={"x-session-id"="${SESSION_ID}"},wire_api="responses",stream_idle_timeout_ms=${v.turnMs}}`,
    "-c", `model_context_window=${v.window}`,
    "-c", `model_auto_compact_token_limit=${v.compactAt}`,
    ...(relay ? ["-c", `shell_environment_policy.exclude=["${vendorGrantEnv(id)}"]`] : []),
  ];
}

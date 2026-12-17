/** Shared Codex provider settings for the Mac and the staged supervisor. */
export const MORPH_BASE_URL = "https://api.morphllm.com/v1";
const apiPath = new URL(MORPH_BASE_URL).pathname;
export const MORPH_RESPONSES_PATH = apiPath + "/responses";
export const isMorphModel = (model: string) => model.startsWith("morph-");

export function morphCodexConfig(relay?: string): readonly string[] {
  const base = relay ? relay + "/morph" + apiPath : MORPH_BASE_URL;
  const auth = relay ? 'env_http_headers={"x-fleet-grant"="FLEET_MORPH_GRANT"}' : 'env_key="MORPH_API_KEY"';
  return [
    "-c", 'model_provider="morph"',
    "-c", `model_providers.morph={name="Morph",base_url="${base}",${auth},wire_api="responses"}`,
    "-c", "model_context_window=1048576",
    "-c", "model_auto_compact_token_limit=400000",
    ...(relay ? ["-c", 'shell_environment_policy.exclude=["FLEET_MORPH_GRANT"]'] : []),
  ];
}

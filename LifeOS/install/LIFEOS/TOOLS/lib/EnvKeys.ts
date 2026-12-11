/**
 * EnvKeys.ts — named keys from the process env, falling back to the install's own env file
 * (LIFEOS/TOOLS/Paths getEnvPath, honours CLAUDE_CONFIG_DIR).
 *
 * For a child CLI that reads its config from process.env when the parent has no shell
 * profile (the launchd tick, the Replay collect run). Moved out of LIFEOS/VIGIL/Emit.ts
 * (Replay migration design §1.3) so neither Replay nor the adapters import Vigil for it;
 * Emit.ts re-exports `envKeys` for its existing callers.
 *
 * Read-only. Values are returned to the caller and never printed.
 * @version 1.0.0.0
 */
import { readFileSync } from "node:fs";
import { getEnvPath, parseEnvText } from "../Paths";

/** Every KEY=value line of the install's env file; an unreadable file is empty. */
export function envFileValues(path = getEnvPath()): Record<string, string> {
  try { return Object.fromEntries(parseEnvText(readFileSync(path, "utf8"))); }
  catch { return {}; }
}

/** Named keys only, process env first, then the env file; absent keys are left out. */
export function envKeys(keys: string[]): Record<string, string> {
  const fileEnv = envFileValues();
  return Object.fromEntries(keys.flatMap((k) => {
    const v = process.env[k] ?? fileEnv[k];
    return v ? [[k, v]] : [];
  }));
}

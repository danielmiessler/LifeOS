/**
 * Where the Mac keeps its dedicated Codex logins (lib/credentials.ts): ~/.config/fleet/codex-accounts. Only a test
 * run (NODE_ENV=test, which `bun test` sets) honours FLEET_CODEX_ACCOUNTS; anywhere else it is ignored, so every
 * parent process and the Seatbelt and Codex deny lists (TOOLS/CodexProgress.ts runDenies) agree on one path. The check reads
 * this process's own environment, never the `env` a caller hands in. On its own, with nothing but node's path helpers,
 * so a local run's sandbox denies the same folder without loading the rest of Fleet.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const codexAccountsDir = (env: NodeJS.ProcessEnv = process.env) =>
  (process.env.NODE_ENV === "test" && env.FLEET_CODEX_ACCOUNTS) || join(env.HOME ?? homedir(), ".config", "fleet", "codex-accounts");

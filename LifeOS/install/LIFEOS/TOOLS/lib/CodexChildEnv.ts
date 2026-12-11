/**
 * @version 1.0.0.0
 * CodexChildEnv: the one rule for the environment of a `codex exec` child.
 *
 * Codex's read-only sandbox fences writes, not reads, and its shell inherits whatever environment the child was
 * started with. Handing it a copy of the parent's environment put every token the parent shell held in front of a
 * model that may be reading untrusted text. The child now starts from an allowlist: what codex needs to run, reach
 * OpenAI and write its own home, and nothing else (public advisory GHSA-c8vr-g5rg-3g85, @Steffen025).
 *
 * - OPENAI_API_KEY, OPENAI_BASE_URL and CODEX_API_KEY outrank the auth file in codex's credential order, so they pass
 *   only when no auth file is configured (a user who authenticates solely by key keeps working).
 * - CODEX_HOME is the run's private home.
 * - A caller that needs one more variable adds its name to EXTRA, never a denylist.
 *
 * Pure: it returns a new object and never touches the base.
 */
export const CODEX_ENV_ALLOW = [
  "HOME", "PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "TERM", "TZ",
  "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
] as const;
export const CODEX_KEY_VARS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"] as const;

export function codexChildEnv(
  base: NodeJS.ProcessEnv,
  opts: { home: string; authConfigured: boolean; extra?: readonly string[] },
): Record<string, string> {
  const env: Record<string, string> = {};
  const names = [...CODEX_ENV_ALLOW, ...(opts.extra ?? []), ...(opts.authConfigured ? [] : CODEX_KEY_VARS)];
  for (const k of names) { const v = base[k]; if (v !== undefined) env[k] = v; }
  env.CODEX_HOME = opts.home;
  return env;
}

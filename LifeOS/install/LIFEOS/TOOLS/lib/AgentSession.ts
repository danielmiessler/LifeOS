/** Agent child shells inherit these markers even when the agent allocates a pseudo-terminal. */
export function inAgentSession(env: Record<string, string | undefined>): boolean {
  return Boolean(env.CLAUDECODE || env.CLAUDE_AGENT_SDK_VERSION ||
    Object.keys(env).some(key => key.startsWith("CLAUDE_CODE_") && env[key]));
}

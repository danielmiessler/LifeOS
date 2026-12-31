export function withTerminal<T>(fn: () => T, stdin = true, stdout = true): T {
  const streams = [process.stdin, process.stdout];
  const original = streams.map(s => Object.getOwnPropertyDescriptor(s, "isTTY"));
  try {
    streams.forEach((s, i) => Object.defineProperty(s, "isTTY", { configurable: true, value: i ? stdout : stdin }));
    return fn();
  } finally {
    streams.forEach((s, i) => {
      if (original[i]) Object.defineProperty(s, "isTTY", original[i]);
      else Reflect.deleteProperty(s, "isTTY");
    });
  }
}

/** Simulate a principal or a single agent marker independently of the shell running Bun. */
export function withDecisionSession<T>(fn: () => T, marker?: string): T {
  const env = process.env;
  const session: NodeJS.ProcessEnv = { FLEET_POLICY_ASKS: env.FLEET_POLICY_ASKS };
  if (marker) session[marker] = "1";
  try {
    process.env = session;
    return withTerminal(fn);
  } finally {
    process.env = env;
  }
}

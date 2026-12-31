export const testRunners = {
  bun: ["bun", "test"],
  vitest: ["bunx", "vitest", "run"],
  jest: ["bunx", "jest"],
  playwright: ["bunx", "playwright", "test"],
};
export type TestRunner = keyof typeof testRunners;

/** Fleet's fallback when the test itself doesn't identify a runner. */
export function packageRunner(manifest: string, imported?: TestRunner): TestRunner {
  try {
    const pkg = JSON.parse(manifest);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const declared = (["playwright", "vitest", "jest"] as const).filter(r => r === "playwright" ? deps["@playwright/test"] : deps[r]);
    // A package can have both unit and browser tests, or use a hoisted runner.
    if (imported && (imported === "bun" || declared.includes(imported))) return imported;
    const script = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
    const match = /^(bun test|vitest|jest|playwright test)(?:\s|$)/.exec(script);
    if (match) return match[1]!.split(" ")[0] as TestRunner;
    return declared[0] ?? imported ?? "bun";
  } catch { return "bun"; }
}

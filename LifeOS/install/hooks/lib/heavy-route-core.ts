/**
 * heavy-route-core.ts — sends a plain heavy command to Fleet while the Mac is busy (FUNCTIONHOOKS ISA ISC-1528;
 * machine-overload ISA ISC-1; Fleet ISA F30).
 *
 * A Bash call that is exactly one test or scan command, run from a git checkout outside the private trees, is
 * rewritten to go through `MachineLoad.ts heavy`, which copies the checkout to a Fleet machine and streams the output
 * and exit code back. Only a command whose meaning is the same there is routed: no redirection (a file written there
 * would not come home), no pipe or second command, no `$` (an expansion would read the machine's environment, not this
 * one), no heredoc. Everything else is left exactly as written.
 */
import { segments, programIndex, sq } from "./fast-scan-core";

const base = (s: string): string => s.replace(/^.*\//, "");

/** The program and verb pairs that are heavy CPU work and mean the same on another machine given the same checkout. */
export function isHeavyProgram(words: string[]): boolean {
  const [p = "", a = "", b = ""] = [base(words[0] ?? ""), words[1] ?? "", words[2] ?? ""];
  if (["vitest", "jest", "pytest", "gitleaks"].includes(p)) return true;
  if (p === "bun") return a === "test" || (a === "run" && b === "test");
  if (p === "bunx" || p === "npx") return ["vitest", "jest"].includes(a);
  if (["npm", "pnpm", "yarn"].includes(p)) return a === "test" || (a === "run" && b === "test");
  // Checks only: their result is what they print. A build's artifacts would stay on the machine (Sol audit 2026-12-12, finding 8).
  if (p === "cargo" || p === "go" || p === "swift") return a === "test";
  return false;
}

/**
 * The routed command, or null to leave the call as written. `inCheckout`: the call's folder is in a git checkout that
 * is not a private tree (the hook decides it from the folder, cheaply). `machineLoad`: the absolute path of MachineLoad.ts.
 */
/**
 * `cd <dir> && <command>` with a plain folder word (letters, digits, `._/-`, no expansion; spaces only inside one pair
 * of quotes), split into the folder, the command and the folder word as written, or null (ISC-1544). Pure.
 */
export function splitCd(command: string): { dir: string; rest: string; raw: string } | null {
  // The folder word bare, or the same plain path (spaces allowed) inside one pair of quotes, as tools that quote every argument write it.
  const m = /^cd\s+(?:'([A-Za-z0-9._\/ -]+)'|"([A-Za-z0-9._\/ -]+)"|([A-Za-z0-9._\/-]+))\s*&&\s*(\S[\s\S]*)$/.exec(command.trim());
  if (!m || m[4]!.includes("&&")) return null;
  const dir = m[1] ?? m[2] ?? m[3]!;
  return { dir, rest: m[4]!.trim(), raw: m[1] !== undefined ? `'${dir}'` : m[2] !== undefined ? `"${dir}"` : dir };
}

/**
 * `onlyBunTest`: the call runs in the LifeOS system tree, where only a `bun test` may leave (FUNCTIONHOOKS ISC-1529,
 * Fleet ISA ISC-1506).
 */
export function heavyRoute(command: string, busy: boolean, inCheckout: boolean, machineLoad: string, onlyBunTest = false): string | null {
  if (!busy || !inCheckout) return null;
  const text = command.trim();
  // No expansion, glob or redirection: /bin/sh there would not read them the way the caller's shell does here.
  if (!text || /[$`<>|;&\n(){}*?[\]~!]/.test(text)) return null;
  const segs = segments(text);
  if (segs.length !== 1 || segs[0]!.redirects.length) return null;
  const words = segs[0]!.words;
  const at = programIndex(words);
  if (at !== 0) return null; // no assignment (a value would travel in the command line) and no sudo, nice or timeout wrapper
  const values = words.slice(at).map((w) => w.value);
  if (!isHeavyProgram(values)) return null;
  if (onlyBunTest && !(values[0] === "bun" && values[1] === "test")) return null;
  return `bun ${sq(machineLoad)} heavy -- /bin/sh -c ${sq(text)}`;
}

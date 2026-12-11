/**
 * Why a run failed, in one short line for its ledger row (ISA F29, ISC-350).
 *
 * A command step that exits non-zero leaves "Exited with code 1." as its error, which cannot tell a
 * broken job from a flaky host. The reason is the last non-empty line the failed step printed on
 * stderr, put through the one redactor (TOOLS/lib/Boundary.ts) before it is cut, and prefixed with a
 * named class when one is recognizable. A run that failed and printed nothing gets the class `silent`,
 * so even that row says more than its exit code.
 */
import { invariant } from "../../TOOLS/Invariant.ts";
import { redact } from "../../TOOLS/lib/Boundary.ts";

/** The most a failure reason may carry: it is a pointer to the cause, not a log. */
export const FAILURE_REASON_CHARS = 200;

export type FailureClass = "timeout" | "quota" | "auth" | "network" | "not-found" | "silent";

/** Checked in this order; the first that matches names the failure. */
const CLASSES: ReadonlyArray<[Exclude<FailureClass, "silent">, RegExp]> = [
  ["timeout", /\btimed?[ _-]?out\b|\bdeadline\b|\bETIMEDOUT\b/i],
  ["quota", /\b429\b|rate[ _-]?limit|\bquota\b|too many requests|usage limit/i],
  ["auth", /\b401\b|\b403\b|unauthori[sz]ed|\bforbidden\b|invalid (api )?key|(expired|invalid) token|authentication (failed|error|required)|not logged in/i],
  ["network", /\bECONNREFUSED\b|\bECONNRESET\b|\bENOTFOUND\b|\bEAI_AGAIN\b|getaddrinfo|socket hang up|fetch failed|network (error|is unreachable)|\b50[234]\b/i],
  ["not-found", /\b404\b|\bENOENT\b|no such file|command not found|not found|Could not start/i],
];

/** The named class of a failure, or null when nothing in its text is recognizable. */
export function classifyFailure(text: string, timedOut = false): Exclude<FailureClass, "silent"> | null {
  if (timedOut) return "timeout";
  for (const [name, re] of CLASSES) if (re.test(text)) return name;
  return null;
}

const collapse = (s: string): string => s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();

/** The version banner a runtime prints last when a script crashes: "Bun v1.4.4 (macOS arm64)", "Node.js v22.1.0". */
const RUNTIME_BANNER = /^(?:Bun|Node\.js|Deno) v?\d+\.\d+/;
/** One frame of a stack trace ("at fn (file:1:2)"), and the source excerpt a runtime prints above the error ("25 |   code", "   ^"). */
const STACK_FRAME = /^at\s/;
const SOURCE_EXCERPT = /^(?:\d+ \||\^+$)/;
/** The line that states the error: "error: ...", "TypeError: ...", "InvariantViolation: ...", "panic: ...". */
const ERROR_HEADER = /^(?:uncaught\s+)?(?:[\w$.]*(?:Error|Exception|Violation)|error|panic|fatal)\s*:/i;

/**
 * The line of a stream that says what went wrong, redacted as a whole before the line is picked. Ordinary stderr
 * gives its last non-empty line. A crashed script ends in a stack trace and the runtime's version banner, so for
 * that the banner, the frames and the source excerpt are set aside and the last line that states an error wins.
 */
export function lastStderrLine(stderr: string | undefined): string {
  if (!stderr) return "";
  const lines = redact(stderr).split(/\r?\n/).map(collapse).filter(Boolean);
  const crashed = lines.some((l) => RUNTIME_BANNER.test(l) || STACK_FRAME.test(l));
  if (!crashed) return lines.at(-1) ?? "";
  const message = lines.filter((l) => !RUNTIME_BANNER.test(l) && !STACK_FRAME.test(l) && !SOURCE_EXCERPT.test(l));
  return message.findLast((l) => ERROR_HEADER.test(l)) ?? message.at(-1) ?? "";
}

/**
 * The reason a failed run's row carries: `<class>: <last stderr line>`, the line alone when no class
 * fits, the class and the run's error when stderr was empty, and `silent: <error>` when there was
 * neither a class nor stderr. Never longer than FAILURE_REASON_CHARS, never more than one line.
 */
export function failureReason(o: { error?: string; stderr?: string; timedOut?: boolean; classOnly?: string }): string {
  const line = lastStderrLine(o.stderr);
  const error = collapse(redact(o.error ?? ""));
  // `classOnly`: stderr of a class the ledger may not quote; it can name the class but never appears in the reason.
  const cls = classifyFailure(`${line}\n${error}\n${o.classOnly ?? ""}`, o.timedOut === true);
  const body = line || error || "the run failed and gave no error";
  const reason = cls ? `${cls}: ${body}` : line ? line : `silent: ${body} (no stderr captured)`;
  const out = reason.length > FAILURE_REASON_CHARS ? `${reason.slice(0, FAILURE_REASON_CHARS - 1)}…` : reason;
  invariant(out.length > 0 && out.length <= FAILURE_REASON_CHARS && !out.includes("\n"), "A failure reason is one non-empty line of at most 200 characters");
  return out;
}

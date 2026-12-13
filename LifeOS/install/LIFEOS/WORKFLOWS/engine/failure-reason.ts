/**
 * Why a run failed, in one short line for its ledger row (ISA F29, ISC-350).
 *
 * A command step that exits non-zero leaves "Exited with code 1." as its error, which cannot tell a
 * broken job from a flaky host. The reason is the last non-empty line the failed step printed on
 * stderr, put through the one redactor (TOOLS/lib/Boundary.ts) before it is cut, and prefixed with a
 * named class when one is recognizable. A run that failed and printed nothing gets the class `silent`,
 * so even that row says more than its exit code.
 *
 * ISC-359 (2026-12-10): most LifeOS tools report a failure as JSON on stdout ({"ok":false,"error":...}) and print
 * nothing on stderr, so 23 of the day's 52 failed rows read "silent: Exited with code 1." while the cause sat in
 * the stdout the runner threw away. When stderr is empty the reason comes from what stdout said; when the engine
 * itself refused the output (no JSON, not one JSON value) that verdict leads and the stream is the context; and the
 * line picked from a stream is the one that tells, never a closing brace or a progress line printed after the error.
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
  if (!crashed) return tellingLine(lines);
  const message = lines.filter((l) => !RUNTIME_BANNER.test(l) && !STACK_FRAME.test(l) && !SOURCE_EXCERPT.test(l));
  return message.findLast((l) => ERROR_HEADER.test(l)) ?? tellingLine(message);
}

/** How far up from the end of a stream the telling line is looked for: the error is near the end or it is not there. */
const TELLING_WINDOW = 6;
/** A line with at least three words says something; "}," and a JSON key cut mid-word do not. */
const says = (l: string): boolean => (l.match(/\p{L}{2,}/gu)?.length ?? 0) >= 3;
/** Words a line that reports a failure uses. Only ever a preference among the last few lines, never a filter. */
const REPORTS_FAILURE = /\b(?:errors?|err|fail(?:ed|ure|ures|s|ing)?|fatal|panic|exception|violation|refus(?:ed|al|es)|denied|degraded|invalid|unable|cannot|can't|could ?n[o']t|missing|not found|no such|timed? ?out|exited|abort(?:ed)?|unauthori[sz]ed|forbidden|overloaded|HTTP [45]\d\d)\b/i;

/**
 * The line of a stream's tail that says what went wrong. Three real rows of 2026-12-10 gave the last line and said
 * nothing: "}," (the end of a dumped object), `"err` (a JSON body cut by the tail), and a progress line a job printed
 * after the child that failed it. So: among the last few lines, the last one that both says something and reports a
 * failure; else the last one that says something; else the last line.
 */
export function tellingLine(lines: readonly string[]): string {
  const near = lines.slice(-TELLING_WINDOW);
  return near.findLast((l) => says(l) && REPORTS_FAILURE.test(l)) ?? near.findLast(says) ?? lines.findLast(says) ?? lines.at(-1) ?? "";
}

/** Keys a tool's JSON result names its failure under, and the lists it names failed items in. */
const SAID_KEYS = ["error", "message", "reason", "detail"] as const;
const LIST_KEYS = ["errors", "problems", "failed", "refused"] as const;

function saidByJson(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const o = value as Record<string, unknown>;
  for (const k of SAID_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return collapse(v);
    if (v && typeof v === "object" && typeof (v as { message?: unknown }).message === "string") return collapse((v as { message: string }).message);
  }
  for (const k of LIST_KEYS) {
    const v = o[k];
    if (Array.isArray(v) && v.length) return collapse(`${v.length} ${k}, first: ${typeof v[0] === "string" ? v[0] : JSON.stringify(v[0])}`);
  }
  return "";
}

/**
 * What a failed command's stdout says went wrong, redacted as a whole first: the error a JSON result names
 * ({"ok":false,"error":...}, or the first entry of its failed list), else the telling line of the text.
 */
export function stdoutSays(stdout: string | undefined): string {
  if (!stdout) return "";
  const text = redact(stdout).trim();
  if (!text) return "";
  const lines = text.split(/\r?\n/).map(collapse).filter(Boolean);
  for (const candidate of [text, lines.at(-1) ?? ""]) {
    if (!/^[{[]/.test(candidate)) continue;
    try { const said = saidByJson(JSON.parse(candidate)); if (said) return said; } catch { /* not JSON, or cut by the tail */ }
  }
  return tellingLine(lines);
}

/** The engine's own verdict on a command's output: it exited 0 but broke the output contract, so the verdict is the cause. */
const OUTPUT_VERDICT = /Printed no JSON on stdout|Stdout is not one JSON value|Printed more than \d+ bytes on stdout/;
/** An error that says only how the process ended. */
const EXIT_ONLY = /^(?:Step "[^"]*" failed: )?Exited with code -?\d+\.?$/;

/**
 * The reason a failed run's row carries: `<class>: <telling stderr line>`, the line alone when no class fits; what
 * stdout said when stderr was empty (ISC-359); the engine's verdict followed by the stream's line when the output
 * contract was broken; the run's own error when no stream said anything (an action step's error is its reason); and
 * `silent: <error>` only when there was an exit code and nothing on either stream; when the streams said something
 * the ledger may not quote (`classOnly`), the reason says so instead of calling the run silent. Never longer than
 * FAILURE_REASON_CHARS, never more than one line.
 */
export function failureReason(o: { error?: string; stderr?: string; stdout?: string; timedOut?: boolean; classOnly?: string }): string {
  const line = lastStderrLine(o.stderr);
  const said = line ? "" : stdoutSays(o.stdout);
  const heard = line || said;
  const error = collapse(redact(o.error ?? ""));
  // `classOnly`: streams of a class the ledger may not quote; they can name the class but never appear in the reason.
  const cls = classifyFailure(`${heard}\n${error}\n${o.classOnly ?? ""}`, o.timedOut === true);
  const verdict = OUTPUT_VERDICT.test(error);
  const body = verdict ? (heard ? `${error} Last ${line ? "stderr" : "stdout"} line: ${heard}` : error) : heard || error || "the run failed and gave no error";
  const exitOnly = !heard && (!error || EXIT_ONLY.test(error));
  const withheld = exitOnly && (o.classOnly ?? "").trim().length > 0;
  const reason = cls ? `${cls}: ${body}` : withheld ? `${body} (it wrote output, which its data class keeps out of the ledger)` : exitOnly ? `silent: ${body} (nothing on stderr or stdout)` : body;
  const out = reason.length > FAILURE_REASON_CHARS ? `${reason.slice(0, FAILURE_REASON_CHARS - 1)}…` : reason;
  invariant(out.length > 0 && out.length <= FAILURE_REASON_CHARS && !out.includes("\n"), "A failure reason is one non-empty line of at most 200 characters");
  return out;
}

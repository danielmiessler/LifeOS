// Ship fixed Node programs in the exact Bash command. Keep their spelling
// deterministic across Bun versions for ledger replay.
const json = String.raw`
  const r = JSON.parse(input), root = process.argv[1] + "/";
  const [s] = r.testResults;
  if (Array.isArray(r.testResults) && r.testResults.length === 1 && s.name.startsWith(root)) {
    const file = s.name.slice(root.length);
    const success = r.success === true && s.status === "passed" &&
      Array.isArray(s.assertionResults) && s.assertionResults.length === r.numPassedTests &&
      s.assertionResults.every(t => t.status === "passed");
    digest = {file,success,total:r.numTotalTests,passed:r.numPassedTests,
      failed:r.numFailedTests,skipped:r.numPendingTests,todo:r.numTodoTests};
  }
`;

// TAP has no suite path. Node runs one literal file and supplies the counts.
// Only unindented summary lines count, and each label must occur exactly once.
const tap = String.raw`
  const counts = {};
  for (const [,label,n] of input.matchAll(/^#[ \t]+(tests|pass|fail|cancelled|skipped|todo)[ \t]+(0|[1-9]\d*)[ \t]*$/gm)) {
    if (label in counts) throw Error();
    counts[label] = Number(n);
  }
  const {tests:total,pass:passed,fail:failed,cancelled,skipped,todo} = counts;
  const success = passed > 0 && passed === total && !failed && !cancelled && !skipped && !todo;
  digest = {file:process.argv[1],success,total,passed,failed,cancelled,skipped,todo};
`;

// A file that never loaded also produces "not ok" and one failure. Only
// count assertion diagnostics belonging to failed tests, never suite wrappers.
const tapAssertions = String.raw`
  const failures = [...input.matchAll(/^([ \t]*)not ok \d+[^\n]*\n\1  ---\r?\n([\s\S]*?)^\1  \.\.\.\r?$/gm)];
  digest.assertions = failures.filter(([,indent,body]) => {
    const fields = body.split(/\r?\n/).map(line => line.slice(indent.length));
    return fields.some(line => /^  failureType: [\x22\x27]?testCodeFailure[\x22\x27]?$/.test(line)) &&
      fields.some(line => /^  code: [\x22\x27]?ERR_ASSERTION[\x22\x27]?$/.test(line));
  }).length;
`;

export const assertionError = /^(?:(?:Error|error):\s*)?(?:AssertionError\b|ERR_ASSERTION\b|expect\([^)\n]*\)(?:\.\w+)*\.to[A-Z]\w*)/;
const jsonAssertions = `
  if (digest && !r.numRuntimeErrorTestSuites && !s.testExecError && !r.runExecError) {
    digest.assertions = s.assertionResults.filter(t => t.status === "failed" &&
      Array.isArray(t.failureMessages) && t.failureMessages.length &&
      t.failureMessages.every(m => typeof m === "string" && ${assertionError}.test(m))).length;
  }
`;

/** Drain stdout even on a failed test. The digest process exits normally on a
 * malformed report so Bash's pipefail retains the runner's own error code. */
export function compactCommand(command: string, nodeFile?: string, requireAssertions = false, red = requireAssertions): string {
  const program = `
    const fs = require("node:fs");
    let digest;
    try {
      const input = fs.readFileSync(0,"utf8");
      ${nodeFile ? tap : json}${requireAssertions && !nodeFile ? `if (digest && digest.failed && !(r.success === false && s.status === "failed" &&
        Array.isArray(s.assertionResults) && s.assertionResults.length === digest.total &&
        s.assertionResults.filter(t => t.status === "failed").length === digest.failed &&
        s.assertionResults.filter(t => t.status === "passed").length === digest.passed)) digest = undefined;` : ""}
      ${red ? (nodeFile ? tapAssertions : jsonAssertions).trimEnd() + " " : ""}} catch {${requireAssertions ? "digest = undefined;" : ""}}
    const line = JSON.stringify(digest);
    fs.writeFileSync(1, line && Buffer.byteLength(line) <= 4096 ? line : JSON.stringify({success:false}));
  `.trim().replace(/\n */g, " ");
  return `set -o pipefail && ${command} 2>/dev/null | node -e '${program}' -- ${nodeFile ?? '"$root"'}`;
}

export function digestSummary(text: string, file: string, node: boolean, red = false) {
  const invalid = { output: "no clean single-file test report" };
  if (Buffer.byteLength(text) > 4096) return invalid;
  try {
    const d = JSON.parse(text);
    const { total, passed, failed, skipped, todo, cancelled } = d;
    const counts = [total, passed, failed, skipped, todo];
    if (node) counts.push(cancelled);
    if (red && d.assertions !== failed) return invalid;
    if (d.file !== file || typeof d.success !== "boolean" || Object.keys(d).length !== counts.length + (red ? 3 : 2) ||
        !counts.every(n => Number.isSafeInteger(n) && n >= 0)) return invalid;
    const clean = d.success && passed > 0 && passed === total && !failed && !skipped && !todo && !cancelled;
    if (!d.success && failed > 0 && total === passed + failed && !cancelled && !skipped && !todo) {
      return { reportedFile: file, ...(red && { assertions: failed }), output: `${passed} pass, ${failed} fail` + (node ? ", 0 cancelled, 0 skipped, 0 todo" : "") };
    }
    if (red) return invalid;
    if (node && (clean || failed || cancelled || skipped || todo)) {
      return { reportedFile: file, output: `${passed} pass, ${failed} fail, ${cancelled} cancelled, ${skipped} skipped, ${todo} todo` };
    }
    return clean ? { reportedFile: file, output: `${passed} passed` } : invalid;
  } catch { return invalid; }
}

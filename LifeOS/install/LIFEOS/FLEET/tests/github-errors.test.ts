import { expect, test } from "bun:test";
import type { Runner } from "../lib/act";
import { backoffRunner, RateLimited, rateLimitReset, transientGitHub } from "../lib/github-errors";

const NOW = Date.UTC(2026, 11, 16, 12);
const RESET = NOW + 20 * 60_000;
const gh = (stderr: string, code = 1) => Object.assign(new Error(`gh api failed (exit ${code}): ${stderr}`), { code });

test("a used-up rate limit is transient and resets when GitHub says", () => {
  for (const error of [
    gh(`HTTP 403: API rate limit exceeded for user ID 1.\nX-RateLimit-Reset: ${RESET / 1000}`),
    gh(`HTTP 429: You have exceeded a secondary rate limit.\nX-RateLimit-Reset: ${RESET / 1000}`),
    gh(`HTTP 403: Forbidden\nX-RateLimit-Remaining: 0\nX-RateLimit-Reset: ${RESET / 1000}`),
    gh(`gh paused until ${new Date(RESET).toISOString()}: GitHub rate limit`, 75),
  ]) {
    expect(rateLimitReset(error, NOW)).toBe(RESET);
    expect(transientGitHub(error)).toBe(true);
  }
});

test("server errors and network faults are transient; a refusal or a missing object is not", () => {
  for (const stderr of ["HTTP 502: Bad Gateway (https://api.github.com/graphql)", "HTTP 500: Internal Server Error", "HTTP 503",
    "error connecting to api.github.com", "read tcp 10.0.0.2:51234->140.82.112.6:443: read: connection reset by peer",
    "dial tcp: lookup api.github.com: no such host", "net/http: TLS handshake timeout"]) {
    expect(transientGitHub(gh(stderr))).toBe(true);
    expect(rateLimitReset(gh(stderr), NOW)).toBeUndefined();
  }
  for (const stderr of ["HTTP 403: Resource not accessible by integration", "HTTP 404: Not Found", "HTTP 422: Validation Failed",
    "Could not refresh the linked merged PR"]) expect(transientGitHub(gh(stderr))).toBe(false);
});

test("once GitHub reports the limit used up, the pass asks it nothing more and git still runs", async () => {
  const calls: string[] = [];
  const runner: Runner = async (file, args) => {
    calls.push(`${file} ${args[0]}`);
    if (file === "gh") throw gh(`HTTP 403: API rate limit exceeded\nX-RateLimit-Reset: ${RESET / 1000}`);
    return "ok";
  };
  const github = backoffRunner(runner, () => NOW);
  expect(github.limited()).toBeUndefined();
  const first = await github.runner("gh", ["issue", "list"]).catch(error => error);
  expect(first).toBeInstanceOf(RateLimited);
  expect(first.until).toBe(RESET);
  expect(await github.runner("gh", ["pr", "view"]).catch(error => error)).toBe(first);
  expect(await github.runner("git", ["fetch"])).toBe("ok");
  expect(calls).toEqual(["gh issue", "git fetch"]);
  expect(github.limited()).toBe(first);
});

test("other gh failures pass through unchanged and do not stop the pass", async () => {
  let n = 0;
  const github = backoffRunner(async () => { if (n++ === 0) throw gh("HTTP 502: Bad Gateway"); return "ok"; }, () => NOW);
  expect((await github.runner("gh", ["api"]).catch(error => error)).message).toContain("HTTP 502");
  expect(await github.runner("gh", ["api"])).toBe("ok");
  expect(github.limited()).toBeUndefined();
});

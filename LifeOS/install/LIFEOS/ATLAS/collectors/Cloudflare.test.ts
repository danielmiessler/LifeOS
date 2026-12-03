import { expect, test } from "bun:test";
import { fetchRetry, RETRYABLE } from "./Cloudflare";

/** A fetch that answers from a script of responses, one per call, and counts the calls. */
function scripted(...answers: Array<() => Response>) {
  let calls = 0;
  const doFetch = (async () => {
    const next = answers[Math.min(calls, answers.length - 1)]!;
    calls++;
    return next();
  }) as unknown as typeof fetch;
  return { doFetch, calls: () => calls };
}
const ok = () => new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });

test("429 and 5xx are retryable, 4xx is not", () => {
  expect(RETRYABLE(429)).toBe(true);
  expect(RETRYABLE(503)).toBe(true);
  expect(RETRYABLE(504)).toBe(true);
  expect(RETRYABLE(403)).toBe(false);
  expect(RETRYABLE(404)).toBe(false);
});

test("a 503 then a 200 returns the 200", async () => {
  const f = scripted(() => new Response("upstream error", { status: 503 }), ok);
  const res = await fetchRetry("https://cf.test/x", {}, 3, 0, f.doFetch);
  expect(res.status).toBe(200);
  expect(f.calls()).toBe(2);
});

test("a 503 on every try returns the last 503 after the try limit", async () => {
  const f = scripted(() => new Response("upstream error", { status: 503 }));
  const res = await fetchRetry("https://cf.test/x", {}, 3, 0, f.doFetch);
  expect(res.status).toBe(503);
  expect(f.calls()).toBe(3);
});

test("a 403 is final and never retried", async () => {
  const f = scripted(() => new Response("forbidden", { status: 403 }), ok);
  const res = await fetchRetry("https://cf.test/x", {}, 3, 0, f.doFetch);
  expect(res.status).toBe(403);
  expect(f.calls()).toBe(1);
});

test("a 503 with code 10001 (missing token permission) is final", async () => {
  const f = scripted(() => new Response(JSON.stringify({ success: false, errors: [{ code: 10001, message: "x" }] }), { status: 503 }), ok);
  const res = await fetchRetry("https://cf.test/x", {}, 3, 0, f.doFetch);
  expect(res.status).toBe(503);
  expect(f.calls()).toBe(1);
});

test("a network error is retried, and thrown once the tries are spent", async () => {
  let calls = 0;
  const failing = (async () => { calls++; throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
  await expect(fetchRetry("https://cf.test/x", {}, 2, 0, failing)).rejects.toThrow("ECONNRESET");
  expect(calls).toBe(2);
});

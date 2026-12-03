import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// forward(): a store that answers 503 / error 1102 for a large batch must still drain a backlog in smaller batches.
let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vigil-fwd-"));
  process.env.VIGIL_STATE_DIR = dir;
  const rows = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ id: `e${i}`, dedup_key: `k${i}`, source: "services", severity: "high" }));
  writeFileSync(join(dir, "outbox.jsonl"), rows.join("\n") + "\n");
});

const sizesOf = (sizes: number[]) => (async (_u: string, init: RequestInit) => {
  const n = JSON.parse(String(init.body)).length;
  sizes.push(n);
  return n > 5 ? new Response("error code: 1102", { status: 503 }) : new Response("{}", { status: 200 });
}) as unknown as typeof fetch;

test("a backlog drains when batches over 5 hit error 1102", async () => {
  const { forward } = await import("./Emit");
  const sizes: number[] = [];
  const r = await forward({ url: "https://vigil.test", token: "t", fetchImpl: sizesOf(sizes) });
  expect(r.sent).toBe(1000);
  expect(r.remaining).toBe(0);
  expect(sizes.slice(0, 6)).toEqual([100, 50, 25, 12, 6, 3]);
  expect(JSON.parse(readFileSync(join(dir, "sent.json"), "utf8")).length).toBe(1000);
});

test("a batch of 1 that still fails ends the tick and keeps the rest", async () => {
  const { forward } = await import("./Emit");
  let calls = 0;
  const fetchImpl = (async () => { calls++; return new Response("error code: 1102", { status: 503 }); }) as unknown as typeof fetch;
  const r = await forward({ url: "https://vigil.test", token: "t", fetchImpl });
  expect(r.sent).toBe(0);
  expect(r.remaining).toBe(1000);
  expect(calls).toBe(7); // 100, 50, 25, 12, 6, 3, then a batch of 1 that fails and ends the tick
});

test("a 500 that is not error 1102 still ends the tick at once", async () => {
  const { forward } = await import("./Emit");
  let calls = 0;
  const fetchImpl = (async () => { calls++; return new Response("internal error", { status: 500 }); }) as unknown as typeof fetch;
  const r = await forward({ url: "https://vigil.test", token: "t", fetchImpl });
  expect(r.remaining).toBe(1000);
  expect(calls).toBe(1);
});

import { expect, test } from "bun:test";
import { makeUsageLedger, priceMessage, usageOf } from "./TokenXray.ts";
import { writeFileSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dir = mkdtempSync(join(tmpdir(), "xray-pricing-"));
const customFile = join(dir, "custom-pricing.json");
writeFileSync(customFile, JSON.stringify({ models: { "acme-llm-1": { input: 0.12, cacheRead: 0.008, output: 0.8 } } }));
process.env.LIFEOS_CUSTOM_PRICING = customFile;


const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1e-9);

test("opus-5-5: input 4, 5m 5, 1h 8, read 0.20, output 20", () => {
  const u = usageOf({
    input_tokens: 1000,
    cache_read_input_tokens: 200_000,
    cache_creation_input_tokens: 30_000,
    cache_creation: { ephemeral_5m_input_tokens: 10_000, ephemeral_1h_input_tokens: 20_000 },
    output_tokens: 2000,
  });
  const p = priceMessage("claude-opus-5-5", u);
  expect(p.known).toBe(true);
  // 0.004 + 0.04 + 0.05 + 0.16 + 0.04
  near(p.total, 0.004 + 0.04 + 0.05 + 0.16 + 0.04);
});

test("sonnet-5-5 with date suffix and provider prefix", () => {
  const u = usageOf({ input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 });
  near(priceMessage("anthropic/claude-sonnet-5-5-20261001", u).total, 2 + 10 + 0.1);
});

test("haiku-5-5 low tier (<=100k prompt)", () => {
  const u = usageOf({ input_tokens: 50_000, cache_read_input_tokens: 50_000, output_tokens: 1000 });
  near(priceMessage("claude-haiku-5-5", u).total, 0.005 + 0.0005 + 0.0005);
});

test("haiku-5-5 high tier (>100k prompt)", () => {
  const u = usageOf({ input_tokens: 50_000, cache_read_input_tokens: 60_000, output_tokens: 1000 });
  near(priceMessage("claude-haiku-5-5", u).total, 0.025 + 0.003 + 0.0025);
});

test("opus-4-7 prices from the shared pricing table: input 5, output 25", () => {
  const u = usageOf({ input_tokens: 1_000_000, output_tokens: 1_000_000 });
  const p = priceMessage("claude-opus-4-7", u);
  expect(p.known).toBe(true);
  near(p.total, 5 + 25);
});

test("haiku-5-5 tier follows the whole call, not the uncounted part", () => {
  const full = usageOf({ input_tokens: 50_000, cache_read_input_tokens: 60_000, output_tokens: 1000 });
  // Only the output is new (a later streaming record of the same call), but the call's prompt was >100k.
  const delta = { input: 0, read: 0, w5m: 0, w1h: 0, output: 1000 };
  near(priceMessage("claude-haiku-5-5", delta, full).total, 0.0025);
  near(priceMessage("claude-haiku-5-5", delta).total, 0.0005);
});

test("an unseen claude id prices at its tier's current row and is not flagged unknown", () => {
  const u = usageOf({ input_tokens: 1_000_000 });
  const p = priceMessage("claude-opus-9-9", u);
  expect(p.known).toBe(true);
  expect(p.total).toBeGreaterThan(0);
});

test("unknown model falls back to opus-5-5 and is flagged", () => {
  const u = usageOf({ input_tokens: 1_000_000 });
  const p = priceMessage("openai/gpt-x", u);
  expect(p.known).toBe(false);
  near(p.total, 4);
});

test("provider prefix and dotted Claude ids resolve without a custom row", () => {
  const u = usageOf({ input_tokens: 1_000_000, output_tokens: 1_000_000 });
  const a = priceMessage("anthropic/claude-sonnet-5.5", u);
  expect(a.known).toBe(true);
  near(a.total, priceMessage("claude-sonnet-5-5", u).total);
  const g = priceMessage("openai/gpt-5.6-luna", u);
  expect(g.known).toBe(true);
  near(g.total, 0.2 + 1.2);
});

test("a custom row prices an unknown model; no cache-write charge", () => {
  const u = usageOf({ input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, output_tokens: 1_000_000 });
  const p = priceMessage("acme-llm-1", u); // from the temp custom file above
  expect(p.known).toBe(true);
  near(p.total, 0.12 + 0.008 + 0.12 + 0.8);
});

test("a model in no table is unknown and falls back", () => {
  expect(priceMessage("nobody/never-heard-of-it", usageOf({ input_tokens: 1 })).known).toBe(false);
});

test("ledger counts a call once by requestId, else by message.id, else in full", () => {
  const led = makeUsageLedger();
  const withRid = { requestId: "req_1", message: { id: "msg_1" } };
  expect(led.delta(withRid, "out", 100)).toBe(100);
  expect(led.delta(withRid, "out", 100)).toBe(0);
  // Same call logged again with no requestId: message.id is the key.
  const noRid = { message: { id: "msg_2" } };
  expect(led.delta(noRid, "out", 50)).toBe(50);
  expect(led.delta({ message: { id: "msg_2" } }, "out", 50)).toBe(0);
  expect(led.delta({ message: { id: "msg_2" } }, "out", 80)).toBe(30); // high-water mark
  expect(led.firstRecord({ message: { id: "msg_3" } })).toBe(true);
  expect(led.firstRecord({ message: { id: "msg_3" } })).toBe(false);
  // Neither key: nothing to dedupe on, so it counts in full.
  expect(led.delta({}, "out", 7)).toBe(7);
  expect(led.delta({}, "out", 7)).toBe(7);
});

import { expect, test } from "bun:test";
import { mergeBlockers, type BlockerInputs } from "./today";

const now = new Date("2026-12-01T12:00:00.000Z");
type Ev = NonNullable<BlockerInputs["vigilEvents"]>[number];
const ev = (id: string, hhmm: string, severity: string, title: string, extra: Partial<Ev> = {}): Ev =>
  ({ id, ts: `2026-12-01T${hhmm}:00.000Z`, severity, title, source: "relay-health", ...extra });
const titles = (events: Ev[]) => mergeBlockers({ vigilEvents: events }, now).items.map((b) => b.title);

test("a break resolved by a later event from the same source drops off", () => {
  expect(titles([
    ev("1", "08:00", "high", "Texting is broken"),
    ev("2", "09:00", "info", "Texting is working again", { meta: { resolves: "Texting is broken" } }),
  ])).toEqual([]);
});

test("a break that happens again after the recovery stays", () => {
  expect(titles([
    ev("1", "08:00", "high", "Texting is broken"),
    ev("2", "09:00", "info", "Texting is working again", { meta: { resolves: "Texting is broken" } }),
    ev("3", "10:00", "high", "Texting is broken"),
  ])).toEqual(["Texting is broken"]);
});

test("a resolve from another source does not hide the break", () => {
  expect(titles([
    ev("1", "08:00", "high", "Texting is broken"),
    ev("2", "09:00", "info", "ok", { source: "other", meta: { resolves: "Texting is broken" } }),
  ])).toEqual(["Texting is broken"]);
});

test("only the newest summary per source counts", () => {
  const audit = (id: string, hhmm: string, title: string) => ev(id, hhmm, "high", title, { source: "security-audit", meta: { kind: "summary" } });
  expect(titles([
    audit("1", "06:00", "Security audit: 3 critical"),
    audit("2", "09:00", "Security audit: 2 critical"),
  ])).toEqual(["Security audit: 2 critical"]);
});

test("a future-dated resolve never hides a current break", () => {
  expect(titles([
    ev("1", "08:00", "high", "Texting is broken"),
    { ...ev("2", "09:00", "info", "Texting is working again", { meta: { resolves: "Texting is broken" } }), ts: "2027-01-01T00:00:00.000Z" },
  ])).toEqual(["Texting is broken"]);
});

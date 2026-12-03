import { expect, test } from "bun:test";
import { resolveRepo } from "./AchillesRemediate.ts";

const md = [
  "| **Shop** | `~/src/shop` | github.com/someone/shop · https://shop.example.com | | |",
  "| **example.com** | `~/src/site` | https://example.com | | |",
  "| **Archive** | not on this machine | github.com/someone/archive | | |",
].join("\n");
const r = (affected: string) => resolveRepo({ source: "supplychain", affected: [affected], source_ref: "x" }, md, "/claude", "/h");

test("a domain matches only as a whole host", () => {
  expect(r("example.com")).toBe("/h/src/site");
  expect(r("shop.example.com")).toBe("/h/src/shop");
});

test("a project name resolves to its path", () => {
  expect(r("Shop")).toBe("/h/src/shop");
});

test("a row with no path resolves to nothing", () => {
  expect(r("Archive")).toBeNull();
});

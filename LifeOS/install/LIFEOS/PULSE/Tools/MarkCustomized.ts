#!/usr/bin/env bun
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { atomicWriteText } from "../lib/atomic-write";
import { parseFrontmatter, setFrontmatterKeys } from "../lib/frontmatter";
import { dayKey } from "../../TOOLS/lib/Timezone";

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === "--help") {
  console.log("Usage: bun MarkCustomized.ts <path-to-md-file>\n\nSets frontmatter `provenance: customized` on the file.");
  process.exit(args.length === 0 ? 1 : 0);
}

const target = resolve(args[0]!);
if (!existsSync(target)) {
  console.error(`error: file not found: ${target}`);
  process.exit(1);
}

const original = readFileSync(target, "utf8");
const fm = parseFrontmatter(original);
if (fm.data.provenance === "customized") {
  console.log(`already customized: ${target}`);
  process.exit(0);
}

// Edit the two keys in place: nested YAML and key order stay as written (public issue #2532).
const next = setFrontmatterKeys(original, { provenance: "customized", last_updated: dayKey(new Date())! }); // local day, not UTC: public issue #2851, @MatiasBarboza
atomicWriteText(target, next);
console.log(`✓ marked customized: ${target}`);

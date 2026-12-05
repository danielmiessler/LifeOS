import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inventory, toCsv } from "../tools/SkillInventory";

let dir = "";
const skill = (name: string, desc: string, extra = "") => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\n${desc}\n---\nbody\n${extra}`);
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "life2-inv-"));
  skill("A", 'description: "Does a, b"');
  skill("B", "description: Does b");
  mkdirSync(join(dir, "B/Tools"));
  writeFileSync(join(dir, "B/Tools/x.ts"), "");
  writeFileSync(join(dir, "CLAUDE.md"), "x");
  mkdirSync(join(dir, "NoSkill"));
  skill("Long", "description: " + "é".repeat(200));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("inventory", () => {
  test("lists skills with tools flag and proposal", () => {
    const rows = inventory(dir, { B: "why" }).filter((r) => r.skill !== "Long");
    expect(rows).toEqual([
      { skill: "A", description: "Does a, b", has_tools: false, proposed: "keep", reason: "" },
      { skill: "B", description: "Does b", has_tools: true, proposed: "disable", reason: "why" },
    ]);
  });
  test("cuts descriptions at 160 code points", () => {
    const long = inventory(dir, {}).find((r) => r.skill === "Long")!;
    expect([...long.description].length).toBe(160);
  });
  test("csv quotes per RFC 4180", () => {
    const csv = toCsv(inventory(dir, { B: "why" }).filter((r) => r.skill !== "Long"));
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toBe("skill,description,has_tools,proposed,reason");
    expect(lines[1]).toBe('A,"Does a, b",false,keep,');
    expect(lines[2]).toBe("B,Does b,true,disable,why");
    expect(toCsv([{ skill: "Q", description: 'say "hi"', has_tools: false, proposed: "keep", reason: "" }])).toContain('"say ""hi"""');
  });
});

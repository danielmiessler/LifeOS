import { describe, expect, test } from "bun:test";
import { gateOutcome } from "./IsaCodeSyncGate.hook.ts";

describe("gateOutcome", () => {
  test("nothing owed says nothing", () => {
    expect(gateOutcome([])).toBeNull();
  });
  test("an owed entry with no problems, unpublished work or note says nothing", () => {
    expect(gateOutcome([{ repo: "/r", isa: "ISA.md", problems: [] }])).toBeNull();
  });
  test("unpublished work gives a notice, not a block", () => {
    const r = gateOutcome([{ repo: "/r", isa: "ISA.md", problems: [], unpublished: "2 commits not pushed" }]) as Record<string, string>;
    expect(r.decision).toBeUndefined();
    expect(r.systemMessage).toContain("2 commits not pushed");
  });
  test("a problem blocks", () => {
    const r = gateOutcome([{ repo: "/r", isa: "ISA.md", problems: ["no change record"] }]) as Record<string, string>;
    expect(r.decision).toBe("block");
    expect(r.reason).toContain("no change record");
  });
});

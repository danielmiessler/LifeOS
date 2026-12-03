import { describe, expect, test } from "bun:test";
import { classifyClaims } from "../VerificationGate.hook";
import { isScratchPath } from "../lib/transcript-evidence";

// A read-only analysis turn was blocked as a CODE-CLAIM gap for two reasons, both replayed here.
describe("VerificationGate: scratch files and quoted claim phrases", () => {
  test("a quoted phrase named as a claim is not itself a claim", () => {
    const sentence = 'It caught a "tests pass" claim with no test run behind it.';
    expect(classifyClaims(sentence).filter((c) => c.type === "T4")).toEqual([]);
  });

  test("a real test claim still blocks", () => {
    expect(classifyClaims("All 355 tests pass.").some((c) => c.type === "T4")).toBe(true);
  });

  test("scare quotes around a real claim still block", () => {
    expect(classifyClaims('The suite "tests pass" now.').some((c) => c.type === "T4")).toBe(true);
  });

  test("scratchpad and temp files are not code", () => {
    expect(isScratchPath("C:\\Users\\someone\\AppData\\Local\\Temp\\claude\\e01e\\711d\\scratchpad\\h.ts")).toBe(true);
    expect(isScratchPath("/tmp/claude-1000/project/session/scratchpad/probe.ts")).toBe(true);
    expect(isScratchPath("/tmp/x.ts")).toBe(true);
    expect(isScratchPath("/private/var/folders/ab/T/x.ts")).toBe(true);
  });

  test("project files are still code", () => {
    expect(isScratchPath("C:\\Users\\someone\\Projects\\LifeOS\\hooks\\VerificationGate.hook.ts")).toBe(false);
    expect(isScratchPath("/home/user/src/LifeOS/LIFEOS/TOOLS/RepoSync.ts")).toBe(false);
  });
});

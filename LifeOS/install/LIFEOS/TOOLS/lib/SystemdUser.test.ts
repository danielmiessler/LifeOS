import { describe, expect, test } from "bun:test";
import { joinUnitPath } from "./SystemdUser";

describe("joinUnitPath", () => {
  test("puts the given directories first and keeps the manager's PATH", () => {
    expect(joinUnitPath(["/home/u/.bun/bin"], "/usr/local/bin:/usr/bin:/bin:/snap/bin"))
      .toBe("/home/u/.bun/bin:/usr/local/bin:/usr/bin:/bin:/snap/bin");
  });
  test("drops empty entries and repeats", () => {
    expect(joinUnitPath(["/home/u/.bun/bin", "", "/home/u/.bun/bin", "/usr/bin"], "/usr/bin::/bin"))
      .toBe("/home/u/.bun/bin:/usr/bin:/bin");
  });
});

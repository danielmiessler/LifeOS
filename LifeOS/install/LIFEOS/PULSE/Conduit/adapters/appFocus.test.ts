import { describe, expect, test } from "bun:test";
import { platform } from "node:os";
import { capture, parseAppName } from "./appFocus.ts";

describe("parseAppName", () => {
  test("reads the quoted display name from lsappinfo output", () => {
    const out = `"Google Chrome" ASN:0x0-0x85085: (in front) \n    bundleID=[ NULL ] \n`;
    expect(parseAppName(out)).toBe("Google Chrome");
  });

  test("returns empty for output with no quoted name", () => {
    expect(parseAppName("")).toBe("");
    expect(parseAppName("[ NULL ]  ASN:0x0-0x85085:")).toBe("");
  });
});

describe.if(platform() === "darwin")("capture on macOS", () => {
  test("returns the frontmost app without any permission prompt", () => {
    const events = capture({ pollIntervalSec: 120 } as Parameters<typeof capture>[0]);
    expect(events.length).toBeLessThanOrEqual(1);
    if (events[0]) {
      expect(events[0].type).toBe("app-focus");
      expect(events[0].app).not.toBe("");
      expect(events[0].app).not.toBe("loginwindow");
    }
  });
});

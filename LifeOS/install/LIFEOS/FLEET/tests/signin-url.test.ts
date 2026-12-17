import { describe, expect, test } from "bun:test";
import { signinUrl, finishScript } from "../lib/signin";

const LONG_URL =
  "https://claude.com/cai/oauth/authorize?code=true&client_id=fake_client_id_000000000000&state=fake_state_00000000000000000000000000000000";
const SHORT_URL = "https://claude.ai/oauth/authorize?IcQi4Nfakefakefakefakefakefakefakefakefakefake";

describe("signinUrl", () => {
  test("joins a long authorize link wrapped across two lines", () => {
    const log = `Opening browser...\n${LONG_URL.slice(0, 72)}\n${LONG_URL.slice(72)}\n\nPaste code:`;
    expect(signinUrl(log)).toBe(LONG_URL);
  });

  test("returns one copy of a link repeated in an OSC-8 hyperlink", () => {
    const log = `\x1b]8;id=x;${SHORT_URL}\x1b\\${SHORT_URL}\x1b]8;;\x1b\\`;
    const url = signinUrl(log);
    expect(url).not.toBeNull();
    expect(url!.split(SHORT_URL).length - 1).toBe(1);
    expect(url!.startsWith(SHORT_URL)).toBe(true);
    expect(url).not.toContain(SHORT_URL + SHORT_URL);
  });

  test("returns null when the log has no authorize link", () => {
    expect(signinUrl("screen started\nhttps://google.com/not-authorize\nwaiting for sign-in\n")).toBeNull();
  });
});

describe("finishScript", () => {
  const validCode = "FAKE_CODE_0123456789_abcdef#xy";

  test("types nothing when the code is empty", () => {
    const script = finishScript("", "default");
    expect(script.split("\n").filter((line) => line.includes("-X stuff"))).toHaveLength(0);
  });

  test("types a valid code exactly once", () => {
    const script = finishScript(validCode, "fake-account", {
      bun: "/fake/bin/bun",
      secrets: "/fake/Secrets.ts",
      key: "FAKE_TOKEN_KEY",
    });
    const stuffLines = script.split("\n").filter((line) => line.includes("-X stuff"));
    expect(stuffLines).toHaveLength(1);
    expect(stuffLines[0]).toContain(validCode);
  });

  test("throws for an invalid code", () => {
    expect(() => finishScript("not a valid code", "default")).toThrow();
  });
});

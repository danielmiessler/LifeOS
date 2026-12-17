import { describe, expect, test } from "bun:test";
import { gatewayDecision, onGateway } from "./BashRewrite.hook";

const DBX = "https://llm-gateway.example.com/anthropic";

describe("onGateway", () => {
  test("unset or direct API is not a gateway", () => {
    expect(onGateway({})).toBe(false);
    expect(onGateway({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" })).toBe(false);
  });
  test("any other host, or an unparseable value, is a gateway", () => {
    expect(onGateway({ ANTHROPIC_BASE_URL: DBX })).toBe(true);
    expect(onGateway({ ANTHROPIC_BASE_URL: "not a url" })).toBe(true);
  });
});

describe("gatewayDecision", () => {
  test("a plain command is left alone", () => expect(gatewayDecision("true")).toBeNull());
  test("an unguarded rm var is refused, naming the guarded form", () => {
    const d = gatewayDecision("rm $S/old.txt");
    expect(d?.permissionDecision).toBe("deny");
    expect(d?.permissionDecisionReason).toContain("${S:?}");
  });
});


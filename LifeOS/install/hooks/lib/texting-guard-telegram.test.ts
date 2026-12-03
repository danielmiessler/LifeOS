/**
 * The texting guard and SendGate with a Telegram principal: the own line is `tg:<numeric user id>` (Relay's Telegram
 * transport). A listed handle is owned exactly as written, and its digits never make a phone number owned.
 * Every id, number and address here is made up.
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, egressCheck, maskTelegramHandles, ownRecipientsOnly, phoneNumbersOf, telegramHandlesOf, trustedRelaySend, type GuardConfig } from "./texting-guard-core.ts";
import { isOwnLine } from "../../LIFEOS/TOOLS/lib/SendGate.ts";

const OWN = "tg:1002003004";
const FRIEND = "tg:4005006007";
const SEND = "bun ~/.claude/LIFEOS/RELAY/bridge/send.ts";
const cfg = (numbers: string[], trustedHandles: string[] = []): GuardConfig =>
  ({ ...DEFAULT_CONFIG, ownChannels: { numbers, emails: [], discordUserIds: [] }, trustedHandles });

describe("helpers", () => {
  test("phoneNumbersOf leaves Telegram handles out", () => {
    expect(phoneNumbersOf([OWN, "+15555550100", " TG:5"])).toEqual(["+15555550100"]);
  });
  test("telegramHandlesOf keeps only the exact tg:<digits> spelling", () => {
    expect([...telegramHandlesOf([OWN, "+15555550100", "TG:7", "tg: 8", "tg:9a"])]).toEqual([OWN]);
  });
  test("maskTelegramHandles blanks only listed handles", () => {
    const listed = telegramHandlesOf([OWN]);
    expect(maskTelegramHandles(`send ${OWN} hi`, listed)).toBe("send tg:listed hi");
    expect(maskTelegramHandles(`send ${OWN}5 hi`, listed)).toBe(`send ${OWN}5 hi`);
    expect(maskTelegramHandles("send tg:5555550123 hi", listed)).toBe("send tg:5555550123 hi");
  });
});

describe("a send to the principal's own Telegram line", () => {
  const own = cfg([OWN]);
  test("goes unasked, like a send to their own number", () => {
    const cmd = `${SEND} ${OWN} "build finished"`;
    expect(egressCheck(cmd, own, true).ok).toBe(true);
    expect(ownRecipientsOnly(cmd, own)).toBe(true);
  });
  test("to any other Telegram user asks", () => {
    const cmd = `${SEND} tg:5555550123 "hi"`;
    // An unlisted handle's ten digits read as a phone number, which is not owned.
    expect(egressCheck(cmd, own, true).ok).toBe(false);
    expect(ownRecipientsOnly(cmd, own)).toBe(false);
    expect(ownRecipientsOnly(`${SEND} tg:77 "hi"`, own)).toBe(false);
  });
  test("a phone number made of the own handle's digits is never owned", () => {
    const cmd = `${SEND} +1002003004 "hi"`;
    expect(egressCheck(cmd, own, true).ok).toBe(false);
    expect(ownRecipientsOnly(cmd, own)).toBe(false);
  });
  test("the own handle in the body does not waive a foreign recipient", () => {
    expect(ownRecipientsOnly(`${SEND} tg:77 "reply to ${OWN}"`, own)).toBe(false);
  });
  test("a phone number beside the own handle is still judged", () => {
    expect(egressCheck(`${SEND} ${OWN} "call +15555550199"`, own, true).ok).toBe(false);
  });
});

describe("a Relay send to a Ring 1 Telegram handle", () => {
  test("goes unasked only when that exact handle is in chatFrom", () => {
    expect(trustedRelaySend(`${SEND} ${FRIEND} "see you at 6"`, cfg([OWN], [FRIEND]))).toBe(true);
    expect(trustedRelaySend(`${SEND} ${FRIEND} "see you at 6"`, cfg([OWN], []))).toBe(false);
    expect(trustedRelaySend(`${SEND} ${FRIEND} --approved "x"`, cfg([OWN], [FRIEND]))).toBe(false);
  });
});

describe("SendGate isOwnLine", () => {
  test("a tg: handle is own only when the same tg: handle is listed", () => {
    expect(isOwnLine(OWN, { numbers: [OWN] })).toBe(true);
    expect(isOwnLine("tg:77", { numbers: [OWN] })).toBe(false);
  });
  test("a phone number and a tg: handle with the same digits never match", () => {
    expect(isOwnLine("+1002003004", { numbers: [OWN] })).toBe(false);
    expect(isOwnLine(OWN, { numbers: ["+1002003004"] })).toBe(false);
  });
  test("phone numbers match as before", () => {
    expect(isOwnLine("+15555550100", { numbers: ["+1 (555) 555-0100"] })).toBe(true);
  });
});

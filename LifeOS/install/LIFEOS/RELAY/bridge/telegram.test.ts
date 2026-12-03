/**
 * Relay's Telegram transport (telegram.ts) and the places the rest of the bridge reads a `tg:` handle.
 * Every id, token and name here is made up, and every Bot API call goes to a stub: nothing reaches the network.
 */
import { describe, expect, test } from "bun:test";
import { asDirect, CONFIRM_BUTTONS, mapUpdate, normalizeReaction, principalOnlyGroup, replyMarkup, splitText, TelegramClient, TG_SERVICE, updateSender } from "./telegram.ts";
import { HELD_ACTION_MARK, heldActionLine, principalTier, TELEGRAM_SERVICE } from "./handler.ts";
import { asksQuestion, tapbackIntent, YESNO_MARK } from "./tapback.ts";
import { principalThreadIds, resolvePrincipalThread } from "./thread.ts";

const ME = 100200300;
const HANDLE = `tg:${ME}`;
const priv = { id: ME, type: "private" };
const grp = { id: -1001, type: "group" };
const client = { username: "example_bot", download: async () => new Uint8Array([1]) };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the fixtures are Bot API JSON
const one = (u: unknown): any => { const out = mapUpdate(u, client); expect(out).toHaveLength(1); return out[0]; };

describe("mapUpdate", () => {
  test("a direct text maps to the principal's direct thread with the Telegram service", () => {
    const m = one({ update_id: 1, message: { message_id: 3, date: 1, chat: priv, from: { id: ME, is_bot: false }, text: "hi @example_bot" } });
    expect(m.space).toEqual({ id: `Telegram;-;${HANDLE}`, type: "direct", chatId: String(ME) });
    expect(m.message.id).toBe(`${ME}:3`);
    expect(m.message.sender).toEqual({ id: HANDLE, service: "Telegram" });
    expect(m.message.content).toEqual({ type: "text", text: "hi" });
  });

  test("a bot's message maps to nothing", () => {
    expect(mapUpdate({ update_id: 1, message: { message_id: 3, date: 1, chat: priv, from: { id: 5, is_bot: true }, text: "x" } }, client)).toEqual([]);
  });

  test("a photo carries its caption and album id; a reply wraps it", () => {
    const m = one({ update_id: 2, message: { message_id: 4, date: 1, chat: priv, from: { id: ME, is_bot: false }, photo: [{ file_id: "s" }, { file_id: "big" }], caption: "what is this", media_group_id: "77", reply_to_message: { message_id: 2 } } });
    expect(m.message.content.type).toBe("reply");
    expect(m.message.content.target).toEqual({ id: `${ME}:2`, space: { id: `Telegram;-;${HANDLE}` } });
    const inner = m.message.content.content;
    expect(inner).toMatchObject({ type: "attachment", name: "photo-4.jpg", mimeType: "image/jpeg", caption: "what is this", group: "77" });
  });

  test("a voice note goes in as an audio attachment, so the transcriber or the type-it reply handles it", () => {
    const m = one({ update_id: 3, message: { message_id: 5, date: 1, chat: priv, from: { id: ME, is_bot: false }, voice: { file_id: "v", mime_type: "audio/ogg" } } });
    expect(m.message.content).toMatchObject({ type: "attachment", name: "voice-5.ogg", mimeType: "audio/ogg" });
  });

  test("a sticker or other unsupported message maps to nothing", () => {
    expect(mapUpdate({ update_id: 4, message: { message_id: 6, date: 1, chat: priv, from: { id: ME, is_bot: false }, sticker: { file_id: "x" } } }, client)).toEqual([]);
  });

  test("a ✅ tap is a 👍 on the message the button sits on", () => {
    const m = one({ update_id: 9, callback_query: { id: "c", data: "confirm:yes", from: { id: ME, is_bot: false }, message: { message_id: 12, chat: priv } } });
    expect(m.message.content).toEqual({ type: "reaction", emoji: "👍", target: { id: `${ME}:12`, space: { id: `Telegram;-;${HANDLE}` } } });
    expect(m.message.id.startsWith("react:")).toBe(true);
  });

  test("a ❌ tap is a 👎; unknown callback data maps to nothing", () => {
    const m = one({ update_id: 10, callback_query: { id: "c", data: "confirm:no", from: { id: ME, is_bot: false }, message: { message_id: 12, chat: priv } } });
    expect(m.message.content.emoji).toBe("👎");
    expect(mapUpdate({ update_id: 11, callback_query: { id: "c", data: "other", from: { id: ME, is_bot: false }, message: { message_id: 12, chat: priv } } }, client)).toEqual([]);
  });

  test("a tap or reaction in a group stays a group message", () => {
    const t = one({ update_id: 12, callback_query: { id: "c", data: "confirm:yes", from: { id: ME, is_bot: false }, message: { message_id: 12, chat: grp } } });
    expect(t.space.type).toBe("group");
    const r = one({ update_id: 13, message_reaction: { chat: grp, message_id: 8, user: { id: ME, is_bot: false }, date: 1, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "👍" }] } });
    expect(r.space).toEqual({ id: "telegram;+;-1001", type: "group", chatId: "-1001" });
  });

  test("only a newly added reaction counts", () => {
    const base = { chat: priv, message_id: 8, user: { id: ME, is_bot: false }, date: 1 };
    expect(mapUpdate({ update_id: 14, message_reaction: { ...base, old_reaction: [{ type: "emoji", emoji: "👍" }], new_reaction: [{ type: "emoji", emoji: "👍" }] } }, client)).toEqual([]);
    expect(mapUpdate({ update_id: 15, message_reaction: { ...base, old_reaction: [{ type: "emoji", emoji: "👍" }], new_reaction: [] } }, client)).toEqual([]);
    expect(one({ update_id: 16, message_reaction: { ...base, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "👎" }] } }).message.content.emoji).toBe("👎");
  });

  test("updateSender names the Telegram user of a text, a tap and a reaction", () => {
    const text = { update_id: 1, message: { message_id: 3, date: 1, chat: priv, from: { id: ME, is_bot: false }, text: "hi" } };
    const tap = { update_id: 2, callback_query: { id: "c", data: "confirm:yes", from: { id: ME, is_bot: false }, message: { message_id: 5, chat: priv } } };
    const react = { update_id: 3, message_reaction: { chat: priv, message_id: 6, user: { id: ME, is_bot: false }, date: 1, old_reaction: [], new_reaction: [{ type: "emoji", emoji: "👍" }] } };
    for (const u of [text, tap, react]) expect(updateSender(u)).toBe(HANDLE);
    expect(updateSender({ update_id: 4 })).toBeUndefined();
  });
});

describe("the principal-only group", () => {
  const fake = (count: number | Error, status = "member"): any => ({ call: async (method: string) => {
    if (method === "getChatMemberCount") { if (count instanceof Error) throw count; return count; }
    return { status };
  } });
  test("only the principal and the bot: private", async () => { expect(await principalOnlyGroup(fake(2), "-1001", HANDLE, [HANDLE])).toBe(true); });
  test("a third member: a normal group", async () => { expect(await principalOnlyGroup(fake(3), "-1001", HANDLE, [HANDLE])).toBe(false); });
  test("a sender outside allowFrom: never", async () => { expect(await principalOnlyGroup(fake(2), "-1001", "tg:1", [HANDLE])).toBe(false); });
  test("a phone handle in allowFrom: never", async () => { expect(await principalOnlyGroup(fake(2), "-1001", "+15555550100", ["+15555550100"])).toBe(false); });
  test("the principal left: not private", async () => { expect(await principalOnlyGroup(fake(2, "left"), "-1001", HANDLE, [HANDLE])).toBe(false); });
  test("an API failure: not private", async () => { expect(await principalOnlyGroup(fake(new Error("down")), "-1001", HANDLE, [HANDLE])).toBe(false); });

  test("asDirect moves a reply and a reaction onto the direct thread and keeps the group chat id", () => {
    const reply = { space: { id: "telegram;+;-1001", type: "group", chatId: "-1001" }, message: { id: "-1001:7", sender: { id: HANDLE, service: TG_SERVICE }, direction: "inbound", timestamp: new Date(), content: { type: "reply", target: { id: "-1001:5", space: { id: "telegram;+;-1001" } }, content: { type: "text", text: "hi" } } } };
    const d = asDirect(reply as any);
    expect(d.space).toEqual({ id: `Telegram;-;${HANDLE}`, type: "direct", chatId: "-1001" });
    expect(d.message.content.target.space.id).toBe(`Telegram;-;${HANDLE}`);
    const react = { ...reply, message: { ...reply.message, id: "react:-1001:5:9", content: { type: "reaction", emoji: "👍", target: { id: "-1001:5", space: { id: "telegram;+;-1001" } } } } };
    expect(asDirect(react as any).message.content.target).toEqual({ id: "-1001:5", space: { id: `Telegram;-;${HANDLE}` } });
  });
});

describe("buttons", () => {
  test("a held action gets ✅ / ❌", () => {
    const body = `Done with the draft.\n\n${heldActionLine("deploy the site")}`;
    expect(body).toContain(HELD_ACTION_MARK);
    expect(replyMarkup(body, HELD_ACTION_MARK)).toEqual({ text: body, markup: CONFIRM_BUTTONS });
  });
  test("a marked yes/no question gets them, and the marker never leaves", () => {
    const r = replyMarkup(`Should I book it? ${YESNO_MARK}`, HELD_ACTION_MARK);
    expect(r.text).toBe("Should I book it?");
    expect(r.markup).toBe(CONFIRM_BUTTONS);
  });
  test("a plain reply gets none", () => { expect(replyMarkup("Booked.", HELD_ACTION_MARK)).toEqual({ text: "Booked." }); });
  test("the buttons carry no style or other non-standard field", () => {
    for (const b of CONFIRM_BUTTONS.inline_keyboard[0]!) expect(Object.keys(b).sort()).toEqual(["callback_data", "text"]);
  });
  test("asksQuestion counts the marker, so a tap on that reply answers it", () => {
    expect(asksQuestion(`Shall I? ${YESNO_MARK}`)).toBe(true);
    expect(asksQuestion("Booked.")).toBe(false);
  });
  test("a tap on an older message is stale and approves nothing", () => {
    const latest = { id: `${ME}:20`, direction: "outbound", source: "reply", text: heldActionLine("rm -rf build"), timestamp: "" } as any;
    expect(tapbackIntent("👍", `${ME}:12`, latest, true)).toEqual({ kind: "ignore", why: "stale" });
    expect(tapbackIntent("👍", `${ME}:20`, latest, true)).toEqual({ kind: "answer", text: "yes", replyTo: `${ME}:20` });
  });
});

describe("principal tier", () => {
  const msg = (id: string, service?: string) => ({ id: "1", sender: { id, service }, direction: "inbound", timestamp: new Date(), content: {} }) as any;
  test("the transport and the handler agree on the service name", () => { expect(TELEGRAM_SERVICE).toBe(TG_SERVICE); });
  test("an allowlisted tg: handle over Telegram is the principal, even after an iMessage was seen", () => {
    expect(principalTier(msg(HANDLE, "Telegram"), [HANDLE], true)).toBe(true);
  });
  test("a tg: handle not in allowFrom is not", () => { expect(principalTier(msg("tg:9", "Telegram"), [HANDLE])).toBe(false); });
  test("a phone number marked Telegram is not admitted by the Telegram rule", () => {
    expect(principalTier(msg("+15555550100", "Telegram"), ["+15555550100"], true)).toBe(false);
  });
  test("iMessage rules are unchanged", () => {
    expect(principalTier(msg("+15555550100", "iMessage"), ["+15555550100"])).toBe(true);
    expect(principalTier(msg("+15555550100", "SMS"), ["+15555550100"])).toBe(false);
  });
});

describe("the principal's thread", () => {
  test("a tg: handle has one own-line thread, under Telegram", () => {
    expect(principalThreadIds(HANDLE)).toEqual([`Telegram;-;${HANDLE}`]);
    expect(principalThreadIds("+15555550100")[0]).toBe("iMessage;-;+15555550100");
  });
  test("resolvePrincipalThread picks it with no log yet", () => {
    const store = { messages: () => [] };
    expect(resolvePrincipalThread([HANDLE], store, "/nonexistent-thread-root")).toEqual({ sender: HANDLE, thread: `Telegram;-;${HANDLE}` });
    expect(resolvePrincipalThread(["+15555550100"], store, "/nonexistent-thread-root")!.thread).toBe("iMessage;-;+15555550100");
  });
});

describe("TelegramClient", () => {
  const TOKEN = "123:secret-token-value";
  type Call = { url: string; body: any };
  const fakeFetch = (reply: (method: string, body: any) => unknown, calls: Call[] = []) => async (url: string, init?: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ url, body });
    return new Response(JSON.stringify(reply(method, body)));
  };

  test("an API error names the method and never the token", async () => {
    const c = new TelegramClient({ token: TOKEN, fetch: fakeFetch(() => ({ ok: false, error_code: 401, description: "Unauthorized" })) });
    const err = await c.call("getMe").catch((e: Error) => e.message);
    expect(err).toBe("telegram getMe: 401 Unauthorized");
    expect(err).not.toContain("secret");
  });

  test("an empty token is refused", () => { expect(() => new TelegramClient({ token: "" })).toThrow(); });

  test("sendText splits long text, quotes on the first piece, buttons on the last, bold entities at the right offsets", async () => {
    const calls: Call[] = [];
    let n = 0;
    const c = new TelegramClient({ token: TOKEN, fetch: fakeFetch(() => ({ ok: true, result: { message_id: ++n, date: 1 } }), calls) });
    const para = "word ".repeat(700).trim(); // 3499 chars
    const body = `**Start** ${para}\n\n   ${para} **End**`;
    const r = await c.sendText("42", body, true, CONFIRM_BUTTONS, 7);
    expect(calls.length).toBe(2);
    expect(calls[0]!.body.reply_parameters).toEqual({ message_id: 7, allow_sending_without_reply: true });
    expect(calls[1]!.body.reply_parameters).toBeUndefined();
    expect(calls[0]!.body.reply_markup).toBeUndefined();
    expect(calls[1]!.body.reply_markup).toEqual(CONFIRM_BUTTONS);
    for (const call of calls) for (const e of call.body.entities ?? []) {
      expect(call.body.text.slice(e.offset, e.offset + e.length)).toMatch(/^(Start|End)$/);
    }
    expect(calls.flatMap(c => c.body.entities ?? []).length).toBe(2);
    expect(r.id).toBe("42:2");
  });

  test("splitText keeps every piece under the limit and loses no word", () => {
    const text = Array.from({ length: 3000 }, (_, i) => `w${i}`).join(" ");
    const parts = splitText(text, 4000);
    expect(parts.every((p: { text: string }) => p.text.length <= 4000)).toBe(true);
    expect(parts.map((p: { text: string }) => p.text).join(" ")).toBe(text);
    for (const p of parts) expect(text.slice(p.start, p.start + p.text.length)).toBe(p.text);
  });

  test("download refuses a file over 20 MB before fetching it", async () => {
    const calls: Call[] = [];
    const c = new TelegramClient({ token: TOKEN, fetch: fakeFetch(() => ({ ok: true, result: { file_path: "x", file_size: 30 * 1024 * 1024 } }), calls) });
    expect(await c.download("f").catch((e: Error) => e.message)).toBe("attachment over 20 MB");
    expect(calls.length).toBe(1);
  });

  test("a 409 (another bridge polls this bot) calls onConflict", async () => {
    const c = new TelegramClient({ token: TOKEN, fetch: fakeFetch(() => ({ ok: false, error_code: 409, description: "Conflict" })) });
    const it = c.updates(() => { throw new Error("conflict-exit"); });
    expect(await it.next().catch((e: Error) => e.message)).toBe("conflict-exit");
  });

  test("updates yields each update and confirms its offset only on the next poll", async () => {
    const calls: Call[] = [];
    // Every poll returns one more update, so the generator always pauses at a yield and the test can close it.
    // (A stub that answers [] forever would spin the poll loop without ever yielding.)
    const batches = [[{ update_id: 5 }, { update_id: 6 }], [{ update_id: 9 }]];
    const c = new TelegramClient({ token: TOKEN, fetch: fakeFetch(() => ({ ok: true, result: batches.shift() ?? [{ update_id: 99 }] }), calls) });
    const it = c.updates();
    expect((await it.next()).value.update_id).toBe(5);
    expect((await it.next()).value.update_id).toBe(6);
    expect(calls.length).toBe(1);
    expect(calls[0]!.body.offset).toBe(0);
    expect(calls[0]!.body.allowed_updates).toEqual(["message", "message_reaction", "callback_query"]);
    expect((await it.next()).value.update_id).toBe(9);
    expect(calls[1]!.body.offset).toBe(7);
    await it.return(undefined);
    expect(calls.length).toBe(2);
  });

  test("reactions outside Telegram's set are refused; ❤️ maps to its allowed spelling", () => {
    expect(normalizeReaction("❤️")).toBe("❤");
    expect(normalizeReaction("👀")).toBe("👀");
    expect(normalizeReaction("‼️")).toBeUndefined();
  });

  test("sendFile uploads multipart with the field the method needs", async () => {
    const calls: Call[] = [];
    const c = new TelegramClient({ token: TOKEN, fetch: fakeFetch(() => ({ ok: true, result: { message_id: 3, date: 1 } }), calls) });
    const r = await c.sendFile("sendVoice", "42", new Uint8Array([1, 2]), "voice.mp3", "audio/mpeg");
    expect(calls[0]!.url.endsWith("/sendVoice")).toBe(true);
    const form = calls[0]!.body as FormData;
    expect(form.get("chat_id")).toBe("42");
    expect((form.get("voice") as File).type).toBe("audio/mpeg");
    expect(r.id).toBe("42:3");
  });
});

describe("Vigil alerts reach a Telegram principal through Relay", () => {
  test("the own line in ownChannels.numbers is the tg: handle, and the text goes to send.ts with it", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { relayLine, sendText } = await import("../../VIGIL/Tick.ts");
    const dir = mkdtempSync(join(tmpdir(), "relay-tg-vigil-"));
    const configPath = join(dir, "bridge-config.json");
    writeFileSync(configPath, JSON.stringify({ transport: "telegram", allowFrom: [HANDLE], ownChannels: { numbers: [HANDLE] } }));
    const prev = process.env.VIGIL_SEND;
    delete process.env.VIGIL_SEND;
    try {
      expect(relayLine(configPath)).toBe(HANDLE);
      const argv: string[][] = [];
      expect(await sendText("disk almost full", { configPath, spawn: async a => { argv.push(a); return { code: 0, err: "" }; } })).toBe(true);
      expect(argv[0]!.slice(-4)).toEqual([HANDLE, "disk almost full", "--origin", "vigil"]);
    } finally {
      if (prev === undefined) delete process.env.VIGIL_SEND; else process.env.VIGIL_SEND = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("send.ts on the Telegram transport", () => {
  test("a tg: send goes through the bot and is recorded on that user's direct thread", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { telegramTransmit } = await import("./send.ts");
    const { ConversationStore } = await import("./conversation.ts");
    const root = mkdtempSync(join(tmpdir(), "relay-tg-send-"));
    try {
      const store = new ConversationStore(root);
      const sent: { chatId: string; body: string }[] = [];
      const client = { sendText: async (chatId: string, body: string) => { sent.push({ chatId, body }); return { id: `${chatId}:5`, timestamp: new Date(0) }; } } as any;
      const r = await telegramTransmit({ to: HANDLE, body: "build finished", md: false, origin: "test" }, { client, store });
      expect(r).toEqual({ messageId: `${ME}:5` });
      expect(sent).toEqual([{ chatId: String(ME), body: "build finished" }]);
      expect(store.messages(HANDLE, `Telegram;-;${HANDLE}`).map(m => m.text)).toEqual(["build finished"]);
      await expect(telegramTransmit({ to: "+15555550100", body: "x", md: false, origin: "test" }, { client, store })).rejects.toThrow("only to tg:");
      expect(sent.length).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("the setup helper", () => {
  test("sendersOf lists each person who wrote to the bot once, and never a bot", async () => {
    const { sendersOf } = await import("./telegram.ts");
    const s = sendersOf([
      { update_id: 1, message: { message_id: 1, chat: priv, from: { id: ME, is_bot: false, first_name: "Alex", username: "alex_example" }, text: "hi" } },
      { update_id: 2, message: { message_id: 2, chat: priv, from: { id: ME, is_bot: false, first_name: "Alex" }, text: "again" } },
      { update_id: 3, message: { message_id: 3, chat: grp, from: { id: 7, is_bot: true, first_name: "Other bot" }, text: "x" } },
      { update_id: 4, callback_query: { id: "c" } },
    ]);
    expect([...s]).toEqual([[HANDLE, "Alex"]]);
  });
});

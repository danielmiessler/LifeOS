/**
 * Telegram transport for Tex (`transport: "telegram"` in the bridge config).
 *
 * For a principal without iMessage: the bridge long-polls one Telegram bot with getUpdates and answers through the
 * Bot API. Everything above the transport (handler.ts, session.ts, the thread, the guard) sees the same message
 * shapes the Linq transport produces, so the line behaves the same: 👀 on receipt, typing, progress, stop, 👍/👎 as
 * yes/no, ask first.
 *
 * Identity: a Telegram user is the handle `tg:<numeric user id>`. Telegram's servers set that id on every update,
 * so it cannot be typed or spoofed by a sender. Only handles in bridge-config allowFrom drive the DA; Security Rings
 * members may list the same handles (LIFEOS/RINGS/policy.ts).
 *
 * The bot token lives in the install .env as LIFEOS_RELAY_TELEGRAM_BOT_TOKEN and is never logged.
 *
 * API: https://core.telegram.org/bots/api
 */
import { richText } from "./linq.ts";
import type { IncomingMessage, MessageSpace } from "./handler.ts";
import { YESNO_MARK } from "./tapback.ts";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type Update = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- Bot API JSON, validated field by field below

export const TG_SERVICE = "Telegram";
export const TELEGRAM_TOKEN_ENV = "LIFEOS_RELAY_TELEGRAM_BOT_TOKEN";
/** A Telegram handle as Relay names a Telegram user. */
export const TG_HANDLE = /^tg:\d+$/;
export const handleFor = (userId: number | string): string => `tg:${userId}`;

/** Direct chats keep the `<service>;-;<sender>` shape the thread log is keyed by; groups are `telegram;+;<chat id>`. */
export function threadIdFor(chatId: number | string, isGroup: boolean, sender: string): string {
  return isGroup ? `telegram;+;${chatId}` : `${TG_SERVICE};-;${sender}`;
}

export interface Mapped { space: MessageSpace & { chatId: string }; message: IncomingMessage }

/** Bots may download files up to 20 MB through the Bot API. */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** Telegram rejects a text over 4096 characters; 4000 leaves room. */
export const MAX_TEXT = 4000;

/** ✅ / ❌ under a held action or a yes/no question. A tap is read as a 👍 / 👎 on that message (mapUpdate). */
export const CONFIRM_DATA = { yes: "confirm:yes", no: "confirm:no" } as const;
export const CONFIRM_BUTTONS = { inline_keyboard: [[
  { text: "✅ Yes", callback_data: CONFIRM_DATA.yes },
  { text: "❌ No", callback_data: CONFIRM_DATA.no },
]] };

const at = (unix?: number): Date => (typeof unix === "number" ? new Date(unix * 1000) : new Date());
const isGroupChat = (chat: { type?: string } | undefined): boolean => chat?.type === "group" || chat?.type === "supergroup";

/** The Telegram user who sent an update, as a handle, or undefined when the update names no user. */
export function updateSender(u: Update): string | undefined {
  const id = u?.message?.from?.id ?? u?.callback_query?.from?.id ?? u?.message_reaction?.user?.id;
  return typeof id === "number" ? handleFor(id) : undefined;
}

/**
 * One Bot API update → zero or more handler messages. A caption with a photo is one message: the attachment
 * carries it. A ✅ / ❌ tap and an emoji reaction both become a reaction on the message they were made on, so the
 * tapback rules (tapback.ts) decide them: only the DA's newest reply counts, and only one that asked something.
 */
export function mapUpdate(u: Update, client: Pick<TelegramClient, "username" | "download">): Mapped[] {
  const m = u?.message;
  if (m?.from && !m.from.is_bot && m.chat && typeof m.message_id === "number") {
    const chatId = String(m.chat.id);
    const isGroup = isGroupChat(m.chat);
    const sender = handleFor(m.from.id);
    const space = { id: threadIdFor(chatId, isGroup, sender), type: isGroup ? "group" : "direct", chatId };
    const content = messageContent(m, client);
    if (!content) return [];
    const wrapped = m.reply_to_message?.message_id
      ? { type: "reply", target: { id: `${chatId}:${m.reply_to_message.message_id}`, space: { id: space.id } }, content }
      : content;
    return [{ space, message: { id: `${chatId}:${m.message_id}`, sender: { id: sender, service: TG_SERVICE }, direction: "inbound", timestamp: at(m.date), content: wrapped } }];
  }
  const cq = u?.callback_query;
  if (cq?.from && !cq.from.is_bot && cq.message?.chat && typeof cq.message.message_id === "number" && (cq.data === CONFIRM_DATA.yes || cq.data === CONFIRM_DATA.no)) {
    return [reaction(cq.message.chat, cq.from.id, cq.message.message_id, cq.data === CONFIRM_DATA.yes ? "👍" : "👎", u.update_id, new Date())];
  }
  const r = u?.message_reaction;
  if (r?.user && !r.user.is_bot && r.chat && typeof r.message_id === "number") {
    // Only a newly added emoji counts; removing a reaction never answers anything.
    const before = new Set((r.old_reaction ?? []).map((x: { emoji?: string }) => x.emoji));
    const added = (r.new_reaction ?? []).find((x: { type?: string; emoji?: string }) => x.type === "emoji" && x.emoji && !before.has(x.emoji));
    if (!added) return [];
    return [reaction(r.chat, r.user.id, r.message_id, added.emoji, u.update_id, at(r.date))];
  }
  return [];
}

function reaction(chat: { id: number | string; type?: string }, userId: number, messageId: number, emoji: string, updateId: unknown, when: Date): Mapped {
  const chatId = String(chat.id);
  const isGroup = isGroupChat(chat);
  const sender = handleFor(userId);
  const space = { id: threadIdFor(chatId, isGroup, sender), type: isGroup ? "group" : "direct", chatId };
  return { space, message: {
    id: `react:${chatId}:${messageId}:${String(updateId)}`, sender: { id: sender, service: TG_SERVICE }, direction: "inbound", timestamp: when,
    content: { type: "reaction", emoji, target: { id: `${chatId}:${messageId}`, space: { id: space.id } } },
  } };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function messageContent(m: Update, client: Pick<TelegramClient, "username" | "download">): any {
  if (typeof m.text === "string" && m.text.trim()) return { type: "text", text: stripBotMention(m.text, client.username) };
  // A voice note goes in as audio: session.ts transcribes it where a local transcriber is installed, and the handler
  // asks the principal to type it where none is.
  const voice = m.voice ?? m.audio;
  if (voice?.file_id) {
    return { type: "attachment", name: m.audio?.file_name ?? `voice-${m.message_id}.ogg`, mimeType: voice.mime_type ?? "audio/ogg", caption: m.caption ?? "", read: () => client.download(voice.file_id) };
  }
  const file = m.document ?? (Array.isArray(m.photo) ? m.photo[m.photo.length - 1] : undefined);
  if (!file?.file_id) return undefined;
  // index.ts hands `caption` to ingestAttachment, so a photo and its caption are one question.
  const content: Record<string, unknown> = {
    type: "attachment", name: m.document?.file_name ?? `photo-${m.message_id}.jpg`, mimeType: m.document?.mime_type ?? "image/jpeg",
    caption: m.caption ?? "", read: () => client.download(file.file_id),
  };
  // Photos sent together share a media_group_id; index.ts joins them into one message.
  if (m.media_group_id) content.group = String(m.media_group_id);
  return content;
}

/**
 * A group whose only members are one principal and this bot is that principal's direct line in another window.
 * Checked on every message, never cached, so the moment anyone else joins, the group falls back to the strict
 * group path in handler.ts, which stays silent (the Bot API cannot list a group's members, so groupMembers is
 * absent there). Any API failure counts as "not private".
 */
export async function principalOnlyGroup(client: Pick<TelegramClient, "call">, chatId: string, sender: string, allowFrom: readonly string[]): Promise<boolean> {
  if (!allowFrom.includes(sender) || !TG_HANDLE.test(sender)) return false;
  try {
    const count = await client.call<number>("getChatMemberCount", { chat_id: chatId });
    if (count !== 2) return false;
    const member = await client.call<{ status: string }>("getChatMember", { chat_id: chatId, user_id: Number(sender.slice(3)) });
    return ["creator", "administrator", "member"].includes(member.status);
  } catch { return false; }
}

/** The same message, moved onto the principal's direct thread; replies still go to the group's chat id. */
export function asDirect(m: Mapped): Mapped {
  const sender = m.message.sender?.id ?? "";
  const id = threadIdFor(m.space.chatId, false, sender);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const content: any = m.message.content;
  const moved = (content?.type === "reply" || content?.type === "reaction") && content.target
    ? { ...content, target: { ...content.target, space: { id } } }
    : content;
  return { space: { id, type: "direct", chatId: m.space.chatId }, message: { ...m.message, content: moved } };
}

/**
 * What a reply looks like on Telegram: the marker removed, and ✅ / ❌ buttons when the reply holds an action for
 * the principal's yes (`heldMark`, handler.ts heldActionLine) or ends a yes/no question with the marker.
 */
export function replyMarkup(body: string, heldMark: string): { text: string; markup?: typeof CONFIRM_BUTTONS } {
  const asks = body.includes(YESNO_MARK);
  const text = body.split(YESNO_MARK).join("").trimEnd();
  return asks || text.includes(heldMark) ? { text, markup: CONFIRM_BUTTONS } : { text };
}

function stripBotMention(text: string, username?: string): string {
  if (!username) return text;
  return text.replace(new RegExp(`@${username.replace(/[^A-Za-z0-9_]/g, "")}\\b`, "gi"), "").trim() || text;
}

/** Telegram's reaction set is fixed; an emoji outside it cannot be sent. */
const REACTIONS = new Set(["👍", "👎", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱", "🤬", "😢", "🎉", "🤩", "🙏", "👌", "🕊", "🤡", "🥱", "🥴", "😍", "🐳", "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡", "🍌", "🏆", "💔", "🤨", "😐", "🍓", "🍾", "💋", "🖕", "😈", "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈", "😇", "😨", "🤝", "✍", "🤗", "🫡", "🎅", "🎄", "☃", "💅", "🤪", "🗿", "🆒", "💘", "🙉", "🦄", "😘", "💊", "🙊", "😎", "👾", "🤷‍♂", "🤷", "🤷‍♀", "😡"]);
/** The emoji as Telegram's reaction list spells it (no variation selector), or undefined when it is not allowed. */
export function normalizeReaction(emoji: string): string | undefined {
  const plain = emoji.replace(/️/g, "");
  return REACTIONS.has(plain) ? plain : undefined;
}

/** Split at paragraph, then line, then word boundaries so no piece passes `max`; each piece keeps its offset. */
export function splitText(text: string, max: number): { text: string; start: number }[] {
  const out: { text: string; start: number }[] = [];
  let start = 0;
  while (text.length - start > max) {
    const window = text.slice(start, start + max);
    let cut = window.lastIndexOf("\n\n");
    if (cut < max / 2) cut = window.lastIndexOf("\n");
    if (cut < max / 2) cut = window.lastIndexOf(" ");
    if (cut < max / 2) cut = max;
    out.push({ text: window.slice(0, cut), start });
    start += cut;
    while (start < text.length && /\s/.test(text[start]!)) start++;
  }
  if (start < text.length || !out.length) out.push({ text: text.slice(start), start });
  return out;
}

export interface TelegramClientOptions { token: string; fetch?: Fetch; log?: (event: string, data?: Record<string, unknown>) => void }

export class TelegramClient {
  private readonly base: string;
  private readonly fileBase: string;
  private readonly fetcher: Fetch;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  /** The bot's own username, set by me(); a mention of it is removed from group texts. */
  username?: string;

  constructor(opts: TelegramClientOptions) {
    if (!opts.token) throw new Error(`${TELEGRAM_TOKEN_ENV} is empty`);
    this.base = `https://api.telegram.org/bot${opts.token}`;
    this.fileBase = `https://api.telegram.org/file/bot${opts.token}`;
    this.fetcher = opts.fetch ?? fetch;
    this.log = opts.log ?? (() => {});
  }

  /** One Bot API call with a JSON body; a reply with ok:false throws with Telegram's code and description. */
  async call<T = unknown>(method: string, body: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const res = await this.fetcher(`${this.base}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    return this.result<T>(method, res);
  }

  /** One Bot API call with a file upload (multipart/form-data). */
  async upload<T = unknown>(method: string, form: FormData, timeoutMs = 60_000): Promise<T> {
    const res = await this.fetcher(`${this.base}/${method}`, { method: "POST", body: form, signal: AbortSignal.timeout(timeoutMs) });
    return this.result<T>(method, res);
  }

  private async result<T>(method: string, res: Response): Promise<T> {
    const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` })) as { ok?: boolean; result?: T; description?: string; error_code?: number };
    // The URL carries the token, so an error names only the method, never the URL.
    if (json?.ok !== true) throw new Error(`telegram ${method}: ${json?.error_code ?? res.status} ${String(json?.description ?? "").slice(0, 200)}`);
    return json.result as T;
  }

  async me(): Promise<{ id: number; username: string }> {
    const me = await this.call<{ id: number; username: string }>("getMe");
    if (typeof me?.id !== "number" || typeof me.username !== "string") throw new Error("telegram getMe returned no bot");
    this.username = me.username;
    return me;
  }

  /**
   * Long-poll forever. An update's offset is confirmed only after the caller has handled it, so a crash replays it
   * and the conversation store recognizes the duplicate. `onConflict` runs when another program polls this bot
   * (HTTP 409): two bridges must never take the same texts, so the default is to exit.
   */
  async *updates(onConflict: () => never = () => process.exit(3)): AsyncGenerator<Update> {
    let offset = 0;
    let backoff = 1_000;
    for (;;) {
      let batch: Update[];
      try {
        batch = await this.call<Update[]>("getUpdates", { offset, timeout: 50, allowed_updates: ["message", "message_reaction", "callback_query"] }, 65_000);
        if (!Array.isArray(batch)) throw new Error("telegram getUpdates returned no list");
        backoff = 1_000;
      } catch (e) {
        if (/getUpdates: 409/.test(String(e))) { this.log("telegram_conflict_exit", { error: String(e).slice(0, 200) }); onConflict(); }
        this.log("telegram_poll_error", { error: String(e).slice(0, 200), retryMs: backoff });
        await Bun.sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
        continue;
      }
      for (const u of batch) {
        if (typeof u?.update_id !== "number") continue;
        yield u;
        offset = u.update_id + 1;
      }
    }
  }

  /**
   * Send a text, split under Telegram's limit. `rich` turns **bold** into bold entities. `replyMarkup` goes on the
   * last piece, and the first piece quotes `replyToMessageId` when given (a reply to a photo or file shows which one
   * it answers; if that message is gone, it still sends). Returns the last piece's id.
   */
  async sendText(chatId: string, body: string, rich: boolean, replyMarkup?: Record<string, unknown>, replyToMessageId?: number): Promise<{ id: string; timestamp: Date }> {
    const { value, decorations } = rich ? richText(body) : { value: body, decorations: [] as { range: [number, number] }[] };
    const pieces = splitText(value, MAX_TEXT);
    let last: { message_id: number; date: number } | undefined;
    for (const [i, piece] of pieces.entries()) {
      const end = piece.start + piece.text.length;
      const entities = decorations
        .filter((d) => d.range[0] >= piece.start && d.range[1] <= end)
        .map((d) => ({ type: "bold", offset: d.range[0] - piece.start, length: d.range[1] - d.range[0] }));
      const quote = i === 0 && replyToMessageId ? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } } : {};
      const markup = i === pieces.length - 1 && replyMarkup ? { reply_markup: replyMarkup } : {};
      last = await this.call("sendMessage", { chat_id: chatId, text: piece.text, link_preview_options: { is_disabled: true }, ...(entities.length ? { entities } : {}), ...quote, ...markup });
    }
    if (typeof last?.message_id !== "number") throw new Error("telegram sendMessage returned no message");
    return { id: `${chatId}:${last.message_id}`, timestamp: at(last.date) };
  }

  /** Send a file as a photo (`sendPhoto`) or a voice note (`sendVoice`). */
  async sendFile(method: "sendPhoto" | "sendVoice", chatId: string, bytes: Uint8Array, name: string, mimeType: string): Promise<{ id: string; timestamp: Date }> {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append(method === "sendPhoto" ? "photo" : "voice", new Blob([bytes], { type: mimeType }), name);
    const sent = await this.upload<{ message_id: number; date: number }>(method, form);
    if (typeof sent?.message_id !== "number") throw new Error(`telegram ${method} returned no message`);
    return { id: `${chatId}:${sent.message_id}`, timestamp: at(sent.date) };
  }

  typing(chatId: string, state: "start" | "stop"): Promise<unknown> {
    // Telegram's typing indicator lasts about 5 seconds and has no explicit stop; the handler refreshes it.
    if (state === "stop") return Promise.resolve();
    return this.call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => undefined);
  }

  /** React to `<chat id>:<message id>` with one emoji from Telegram's reaction set; throws when it is not in the set. */
  async react(messageRef: string, emoji: string): Promise<void> {
    const [chatId, messageId] = messageRef.split(":");
    const e = normalizeReaction(emoji);
    if (!e || !chatId || !messageId) throw new Error("react unavailable");
    await this.call("setMessageReaction", { chat_id: chatId, message_id: Number(messageId), reaction: [{ type: "emoji", emoji: e }] });
  }

  /** Bytes come only from Telegram's own file endpoint, never from a URL a message names. */
  async download(fileId: string): Promise<Uint8Array> {
    const f = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!f?.file_path) throw new Error("telegram getFile returned no path");
    if ((f.file_size ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error("attachment over 20 MB");
    const res = await this.fetcher(`${this.fileBase}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`attachment download ${res.status}`);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("attachment over 20 MB");
    return new Uint8Array(buf);
  }
}

/** The people who wrote to the bot in a batch of updates, as `tg:<id>` handles with the name Telegram shows for them. */
export function sendersOf(updates: readonly Update[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const u of updates) {
    const from = u?.message?.from;
    if (typeof from?.id !== "number" || from.is_bot) continue;
    out.set(handleFor(from.id), [from.first_name, from.last_name, from.username ? `@${from.username}` : ""].filter(s => typeof s === "string" && s).join(" "));
  }
  return out;
}

// Setup helper: `bun --env-file ~/.claude/.env LIFEOS/RELAY/bridge/telegram.ts ids` prints the handle of everyone who
// has written to the bot, so the principal can copy their own `tg:<id>` into allowFrom. It reads pending updates
// without confirming them, so the bridge still receives those messages later. Run it while the bridge is stopped:
// Telegram lets one program poll a bot at a time.
if (import.meta.main) {
  if (process.argv[2] !== "ids") {
    console.error("usage: bun --env-file ~/.claude/.env LIFEOS/RELAY/bridge/telegram.ts ids");
    process.exit(2);
  }
  const token = process.env[TELEGRAM_TOKEN_ENV] ?? "";
  if (!token) {
    console.error(`${TELEGRAM_TOKEN_ENV} is not set. Put it in the install .env and pass that file with --env-file.`);
    process.exit(1);
  }
  try {
    const tg = new TelegramClient({ token });
    const me = await tg.me();
    const senders = sendersOf(await tg.call<Update[]>("getUpdates", { timeout: 0, allowed_updates: ["message"] }));
    console.log(`bot: @${me.username}`);
    if (!senders.size) console.log("No messages yet. Send the bot any text from your own Telegram account, then run this again.");
    for (const [handle, name] of senders) console.log(`${handle}  ${name}`);
  } catch (e) {
    const why = String(e instanceof Error ? e.message : e);
    console.error(/: 409 /.test(why) ? "Another program is polling this bot (is the bridge running?). Stop it and run this again." : why);
    process.exit(1);
  }
}

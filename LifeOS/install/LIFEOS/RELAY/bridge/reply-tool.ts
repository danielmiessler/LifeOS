#!/usr/bin/env bun
/**
 * Tex F53: the reply tool. A text session's words reach the principal only through this tool; whatever else the session
 * writes stays its own working note (the session is not the conversation). The tool does nothing by itself: the bridge
 * reads each call's text from the run's stream and sends it as the turn's reply when the turn ends, through the same
 * path as before (machinery check, codes masked, voice, split). One MCP server over stdio, newline-delimited JSON-RPC.
 */
import { createInterface } from "node:readline";

export const REPLY_TOOL_SERVER = "tex";
export const REPLY_TOOL_NAME = "reply";

const TOOL = {
  name: REPLY_TOOL_NAME,
  description: "Text the person you are talking to. This is the only way anything you write reaches their phone; every other word you write is your own working note and is never delivered. Send your finished reply here as the last thing you do in the turn. Each call replaces the one before, so the last text you send is the one they read. Write it for someone reading on a phone: the outcome in plain words, with no file paths, commands, flags, ids, hashes or code. It is delivered when your turn ends.",
  inputSchema: { type: "object", properties: { text: { type: "string", description: "The text message, exactly as they should read it." } }, required: ["text"], additionalProperties: false },
};

export function handle(msg: { id?: unknown; method?: unknown; params?: { protocolVersion?: unknown; name?: unknown; arguments?: { text?: unknown } } }): object | null {
  if (!msg || typeof msg !== "object" || msg.id === undefined || msg.id === null) return null; // a notification gets no answer
  const ok = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return ok({ protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: REPLY_TOOL_SERVER, version: "1.0.0" } });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: [TOOL] });
    case "tools/call": {
      if (msg.params?.name !== REPLY_TOOL_NAME) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } };
      const text = msg.params?.arguments?.text;
      if (typeof text !== "string" || !text.trim()) return ok({ content: [{ type: "text", text: "Nothing was queued: the text was empty." }], isError: true });
      return ok({ content: [{ type: "text", text: "Saved as your reply. It reaches their phone when your turn ends; a later call replaces it." }] });
    }
    default: return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } };
  }
}

if (import.meta.main) {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg: Parameters<typeof handle>[0];
    try { msg = JSON.parse(line); } catch { return; }
    const out = handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
}

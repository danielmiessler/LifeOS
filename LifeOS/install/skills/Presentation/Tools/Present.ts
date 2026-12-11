#!/usr/bin/env bun
/**
 * Present.ts — serve a template deck locally for presenting and editing.
 *
 * Usage:  bun Present.ts --dir <deck-directory> [--port 7345] [--deck deck.html]
 * Then:   open the printed URL. F = fullscreen (external display),
 *         S = speaker view (notes, next slide, timer on the laptop),
 *         E = edit mode (Keynote-style in-place editing; Done/⌘S saves).
 *
 * POST /save writes edited sections back into the deck file between the
 * <!-- SLIDES:START --> / <!-- SLIDES:END --> markers (atomic tmp+rename).
 * Binds 127.0.0.1 only, so the editor is never exposed on venue wifi. Every
 * request, static files included, must carry a loopback Host (and a loopback
 * Origin when one is sent), so a DNS-rebound page can neither read the served
 * directory nor write the deck; /save also requires a JSON content type.
 * Serving over HTTP (not file://) keeps the speaker-view popup and
 * cross-window sync reliable in Chrome.
 */
import { resolve } from "path";
import { renameSync, unlinkSync, writeFileSync } from "fs";
import { resolveDeckFile } from "./Build.ts";

const args = Bun.argv.slice(2);
const flag = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const port = Number(flag("port", "7345"));
const deck = flag("deck", "deck.html");
const root = resolve(flag("dir", process.cwd()));

const types: Record<string, string> = {
  html: "text/html", css: "text/css", js: "text/javascript",
  png: "image/png", webp: "image/webp", svg: "image/svg+xml",
  woff: "font/woff", woff2: "font/woff2", json: "application/json",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(req, server) {
    // Loopback binding alone does not stop a page in the same browser from
    // reaching this server: a site whose DNS name is rebound to 127.0.0.1 is
    // same-origin with it and can read every response. The browser still sends
    // that site's name as Host, so every request, static files included, must
    // name a loopback Host, and a loopback Origin when it sends one.
    const local = new Set([`127.0.0.1:${server.port}`, `localhost:${server.port}`]);
    const host = (req.headers.get("host") ?? "").toLowerCase();
    const origin = req.headers.get("origin");
    if (!local.has(host) || (origin !== null && !local.has(origin.toLowerCase().replace(/^http:\/\//, "")))) {
      return json({ ok: false, error: "forbidden" }, 403);
    }

    const url = new URL(req.url);

    if (req.method === "POST" && url.pathname === "/save") {
      // A cross-site POST must also pass a CORS preflight this server never
      // grants, because only a JSON content type is accepted.
      const ctype = req.headers.get("content-type") ?? "";
      if (!ctype.toLowerCase().startsWith("application/json")) {
        return json({ ok: false, error: "forbidden" }, 403);
      }
      try {
        const { html } = (await req.json()) as { html?: unknown };
        if (typeof html !== "string" || !html.includes("<section")) {
          return json({ ok: false, error: "bad payload" }, 400);
        }
        const deckPath = resolveDeckFile(root, deck);
        if (!deckPath) return json({ ok: false, error: "deck not found" }, 404);
        const cur = await Bun.file(deckPath).text();
        const START = "<!-- SLIDES:START -->";
        const END = "<!-- SLIDES:END -->";
        const s = cur.indexOf(START);
        const e = cur.lastIndexOf(END);
        if (s === -1 || e === -1 || e < s) {
          return json({ ok: false, error: "SLIDES markers missing in deck file" }, 500);
        }
        const next = cur.slice(0, s + START.length) + "\n\n    " + html + "\n\n    " + cur.slice(e);
        const tmp = `${deckPath}.${crypto.randomUUID()}.tmp`;
        writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
        try { renameSync(tmp, deckPath); }
        catch (err) { unlinkSync(tmp); throw err; }
        return json({ ok: true, bytes: next.length });
      } catch (err) {
        return json({ ok: false, error: String(err) }, 500);
      }
    }

    let path: string;
    try { path = decodeURIComponent(url.pathname); }
    catch { return new Response("bad path", { status: 400 }); }
    const file = resolveDeckFile(root, path === "/" ? deck : `.${path}`);
    if (!file) return new Response("not found", { status: 404 });
    const ext = file.split(".").pop() ?? "";
    return new Response(Bun.file(file), {
      headers: {
        "content-type": types[ext] ?? "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  },
});

console.log(`Deck: http://localhost:${port}/  (F = fullscreen, S = speaker view, E = edit)`);
console.log(`Serving: ${root}`);

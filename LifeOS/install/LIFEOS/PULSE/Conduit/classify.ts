/**
 * Deterministic creation/consumption classifier (v1, no model).
 *
 * This is the honest v1 proxy for consumption versus creation: a static
 * app→kind map. The v2 local-model layer refines ambiguous cases (e.g. "research on
 * YouTube" vs "cat videos") — but the coarse app-level split is useful on its own and
 * needs zero inference. Edit these lists to taste; they are data, not logic.
 */
import type { BlockKind } from "./types.ts";

const CREATION = [
  "terminal", "iterm", "iterm2", "kitty", "ghostty", "alacritty", "warp", "rex", "herdr",
  "code", "cursor", "vscode", "xcode", "zed", "nvim", "vim", "neovim",
  "logic", "logic pro", "descript", "ableton", "final cut", "davinci",
  "obsidian", "notion", "figma", "sketch", "pixelmator", "photoshop",
];

const CONSUMPTION = [
  "safari", "google chrome", "chrome", "arc", "firefox", "brave", "edge",
  "mail", "spark", "superhuman", "outlook",
  "messages", "slack", "discord", "telegram", "whatsapp", "signal",
  "twitter", "x", "youtube", "reddit", "instagram", "tiktok", "news",
];

/**
 * Classify a foreground app name into a creation/consumption/neutral bucket.
 * Match whole words case-insensitively so a short key cannot match a substring of another app's name.
 * Unknown apps are neutral (never guessed).
 */
function hasWord(app: string, key: string): boolean {
  const edge = (c: string | undefined) => c === undefined || !/[a-z0-9]/.test(c);
  for (let at = app.indexOf(key); at >= 0; at = app.indexOf(key, at + 1)) {
    if (edge(app[at - 1]) && edge(app[at + key.length])) return true;
  }
  return false;
}

export function classifyApp(app: string): BlockKind {
  const a = app.trim().toLowerCase();
  if (!a) return "neutral";
  if (CREATION.some((k) => hasWord(a, k))) return "creation";
  if (CONSUMPTION.some((k) => hasWord(a, k))) return "consumption";
  return "neutral";
}

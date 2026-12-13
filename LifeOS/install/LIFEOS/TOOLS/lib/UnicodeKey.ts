/**
 * UnicodeKey — keys, slugs and word lists that keep text in every script (public discussion #3107, @IvanLeontev-stack).
 *
 * An ASCII-only pattern (`[^a-z0-9]+`, `[a-z0-9]+`) deletes every letter of Cyrillic, Greek or Han text, so two
 * unrelated titles collapse to one empty or fallback key and overwrite or suppress each other. These two helpers
 * are the one fix for every such site:
 *
 *  - `uniKey` / `scriptSuffix` — names and ids. ASCII input gives the same key the old pattern gave. Input with a
 *    letter or digit outside ASCII (after the accent fold) gets `--<12 hex of sha256(NFC lowercased input)>` appended,
 *    so "Решение по фонду" and "Выбор депозита" stay two keys. The double hyphen is a suffix namespace a plain slug cannot produce.
 *  - `wordTokens` — word lists. Every Unicode letter or digit run is a word; ASCII text gives the tokens `[a-z0-9]+` gave.
 *
 * Accents fold first (FoldText), so "Ação" stays "acao" with no suffix, as before.
 */
import { createHash } from "node:crypto";
import { foldAccents } from "./FoldText";

const NON_ASCII_WORD = /(?=[^\x00-\x7f])[\p{L}\p{N}]/u;

/** Lowercase letter and digit runs in any script, accents folded. ASCII text gives the same words as `/[a-z0-9]+/g`. */
export function wordTokens(s: string): string[] {
  return foldAccents(s).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** "" for text whose letters and digits are all ASCII after the accent fold; else `--` and 12 hex of the NFC lowercased text. */
export function scriptSuffix(s: string): string {
  if (!NON_ASCII_WORD.test(foldAccents(s))) return "";
  return "--" + createHash("sha256").update(s.normalize("NFC").trim().toLowerCase()).digest("hex").slice(0, 12);
}

export interface UniKeyOptions {
  /** Separator between words; one hyphen by default. */
  sep?: string;
  /** Longest key, suffix included; 64 by default. */
  max?: number;
  /** Returned for input with no letter or digit at all; "untitled" by default. */
  fallback?: string;
}

/** An ascii key like `s.toLowerCase().replace(/[^a-z0-9]+/g, sep)` trimmed of `sep` and cut to `max`, plus the script suffix when the input held other scripts. */
export function uniKey(s: string, opts: UniKeyOptions = {}): string {
  const sep = opts.sep ?? "-", max = opts.max ?? 64, fallback = opts.fallback ?? "untitled";
  const suffix = scriptSuffix(s);
  const stem = foldAccents(s).replace(/[^a-z0-9]+/g, sep);
  const trimmed = trimSep(stem, sep);
  const cut = trimSep(trimmed.slice(0, Math.max(1, max - suffix.length)), sep);
  if (suffix) return `${cut || "u"}${suffix}`;
  return cut || fallback;
}

function trimSep(s: string, sep: string): string {
  let a = 0, b = s.length;
  while (a < b && s.startsWith(sep, a)) a += sep.length;
  while (b > a && s.endsWith(sep, b) && b - sep.length >= a) b -= sep.length;
  return s.slice(a, b);
}

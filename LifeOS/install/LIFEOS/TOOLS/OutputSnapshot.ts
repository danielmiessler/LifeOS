#!/usr/bin/env bun
/**
 * OutputSnapshot — dates and counts published work for the Loop's configured rate targets (Loop ISA F11).
 *
 * Four sources, each a list of { at, id, title } newest first in
 * `USER/CACHE/output-log.json`:
 *   videos   YouTube channel uploads, Shorts included (YouTubeApi.ts catalog)
 *   posts    the published blog feed
 *   podcast  the public podcast feed
 *   discord  the principal's own posts in the community Discord's default channel
 *
 * Each run merges new entries into the last good list, so history accumulates past
 * what a feed still carries. A source that fails keeps its last good list, marked
 * with its error and when it last read; it is never written as empty. The source
 * URLs are USER config (`USER/CONFIG/output-sources.json`); this file holds none.
 *
 * This is the network leg; reconcile reads only the file it writes, so measuring
 * calls no network and no model. No model is called here either.
 *
 * Usage:
 *   bun LIFEOS/TOOLS/OutputSnapshot.ts            snapshot and write the log, one summary line
 *   bun LIFEOS/TOOLS/OutputSnapshot.ts --json     snapshot and print the whole log
 *
 * @version 1.0.0.2
 */
import "./LoadSecrets";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { invariant } from "./Invariant";
import { getLifeosDir } from "./Paths";

export const SOURCES = ["videos", "longform", "clips", "posts", "podcast", "discord"] as const;
/** The longest a YouTube Short can run; an upload at or under it is a clip, over it a video. */
export const SHORT_MAX_SECONDS = 180;
export type Source = (typeof SOURCES)[number];
export type Entry = { at: string; id: string; title?: string; seconds?: number };
export type SourceStatus = { ok: boolean; last_read: string | null; error?: string; count: number };
export type OutputLog = { schema: 1; generated_at: string; sources: Record<Source, SourceStatus> } & Record<Source, Entry[]>;
export type Fetchers = Record<Source, () => Promise<Entry[]>>;
type Config = { posts_feed?: string; podcast_feed?: string; discord?: { channel_id: string; username: string; token_env?: string } };

const USER = join(getLifeosDir(), "USER");
export const OUTPUT_LOG = process.env.OUTPUT_LOG_FILE || join(USER, "CACHE", "output-log.json");
const CONFIG = process.env.OUTPUT_SOURCES_FILE || join(USER, "CONFIG", "output-sources.json");

/** Pulls <item> publish times out of an RSS feed: the guid or link is the id. */
export function parseRss(xml: string): Entry[] {
  const out: Entry[] = [];
  for (const item of xml.split(/<item[\s>]/).slice(1)) {
    const tag = (n: string) => item.match(new RegExp(`<${n}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${n}>`))?.[1]?.trim();
    const t = Date.parse(tag("pubDate") ?? "");
    const id = tag("guid") ?? tag("link");
    if (Number.isFinite(t) && id) out.push({ at: new Date(t).toISOString(), id, ...(tag("title") ? { title: tag("title")!.slice(0, 160) } : {}) });
  }
  return out;
}

async function feed(url: string | undefined, name: string): Promise<Entry[]> {
  if (!url) throw new Error(`no ${name} feed in output-sources.json`);
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { "User-Agent": "LifeOS-OutputSnapshot/1.0" } });
  if (!res.ok) throw new Error(`${name} feed HTTP ${res.status}`);
  const entries = parseRss(await res.text());
  if (!entries.length) throw new Error(`${name} feed parsed to no items`);
  return entries;
}

function readConfig(): Config {
  return existsSync(CONFIG) ? (JSON.parse(readFileSync(CONFIG, "utf8")) as Config) : {};
}

/**
 * Splits uploads by length, because the weekly output target counts clips and videos apart (Loop ISA F11):
 * a Short is a clip, anything longer a video. An upload whose length is unknown goes in neither, never guessed.
 */
export function splitUploads(all: Entry[]): { longform: Entry[]; clips: Entry[] } {
  const known = all.filter((e) => typeof e.seconds === "number");
  return { longform: known.filter((e) => e.seconds! > SHORT_MAX_SECONDS), clips: known.filter((e) => e.seconds! <= SHORT_MAX_SECONDS) };
}

export function liveFetchers(cfg = readConfig()): Fetchers {
  // One catalog read serves all three upload lists.
  let catalog: Promise<Entry[]> | null = null;
  const uploads = () => (catalog ??= (async () => {
    const out = execFileSync("bun", [join(getLifeosDir(), "TOOLS", "YouTubeApi.ts"), "catalog"], { encoding: "utf8", timeout: 180_000, maxBuffer: 64 * 1024 * 1024 });
    const rows = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: string; title?: string; publishedAt: string; seconds?: number | null });
    if (!rows.length) throw new Error("YouTube catalog returned no videos");
    return rows.map((r) => ({ at: new Date(r.publishedAt).toISOString(), id: r.id, ...(r.title ? { title: r.title.slice(0, 160) } : {}), ...(typeof r.seconds === "number" ? { seconds: r.seconds } : {}) }));
  })());
  return {
    videos: uploads,
    longform: async () => {
      const split = splitUploads(await uploads());
      if (!split.longform.length && !split.clips.length) throw new Error("YouTube catalog gave no lengths");
      return split.longform;
    },
    clips: async () => {
      const split = splitUploads(await uploads());
      if (!split.longform.length && !split.clips.length) throw new Error("YouTube catalog gave no lengths");
      return split.clips;
    },
    posts: () => feed(cfg.posts_feed, "posts"),
    podcast: () => feed(cfg.podcast_feed, "podcast"),
    discord: async () => {
      const d = cfg.discord;
      if (!d) throw new Error("no discord block in output-sources.json");
      const token = process.env[d.token_env ?? "DISCORD_BOT_TOKEN"];
      if (!token) throw new Error(`${d.token_env ?? "DISCORD_BOT_TOKEN"} not set`);
      const res = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(d.channel_id)}/messages?limit=100`, {
        signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bot ${token}`, "User-Agent": "DiscordBot (lifeos-output-snapshot, 1.0)" },
      });
      if (!res.ok) throw new Error(`discord HTTP ${res.status}`);
      const msgs = (await res.json()) as Array<{ id: string; timestamp: string; content?: string; author?: { username?: string } }>;
      return msgs.filter((m) => m.author?.username === d.username).map((m) => ({ at: new Date(m.timestamp).toISOString(), id: m.id, ...(m.content ? { title: m.content.slice(0, 80) } : {}) }));
    },
  };
}

/** The last good log, or null when there is none. A log that exists but is not readable throws: writing over it would lose history. */
function readLog(path: string): OutputLog | null {
  if (!existsSync(path)) return null;
  const log = JSON.parse(readFileSync(path, "utf8")) as OutputLog;
  for (const s of SOURCES) if (log[s] !== undefined && !Array.isArray(log[s])) throw new Error(`${path}: ${s} is not a list; refusing to overwrite it`);
  return log;
}

/** New entries win on id; the merged list is newest first. */
export function merge(prev: Entry[], fresh: Entry[]): Entry[] {
  const byId = new Map(prev.map((e) => [e.id, e]));
  for (const e of fresh) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => b.at.localeCompare(a.at));
}

export async function snapshot(opts: { fetchers?: Fetchers; now?: Date; path?: string } = {}): Promise<OutputLog> {
  const now = opts.now ?? new Date();
  const path = opts.path ?? OUTPUT_LOG;
  const fetchers = opts.fetchers ?? liveFetchers();
  const prev = readLog(path);
  const log = { schema: 1, generated_at: now.toISOString(), sources: {} } as OutputLog;
  const results = await Promise.allSettled(SOURCES.map((s) => fetchers[s]()));
  SOURCES.forEach((s, i) => {
    const r = results[i]!;
    const kept = prev?.[s] ?? [];
    if (r.status === "fulfilled") {
      log[s] = merge(kept, r.value);
      log.sources[s] = { ok: true, last_read: now.toISOString(), count: log[s].length };
    } else {
      // A failed read never empties the list: the last good one stays, with the error and when it last read.
      log[s] = kept;
      log.sources[s] = { ok: false, last_read: prev?.sources?.[s]?.last_read ?? null, error: String(r.reason instanceof Error ? r.reason.message : r.reason).slice(0, 200), count: kept.length };
    }
  });
  for (const s of SOURCES) { const had = new Set((prev?.[s] ?? []).map((e) => e.id)).size; invariant(log[s].length >= had, `${s} list never shrinks (had ${had} ids, writing ${log[s].length})`); }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(log, null, 2)}\n`);
  renameSync(tmp, path);
  return log;
}

if (import.meta.main) {
  const log = await snapshot();
  if (process.argv.includes("--json")) console.log(JSON.stringify(log, null, 2));
  else console.log(SOURCES.map((s) => `${s} ${log.sources[s].ok ? "ok" : `FAILED (${log.sources[s].error})`} ${log[s].length}`).join(" · "));
  process.exit(0);
}

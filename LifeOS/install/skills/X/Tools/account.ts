#!/usr/bin/env bun
/**
 * X account reads for the signed-in account (whoever the OAuth 2.0 grant belongs to):
 * newest followers, private metrics on its own recent posts, and replies to it.
 * Official X API only; every call is small and capped, so a run costs a handful of reads.
 *
 *   bun skills/X/Tools/account.ts followers [--n 100] [--json]
 *   bun skills/X/Tools/account.ts metrics [--days 7] [--json]
 *   bun skills/X/Tools/account.ts replies [--days 7] [--max 300] [--json]
 *
 * Help: account.help.md.
 */

import { API_BASE, bearerFetch, oauth2Fetch } from "./x-client";

export const FOLLOWER_PAGE = 1000;
export const MAX_FOLLOWER_PAGES = 5;   // never the full list: who-unfollowed diffs are out of scope
export const METRICS_MAX_DAYS = 30;    // X returns non_public_metrics only for posts under 30 days old
export const SEARCH_MAX_DAYS = 7;      // recent search reaches back 7 days

/** Pages needed for the newest n followers, capped so no call walks the whole list. */
export function followerPages(n: number): number {
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_FOLLOWER_PAGES, Math.ceil(n / FOLLOWER_PAGE));
}

export function clampDays(d: number, max: number): number {
  if (!Number.isFinite(d) || d < 1) return 1;
  return Math.min(max, Math.floor(d));
}

export interface Me { id: string; username: string }

export async function me(): Promise<Me> {
  const d = await oauth2Fetch(`${API_BASE}/users/me`);
  if (!d?.data?.id) throw new Error("X returned no account for the OAuth 2.0 grant; run bookmarks.ts authorize (see Setup.md)");
  return { id: d.data.id, username: d.data.username };
}

export async function newestFollowers(acct: Me, n: number) {
  const out: any[] = [];
  let token: string | undefined;
  for (let p = 0; p < followerPages(n) && out.length < n; p++) {
    const u = new URL(`${API_BASE}/users/${acct.id}/followers`);
    u.searchParams.set("max_results", String(Math.min(FOLLOWER_PAGE, Math.max(1, n - out.length))));
    u.searchParams.set("user.fields", "created_at,description,public_metrics,verified,location,url");
    if (token) u.searchParams.set("pagination_token", token);
    const d = await bearerFetch(u.toString());
    out.push(...(d.data ?? []));
    token = d.meta?.next_token;
    if (!token) break;
  }
  return out.slice(0, n).map((f, i) => ({
    rank: i + 1, id: f.id, username: f.username, name: f.name, description: f.description ?? "",
    followers: f.public_metrics?.followers_count ?? 0, following: f.public_metrics?.following_count ?? 0,
    posts: f.public_metrics?.tweet_count ?? 0, verified: !!f.verified, created_at: f.created_at,
  }));
}

export async function ownMetrics(acct: Me, days: number) {
  const start = new Date(Date.now() - clampDays(days, METRICS_MAX_DAYS) * 86400_000 + 60_000).toISOString();
  const out: any[] = [];
  let token: string | undefined;
  for (let p = 0; p < 10; p++) {
    const u = new URL(`${API_BASE}/users/${acct.id}/tweets`);
    u.searchParams.set("max_results", "100");
    u.searchParams.set("exclude", "retweets");
    u.searchParams.set("start_time", start);
    u.searchParams.set("tweet.fields", "created_at,public_metrics,non_public_metrics,referenced_tweets,conversation_id");
    if (token) u.searchParams.set("pagination_token", token);
    const d = await oauth2Fetch(u.toString());
    out.push(...(d.data ?? []));
    token = d.meta?.next_token;
    if (!token) break;
  }
  return out.map((t) => {
    const ref = t.referenced_tweets?.[0]?.type as string | undefined;
    const np = t.non_public_metrics ?? {};
    const pm = t.public_metrics ?? {};
    return {
      id: t.id, at: t.created_at, kind: ref === "replied_to" ? "reply" : ref === "quoted" ? "quote" : "post",
      text: t.text, impressions: np.impression_count ?? pm.impression_count ?? 0,
      profile_clicks: np.user_profile_clicks ?? null, link_clicks: np.url_link_clicks ?? null, engagements: np.engagements ?? null,
      likes: pm.like_count ?? 0, reposts: pm.retweet_count ?? 0, replies: pm.reply_count ?? 0, quotes: pm.quote_count ?? 0, bookmarks: pm.bookmark_count ?? 0,
    };
  });
}

export async function repliesTo(acct: Me, days: number, max: number) {
  const start = new Date(Date.now() - clampDays(days, SEARCH_MAX_DAYS) * 86400_000 + 60_000).toISOString();
  const out: any[] = [];
  const users = new Map<string, any>();
  let token: string | undefined;
  while (out.length < max) {
    const u = new URL(`${API_BASE}/tweets/search/recent`);
    u.searchParams.set("query", `to:${acct.username} is:reply -from:${acct.username}`);
    u.searchParams.set("max_results", String(Math.min(100, Math.max(10, max - out.length))));
    u.searchParams.set("start_time", start);
    u.searchParams.set("tweet.fields", "created_at,public_metrics,conversation_id,in_reply_to_user_id");
    u.searchParams.set("expansions", "author_id");
    u.searchParams.set("user.fields", "username,name,public_metrics,verified");
    if (token) u.searchParams.set("next_token", token);
    const d = await bearerFetch(u.toString());
    for (const usr of d.includes?.users ?? []) users.set(usr.id, usr);
    out.push(...(d.data ?? []));
    token = d.meta?.next_token;
    if (!token) break;
  }
  return out.slice(0, max).map((t) => {
    const a = users.get(t.author_id);
    return {
      id: t.id, at: t.created_at, conversation_id: t.conversation_id, text: t.text,
      author: a?.username ?? t.author_id, author_followers: a?.public_metrics?.followers_count ?? 0,
      likes: t.public_metrics?.like_count ?? 0, replies: t.public_metrics?.reply_count ?? 0,
      impressions: t.public_metrics?.impression_count ?? 0,
    };
  });
}

if (import.meta.main) {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = (k: string, d: number) => { const i = args.indexOf(k); return i >= 0 ? Number(args[i + 1]) : d; };
  const json = args.includes("--json");
  const usage = "usage: account.ts followers [--n 100] | metrics [--days 7] | replies [--days 7] [--max 300]  [--json]";
  if (!["followers", "metrics", "replies"].includes(cmd ?? "")) { console.error(usage); process.exit(2); }
  try {
    const acct = await me();
    const rows = cmd === "followers" ? await newestFollowers(acct, opt("--n", 100))
      : cmd === "metrics" ? await ownMetrics(acct, opt("--days", 7))
      : await repliesTo(acct, opt("--days", 7), opt("--max", 300));
    if (json) console.log(JSON.stringify({ account: acct.username, command: cmd, count: rows.length, rows }));
    else {
      console.log(`@${acct.username} · ${cmd} · ${rows.length} rows`);
      for (const r of rows.slice(0, 40) as any[]) {
        if (cmd === "followers") console.log(`  @${r.username.padEnd(16)} ${String(r.followers).padStart(8)} followers  ${r.description.replace(/\s+/g, " ").slice(0, 80)}`);
        else if (cmd === "metrics") console.log(`  ${r.at.slice(0, 10)} ${r.kind.padEnd(5)} ${String(r.impressions).padStart(8)} views  ${r.profile_clicks ?? "-"} profile  ${r.link_clicks ?? "-"} link  ${r.text.replace(/\s+/g, " ").slice(0, 60)}`);
        else console.log(`  ${r.at.slice(0, 16)} @${String(r.author).padEnd(16)} ${r.text.replace(/\s+/g, " ").slice(0, 80)}`);
      }
    }
  } catch (e: any) {
    console.error(e?.message ?? String(e));
    process.exit(1);
  }
}

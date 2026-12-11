/**
 * Short links we publish must resolve before anything that carries them goes out.
 *
 * A description, post or page can name a short-link code that was never created; the host answers 404, so the click
 * is lost (a published description can carry such codes for weeks before anyone notices). `deadShortLinks` asks the host about
 * every code a text names and returns the ones that do not redirect. An unreachable host, a timeout or an unreadable
 * host config counts against the text: a check that cannot run never passes.
 * The host is the principal's, read from USER/CONFIG/shortlinks.json ({"host": "<domain>"}). With no file there is no
 * short-link host on this install and nothing to check; a file that exists but cannot be read throws.
 * Run ISA: a private work record.
 */
import { existsSync, readFileSync } from "node:fs";
import { lifeosPath } from "../Paths";

/** The principal's short-link host, or null on an install that has none. Throws when the config exists but is unusable. */
export function shortLinkHost(): string | null {
  const f = lifeosPath("USER", "CONFIG", "shortlinks.json");
  if (!existsSync(f)) return null;
  let h: unknown;
  try { h = (JSON.parse(readFileSync(f, "utf8")) as { host?: unknown }).host; }
  catch (e) { throw new Error(`short-link config ${f} cannot be read: ${(e as Error).message}`); }
  if (typeof h !== "string" || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(h)) throw new Error(`short-link config ${f} has no usable "host" (a bare domain such as example.com)`);
  return h.toLowerCase();
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every distinct code on `host` a text names, in first-seen order. The host counts only where it starts a URL: after
 * a scheme, or bare with nothing word-like, a slash, an @ or a colon before it, so a path segment inside another URL
 * (github.com/org/<host>/x) or a lookalike domain (pa<host>) never matches. A code is the host's own grammar
 * (letters, digits, _, - and . for older codes) with trailing punctuation dropped.
 */
export function shortLinkCodes(text: string, host: string): string[] {
  const seen = new Set<string>();
  const h = esc(host);
  const re = new RegExp(`(?:(?<![\\w.@/:-])https?:\\/\\/(?:www\\.)?|(?<![\\w.@/:-])(?:www\\.)?)${h}\\/+([A-Za-z0-9_.-]+)`, "gi");
  for (const m of text.matchAll(re)) {
    const code = m[1].replace(/[.-]+$/, "");
    if (code) seen.add(code);
  }
  return [...seen];
}

export interface DeadLink { code: string; status: number | null; reason: string }
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export interface CheckOptions { host?: string | null; fetcher?: Fetcher; timeoutMs?: number; concurrency?: number }

/** The probe announces itself as a prefetching bot, so the host never counts it as a person's click. */
const PROBE_HEADERS = { "user-agent": "lifeos-shortlink-check/1.0 (bot)", purpose: "prefetch", "sec-purpose": "prefetch" };

/** The codes in `text` (or the given list) that do not answer a redirect from the host. */
export async function deadShortLinks(textOrCodes: string | string[], opts: CheckOptions = {}): Promise<DeadLink[]> {
  const host = opts.host === undefined ? shortLinkHost() : opts.host;
  if (!host) return [];
  const fetcher = opts.fetcher ?? fetch;
  const codes = Array.isArray(textOrCodes) ? textOrCodes : shortLinkCodes(textOrCodes, host);
  const out: (DeadLink | null)[] = new Array(codes.length).fill(null);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < codes.length; i = next++) {
      const code = codes[i];
      try {
        const r = await fetcher(`https://${host}/${encodeURIComponent(code)}`, { method: "GET", redirect: "manual", headers: PROBE_HEADERS, signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
        const loc = r.headers.get("location");
        if ([301, 302, 303, 307, 308].includes(r.status) && loc) continue;
        out[i] = { code, status: r.status, reason: r.status === 404 ? "does not exist in the link store" : `answered ${r.status}${loc ? "" : " with no redirect"}` };
      } catch (e) {
        out[i] = { code, status: null, reason: `could not be checked: ${(e as Error)?.message ?? e}` };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 8, Math.max(codes.length, 1)) }, worker));
  return out.filter((d): d is DeadLink => d !== null);
}

/** One plain sentence naming each dead link, for a refusal. */
export function describeDead(dead: DeadLink[], host: string | null = null): string {
  return dead.map((d) => `${host ? `https://${host}/` : ""}${d.code} ${d.reason}`).join("; ");
}

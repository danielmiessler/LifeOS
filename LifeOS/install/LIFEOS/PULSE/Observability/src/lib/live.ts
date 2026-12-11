"use client";

/**
 * Live (Pulse ISA F72, ISC-1414): every open Pulse page listens on /api/live and refetches what changed.
 *
 * The server says which sources changed, never their data, so this hook only marks the routes that draw those sources
 * stale; React Query refetches the ones a page has mounted. A missed push can only make a page late: on reset, a
 * reconnect, a restarted server, the tab coming back to the front or the network returning, every route refetches, and
 * each page keeps its own poll as the floor.
 */
import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { invalidateApi, reportObserverSwitch } from "@/lib/api";

/** The routes each source feeds (the server's LiveSource names, modules/live.ts). */
export const LIVE_ROUTES: Record<string, string[]> = {
  goals: ["/api/today", "/api/life/home", "/api/life/goals"],
  todos: ["/api/today", "/api/workflows"],
  week: ["/api/today"],
  calendar: ["/api/today"],
  deliveries: ["/api/today"],
  prioritize: ["/api/today", "/api/prioritize"],
  work: ["/api/today", "/api/work"],
  starts: ["/api/today", "/api/work"],
  review: ["/api/today", "/api/review"],
  achilles: ["/api/today", "/api/achilles"],
  vigil: ["/api/today", "/api/vigil"],
  health: ["/api/today"],
  mood: ["/api/today"],
  house: ["/api/homesecurity"],
  day: ["/api/today"],
};

/** The build this page's code came from, baked in at build time; empty under `next dev`, which never reloads. */
export const OWN_BUILD = process.env.NEXT_PUBLIC_PULSE_BUILD ?? "";

/** True when the page can reload without losing anything: it is behind another tab, or nobody is typing in it. Pure. */
export function safeToReload(doc: { visibilityState: string; activeElement: Element | null }): boolean {
  if (doc.visibilityState !== "visible") return true;
  const el = doc.activeElement as (Element & { isContentEditable?: boolean }) | null;
  if (!el) return true;
  const tag = el.tagName?.toLowerCase();
  return !(tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable);
}

/** The route prefixes a change to these sources makes stale. Pure. */
export function routesFor(sources: string[]): string[] {
  return [...new Set(sources.flatMap((s) => LIVE_ROUTES[s] ?? []))];
}

/** What the page does with one message from the stream. Pure but for the client it is handed. */
export function onLiveMessage(client: QueryClient, kind: string, data: string, state: { boot: string | null; target?: string | null }, own: string = OWN_BUILD): "refetched" | "all" | "none" | "reload" | "recheck" | "observer" {
  if (kind === "observer") {
    // The switch flipped (Pulse ISA F73, ISC-1441): ObserverModeContext covers the page, empties the cache and reloads.
    let on: unknown;
    try { on = (JSON.parse(data) as { on?: unknown }).on; } catch { return "none"; }
    if (typeof on !== "boolean") return "none";
    reportObserverSwitch(on);
    return "observer";
  }
  if (kind === "hello") {
    let boot: string | null = null, build: string | null = null, observer: unknown;
    try { const j = JSON.parse(data) as { boot?: string; build?: string | null; observer?: unknown }; boot = j.boot ?? null; build = j.build ?? null; observer = j.observer; } catch { /* a malformed hello changes nothing */ }
    // The switch as the server holds it, so a flip missed while the stream was down is heard on reconnect (Pulse ISA F73).
    if (typeof observer === "boolean") reportObserverSwitch(observer);
    // Pulse serves a newer build than this page's code: the page reloads (ISC-1431).
    if (own && build && build !== own) { state.target = build; return "reload"; }
    // A server that restarted lost its ring: everything this page holds may be behind.
    const restarted = state.boot !== null && boot !== null && boot !== state.boot;
    state.boot = boot;
    if (restarted) { void client.invalidateQueries(); return "all"; }
    return "none";
  }
  if (kind === "reset") { void client.invalidateQueries(); return "all"; }
  if (kind === "invalidate") {
    let sources: string[] = [];
    try { sources = (JSON.parse(data) as { sources?: string[] }).sources ?? []; } catch { return "none"; }
    // A rebuild landed: ask again, and the fresh hello says whether this page's code is the old one.
    if (sources.includes("build")) return "recheck";
    const routes = routesFor(sources);
    if (!routes.length) return "none";
    void invalidateApi(client, ...routes);
    return "refetched";
  }
  return "none";
}

/** How long the stream may stay silent (no ping, no change) before the page reconnects it. */
export const SILENCE_MS = 40_000;

export function useLive(enabled = true): void {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof EventSource === "undefined") return;
    const state = { boot: null as string | null, target: null as string | null };
    let es: EventSource | null = null;
    let reloadWanted = false;
    // One reload per build: a browser that hands back its cached old page must not loop.
    const tryReload = () => {
      if (!reloadWanted || !safeToReload(document)) return;
      reloadWanted = false;
      const key = "pulse.reloaded-for." + (state.target ?? "");
      try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, "1"); } catch { /* storage off: reload once anyway */ }
      window.location.reload();
    };
    let heard = Date.now();
    let closed = false;
    const connect = () => {
      es?.close();
      es = new EventSource("/api/live");
      for (const kind of ["hello", "invalidate", "reset", "ping", "observer"]) {
        es.addEventListener(kind, (ev) => {
          heard = Date.now();
          const r = onLiveMessage(client, kind, (ev as MessageEvent).data ?? "", state);
          if (r === "reload") { reloadWanted = true; tryReload(); }
          else if (r === "recheck") connect();
        });
      }
    };
    // Coming back to the front, or back online, the page refetches what it shows; a stream gone quiet reconnects.
    const catchUp = () => { tryReload(); if (document.visibilityState === "visible") { void client.invalidateQueries(); if (Date.now() - heard > SILENCE_MS) connect(); } };
    const watchdog = setInterval(() => { if (!closed && Date.now() - heard > SILENCE_MS) { heard = Date.now(); connect(); void client.invalidateQueries(); } }, 10_000);
    connect();
    document.addEventListener("visibilitychange", catchUp);
    // Someone typing holds the reload; it runs the moment they leave the field.
    const afterBlur = () => setTimeout(tryReload, 0);
    document.addEventListener("focusout", afterBlur);
    window.addEventListener("online", catchUp);
    return () => {
      closed = true;
      es?.close();
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", catchUp);
      document.removeEventListener("focusout", afterBlur);
      window.removeEventListener("online", catchUp);
    };
  }, [client, enabled]);
}

/** Mounted once, in the app's providers: every page listens through it. */
export function LiveListener(): null {
  useLive();
  return null;
}

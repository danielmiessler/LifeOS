/**
 * Observer mode's shared names, and the retired-page map, read by both the Pulse server and the browser.
 *
 * Observer mode works on the data (Pulse ISA F73): while it is on, the daemon projects every `/api` answer through its
 * policy table (`LIFEOS/PULSE/lib/observer-policy.ts`) before it leaves, and the dashboard's `apiFetch` fills whatever was
 * withheld from the route's shipped sample. No page is classified here and nothing is blurred: a page draws its real
 * layout with the data the daemon let through. What the browser decides is only when the main pane must stay covered:
 *
 *   observer-active     the switch is on (the `pulse-obf` cookie, or the always-projected observer address)
 *   observer-confirmed  the daemon's answers carry `X-Pulse-Observer: projected`, so what paints is projected
 *   observer-cover      the main pane is covered opaque: the switch is on and projection is not yet confirmed (ISC-1452),
 *                       or a flip is reloading the page with an empty cache (ISC-1442, ISC-1443)
 */

/** The header every `/api` answer carries while the daemon projects it. */
export const OBSERVER_HEADER = "X-Pulse-Observer";
/** The header's one value. */
export const OBSERVER_PROJECTED = "projected";
/** The address the daemon always projects, whatever the switch says (ISC-1438). */
export const OBSERVER_HOST = "observer.localhost";
/** The classes the pre-paint script and ObserverModeContext put on <html>. */
export const OBSERVER_CLASS = { active: "observer-active", confirmed: "observer-confirmed", cover: "observer-cover" } as const;
/** The tab's last known switch, the fallback when no `pulse-obf` cookie came with the page. */
export const OBSERVER_STORAGE_KEY = "pulse-observer-mode";

/**
 * Retired page paths and where they live now. The Pulse server answers each with
 * a permanent redirect before any page is served (observability.ts), so observer
 * mode never classifies them. It lives here because this file is read by both the
 * server and the browser.
 */
const RETIRED_PAGES: Record<string, { to: string }> = {
  "/upgrades": { to: "/review" }, // folded into Review, 2026-10-10; /api/upgrades keeps serving Review's queue
  "/hypotheses": { to: "/review" }, // one hop, not via /upgrades (Pulse ISA ISC-59)
  "/assistant": { to: "/" }, // every producer it read was disabled; removed 2026-10-29 (Pulse ISA ISC-58)
  // Earlier homes and names of live views. Each was a stub page that forwarded in the browser; the server forwards now.
  "/projects": { to: "/work?tab=live" },
  "/running": { to: "/watcher#running" },
  "/assets": { to: "/gear" },
  "/knowledge": { to: "/memory/knowledge" },
  "/knowledge/graph": { to: "/memory/graph" },
  "/workflows/v2": { to: "/workflows" },
  "/velocity/agents": { to: "/velocity/workshop" },
  "/velocity/leverage": { to: "/velocity/workshop" },
};

/** The redirect target for a retired page path, or null when the path is live. */
export function retiredPageRedirect(pathname: string): string | null {
  return RETIRED_PAGES[pathname.replace(/\/+$/, "") || "/"]?.to ?? null;
}

/**
 * The pre-paint inline script in layout.tsx. It reads the shared obfuscation switch from the `pulse-obf` cookie Pulse sets
 * on every page it serves (1 or 0, observability.ts), falling back to the tab's stored value, and treats the observer
 * address as always on. With observer on, the first frame already has the main pane covered opaque; ObserverModeContext
 * lifts the cover once an answer confirms projection. It makes no request, so no page waits on one before first paint.
 */
export function observerPrePaintScript(): string {
  return `(function(){try{
var on=false,c=null;
try{c=document.cookie.match(/(?:^|;\\s*)pulse-obf=([01])(?:;|$)/);}catch(e){}
if(c){on=c[1]==="1";try{localStorage.setItem(${JSON.stringify(OBSERVER_STORAGE_KEY)},on?"1":"0");}catch(e){}}
else{try{on=localStorage.getItem(${JSON.stringify(OBSERVER_STORAGE_KEY)})==="1";}catch(e){}}
try{if(location.hostname===${JSON.stringify(OBSERVER_HOST)})on=true;}catch(e){}
if(on){var d=document.documentElement;d.classList.add(${JSON.stringify(OBSERVER_CLASS.active)});d.classList.add(${JSON.stringify(OBSERVER_CLASS.cover)});}
}catch(e){}})()`;
}

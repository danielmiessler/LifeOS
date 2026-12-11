// Pulse ISA F17 · Cortex opens on the graph, beside the wiki. Pure rules for the
// /memory section, kept free of React so tests can check them directly.

export const MEMORY_GRAPH_URL = "/memory/graph";
export const MEMORY_WIKI_URL = "/memory/knowledge";
/** Pulse ISA F59: whether memory is updating, healthy and learning. */
export const MEMORY_HEALTH_URL = "/memory/health";
export const SIDEBAR_KEY = "pulse.memory.sidebar";
export const NARROW_PX = 768;

/** ISC-541: where /memory sends a visitor. A legacy note link (category or slug) still opens the wiki. */
export function memoryLanding(params: URLSearchParams): string {
  const qs = params.toString();
  if (params.has("category") || params.has("slug")) return `${MEMORY_WIKI_URL}?${qs}`;
  return qs ? `${MEMORY_GRAPH_URL}?${qs}` : MEMORY_GRAPH_URL;
}

/** ISC-544: the recording modes never draw the sidebar, which lists real note titles. */
export function sidebarHidden(pathname: string, params: URLSearchParams): boolean {
  if (!pathname.startsWith(MEMORY_GRAPH_URL)) return false;
  return params.get("redact") === "1" || params.get("capture") === "1";
}

/**
 * What Esc does on the graph, one step at a time: a query clears first, then a focus or a lit
 * type/theme, and only a quiet full view closes (Pulse ISA ISC-1138). Inline, Esc never leaves the page.
 */
export type EscapeStep = "clear-query" | "clear-focus" | "close-full" | "none";
export function escapeStep(s: { query: string; full: boolean; focused: boolean; modeAll: boolean }): EscapeStep {
  if (s.query) return "clear-query";
  if (s.focused || !s.modeAll) return "clear-focus";
  return s.full ? "close-full" : "none";
}

type Store = Pick<Storage, "getItem" | "setItem">;

/** ISC-543: the remembered choice, else collapsed on a narrow screen. Storage may throw or be absent. */
export function readCollapsed(store: Store | null | undefined, width: number): boolean {
  try {
    const v = store?.getItem(SIDEBAR_KEY);
    if (v === "collapsed") return true;
    if (v === "open") return false;
  } catch { /* private window or blocked storage: fall back to width */ }
  return width < NARROW_PX;
}

export function writeCollapsed(store: Store | null | undefined, collapsed: boolean): void {
  try { store?.setItem(SIDEBAR_KEY, collapsed ? "collapsed" : "open"); } catch { /* not remembered; still works */ }
}

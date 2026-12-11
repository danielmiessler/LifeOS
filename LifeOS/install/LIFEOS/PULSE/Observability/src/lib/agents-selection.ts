// The one selection on /agents: the top header reflects whatever is actively selected. A card picked on the Work
// board, a run picked on the Teams tab and a row clicked in the band's index all write here, and the band, the board and the Teams tab all read from here, so they can never
// disagree. The selection also lives in the address as ?focus=, so a copied link opens the same selection.
//
//   run:<sessionId>   a work session from /api/algorithm (a climb, an untracked session or a finished run)
//   team:<runId>      an agent-team run from /api/teams
//
// A small subscribe/notify store, read in React through useSyncExternalStore. Nothing here fetches.
import { useSyncExternalStore } from "react";

export type AgentsSelection = { kind: "run"; id: string } | { kind: "team"; id: string };

export const FOCUS_PARAM = "focus";

/** Session ids are plain words (`20260101-acme-launch`, `pulse`); anything else never becomes a selection. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
/** Team run ids, the same rule the Teams tab uses before a run id reaches a URL. */
const TEAM_RUN_ID = /^tr_[0-9]{8}-[0-9]{4}-[a-z0-9-]+$/;

/** Read a ?focus= value. Anything malformed reads as no selection. */
export function parseFocus(value: string | null | undefined): AgentsSelection | null {
  if (!value) return null;
  const at = value.indexOf(":");
  if (at < 0) return null;
  const kind = value.slice(0, at);
  const id = value.slice(at + 1);
  if (kind === "run" && SESSION_ID.test(id)) return { kind, id };
  if (kind === "team" && TEAM_RUN_ID.test(id)) return { kind, id };
  return null;
}

export function formatFocus(sel: AgentsSelection): string {
  return `${sel.kind}:${sel.id}`;
}

export function sameSelection(a: AgentsSelection | null, b: AgentsSelection | null): boolean {
  return a === b || (!!a && !!b && a.kind === b.kind && a.id === b.id);
}

type Listener = () => void;

/** A store instance. The page uses the module's one store; tests make their own. */
export function createSelectionStore(io: {
  read: () => string | null;
  write: (focus: string | null) => void;
}) {
  let current: AgentsSelection | null = null;
  let loaded = false;
  const listeners = new Set<Listener>();

  const get = (): AgentsSelection | null => {
    if (!loaded) {
      loaded = true;
      current = parseFocus(io.read());
    }
    return current;
  };

  const set = (next: AgentsSelection | null): void => {
    if (next !== null && !parseFocus(formatFocus(next))) {
      throw new Error(`Not a selection: ${JSON.stringify(next)}`);
    }
    if (sameSelection(get(), next)) return;
    current = next;
    io.write(next ? formatFocus(next) : null);
    for (const l of [...listeners]) l();
  };

  const subscribe = (l: Listener): (() => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };

  return { get, set, subscribe };
}

/** The address bar as the store's backing: the selection replaces ?focus= in place, with no navigation. */
const addressIo = {
  read: (): string | null => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get(FOCUS_PARAM)),
  write: (focus: string | null): void => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (focus) url.searchParams.set(FOCUS_PARAM, focus);
    else url.searchParams.delete(FOCUS_PARAM);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  },
};

const store = createSelectionStore(addressIo);

/** Select something on /agents (or clear the selection with null). */
export const selectAgents = store.set;

/** The current selection on /agents, re-rendering when it changes. Null on the server and until something is picked. */
export function useAgentsSelection(): AgentsSelection | null {
  return useSyncExternalStore(store.subscribe, store.get, () => null);
}

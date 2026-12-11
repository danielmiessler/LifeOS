"use client";

/**
 * Whether the page on screen is the dashboard's not-found page (Pulse ISA F67, ISC-1334). An address this install has
 * no page for (a page the payload does not ship, or a mistyped one) draws app/not-found.tsx, which marks itself here
 * while it is mounted; the header reads the mark and titles the page as missing, so it never names a page that is not
 * there (wave 9: a withheld page drew "No page here" under a header titled with that page's name).
 */
import { useEffect, useSyncExternalStore } from "react";

let mounted = 0;
const listeners = new Set<() => void>();
const notify = (): void => { for (const l of listeners) l(); };
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** The header's title while the not-found page is up. */
export const MISSING_PAGE_TITLE = "No page here";

/** Called by the not-found page: the mark holds while it is mounted. */
export function useMarkMissingPage(): void {
  useEffect(() => {
    mounted++;
    notify();
    return () => { mounted--; notify(); };
  }, []);
}

/** True while the not-found page is on screen; false on the server and on every real page. */
export function usePageMissing(): boolean {
  return useSyncExternalStore(subscribe, () => mounted > 0, () => false);
}

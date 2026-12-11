"use client";

import { useEffect, useState } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { Split } from "lucide-react";
import { useApi } from "@/lib/api";
import { PageHeader, PageShell, TabBar } from "@/components/ui/chrome";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { RouterBody } from "./RouterViews";
import { WINDOWS, routerPath, updatedNote, type RouterResponse, type WindowId } from "./routerData";

/** How often the page asks again while a window's first build runs. */
const BUILDING_POLL_MS = 2_000;
const POOL_POLL_MS = 60_000;

/**
 * Router (Pulse ISA F55): which vendors and models do the work on the principal's turns, how that split has moved,
 * and when the routing changed; under it, the second-lab readouts and how the turns went. All data comes from GET /api/router (modules/router.ts), which answers a building state
 * until a window's first copy exists; the page asks again until the copy is there.
 */
export default function RouterPage() {
  const { observerMode } = useObserverMode();
  const [win, setWinState] = useState<WindowId>("30d");
  // The range lives in the address too (?range=24h), so a link opens on it and a reload keeps it.
  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get("range");
    if (asked && WINDOWS.some((w) => w.id === asked)) setWinState(asked as WindowId);
  }, []);
  const setWin = (w: WindowId) => {
    setWinState(w);
    const u = new URL(window.location.href);
    u.searchParams.set("range", w);
    window.history.replaceState(null, "", u.pathname + u.search + u.hash);
  };
  const { data, error } = useApi<RouterResponse>(routerPath(win, observerMode), {
    placeholderData: observerMode ? undefined : keepPreviousData,
    refetchInterval: (q) => (q.state.data?.state === "building" || q.state.error ? BUILDING_POLL_MS : POOL_POLL_MS),
  });
  return (
    <PageShell>
      <PageHeader
        icon={Split}
        title="Router"
        subtitle={
          <>
            Which vendors and models do the work on your turns, how that split has moved, and when the routing changed.
            {updatedNote(data)}
          </>
        }
        tabs={<TabBar tabs={WINDOWS} active={win} onChange={setWin} className="border-b-0" />}
      />
      <RouterBody data={data} error={error} />
    </PageShell>
  );
}

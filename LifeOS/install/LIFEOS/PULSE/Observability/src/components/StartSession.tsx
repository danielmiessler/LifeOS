"use client";

// Start a LifeOS session on one item, then show its live state (Work ISA F8, ISC-138). The click sends only the item's
// kind and id; the Work System opens the session as a tab in Rex and the session reads the item itself.
import { useState } from "react";
import { Play, SquareArrowOutUpRight } from "lucide-react";
import { apiFetch, ApiError, useApi, useApiMutation } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Pill, type Dim } from "@/components/ui/chrome";

export type StartKind = "achilles" | "upgrade" | "ask" | "erratum";
export interface LiveLaunch { launch: string; kind: StartKind; id: string; state: string; shown: string | null; at: string; where?: "desk" | "fleet"; host?: string | null }

const STATE_DIM: Record<string, Dim> = { starting: "blue", working: "blue", "needs you": "warn", done: "ok", error: "err", closed: "neutral" };
const STATE_LABEL: Record<string, string> = { starting: "Starting", working: "Working", "needs you": "Needs you", done: "Done", error: "Error", closed: "Closed" };

/** Recent starts with live state, polled every 10 s; one shared query for every Start control on a page. */
export function useStarts() {
  return useApi<{ launches: LiveLaunch[] }>("/api/work/starts", { refetchInterval: 10_000 });
}

export function StartSession({ kind, id, starts, label = "Start" }: { kind: StartKind; id: string; starts?: LiveLaunch[]; label?: string }) {
  const [error, setError] = useState<string | null>(null);
  const live = (starts ?? []).find((l) => l.kind === kind && l.id === id && l.state !== "closed");
  // A fleet run that finished is over even while its tab stays open, so it can run again (Work ISA ISC-140).
  const again = live?.where === "fleet" && (live.state === "done" || live.state === "error");
  const start = useApiMutation(
    () => apiFetch<{ ok: boolean; launch: LiveLaunch }>("/api/work/start", { method: "POST", body: JSON.stringify({ kind, id }) }),
    { invalidates: ["/api/work/starts"], onError: (e) => setError(e instanceof ApiError ? plain(e.body) : e.message), onSuccess: () => setError(null) },
  );
  const focus = useApiMutation(
    (launch: string) => apiFetch("/api/work/starts/focus", { method: "POST", body: JSON.stringify({ launch }) }),
    { onError: (e) => setError(e instanceof ApiError ? plain(e.body) : e.message) },
  );
  return (
    <span data-start={`${kind}:${id}`} className="inline-flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
      {live ? (
        <>
          <Pill dim={STATE_DIM[live.state] ?? "neutral"} title={live.shown ?? undefined}>{STATE_LABEL[live.state] ?? live.state}{live.where === "fleet" && live.host ? ` on ${live.host}` : ""}</Pill>
          <Button variant="ghost" size="sm" onClick={() => focus.mutate(live.launch)} disabled={focus.isPending}>
            <SquareArrowOutUpRight size={12} />
            Open in Rex
          </Button>
          {again && (
            <Button variant="outline" size="sm" onClick={() => start.mutate()} disabled={start.isPending} title="Run this again on a fleet machine">
              <Play size={12} />
              {start.isPending ? "Starting…" : "Run again"}
            </Button>
          )}
        </>
      ) : (
        <Button variant="outline" size="sm" onClick={() => start.mutate()} disabled={start.isPending} title="Start a session on this in Rex">
          <Play size={12} />
          {start.isPending ? "Starting…" : label}
        </Button>
      )}
      {error && <span className="text-[12px] font-semibold text-err">{error}</span>}
    </span>
  );
}

function plain(body: string): string {
  try { return (JSON.parse(body) as { error?: string }).error ?? body; } catch { return body.slice(0, 160); }
}

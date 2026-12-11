"use client";

// Pulse ISA F60: /replay. The page reads /api/replay once a minute and /api/replay/moment for the window on screen;
// the drawing is ReplayView.tsx, kept apart so a test can render it from a fixture. The window is in the URL
// (?at=<ISO>&minutes=N), so a moment can be linked; with no ?at= the window ends now and follows the clock.
// A record no writer has ever opened draws the shipped sample (Pulse ISA F67): the header carries the SampleMark and its one
// action, every region a compact mark, and a sampled window is one fixed window, so the window controls give way to the mark.
import { useEffect, useState } from "react";
import { Rewind as History } from "lucide-react";
import { useApi } from "@/lib/api";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { fmtClock, zonedDayKey, zonedMidnight } from "@/lib/time";
import { FootprintView, MomentView, ProofsView, TrustView, type Moment, type Overview } from "./ReplayView";

const OVERVIEW_MS = 60_000;
const LIVE_MS = 30_000;
const MIN = 60_000;

/** The window from the URL: a centre time and a length, or null for "now". */
function readUrl(): { at: number | null; minutes: number } {
  if (typeof window === "undefined") return { at: null, minutes: 20 };
  const q = new URLSearchParams(window.location.search);
  const at = q.get("at") ? Date.parse(q.get("at")!) : NaN;
  const minutes = Number(q.get("minutes") ?? 20);
  return { at: Number.isFinite(at) ? at : null, minutes: [5, 10, 20, 60, 120].includes(minutes) ? minutes : 20 };
}
function writeUrl(at: number | null, minutes: number) {
  const q = new URLSearchParams();
  if (at !== null) q.set("at", new Date(at).toISOString());
  if (minutes !== 20) q.set("minutes", String(minutes));
  const s = q.toString();
  window.history.replaceState(null, "", window.location.pathname + (s ? "?" + s : ""));
}
/** "YYYY-MM-DDTHH:mm" in the principal's zone, for the time picker. */
const localValue = (ms: number) => zonedDayKey(new Date(ms)) + "T" + fmtClock(new Date(ms));
const fromLocal = (v: string) => {
  const [day, time] = v.split("T");
  const [h, m] = (time ?? "").split(":").map(Number);
  if (!day || !Number.isFinite(h) || !Number.isFinite(m)) return NaN;
  return zonedMidnight(day) + h! * 3_600_000 + m! * MIN;
};

export default function ReplayPage() {
  const [win, setWin] = useState<{ at: number | null; minutes: number }>({ at: null, minutes: 20 });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { setWin(readUrl()); }, []);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), LIVE_MS); return () => clearInterval(t); }, []);
  const set = (at: number | null, minutes: number) => { setWin({ at, minutes }); writeUrl(at, minutes); };

  const live = win.at === null;
  const momentPath = live ? "/api/replay/moment?minutes=" + win.minutes : "/api/replay/moment?at=" + encodeURIComponent(new Date(win.at!).toISOString()) + "&minutes=" + win.minutes;
  const overview = useApi<Overview>("/api/replay", { refetchInterval: OVERVIEW_MS, staleTime: 30_000 });
  const moment = useApi<Moment>(momentPath, { refetchInterval: live ? LIVE_MS : false, staleTime: live ? 15_000 : 300_000 });
  const centre = win.at ?? now - (win.minutes * MIN) / 2;
  const sample = sampleOf(overview.data);
  const momentSample = sampleOf(moment.data);
  const pageSample = sample ?? momentSample;

  return (
    <PageShell>
      <PageHeader icon={History} title="Replay" subtitle="Whether the record of everything that happens can be trusted right now, and what was going on at any moment"
        actions={pageSample ? <SampleMark sample={pageSample} /> : undefined} />
      {/* Sampled regions sit in the calm-sample scope, so no tone on them reads as an alarm (Pulse ISA F67). */}
      <div data-sampled={pageSample ? "" : undefined} className="contents">
      {overview.isError || !overview.data || overview.data.available === false ? (
        <QuietState tone={overview.isError || overview.data?.available === false ? "warn" : "quiet"} icon={<History className="w-4 h-4" />}
          title={overview.isError ? "The record read is unavailable" : overview.data?.reason ?? "Reading the record (the first read indexes it, about fifteen seconds)"}
          body="The record keeps writing on its own; its health draws here when the read answers." />
      ) : <TrustView data={overview.data} now={now} sample={sample} />}
      {moment.data && moment.data.available !== false ? (
        <MomentView m={moment.data} live={live} minutes={win.minutes} atValue={localValue(centre)} sample={momentSample}
          onMinutes={(n) => set(win.at, n)}
          onAt={(v) => { const t = fromLocal(v); if (Number.isFinite(t)) set(t, win.minutes); }}
          onNow={() => set(null, win.minutes)}
          onStep={(dir) => {
            const next = centre + dir * win.minutes * MIN;
            set(next + (win.minutes * MIN) / 2 >= Date.now() ? null : next, win.minutes);
          }} />
      ) : (
        <QuietState tone={moment.isError ? "warn" : "quiet"} icon={<History className="w-4 h-4" />} title={moment.isError ? "This window could not be read" : "Reading the window"}
          body={moment.isError ? "A window is at most 120 minutes; pick a shorter one or go back to now." : undefined} />
      )}
      {overview.data && overview.data.available !== false && (
        <>
          <FootprintView data={overview.data} sample={sample} />
          <ProofsView data={overview.data} now={now} sample={sample} />
        </>
      )}
      </div>
    </PageShell>
  );
}

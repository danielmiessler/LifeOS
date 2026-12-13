"use client";

// Pulse ISA F64: /errata, where every complaint the principal made stands. The page reads /api/review/complaints once a
// minute and draws it through ErrataView; a Fixed or Not fixed tap posts the verdict, moves that row in place, then
// rereads so the shares catch up.
import { useEffect, useState } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, MessageSquareWarning } from "lucide-react";
import { ApiError, apiKey, apiSend, invalidateApi, useApi } from "@/lib/api";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import SampleMark from "@/components/SampleMark";
import { sampleOf, type SampleTag } from "@/lib/samples";
import {
  COMPLAINTS_PATH, DEFAULT_RANGE, STORY_PATH, ErrataView, RangePicker, applyVerdict, parseRange, rangePhrase, rangeQuery, sendVerdict, shareSentence,
  type ComplaintRow, type ComplaintsPayload, type Range, type StoryRead,
} from "./ErrataView";
import { ASSAY_PATH, ChecksPanel, type AssayRead } from "./ChecksPanel";
import { postAction } from "@/app/workflows/v2/controls-model";

const POLL_MS = 60_000;

export default function ErrataPage() {
  const client = useQueryClient();
  // The range rides in the address, so a reload or a shared link opens on the same window (ISC-1315).
  const [range, setRangeRaw] = useState<Range>(DEFAULT_RANGE);
  useEffect(() => { setRangeRaw(parseRange(window.location.search)); }, []);
  const setRange = (r: Range) => {
    setRangeRaw(r);
    window.history.replaceState(null, "", window.location.pathname + rangeQuery(r));
  };
  const path = COMPLAINTS_PATH + rangeQuery(range);
  const { data, isError } = useApi<ComplaintsPayload & { sample?: SampleTag }>(path, { refetchInterval: POLL_MS, staleTime: 30_000 });
  // A ledger never written draws the shipped sample under its mark, and no row on it can be acted on (Pulse ISA F67).
  const sample = sampleOf(data);
  // The story polls quickly only while it is being written (ISC-1316).
  const story = useApi<StoryRead>(data && data.total ? STORY_PATH + rangeQuery(range) : null, {
    staleTime: 30_000,
    refetchInterval: (q) => {
      const d = q.state.data as StoryRead | undefined;
      return d && (d.state === "building" || (d.state === "ready" && d.stale)) ? 5_000 : POLL_MS;
    },
  });
  // The clock is read after mount, never while rendering: the prerendered page and its first client render must agree.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), POLL_MS); return () => clearInterval(t); }, []);
  // Whether complaints became checks (Pulse ISA ISC-1483): Assay's read, which takes up to a minute after Pulse starts.
  const assay = useApi<AssayRead>(ASSAY_PATH, { refetchInterval: POLL_MS, staleTime: 30_000 });
  const [landBusy, setLandBusy] = useState(false);
  const [landNote, setLandNote] = useState<{ ok: boolean; text: string } | null>(null);
  const onLand = async () => {
    const run = assay.data?.misses?.state === "ok" ? assay.data.misses.landRun : null;
    if (!run) return;
    setLandBusy(true);
    const r = await postAction("/api/workflows/run", { workflow: run, input: {} });
    setLandBusy(false);
    setLandNote(r.ok ? { ok: true, text: "Started. Each complaint whose drafted check fires on its output lands as a shadow check; this rereads within 15 minutes." } : { ok: false, text: r.reason ?? "The run was refused." });
  };
  const [busy, setBusy] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const onVerdict = async (row: ComplaintRow, fixed: boolean) => {
    setBusy(row.id + (fixed ? ":fixed" : ":not-fixed"));
    setRowErrors(({ [row.id]: _drop, ...rest }) => rest);
    try {
      await sendVerdict(row, fixed, (path, body) => apiSend(path, "POST", body));
      client.setQueryData<ComplaintsPayload>(apiKey(path), (cur) => (cur ? applyVerdict(cur, row.id, fixed) : cur));
      void invalidateApi(client, COMPLAINTS_PATH);
    } catch (e) {
      let msg = e instanceof ApiError ? `HTTP ${e.status}` : String((e as Error).message || e);
      if (e instanceof ApiError) { try { msg = (JSON.parse(e.body) as { error?: string }).error ?? msg; } catch { /* keep the status */ } }
      setRowErrors((m) => ({ ...m, [row.id]: "The verdict was not saved: " + msg }));
    } finally {
      setBusy(null);
    }
  };

  // The record is never in the prerendered page (no data at build time), so the clock may be read while rendering once
  // the record is here and before the first tick; with no record the range draws its days only after mount.
  const shownNow = now ?? (data ? Date.now() : null);

  const subtitle = !data
    ? "Every complaint, correction and change you asked for, and what happened to it"
    : (sample ? "Sample · " : "") + (shareSentence(data, range.kind === "days" ? undefined : rangePhrase(range), !!sample) ?? (data.error ? "The complaint record could not be read just now." : `No complaints are recorded ${range.kind === "days" ? `in the last ${data.window_days} days` : rangePhrase(range)}.`));

  return (
    <PageShell>
      <PageHeader icon={MessageSquareWarning} title="Where every complaint stands" subtitle={subtitle}
        actions={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
          {sample && <SampleMark sample={sample} />}
          <Link href="/review" className="inline-flex items-center gap-1.5 min-h-[34px] pt-1 pb-0.5 border-b border-line-2 text-[13.5px] font-semibold text-ash hover:text-halo hover:border-line-3">
            <ClipboardCheck size={12} />
            Proposed fixes
          </Link>
          </span>
        } />
      <RangePicker range={range} now={shownNow} onChange={setRange} />
      {data ? (
        <ErrataView key={path} data={data} now={shownNow!} busy={busy} rowErrors={rowErrors} onVerdict={onVerdict} story={story.data} range={range} sampled={!!sample} sample={sample}
          checks={sample ? undefined : <ChecksPanel read={assay.data} busy={landBusy} note={landNote} onLand={() => void onLand()} />} />
      ) : (
        <QuietState tone={isError ? "warn" : "quiet"} icon={<MessageSquareWarning className="w-4 h-4" />}
          title={isError ? "Pulse did not answer with the complaint record" : "Reading where every complaint stands"}
          body={isError ? "The record keeps filling on its own; it draws here when Pulse answers." : undefined} />
      )}
    </PageShell>
  );
}

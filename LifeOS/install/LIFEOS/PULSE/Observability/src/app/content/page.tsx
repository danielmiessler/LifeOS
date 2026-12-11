"use client";
// /content: the videos and posts in production and what went out (Pulse ISA F44, ISC-867). The views are in
// ContentViews.tsx and take their data as props; this page keeps the live board (the SSE stream, with polling as
// its fallback), the item actions, and the publishing record from GET /api/corpus, and mounts the views.
import { useEffect, useState } from "react";
import { Clapperboard } from "lucide-react";
import { apiSend, useApi, useApiMutation } from "@/lib/api";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { PageShell, PageHeader, EmptyState } from "@/components/ui/chrome";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import { cleanBoard, cleanCorpus, summarizeBoard, type BoardData, type Item } from "./contentData";
import { ContentHeaderStats, Conveyor, InProduction, Published, PublishedShell, Recipes, WaitingOnYou, type ItemControls } from "./ContentViews";

/** The plain-words reason a source gave for being empty, when it gave one. */
function corpusReason(raw: unknown): string | undefined {
  const r = raw && typeof raw === "object" ? (raw as { reason?: unknown }).reason : undefined;
  return typeof r === "string" && r ? r : undefined;
}

export default function ContentPage() {
  const [data, setData] = useState<BoardData | null>(null);
  const [live, setLive] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Polling is only the fallback beside the SSE stream: it switches on when the stream is unavailable.
  const [polling, setPolling] = useState(false);
  // The stream says the pipeline was never set up: the board is then read through the API client, which lays the
  // shipped sample over it (Pulse ISA F67); the stream stays open and takes over the moment the pipeline first writes.
  const [streamUnset, setStreamUnset] = useState(false);
  const board = useApi<unknown>("/api/content", { enabled: polling || streamUnset, refetchInterval: polling ? 2500 : 60_000 });
  const corpusQ = useApi<unknown>("/api/corpus", { refetchInterval: 5 * 60_000 });

  const deleteItem = useApiMutation((id: string) => apiSend(`/api/content/${id}`, "DELETE"), { invalidates: ["/api/content"] });
  const setItemType = useApiMutation((v: { id: string; type: string }) => apiSend(`/api/content/${v.id}/type`, "POST", { type: v.type }), { invalidates: ["/api/content"] });
  const runItem = useApiMutation((id: string) => apiSend(`/api/content/${id}/run`, "POST"), { invalidates: ["/api/content"] });

  // Keep the last good frame when a poll fails; apply each successful poll.
  useEffect(() => {
    if (board.data) setData(cleanBoard(board.data));
  }, [board.data, board.dataUpdatedAt]);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000); // not-data: 1s clock tick for the elapsed-time labels
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    let es: EventSource | null = null;
    const startPoll = () => setPolling(true);
    try {
      es = new EventSource("/api/content/stream");
      es.onmessage = (ev) => {
        try {
          const frame = cleanBoard(JSON.parse(ev.data));
          setStreamUnset(frame.configured === false);
          if (frame.configured !== false) setData(frame);
          setLive(true);
        } catch {
          /* a frame that does not parse is skipped; the next frame or the poll replaces it */
        }
      };
      es.onerror = () => {
        setLive(false);
        es?.close();
        startPoll();
      };
    } catch {
      startPoll();
    }
    return () => {
      es?.close();
    };
  }, []);

  const summary = data ? summarizeBoard(data) : null;
  const corpus = corpusQ.data ? cleanCorpus(corpusQ.data) : null;
  // Each source never set up is drawn from its shipped sample under its own mark; a sample card has no controls.
  const boardSample = polling || streamUnset ? sampleOf(board.data) : null;
  const corpusSample = sampleOf(corpusQ.data);
  // A first install ships the corpus switched off, and a switched-off module is never sampled; while the board is the
  // shipped sample, the Published card draws the publishing record that sample carries, under its mark (Pulse ISA F67).
  // The header counts only a record of the reader's own, never this one.
  const boardPublished = !corpus && boardSample && corpusQ.data && !corpusQ.error
    ? cleanCorpus((board.data as { published?: unknown } | undefined)?.published)
    : null;
  const boardShown = !!data && (data.configured !== false || !!boardSample);
  const controls: ItemControls | null = boardSample ? null : {
    onDelete: (it: Item) => deleteItem.mutate(it.id),
    onSetType: (it: Item, type: string) => setItemType.mutate({ id: it.id, type }),
    onRun: (it: Item) => runItem.mutate(it.id),
  };
  const pick = (id: string) => document.getElementById("item-" + id)?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <PageShell>
      <style>{`
        .conv-x { color:var(--pewter); cursor:pointer; transition:color .15s ease, background-color .15s ease; background:none; border:none; font-family:inherit; }
        .conv-x:hover { color:var(--flare); background:color-mix(in srgb, var(--flare) 12%, transparent); }
        .conv-run-btn { color:var(--ash); background:none; border:0; border-bottom:1px solid var(--line-2); padding:0 0 1px; transition:color .15s ease, border-color .15s ease; }
        .conv-run-btn:hover { color:var(--halo); border-color:var(--halo); }
        .conv-type { appearance:none; -webkit-appearance:none; background:transparent; border:0; border-bottom:1px solid var(--line-2); border-radius:0; padding:0 16px 1px 0; color-scheme:dark; }
        .conv-type:hover, .conv-type:focus-visible { border-color:var(--halo); outline:none; }
        .conv-type option { background:var(--midnight); color:var(--bone); }
      `}</style>

      <PageHeader
        icon={Clapperboard}
        title="Content"
        subtitle="drop → transcribe → make (the type decides the steps) → review → ship (the type decides the legs)"
        actions={(
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
            {boardSample && <SampleMark sample={boardSample} />}
            <ContentHeaderStats summary={summary} live={live} corpus={corpus} now={nowMs} sampled={!!boardSample} />
          </span>
        )}
      />

      {board.error && !data && (
        <FeedContext.Provider value={{ onRetry: () => void board.refetch(), retrying: board.isFetching, checkedAt: board.errorUpdatedAt ? new Date(board.errorUpdatedAt).toISOString() : null }}>
          <FeedFailed feed="The production board" still="The publishing record below still shows; the conveyor and the cards draw once the board reads." detail={plainError(board.error.message) || undefined} />
        </FeedContext.Provider>
      )}
      {!data && !board.error && <p className="text-[14px] text-ash">Reading the production board…</p>}

      {data && !boardShown && (
        <EmptyState icon={Clapperboard} title="No content pipeline yet" hint={data.reason ?? "Once the pipeline runs, the recordings you drop in appear here."} />
      )}

      {boardShown && summary && (
        <>
          <div className="grid gap-6 grid-cols-1 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-stretch">
            <Conveyor summary={summary} onPick={pick} sample={boardSample} />
            <WaitingOnYou summary={summary} nowMs={nowMs} onPick={pick} sample={boardSample} />
          </div>
          <InProduction board={data!} nowMs={nowMs} controls={controls} sample={boardSample} />
        </>
      )}

      {/* each card is as tall as what it holds: stretched beside the taller Published card, the recipes card held a
          blank band under its last type (F67 wave 9) */}
      <div className="grid gap-6 grid-cols-1 xl:grid-cols-2 items-start">
        {corpus ? (
          <Published corpus={corpus} now={nowMs} sample={corpusSample} />
        ) : boardPublished ? (
          <Published corpus={boardPublished} now={nowMs} sample={boardSample} compact />
        ) : (
          <PublishedShell>
            {corpusQ.error ? (
              <FeedContext.Provider value={{ onRetry: () => void corpusQ.refetch(), retrying: corpusQ.isFetching, checkedAt: corpusQ.errorUpdatedAt ? new Date(corpusQ.errorUpdatedAt).toISOString() : null }}>
                <FeedFailed feed="The publishing record" still="What is in production above still shows; the channels draw once the record reads."
                  detail={plainError(corpusQ.error.message) || undefined} />
              </FeedContext.Provider>
            ) : corpusQ.data ? (
              <p className="text-[14px] text-ash">{corpusReason(corpusQ.data) ?? "Nothing is on the publishing record yet. Once you add your published work as sources, each channel appears here."}</p>
            ) : (
              <p className="text-[14px] text-ash">Reading the publishing record…</p>
            )}
          </PublishedShell>
        )}
        {boardShown && <Recipes board={data!} sample={boardSample} />}
      </div>
    </PageShell>
  );
}

"use client";

/**
 * Today — Pulse's front door (rendered at `/` and `/today`), laid out to fit a screen (Pulse ISA F69).
 * The page reads /api/today; the strip reads Conduit and the affirmation, and the House card the cameras, each on its own
 * cadence. The cards live in sections.tsx, strip.tsx, week.tsx and house.tsx and draw from props, so the tests render them
 * from fixtures (tests/today-layout.test.tsx, tests/glow-today.test.tsx).
 *
 * Layout: the title block (the title with the day and Refresh on one row, the strip across the width under it: sleep,
 * readiness, check-ins, habits, creating against consuming), then the On task band across the width (F70: today, this
 * week and this month over the goal rail), then three independent column stacks aligned at the top, 5/4/3 at xl:
 * To do, Your call · Calendar, In motion · House, Deliveries (ISC-1406), with Blockers as a full-width band under them.
 * No card is stretched to fill its column. Below xl the cards read in one order (TodayGrid).
 */

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, apiKey, apiSend, useApi } from "@/lib/api";
import { fmtLongDay, zonedHour } from "@/lib/time";
import { RefreshCw } from "lucide-react";
import { dayIcon } from "./day-icon";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { useStarts } from "@/components/StartSession";
import { partSample } from "@/lib/samples";
import TodaySampleActions from "./SampleActions";
import { YouStripLive } from "./strip";
import { WeekCard } from "./week";
import { HouseCard } from "./house";
import { OnTask } from "./ontask";
import { YourCall } from "./call";
import { TodoCard } from "./todo";
import {
  Blockers,
  DayFrameBar,
  ErrorLine,
  FeedContext,
  InMotion,
  Deliveries,
  TodayGrid,
  ago,
  answerDecision,
  openPlan,
  type Decision,
  type TodayPayload,
} from "./sections";

export default function TodayPage() {
  const queryClient = useQueryClient();
  const today = useApi<TodayPayload>("/api/today", { refetchInterval: 60_000 }); // every minute: work done and moved appointments show here within one (ISC-661)
  const starts = useStarts(); // a Start in Your call shows its session's state (Pulse ISA ISC-1405)
  const data = today.data ?? null;
  // Errors from the refresh and check-in actions; a good poll or refresh clears them, as before.
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { if (today.dataUpdatedAt) setActionError(null); }, [today.dataUpdatedAt]);
  const readError = today.error instanceof ApiError ? String(new Error(`HTTP ${today.error.status}`)) : today.error ? String(today.error) : null;
  const error = readError ?? actionError;

  const refresh = async () => {
    setRefreshing(true);
    try {
      const fresh = await apiFetch<TodayPayload>("/api/today?fresh=1");
      queryClient.setQueryData(apiKey("/api/today"), fresh);
      setActionError(null);
    } catch (e) {
      setActionError(e instanceof ApiError ? String(new Error(`HTTP ${e.status}`)) : String(e));
    }
    setRefreshing(false);
  };

  const checkin = async (dim: string, value?: number) => {
    setBusy(`${dim}${value ?? ""}`);
    try {
      const json = await apiSend<{ mood: TodayPayload["mood"] }>("/api/today/checkin", "POST", value === undefined ? { dim } : { dim, value });
      // The first check-in makes the strip's mood the reader's own at once: its sample tag goes with the sampled mood (Pulse ISA F67).
      queryClient.setQueryData<TodayPayload>(apiKey("/api/today"), (d) => {
        if (!d) return d;
        const samples = Object.fromEntries(Object.entries(d.samples ?? {}).filter(([part]) => part !== "mood"));
        return { ...d, mood: json.mood, ...(d.samples ? { samples } : {}) };
      });
    } catch (e) {
      if (e instanceof ApiError) {
        let msg = `HTTP ${e.status}`;
        try { const parsed = JSON.parse(e.body) as { error?: string }; msg = parsed.error ?? msg; } catch { /* keep HTTP status */ }
        setActionError(String(new Error(msg)));
      } else {
        setActionError(String(e));
      }
    } finally {
      setBusy(null);
    }
  };

  // A Yes or No answers Review; a yes starts the work on the record the answer names, which makes its Work card (ISC-1190).
  // A plan-sized call opens a session that shows the plan and waits; Review is answered there (ISC-1189).
  const send = (path: string, body: Record<string, string>) => apiSend(path, "POST", body);
  const decideOne = (d: Decision, yes: boolean) => act(d, yes ? "y" : "n", () => answerDecision(d, yes, send));
  const planOne = (d: Decision) => act(d, "plan", () => openPlan(d, send));
  const act = async (d: Decision, tag: string, run: () => Promise<void>) => {
    setBusy(`${d.id}:${tag}`);
    try {
      await run();
      if (tag !== "plan") queryClient.setQueryData<TodayPayload>(apiKey("/api/today"), (cur) => (cur ? { ...cur, decisions: (cur.decisions ?? []).filter((x) => x.id !== d.id) } : cur));
      setActionError(null);
    } catch (e) {
      setActionError(e instanceof ApiError ? String(new Error(`HTTP ${e.status}`)) : String(e));
    } finally {
      setBusy(null);
    }
  };

  // Closing a to-do removes its follow-up through the Workflows CLI (ISC-1394); the list comes back with the answer.
  const [closing, setClosing] = useState<string | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const closeTodo = async (key: string, action: "done" | "delete") => {
    // One close at a time: a slower answer to an earlier close must not put back a row a later one removed.
    if (closing) return;
    setClosing(key);
    try {
      const json = await apiSend<{ todos: TodayPayload["todos"] }>("/api/today/todo", "POST", { key, action });
      queryClient.setQueryData<TodayPayload>(apiKey("/api/today"), (d) => (d ? { ...d, todos: json.todos ?? (d.todos ? { ...d.todos, items: d.todos.items.filter((i) => i.key !== key) } : d.todos) } : d));
      setCloseError(null);
    } catch (e) {
      let msg = e instanceof Error ? e.message : String(e);
      if (e instanceof ApiError) { try { msg = (JSON.parse(e.body) as { error?: string }).error ?? "HTTP " + e.status; } catch { msg = "HTTP " + e.status; } }
      setCloseError(msg);
      // The follow-up may or may not be gone (the CLI can fail after removing it): read the list again.
      void queryClient.invalidateQueries({ queryKey: apiKey("/api/today") });
    } finally {
      setClosing(null);
    }
  };
  // A recommendation marked done is dismissed in Prioritize, the store that owns it; the band drops it at once (ISC-1395).
  const doneItem = async (item: { key: string; text: string }, action: "done" | "delete" = "done") => {
    // A to-do on Line of sight (ISC-1488) closes its follow-up, the same as its row on the To do card, and leaves the band.
    if (item.key.startsWith("todo:")) {
      await closeTodo(item.key.slice(5), action);
      queryClient.setQueryData<TodayPayload>(apiKey("/api/today"), (d) => {
        if (!d?.horizons || d.todos?.items.some((i) => "todo:" + i.key === item.key)) return d;
        return { ...d, horizons: { ...d.horizons, today: d.horizons.today.filter((x) => x.key !== item.key) } };
      });
      return;
    }
    try {
      await apiSend("/api/prioritize/dismiss", "POST", { id: item.key.slice(4), title: item.text });
      queryClient.setQueryData<TodayPayload>(apiKey("/api/today"), (d) => {
        if (!d?.horizons) return d;
        const drop = <T extends { key: string }>(xs: T[]) => xs.filter((x) => x.key !== item.key);
        return { ...d, horizons: { ...d.horizons, today: drop(d.horizons.today), week: drop(d.horizons.week), month: drop(d.horizons.month), next: d.horizons.next === item.key ? null : d.horizons.next } };
      });
      setActionError(null);
    } catch (e) {
      setActionError(e instanceof ApiError ? String(new Error(`HTTP ${e.status}`)) : String(e));
    }
  };

  // The clock is read after mount, never while rendering: the prerendered page and its first client render must agree.
  const [hour, setHour] = useState<number | null>(null);
  useEffect(() => { setHour(zonedHour()); }, [data?.generated_at]);
  const errs = data?.errors ?? {};
  const gone = data?.unavailable ?? {};
  const frame = data?.agenda?.frames[0];
  // Parts never set up arrive filled from the shipped sample (Pulse ISA F67); each card that draws one carries its mark,
  // and the page's one notice offers each part's setup step once.
  const calSample = partSample(data, "calendar");
  const weekSample = partSample(data, "week");
  const healthSample = partSample(data, "health");
  const callSample = partSample(data, "prioritize");
  const workSample = partSample(data, "work");
  const blockSample = partSample(data, "blockers");
  const moodSample = partSample(data, "mood");
  const deliverySample = partSample(data, "deliveries");
  const goalsSample = partSample(data, "goals");
  const todoSample = partSample(data, "todos");

  return (
    <PageShell className="gap-3">
      {/* The title block: the title with the day inline and Refresh on one row, then the strip across the full width
          (Pulse ISA ISC-1345: at most 150 px at 1440, so the cards start near the top of the first screen). */}
      <div data-title-block className="pulse-page-header !pb-3 flex flex-col gap-2 min-w-0">
        <PageHeader
          className="!pb-0 !border-b-0 ![border-image:none] px-3"
          title={
            <>
              Today
              <span data-greeting className="ml-3 text-[15px] font-normal text-ash align-middle">
                {data ? `${data.greeting}. ${fmtLongDay(data.date)}.` : "Loading the day…"}
              </span>
            </>
          }
          icon={dayIcon(hour)}
          actions={
            /* a text action with a hairline under it, not a box */
            <button
              type="button"
              onClick={refresh}
              disabled={refreshing}
              data-refresh
              title={data ? `Updated ${ago(data.generated_at)}` : undefined}
              className="inline-flex items-center gap-1.5 pb-0.5 text-[13px] font-semibold text-ash border-b border-[color:var(--line-2)] cursor-pointer transition-colors hover:text-halo hover:border-[color:var(--line-3)] disabled:opacity-50 disabled:cursor-default"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} strokeWidth={1.6} /> Refresh
            </button>
          }
        />
        {data && (
          <div className="w-full min-w-0">
            <YouStripLive health={data.health} mood={data.mood} onCheckin={checkin} busy={busy} healthSample={healthSample} moodSample={moodSample}
              errors={{ health: errs.health, mood: errs.mood }} unavailable={{ health: gone.health, mood: gone.mood }} />
          </div>
        )}
      </div>

      {error && <ErrorLine msg={error} feed="Today" still="The page keeps what it last read and tries again every minute." />}
      {frame && <DayFrameBar frame={frame} />}
      {/* The sampled parts' setup steps, once each for the page; the cards carry only their Sample tag (Pulse ISA F67). */}
      {data && <TodaySampleActions samples={[goalsSample, todoSample, callSample, calSample, weekSample, workSample, blockSample, moodSample, deliverySample, healthSample]} />}
      {/* The first card: Line of sight, one row per goal from today to its date, his next move marked (Pulse ISA F70, F71). */}
      {data && <OnTask horizons={data.horizons} date={data.date} error={errs.goals} unavailable={gone.goals} sample={goalsSample} onDone={doneItem} />}

      <FeedContext.Provider value={{ onRetry: refresh, retrying: refreshing, checkedAt: data?.generated_at ?? null }}>
      {data && (
        <TodayGrid cards={{
          // What the assistant would do once he says so: its top move, Review's calls, the cards waiting on him (ISC-1405).
          call: <YourCall call={data.call ?? null} decisions={data.decisions ?? []} waiting={data.waiting ?? []} callError={errs.prioritize} reviewError={errs.review}
            onDecide={decideOne} onPlan={planOne} busy={busy} starts={starts.data?.launches} sample={callSample} />,
          todo: (data.todos || errs.todos || gone.todos) ? <TodoCard todos={data.todos} error={errs.todos} unavailable={gone.todos} sample={todoSample} onClose={closeTodo} closing={closing} closeError={closeError} /> : null,
          // The dated steps are in the band, so this card is the calendar alone; without the band it lists them as before (ISC-1385).
          week: <WeekCard agenda={data.agenda} week={data.week ?? null} calendarError={errs.calendar} weekError={errs.week} calendarUnavailable={gone.calendar} sample={calSample} weekSample={weekSample} calendarOnly={!!data.horizons} />,
          house: <HouseCard />,
          motion: <InMotion motion={data.motion ?? null} work={data.work} error={errs.work ?? errs.starts} unavailable={gone.work} sample={workSample} />,
          deliveries: (data.deliveries || errs.deliveries || gone.deliveries) ? <Deliveries data={data.deliveries} error={errs.deliveries} unavailable={gone.deliveries} sample={deliverySample} /> : null,
          blockers: <Blockers data={data.blockers} error={[errs.work, errs.achilles, errs.vigil].filter(Boolean).join(" · ") || undefined} unavailable={gone} sample={blockSample} />,
        }} />
      )}
      </FeedContext.Provider>
    </PageShell>
  );
}

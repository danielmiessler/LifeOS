"use client";

import { Suspense } from "react";
import { ObserverRowsNote } from "@/components/SampleMark";
import { useApi } from "@/lib/api";
import { useSearchParams } from "next/navigation";
import { Webhook, ArrowLeft } from "lucide-react";
import Link from "next/link";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { PageShell, PageHeader, Panel } from "@/components/ui/chrome";
import { MiniTiles } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { DoctorPanel, EventSection, FiresPanel, HooksGlance, InterceptPanel, TurnPanel, eventColor, eventOrder, type DoctorData, type HookEntry } from "./HooksViews";
import { fmtDateParts } from "@/lib/time";
import { FeedFailed, plainError } from "@/app/today/sections";
import { useTemplateMode } from "@/lib/use-template-mode";
import ShippedMark from "@/app/skills/ShippedMark";

/** The one step that makes the hooks page the reader's own on a first install (Pulse ISA F67). */
const OWN_HOOK = {
  label: "Add a hook of your own",
  prompt: "Help me add a hook of my own to LifeOS: ask me what I want to happen automatically and when, then write the hook, register it in my settings, and show me it firing once.",
} as const;

interface HookDetail {
  name: string;
  content: string;
  filePath: string;
  lastModified: string;
  size: number;
}

function HooksLanding({ hooks, events, answer }: { hooks: HookEntry[]; events: string[]; answer?: unknown }) {
  // The health section is for an install whose doctor has run; before that it would only repeat a command to run.
  const doctor = useApi<DoctorData>("/api/doctor", { staleTime: 30_000 });
  const doctorRan = !!doctor.data && (doctor.data.heartbeat.present || doctor.data.manifest.present);
  const order = eventOrder(hooks, events);
  // On a first install every hook listed is one LifeOS ships: the header says so and offers the step that adds the
  // reader's own, and each hook row drops the default matcher and kind, which say nothing yet (Pulse ISA F67).
  const template = useTemplateMode();

  return (
    <PageShell>
      {hooks.length === 0 && (
        <EmptyStateGuide
          section="Hook Activity"
          description="Per-hook health, latency, and recent invocations. Populates as hooks fire during your sessions."
          hideInterview
          daPromptExample="show me which hooks fired in this session"
        />
      )}
      <PageHeader
        title="Hooks"
        icon={Webhook}
        subtitle="Lifecycle event handlers that run shell commands or HTTP requests in response to Claude Code events. Configured in settings.json; they intercept tool calls, session events, and system changes."
        actions={template && hooks.length > 0 ? <ShippedMark what="hooks" label={OWN_HOOK.label} prompt={OWN_HOOK.prompt} /> : undefined}
      />
      <ObserverRowsNote data={answer} collections={["hooks"]} className="-mt-4" />

      {/* The answer first: how many hooks, over how many events, on what, what they wait on and when in a session they
          run (F44 ISC-1030). The two columns stretch to one height and the session rail takes the right column's spare
          height, so neither column ends in a bare gap at 1440 (Pulse ISA F67). */}
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] min-w-0">
        <div className="flex flex-col gap-5 min-w-0">
          <HooksGlance hooks={hooks} events={events} unwired={doctorRan && doctor.data!.reconcile ? doctor.data!.reconcile.unwired.length : null} />
          <FiresPanel note={doctor.data?.reconcile?.note ?? null} className="flex-1" />
        </div>
        <div className="flex flex-col gap-5 min-w-0">
          <InterceptPanel hooks={hooks} />
          <TurnPanel hooks={hooks} events={events} className="flex-1" />
        </div>
      </div>

      {doctorRan && <DoctorPanel data={doctor.data!} />}
      {doctor.isError && <FeedFailed feed="The doctor's health read" still="The hooks and events below still read." detail={plainError(doctor.error?.message ?? "") || undefined} />}

      {/* One section per lifecycle event, each in its own colour, packed by height in two columns from lg: a card is
          as tall as its hooks, so a three-hook event never stretches to sit beside a seventeen-hook one (F44 ISC-1030). */}
      <div data-event-sections className="columns-1 lg:columns-2 gap-5 min-w-0 [&>*]:break-inside-avoid [&>*]:mb-5 [&>*:last-child]:mb-0">
        {order.map((event) => <EventSection key={event} event={event} hooks={hooks.filter((h) => h.event === event)} color={eventColor(order, event)} plain={template} />)}
      </div>
    </PageShell>
  );
}

function HookDetailView({ hook }: { hook: HookDetail }) {
  return (
    <div className="max-w-4xl mx-auto w-full px-4 sm:px-8 pt-6 pb-14 flex flex-col gap-6 page-enter">
      <PageHeader
        title={
          <span className="flex items-center gap-3 min-w-0">
            <Link href="/hooks" className="text-ash hover:text-halo transition-colors shrink-0" aria-label="Back to hooks">
              <ArrowLeft className="w-5 h-5" strokeWidth={1.6} />
            </Link>
            <span className="truncate">{hook.name}</span>
          </span>
        }
        subtitle={
          <span className="font-mono text-[13px] text-pewter">
            {(hook.size / 1024).toFixed(1)} KB ·{" "}
            {fmtDateParts(hook.lastModified, {
              month: "short",
              day: "numeric",
              year: "numeric",
            })}
          </span>
        }
      />

      <div className="grid gap-2 sm:grid-cols-2 min-w-0">
      <MiniTiles name="hook-facts" tiles={[
        { k: "Size", v: (hook.size / 1024).toFixed(1) + " KB", c: SERIES[0]! },
        { k: "Lines", v: hook.content.split("\n").length.toLocaleString("en-US"), c: SERIES[1]! },
      ]} />
      <MiniTiles name="hook-facts-2" tiles={[
        { k: "Kind", v: /\.tsx?$/.test(hook.name) ? "TypeScript" : /\.sh$/.test(hook.name) ? "Shell" : "Other", c: SERIES[3]! },
        { k: "Changed", v: fmtDateParts(hook.lastModified, { month: "short", day: "numeric" }), c: SERIES[5]! },
      ]} />
      </div>

      <Panel variant="crystal" className="p-0 overflow-hidden">
        {/* the hook's source shown as itself (data-literal: configuration and code, not page prose) */}
        <pre data-literal className="font-mono text-[12.5px] whitespace-pre-wrap break-words leading-relaxed p-4 m-0 text-bone">
          <code>{hook.content}</code>
        </pre>
      </Panel>
    </div>
  );
}

function HooksPageInner() {
  const searchParams = useSearchParams();
  const hookName = searchParams.get("name");
  const isViewing = !!hookName;

  const { data: listData, error: listError } = useApi<{ hooks: HookEntry[]; total: number; events: string[] }>(
    isViewing ? null : "/api/wiki/hooks",
    { staleTime: 30_000 },
  );

  const { data: detailData, error: detailError } = useApi<HookDetail>(
    isViewing ? `/api/wiki/hooks/${encodeURIComponent(hookName!)}` : null,
  );

  if (isViewing && detailData) {
    return <HookDetailView hook={detailData} />;
  }

  if (!isViewing && listData) {
    return <HooksLanding hooks={listData.hooks} events={listData.events} answer={listData} />;
  }

  const failure = isViewing ? detailError : listError;
  if (failure) {
    return (
      <PageShell>
        <PageHeader title="Hooks" icon={Webhook} subtitle="Lifecycle event handlers that run shell commands or HTTP requests in response to Claude Code events." />
        <FeedFailed feed={isViewing ? "This hook" : "The hook list"} still="Nothing else on this page reads without it." detail={plainError(failure.message) || undefined} />
      </PageShell>
    );
  }

  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-[14px] font-semibold text-pewter">Loading...</div>
    </div>
  );
}

export default function HooksPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <div className="text-[14px] font-semibold text-pewter">Loading...</div>
        </div>
      }
    >
      <HooksPageInner />
    </Suspense>
  );
}

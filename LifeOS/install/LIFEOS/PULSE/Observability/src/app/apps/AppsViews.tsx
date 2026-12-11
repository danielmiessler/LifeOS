"use client";
// The views of /apps (Pulse ISA F52, ISC-962; ISC-907 for facts drawn as marks): our own app store. The shelf leads with
// the app most recently worked on beside a wall of every app's real icon; below it the apps are grouped by where they run
// (Mac, iPhone, Apple TV), each a tile with its icon, name, line, version state, ideal-state progress and activity drawn as
// marks in its platform's colour. Groups are packed into rows that always fill (appsData.packGroups), so no band is half
// empty. Every view takes its data as props, so tests/apps-page.test.tsx renders them without a server; page.tsx only reads
// /api/projects/apps and keeps the open app and the filter in the address. Colours are theme variables only (HALO-13).
import { createContext, useContext, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { AppWindow, ArrowUpRight, Check, ChevronsUp, CircleDashed, CircleHelp, Github, Laptop, Lock, Search, ShieldAlert, ShieldCheck, Smartphone, Stethoscope, Tv, X, type LucideIcon } from "lucide-react";
import { fmtDate } from "@/lib/time";
import { tint } from "@/app/work/workPalette";
import { HaloDial, Region } from "@/app/atlas/atlasMarks";
import { AppIcon, IconAura, IconPlaceholder } from "./AppIcon";
import {
  PLATFORM, PLATFORM_ORDER, PLATFORM_SLUG, STATE, agoWords, appHref, busiest, checkupParts, checkupWords, daysSince, groupByPlatform, isaFraction, latestApp, packGroups, plural, repoWords, splitRows, templateWords,
  type AppCard, type Platform, type PlatformGroup,
} from "./appsData";

export const PLATFORM_ICON: Record<Platform, LucideIcon> = { macos: Laptop, ios: Smartphone, tvos: Tv };

/** Opens an app's page in place; a click with a modifier key, or any other button, is left to the browser. */
export type OpenApp = (slug: string) => void;

export function openHandler(slug: string, onOpen?: OpenApp) {
  return (e: MouseEvent<HTMLAnchorElement>) => {
    if (!onOpen || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onOpen(slug);
  };
}

/** The page's own rules: hover lift, the tile's wide layout by its own width, the packed rows, reduced motion. */
/**
 * The shipped sample's tag while /apps draws a shelf the reader never filled (Pulse ISA F67). Each card head carries the
 * compact Sample mark (the page header holds the one action), and build health reads in plain words. Null on the
 * reader's own apps, which draw exactly as before.
 */
export const AppsSampleContext = createContext<SampleTag | null>(null);

/** The compact Sample mark, or nothing on the reader's own shelf. */
function CardSampleMark() {
  const sample = useContext(AppsSampleContext);
  return sample ? <SampleMark sample={sample} compact className="self-center" /> : null;
}

export const APPS_CSS = `
.apps-icon { transition: transform 220ms cubic-bezier(0.16, 1, 0.3, 1), filter 220ms ease-out; }
.apps-lift:hover .apps-icon, .apps-lift:focus-visible .apps-icon { transform: translateY(-3px) scale(1.035); filter: drop-shadow(0 10px 14px color-mix(in srgb, var(--accent) 30%, transparent)); }
.apps-lift:focus-visible { outline: 2px solid var(--hand); outline-offset: 4px; }
.apps-tile { container-type: inline-size; transition: background-color 180ms ease-out; }
.apps-tile:hover { background: color-mix(in srgb, var(--accent) 6%, transparent); }
.apps-tile-body { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 14px 16px; }
.apps-tile-about { display: none; }
@container (min-width: 620px) {
  .apps-tile-body { grid-template-columns: auto minmax(0, 1.1fr) minmax(0, 1fr); }
  .apps-tile-about { display: block; }
}
.apps-cell-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px 24px; }
@media (min-width: 640px) and (max-width: 1023px) {
  .apps-cell-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .apps-cell-grid > :last-child:nth-child(odd) { grid-column: span 2; }
}
@media (min-width: 1024px) {
  .apps-row { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); column-gap: 24px; }
  .apps-cell { grid-column: span var(--span); }
  .apps-cell-grid { grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); }
}
.apps-wall-row { display: grid; grid-template-columns: repeat(var(--cols), minmax(0, 1fr)); gap: 20px 16px; }
.apps-wall-grid { display: flex; flex-wrap: wrap; justify-content: center; row-gap: 14px; }
.apps-wall-grid > li { width: calc(100% / var(--cols)); }
.apps-search { box-shadow: inset 0 0 0 1px var(--line-2); outline: none; transition: box-shadow 160ms ease-out; }
.apps-search:focus-visible { box-shadow: inset 0 0 0 1px var(--hand); }
.apps-search::-webkit-search-cancel-button { display: none; }
@media (max-width: 639px) {
  .apps-wall-row { grid-template-columns: minmax(0, 1fr); }
  .apps-wall-row > * { grid-column: auto !important; }
  .apps-wall-grid > li { width: 25%; }
  /* An Apple TV icon is 5:3 wide, wider than a quarter of a phone row: each takes half, so two never overlap. */
  .apps-wall-grid > li[data-platform="tvos"] { width: 50%; }
}
@media (prefers-reduced-motion: reduce) {
  .apps-icon, .apps-tile { transition: none; }
  .apps-lift:hover .apps-icon, .apps-lift:focus-visible .apps-icon { transform: none; }
}
`;

// ────────── Marks ──────────

/** Where an app runs: its platform glyph and word in the platform's colour. */
export function PlatformMark({ platform, className }: { platform: Platform; className?: string }) {
  const p = PLATFORM[platform];
  const Icon = PLATFORM_ICON[platform];
  return (
    <span data-platform-mark={platform} className={"inline-flex items-center gap-1.5 text-[12.5px] font-semibold whitespace-nowrap " + (className ?? "")} style={{ color: p.accent }}>
      <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} aria-hidden />
      {p.label}
    </span>
  );
}

const STATE_ICON: Record<AppCard["version"]["state"], LucideIcon> = {
  current: Check, update: ChevronsUp, ahead: ChevronsUp, "not-installed": CircleDashed, unknown: CircleHelp, "on-device": Smartphone,
};

/** This Mac's copy against the repo's: a bead with the state's glyph, its word, and the version. */
export function VersionMark({ app, compact = false }: { app: AppCard; compact?: boolean }) {
  const s = STATE[app.version.state];
  const Icon = app.version.state === "on-device" ? PLATFORM_ICON[app.platform] : STATE_ICON[app.version.state];
  const color = app.version.state === "on-device" ? PLATFORM[app.platform].accent : s.color;
  const version = app.version.state === "on-device" ? app.version.repo : app.version.installed ?? app.version.repo;
  const word = app.version.state === "on-device" ? `On ${PLATFORM[app.platform].device}` : s.word;
  return (
    <span data-version-mark={app.version.state} title={s.sentence(app)} className="inline-flex items-center gap-1.5 min-w-0 whitespace-nowrap">
      <span aria-hidden className="inline-flex items-center justify-center w-[18px] h-[18px] rounded-full shrink-0" style={{ background: tint(color, 16), boxShadow: `inset 0 0 0 1px ${tint(color, 45)}`, color }}>
        <Icon className="w-[11px] h-[11px]" strokeWidth={2.4} />
      </span>
      <span className="text-[12.5px] font-semibold" style={{ color }}>{word}</span>
      {!compact && version && <span className="font-mono text-[12px] text-ash">{version}</span>}
    </span>
  );
}

/** Ideal-state progress: a short bar in the platform's colour and the count. Nothing when the app has no ISA count. */
export function IsaMeter({ app, width = 72 }: { app: AppCard; width?: number }) {
  const sample = useContext(AppsSampleContext);
  const f = isaFraction(app.isa?.progress);
  if (!f) return null;
  const accent = PLATFORM[app.platform].accent;
  const pct = f.done / f.total;
  return (
    <span data-isa-meter title={`${f.done} of ${f.total} ideal-state criteria met${app.isa?.phase ? `, ${app.isa.phase}` : ""}`} className="inline-flex items-center gap-2 whitespace-nowrap">
      <svg aria-hidden width={width} height={6} viewBox={`0 0 ${width} 6`} className="block shrink-0">
        <rect x={0} y={1} width={width} height={4} rx={2} fill="var(--lead)" />
        <rect x={0} y={1} width={Math.max(4, width * pct)} height={4} rx={2} fill={accent} />
      </svg>
      {/* a sample says what the count is, in words, rather than a bare ratio (F67 wave 9: "46/52" read unlabelled) */}
      {sample
        ? <span className="text-[12px] text-ash"><span className="font-mono">{f.done}</span> of <span className="font-mono">{f.total}</span> goals met</span>
        : <span className="font-mono text-[12px] text-ash">{f.done}/{f.total}</span>}
    </span>
  );
}

/** Last 30 days of commits, against the busiest app's count: a bar of ticks and the number. */
export function ActivityMark({ app, scale, now }: { app: AppCard; scale: number; now: number }) {
  const n = app.activity.commits30d;
  const days = daysSince(app.activity.lastCommit, now);
  const lit = n === null ? 0 : Math.max(n > 0 ? 1 : 0, Math.round((n / scale) * 10));
  return (
    <span data-activity-mark title={`${n === null ? "No commit count" : plural(n, "commit")} in the last 30 days; last change ${agoWords(days)}`} className="inline-flex items-center gap-2 whitespace-nowrap">
      <svg aria-hidden width={38} height={10} viewBox="0 0 38 10" className="block shrink-0">
        {Array.from({ length: 10 }, (_, i) => (
          <line key={i} x1={1 + i * 4} x2={1 + i * 4} y1={10} y2={i < lit ? 1 : 6} stroke={i < lit ? "var(--halo)" : "var(--slate)"} strokeWidth={1.6} />
        ))}
      </svg>
      <span className="font-mono text-[12px] text-ash">{n === null ? "—" : n}<span className="text-pewter"> {n === 1 ? "commit" : "commits"} in 30 days</span></span>
    </span>
  );
}

// ────────── Header census ──────────

export function AppsHeaderStats({ apps }: { apps: AppCard[] }) {
  const current = apps.filter((a) => a.version.state === "current").length;
  const mac = apps.filter((a) => a.platform === "macos").length;
  return (
    <div data-apps-census className="flex flex-wrap items-center gap-x-5 gap-y-2">
      {PLATFORM_ORDER.map((p) => {
        const n = apps.filter((a) => a.platform === p).length;
        if (!n) return null;
        const Icon = PLATFORM_ICON[p];
        return (
          <span key={p} className="inline-flex items-baseline gap-1.5 whitespace-nowrap" style={{ color: PLATFORM[p].accent }}>
            <Icon className="w-4 h-4 self-center" strokeWidth={1.7} aria-hidden />
            <span className="font-sans font-light text-[24px] leading-none text-halo">{n}</span>
            <span className="text-[13px] font-semibold">{PLATFORM[p].label}</span>
          </span>
        );
      })}
      {mac > 0 && (
        <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap" title="Mac apps whose copy on this Mac matches the repo">
          <Check className="w-4 h-4 self-center text-ok" strokeWidth={2} aria-hidden />
          <span className="font-sans font-light text-[24px] leading-none text-halo">{current}</span>
          <span className="text-[13px] font-semibold text-ash">of {mac} current here</span>
        </span>
      )}
    </div>
  );
}

// ────────── The shelf ──────────

/** The lead: the app most recently worked on, large, beside the wall of every icon. */
export function Shelf({ apps, now, onOpen }: { apps: AppCard[]; now: number; onOpen?: OpenApp }) {
  const sample = useContext(AppsSampleContext);
  const lead = latestApp(apps);
  if (!lead) return null;
  const accent = PLATFORM[lead.platform].accent;
  const days = daysSince(lead.activity.lastCommit, now);
  return (
    <section data-apps-shelf aria-label="All apps" className="grid gap-x-10 gap-y-8 lg:grid-cols-12 items-stretch min-w-0">
      <a
        href={appHref(lead.slug)}
        onClick={openHandler(lead.slug, onOpen)}
        data-app-link={lead.slug}
        data-apps-lead
        className="apps-lift lg:col-span-5 relative isolate flex flex-col gap-5 rounded-2xl p-6 sm:p-8 min-w-0 overflow-hidden"
        style={{
          "--accent": accent,
          background: `radial-gradient(90% 70% at 18% 8%, ${tint(accent, 20)}, transparent 62%), linear-gradient(160deg, ${tint("var(--navy)", 55)}, ${tint("var(--abyss)", 40)})`,
          boxShadow: `inset 0 0 0 1px ${tint(accent, 26)}, inset 0 1px 0 var(--rim)`,
        } as CSSProperties}
      >
        <IconAura app={lead} className="inset-0 rounded-2xl" />
        <span className="relative flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] font-semibold text-ash">Latest work, {agoWords(days)}<CardSampleMark /></span>
        <AppIcon app={lead} size={lead.platform === "tvos" ? 108 : 128} interactive />
        <div className="flex flex-col gap-2 min-w-0">
          <h2 className="font-sans font-light text-[38px] sm:text-[44px] leading-[1.05] text-halo">{lead.name}</h2>
          {lead.tagline && <p className="text-[16px] leading-snug text-bone line-clamp-3" title={lead.tagline}>{lead.tagline}</p>}
        </div>
        {lead.about.length > 0 && (
          <ul className="flex flex-col gap-2 min-w-0">
            {lead.about.slice(0, 2).map((line, i) => (
              <li key={i} className="flex gap-2.5 text-[13.5px] leading-snug text-ash min-w-0">
                <span aria-hidden className="mt-[7px] w-[6px] h-[6px] rounded-[2px] rotate-45 shrink-0" style={{ background: accent }} />
                <span className="line-clamp-2 min-w-0" title={line}>{line}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 mt-auto">
          <PlatformMark platform={lead.platform} />
          <VersionMark app={lead} />
          <ActivityMark app={lead} scale={busiest(apps)} now={now} />
        </div>
        {/* a sampled lead opens its example page, so it reads as a preview, not the launcher of a real app (F67 wave 9) */}
        {sample ? (
          <span data-apps-lead-preview className="self-start inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[14px] font-semibold text-bone" style={{ boxShadow: `inset 0 0 0 1px ${tint(accent, 45)}` }}>
            Preview this example app
            <ArrowUpRight className="w-4 h-4" strokeWidth={2} aria-hidden />
          </span>
        ) : (
          <span className="self-start inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[14px] font-bold" style={{ background: "var(--hand)", color: "var(--abyss)" }}>
            Open {lead.name}
            <ArrowUpRight className="w-4 h-4" strokeWidth={2.2} aria-hidden />
          </span>
        )}
      </a>
      <IconWall apps={apps} onOpen={onOpen} />
    </section>
  );
}

/** Every app's real icon with its name, grouped by where it runs, centred rows on a lit case. */
export function IconWall({ apps, onOpen }: { apps: AppCard[]; onOpen?: OpenApp }) {
  const groups = groupByPlatform(apps);
  return (
    <div
      data-apps-wall
      className="lg:col-span-7 relative rounded-2xl px-3 py-6 sm:px-7 sm:py-8 flex flex-col justify-center gap-6 min-w-0 overflow-hidden"
      style={{
        background: `radial-gradient(60% 55% at 50% 0%, ${tint("var(--glow)", 12)}, transparent 70%), linear-gradient(180deg, ${tint("var(--navy)", 40)}, ${tint("var(--abyss)", 30)})`,
        boxShadow: `inset 0 0 0 1px var(--line-1), inset 0 1px 0 var(--rim)`,
      }}
    >
      {/* the icon case is sampled content too, so it carries the mark like every card below it */}
      <span className="absolute right-4 top-3 sm:right-5 sm:top-4 inline-flex"><CardSampleMark /></span>
      {packGroups(groups).map((row, ri) => (
        <div key={ri} className="apps-wall-row" style={{ "--cols": row.cols } as CSSProperties}>
          {row.cells.map(({ group: g, span, cols }) => (
            <div key={g.platform} className="flex flex-col gap-3 min-w-0" style={{ gridColumn: `span ${span}` }}>
              <div className="flex items-center gap-3 min-w-0" aria-hidden>
                <span className="h-px flex-1" style={{ background: `linear-gradient(90deg, transparent, ${tint(PLATFORM[g.platform].accent, 45)})` }} />
                <PlatformMark platform={g.platform} />
                <span className="h-px flex-1" style={{ background: `linear-gradient(90deg, ${tint(PLATFORM[g.platform].accent, 45)}, transparent)` }} />
              </div>
              <ul className="apps-wall-grid" style={{ "--cols": cols } as CSSProperties}>
                {g.apps.map((a) => (
                  <li key={a.slug} data-platform={a.platform} className="min-w-0 flex justify-center">
                    <a
                      href={appHref(a.slug)}
                      onClick={openHandler(a.slug, onOpen)}
                      data-app-link={a.slug}
                      className="apps-lift flex flex-col items-center gap-2 rounded-xl px-1.5 py-1.5 w-full min-w-0"
                      style={{ "--accent": PLATFORM[a.platform].accent } as CSSProperties}
                    >
                      <AppIcon app={a} size={a.platform === "tvos" ? 66 : 76} />
                      {/* A name too long for its cell wraps to a second line instead of losing its end (Pulse ISA F67, 390). */}
                      <span className="block w-full text-center line-clamp-2 [overflow-wrap:anywhere] text-[13px] leading-[17px] font-semibold text-bone" title={a.name}>{a.name}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ────────── Grouped by where it runs ──────────

export type Filter = Platform | "all";

export function PlatformFilter({ apps, active, onChange }: { apps: AppCard[]; active: Filter; onChange: (f: Filter) => void }) {
  const opts: Array<{ id: Filter; label: string; n: number; accent?: string; Icon: LucideIcon }> = [
    { id: "all", label: "Everywhere", n: apps.length, Icon: AppWindow },
    ...groupByPlatform(apps).map((g) => ({ id: g.platform as Filter, label: PLATFORM[g.platform].label, n: g.apps.length, accent: PLATFORM[g.platform].accent, Icon: PLATFORM_ICON[g.platform] })),
  ];
  return (
    <div role="group" aria-label="Where it runs" data-apps-filter className="flex flex-wrap items-center gap-2">
      {opts.map((o) => {
        const on = o.id === active;
        const c = o.accent ?? "var(--halo)";
        return (
          <button
            key={o.id}
            type="button"
            aria-pressed={on}
            data-filter={o.id === "all" ? "all" : PLATFORM_SLUG[o.id]}
            onClick={() => onChange(o.id)}
            className="inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[13.5px] font-semibold cursor-pointer whitespace-nowrap"
            style={{
              color: on ? c : "var(--ash)",
              background: on ? tint(c, 14) : "transparent",
              boxShadow: `inset 0 0 0 1px ${on ? tint(c, 50) : "var(--line-2)"}`,
            }}
          >
            <o.Icon className="w-4 h-4" strokeWidth={1.7} aria-hidden />
            {o.label}
            <span className="font-mono text-[12px] font-normal" style={{ color: on ? c : "var(--pewter)" }}>{o.n}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The version states as parts, in the order they read best (current first), each in its state colour. Pure. */
export function stateParts(apps: readonly AppCard[]): Array<{ key: string; label: string; value: number; color: string }> {
  const order: AppCard["version"]["state"][] = ["current", "update", "ahead", "on-device", "not-installed", "unknown"];
  return order.map((s) => ({ key: s, label: STATE[s].word, value: apps.filter((a) => a.version.state === s).length, color: STATE[s].color })).filter((p) => p.value > 0);
}

/**
 * The band's signature, ahead of the tiles: every app on one Halo dial (a sector per platform in its colour, a tick per
 * app, the inner ring by version state), how they ship as bars, and each app's version on the repo against this device.
 */
export function AppsGlance({ apps }: { apps: AppCard[] }) {
  if (apps.length === 0) return null;
  const groups = groupByPlatform(apps);
  const states = stateParts(apps);
  // F52: TestFlight is a detail on an app's own page, never on the shelf, so the glance shows recent work instead of how apps ship.
  const busy = [...apps].filter((a) => (a.activity.commits30d ?? 0) > 0).sort((a, b) => (b.activity.commits30d ?? 0) - (a.activity.commits30d ?? 0)).slice(0, 5);
  const most = Math.max(1, ...busy.map((a) => a.activity.commits30d ?? 0));
  const current = apps.filter((a) => a.version.state === "current").length;
  const ordered = [...apps].sort((a, b) => PLATFORM_ORDER.indexOf(a.platform) - PLATFORM_ORDER.indexOf(b.platform) || a.name.localeCompare(b.name));
  return (
    <Region name="apps-glance" accent={PLATFORM.macos.accent} title={<>At a glance <CardSampleMark /></>} ask="At a glance" icon={<AppWindow className="w-4 h-4" strokeWidth={1.8} />}
      meta={plural(apps.length, "app") + " · " + current + " up to date on this Mac"}>
    <div data-apps-glance className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.05fr)_minmax(0,0.8fr)_minmax(0,1.15fr)] items-center min-w-0">
      <HaloDial name="apps" centre={String(apps.length)} sub={plural(apps.length, "app")} note={current + " up to date here"}
        parts={groups.map((g) => ({ key: g.platform, label: PLATFORM[g.platform].label, value: g.apps.length, color: PLATFORM[g.platform].accent }))}
        inner={states}
        label={"Every app by where it runs, one tick per app: " + groups.map((g) => PLATFORM[g.platform].label + " " + g.apps.length).join(", ") + "; inner ring by version state: " + states.map((p) => p.label + " " + p.value).join(", ")} />
      <div className="flex flex-col gap-6 min-w-0">
        <div className="flex flex-col gap-2 min-w-0" data-work-bars>
          <span className="text-[12.5px] font-semibold text-pewter">Most worked on, last 30 days</span>
          {busy.length === 0 ? <span className="text-[13px] text-ash">No commits to any app in the last 30 days.</span> : busy.map((a) => (
            <div key={a.slug} className="grid grid-cols-[minmax(0,1fr)_minmax(60px,1.4fr)_auto] items-center gap-x-3 min-w-0">
              <span className="text-[13.5px] text-bone break-words min-w-0">{a.name}</span>
              <span aria-hidden className="h-[8px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                <span className="block h-full rounded-full" style={{ width: Math.max(4, ((a.activity.commits30d ?? 0) / most) * 100) + "%", background: PLATFORM[a.platform].accent }} />
              </span>
              <span className="font-mono text-[13px] text-halo tabular-nums whitespace-nowrap">{a.activity.commits30d}</span>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2 min-w-0" data-state-bars>
          <span className="text-[12.5px] font-semibold text-pewter">Version state</span>
          {states.map((p) => (
            <div key={p.key} className="grid grid-cols-[10px_minmax(0,1fr)_minmax(60px,1.2fr)_auto] items-center gap-x-3 min-w-0">
              <span aria-hidden className="w-2.5 h-2.5 rounded-full" style={{ background: p.color }} />
              <span className="text-[13.5px] text-bone">{p.label}</span>
              <span aria-hidden className="h-[8px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                <span className="block h-full rounded-full" style={{ width: (p.value / apps.length) * 100 + "%", minWidth: 4, background: p.color }} />
              </span>
              <span className="font-mono text-[13px] text-halo tabular-nums">{p.value}</span>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-2 min-w-0">
          <span className="text-[12.5px] font-semibold text-pewter">Where they run</span>
          <div className="flex h-[10px] rounded-full overflow-hidden gap-[2px]" role="img" aria-label={groups.map((g) => PLATFORM[g.platform].label + " " + g.apps.length).join(", ")}>
            {groups.map((g) => <span key={g.platform} title={PLATFORM[g.platform].label + " " + g.apps.length} style={{ width: (g.apps.length / apps.length) * 100 + "%", background: PLATFORM[g.platform].accent }} />)}
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-1 min-w-0 lg:col-span-2 xl:col-span-1" data-version-rows>
        <div className="grid grid-cols-[minmax(96px,1.3fr)_auto_minmax(28px,1fr)_auto] gap-x-3 pb-1 text-[12px] text-pewter">
          <span>App</span><span>Repo</span><span /><span className="text-right">Here</span>
        </div>
        {ordered.map((a) => {
          const s = STATE[a.version.state];
          const here = a.platform === "macos" ? a.version.installed : null;
          return (
            <div key={a.slug} data-version-row={a.version.state} className="grid grid-cols-[minmax(96px,1.3fr)_auto_minmax(28px,1fr)_auto] items-center gap-x-3 py-1 min-w-0 border-b border-[color:var(--line-1)]"
              title={s.sentence(a)}>
              <span className="flex items-center gap-2 min-w-0">
                <span aria-hidden className="w-2 h-2 rounded-full shrink-0" style={{ background: PLATFORM[a.platform].accent }} />
                <span className="text-[13.5px] text-bone break-words min-w-0">{a.name}</span>
              </span>
              <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">{a.version.repo ?? "–"}</span>
              <span aria-hidden className="relative h-[8px] rounded-full overflow-hidden" style={{ background: tint(s.color, 18) }}>
                <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: a.version.state === "current" || a.version.state === "ahead" || a.version.state === "on-device" ? "100%" : a.version.state === "update" ? "60%" : "8%", background: s.color }} />
              </span>
              <span className="font-mono text-[12.5px] text-right whitespace-nowrap" style={{ color: s.color }}>{here ?? (a.platform === "macos" ? s.word : "on " + PLATFORM[a.platform].device)}</span>
            </div>
          );
        })}
      </div>
    </div>
    </Region>
  );
}

/** The apps grouped by platform, packed into rows that always fill at 1440 (and two-up rows that fill below it). */
export function PlatformBands({ apps, now, onOpen }: { apps: AppCard[]; now: number; onOpen?: OpenApp }) {
  const rows = packGroups(groupByPlatform(apps));
  const scale = busiest(apps);
  return (
    <div data-apps-bands className="flex flex-col gap-10 min-w-0">
      <AppsGlance apps={apps} />
      {rows.map((row, ri) => (
        <div key={ri} className="apps-row flex flex-col gap-10 min-w-0" style={{ "--cols": row.cols } as CSSProperties}>
          {row.cells.map(({ group, span, cols }) => (
            <PlatformSection key={group.platform} group={group} span={span} cols={cols} now={now} scale={scale} onOpen={onOpen} />
          ))}
        </div>
      ))}
    </div>
  );
}

function PlatformSection({ group, span, cols, now, scale, onOpen }: { group: PlatformGroup; span: number; cols: number; now: number; scale: number; onOpen?: OpenApp }) {
  const p = PLATFORM[group.platform];
  const Icon = PLATFORM_ICON[group.platform];
  const onHere = group.platform === "macos" ? group.apps.filter((a) => a.version.state === "current").length : null;
  const { full, rest } = splitRows(group.apps, cols);
  return (
    <section data-platform-section={PLATFORM_SLUG[group.platform]} className="apps-cell flex flex-col min-w-0" style={{ "--span": span, "--cols": cols, "--accent": p.accent } as CSSProperties}>
      <div className="relative flex flex-wrap items-baseline gap-x-3 gap-y-1 pb-3 mb-1 border-b border-[color:var(--line-1)]">
        <span aria-hidden className="absolute left-0 -bottom-px h-[2px] w-12" style={{ background: p.accent }} />
        <Icon className="w-[18px] h-[18px] self-center shrink-0" strokeWidth={1.7} style={{ color: p.accent }} aria-hidden />
        <h2 className="font-sans text-[19px] font-bold text-halo">{p.label}</h2>
        <span className="font-mono text-[12.5px] text-pewter">{plural(group.apps.length, "app")}</span>
        <CardSampleMark />
        {span >= 2 && (
          <span className="ml-auto text-[12.5px] font-semibold text-pewter">
            {onHere !== null ? `${onHere} of ${group.apps.length} current on this Mac` : `Installs on your ${p.device}`}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1 min-w-0">
        {[full, rest].filter((list) => list.length > 0).map((list, k) => (
          <ul key={k} className="apps-cell-grid min-w-0" style={k === 1 ? ({ "--cols": rest.length } as CSSProperties) : undefined}>
            {list.map((a) => (
              <li key={a.slug} className="min-w-0 flex">
                <AppTile app={a} now={now} scale={scale} onOpen={onOpen} />
              </li>
            ))}
          </ul>
        ))}
      </div>
    </section>
  );
}

/** One app as a tile: icon, name, its line, and its marks; wide enough, it shows what it does too. Opens the app's page. */
export function AppTile({ app, now, scale, onOpen }: { app: AppCard; now: number; scale: number; onOpen?: OpenApp }) {
  const accent = PLATFORM[app.platform].accent;
  return (
    <a
      href={appHref(app.slug)}
      onClick={openHandler(app.slug, onOpen)}
      data-app-tile={app.slug}
      data-app-link={app.slug}
      className="apps-lift apps-tile flex-1 rounded-xl px-3 py-4 -mx-3 min-w-0"
      style={{ "--accent": accent } as CSSProperties}
    >
      <div className="apps-tile-body items-start min-w-0">
        <AppIcon app={app} size={app.platform === "tvos" ? 60 : 68} interactive={app.platform === "tvos"} />
        <div className="flex flex-col gap-1.5 min-w-0">
          <span className="block truncate text-[17px] font-bold text-halo" title={app.name}>{app.name}</span>
          {app.tagline
            ? <p className="text-[13.5px] leading-snug text-ash line-clamp-3" title={app.tagline}>{app.tagline}</p>
            : <p className="text-[13.5px] leading-snug text-pewter">No line written for it yet.</p>}
          <div className="flex flex-col gap-1.5 pt-1 min-w-0">
            <VersionMark app={app} />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              <IsaMeter app={app} width={44} />
              <ActivityMark app={app} scale={scale} now={now} />
            </div>
            <BuildHealth app={app} />
          </div>
        </div>
        {app.about.length > 0 && (
          <ul className="apps-tile-about flex flex-col gap-1.5 min-w-0 pl-4 border-l border-[color:var(--line-1)]">
            {app.about.slice(0, 3).map((line, i) => (
              <li key={i} className="flex gap-2 text-[13px] leading-snug text-ash min-w-0">
                <span aria-hidden className="mt-[7px] w-[5px] h-[5px] rounded-full shrink-0" style={{ background: accent }} />
                <span className="line-clamp-2 min-w-0" title={line}>{line}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </a>
  );
}

// ────────── Build health (ISC-910) ──────────

/** A checkup's movement as a short slope: open criteria before and after, on one scale; falling is good. */
export function CheckupSlope({ from, to, color, w = 26, h = 12 }: { from: number; to: number; color: string; w?: number; h?: number }) {
  const top = Math.max(from, to, 1);
  const y = (n: number) => 2.5 + (h - 5) * (1 - n / top);
  return (
    <svg aria-hidden width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="block shrink-0" data-checkup-slope={`${from}-${to}`}>
      <line x1={2.5} y1={y(from)} x2={w - 2.5} y2={y(to)} stroke={tint(color, 70)} strokeWidth={1.5} strokeLinecap="round" />
      <circle cx={2.5} cy={y(from)} r={1.8} fill="var(--slate)" />
      <circle cx={w - 2.5} cy={y(to)} r={2.4} fill={color} />
    </svg>
  );
}

/** Whether the app's ISA is on the latest ISA template: a shield, the template's version and Yes or No. Nothing without an ISA. */
export function TemplateMark({ app }: { app: AppCard }) {
  const sample = useContext(AppsSampleContext);
  const words = templateWords(app);
  if (!words || !app.isa) return null;
  const yes = app.isa.latest === true;
  // A sample says it in words, with no version token or Yes/No chip to decode (Pulse ISA F67).
  if (sample) {
    return (
      <span data-template-mark={yes ? "yes" : "no"} data-fact={words} title={words} className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <ShieldCheck className="w-[14px] h-[14px] shrink-0" strokeWidth={2} style={{ color: "var(--ok)" }} aria-hidden />
        <span className="text-[12.5px] text-ash">{yes ? "Its goals follow the latest template" : "Its goals need the latest template"}</span>
      </span>
    );
  }
  const c = yes ? "var(--ok)" : "var(--warn)";
  const Icon = yes ? ShieldCheck : ShieldAlert;
  const gaps = app.isa.missing;
  const title = words + (gaps.length ? `\nWhat keeps it off:\n${gaps.slice(0, 8).map((m) => `• ${m}`).join("\n")}${gaps.length > 8 ? `\n• and ${gaps.length - 8} more` : ""}` : "");
  return (
    <span data-template-mark={yes ? "yes" : "no"} data-fact={words} title={title} className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <Icon className="w-[14px] h-[14px] shrink-0" strokeWidth={2} style={{ color: c }} aria-hidden />
      <span className="text-[12.5px] text-ash">Template</span>
      <span className="font-mono text-[12px] text-bone">{app.isa.template}</span>
      <span className="rounded-full px-1.5 text-[11.5px] font-bold leading-[17px]" style={{ color: c, background: tint(c, 14), boxShadow: `inset 0 0 0 1px ${tint(c, 40)}` }}>
        {yes ? "Yes" : "No"}
      </span>
    </span>
  );
}

/** The ISA's last checkup: a stethoscope in its outcome's colour, the day, the verdict and the open criteria before and after as a slope. */
export function CheckupMark({ app, label = false }: { app: AppCard; label?: boolean }) {
  const sample = useContext(AppsSampleContext);
  const words = checkupWords(app);
  if (!words || !app.isa) return null;
  const c = checkupParts(app.isa.checkup);
  // A sample's checkup in plain words: the day it ran and how many open criteria it closed (Pulse ISA F67).
  if (sample && c) {
    const closed = Math.max(0, c.from - c.to);
    return (
      <span data-checkup-mark={c.verdict} data-fact={words} title={words} className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <Stethoscope className="w-[13px] h-[13px] shrink-0" strokeWidth={1.9} style={{ color: "var(--ok)" }} aria-hidden />
        <span className="text-[12.5px] text-ash">
          Checked {fmtDate(`${c.date}T12:00:00Z`)} · {c.to === 0 ? "all clear" : plural(closed, "item") + " closed"}
        </span>
      </span>
    );
  }
  if (!c) {
    return (
      <span data-checkup-mark={app.isa.checkup ? "other" : "none"} data-fact={words} title={app.isa.checkup ? words : "Its ISA has had no checkup yet"} className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <Stethoscope className="w-[13px] h-[13px] shrink-0 text-pewter" strokeWidth={1.9} aria-hidden />
        <span className="text-[12.5px] text-pewter">{words}</span>
      </span>
    );
  }
  const color = c.to === 0 ? "var(--ok)" : c.to < c.from ? "var(--halo)" : "var(--warn)";
  return (
    <span data-checkup-mark={c.verdict} data-fact={words} title={`${words}: ${plural(c.from, "open criterion", "open criteria")} before, ${c.to} after`} className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <Stethoscope className="w-[13px] h-[13px] shrink-0" strokeWidth={1.9} style={{ color }} aria-hidden />
      {label && <span className="text-[12.5px] text-ash">Checkup</span>}
      <span className="font-mono text-[12px] text-bone">{fmtDate(`${c.date}T12:00:00Z`)}</span>
      <span className="text-[12px] text-ash">{c.verdict}</span>
      <CheckupSlope from={c.from} to={c.to} color={color} />
      <span className="font-mono text-[12px]" style={{ color }}>{c.from}→{c.to}</span>
    </span>
  );
}

/** The app's GitHub repo: the mark and owner/name, a lock when it is private; a real link where the place allows one. */
export function RepoMark({ app, link = false, full = false }: { app: AppCard; link?: boolean; full?: boolean }) {
  const g = app.repo.github;
  if (!g) return null;
  const words = repoWords(g.url);
  const body = (
    <>
      <Github className="w-[13px] h-[13px] shrink-0" strokeWidth={1.9} aria-hidden />
      <span className="font-mono text-[12px] truncate min-w-0">{full ? words : words.replace(/^github\.com\//i, "")}</span>
      {g.private && <Lock className="w-[11px] h-[11px] shrink-0 text-pewter" strokeWidth={2} aria-label="private" />}
    </>
  );
  const title = `${words}${g.private ? " (private)" : ""}`;
  return link ? (
    <a data-repo-link href={g.url} target="_blank" rel="noopener noreferrer" title={title} className="inline-flex items-center gap-1.5 min-w-0 max-w-full text-bone hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] pb-0.5">
      {body}
    </a>
  ) : (
    <span data-repo-mark title={title} className="inline-flex items-center gap-1.5 min-w-0 max-w-full text-ash">{body}</span>
  );
}

/** A tile's build health in one strip: template standing, last checkup, repo. Nothing when the app has none of them. */
export function BuildHealth({ app }: { app: AppCard }) {
  if (!app.isa && !app.repo.github) return null;
  return (
    <div data-build-health={app.slug} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 min-w-0">
      <TemplateMark app={app} />
      <CheckupMark app={app} />
      <RepoMark app={app} />
    </div>
  );
}

/** The typed filter beside the platform filters: by name or stack. */
export function AppsSearch({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  return (
    <label data-apps-search className="relative flex items-center min-w-0 w-full sm:w-[230px]">
      <Search className="absolute left-3 w-4 h-4 text-pewter pointer-events-none" strokeWidth={1.8} aria-hidden />
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Filter by name or stack"
        aria-label="Filter apps by name or stack"
        className="apps-search w-full rounded-full bg-transparent pl-9 pr-8 py-1.5 text-[13.5px] text-halo placeholder:text-pewter"
      />
      {value && (
        <button type="button" onClick={() => onChange("")} aria-label="Clear the filter" className="absolute right-2.5 text-pewter hover:text-halo cursor-pointer">
          <X className="w-3.5 h-3.5" strokeWidth={2} aria-hidden />
        </button>
      )}
    </label>
  );
}

/** What the page shows when no app answers the typed filter, with the way back. */
export function AppsNoMatch({ query, onClear }: { query: string; onClear: () => void }) {
  return (
    <div data-apps-no-match className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl px-5 py-4" style={{ boxShadow: "inset 0 0 0 1px var(--line-1)" }}>
      <Search className="w-5 h-5 shrink-0 text-pewter" strokeWidth={1.6} aria-hidden />
      <span className="text-[14px] text-ash flex-1 min-w-[200px] break-words">No app has &ldquo;{query}&rdquo; in its name or stack.</span>
      <button type="button" onClick={onClear} className="text-[13.5px] font-semibold text-bone hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer">Show every app</button>
    </div>
  );
}

// ────────── Loading, empty ──────────

export function AppsLoading() {
  return (
    <div data-apps-loading aria-busy className="flex flex-col items-center gap-5 py-16">
      <div className="flex flex-wrap justify-center gap-4">
        {PLATFORM_ORDER.flatMap((p, i) => [0, 1].map((k) => (
          <span key={p + k} aria-hidden className="motion-safe:animate-pulse" style={{ animationDelay: `${(i * 2 + k) * 150}ms` }}>
            <IconPlaceholder app={{ name: "", platform: p }} size={64} />
          </span>
        )))}
      </div>
      <p className="text-[14px] text-ash">Reading the apps from their repos.</p>
    </div>
  );
}

export function AppsEmpty({ configured }: { configured: boolean }) {
  return (
    <div data-apps-empty className="flex flex-col items-center text-center gap-4 py-16 px-4">
      <div className="flex items-end gap-3" aria-hidden>
        {PLATFORM_ORDER.map((p) => <IconPlaceholder key={p} app={{ name: PLATFORM[p].label, platform: p }} size={p === "tvos" ? 54 : 64} />)}
      </div>
      <h2 className="font-sans font-light text-[26px] text-halo">{configured ? "No apps yet" : "No projects file to read apps from"}</h2>
      <p className="max-w-lg text-[14.5px] leading-snug text-ash">
        {configured
          ? "An app shows up here once a project in your projects file points at a repo that builds a Mac, iPhone or Apple TV app."
          : "This install has no projects file yet. Add your projects to it, and every one whose repo builds an Apple app appears here with its icon."}
      </p>
    </div>
  );
}

/** A short line of words in a mark's colour, for the app page's plain facts. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

"use client";
// One app's page on /apps?app=<slug> (Pulse ISA F52, ISC-963): its icon large, its name and line, what it is for (the
// ISA's vision and its about lines), where it runs, this Mac's copy against the repo's, recent changes, how to get it (a
// copy button for a Mac install line; an iPhone or Apple TV app says it installs on that device), its link and its
// ideal-state progress. An unknown slug draws a designed not-found state with the way back. Views take data as props
// (tests/apps-page.test.tsx). Nothing about any one app is written here (ISC-966). Colours are theme variables only.
import { useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronRight, Copy, ExternalLink, FileText, FolderGit2, GitCommitHorizontal, History, ListChecks, Quote, TriangleAlert } from "lucide-react";
import { Gauge } from "@/components/ui/chrome";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { tint } from "@/app/work/workPalette";
import { fmtDate } from "@/lib/time";
import { AppIcon, IconAura, IconPlaceholder } from "./AppIcon";
import { ActivityMark, CheckupMark, Fact, IsaMeter, PLATFORM_ICON, PlatformMark, RepoMark, TemplateMark, VersionMark, openHandler, type OpenApp } from "./AppsViews";
import { PLATFORM, STATE, agoWords, appHref, balancedCols, busiest, daysSince, isaFraction, linkLabel, plural, safeUrl, type AppCard } from "./appsData";

/** The way back to every app: a plain link that the page turns into an in-place step back. */
function backHandler(onBack?: () => void) {
  return (e: MouseEvent<HTMLAnchorElement>) => {
    if (!onBack || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onBack();
  };
}

function Heading({ icon: Icon, children, accent }: { icon: typeof History; children: ReactNode; accent: string }) {
  return (
    <div className="relative flex items-center gap-2.5 pb-2.5 mb-4 border-b border-[color:var(--line-1)]">
      <span aria-hidden className="absolute left-0 -bottom-px h-[2px] w-10" style={{ background: accent }} />
      <Icon className="w-4 h-4 shrink-0" strokeWidth={1.7} style={{ color: accent }} aria-hidden />
      <h2 className="font-sans text-[17px] font-bold text-halo">{children}</h2>
    </div>
  );
}

/** A row of app icons with their names, each opening its page. */
function IconRow({ apps, onOpen }: { apps: AppCard[]; onOpen?: OpenApp }) {
  return (
    <ul className="flex flex-wrap justify-center gap-x-3 gap-y-4">
      {apps.map((a) => (
        <li key={a.slug}>
          <a href={appHref(a.slug)} onClick={openHandler(a.slug, onOpen)} data-app-link={a.slug} className="apps-lift flex flex-col items-center gap-1.5 rounded-xl px-1 py-1" style={{ "--accent": PLATFORM[a.platform].accent, width: a.platform === "tvos" ? 112 : 88 } as CSSProperties}>
            <AppIcon app={a} size={56} />
            <span className="block w-full text-center truncate text-[12.5px] font-semibold text-ash" title={a.name}>{a.name}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

// ────────── Get it ──────────

/**
 * An install line of the usual shape, "cd <repo> && <command>", as the repo's folder name and the command, so the page
 * shows what it does in words a person reads; null for any other shape, which is then shown whole.
 */
export function installParts(line: string): { folder: string; command: string } | null {
  const m = /^\s*cd\s+(\S+)\s*&&\s*(.+?)\s*$/.exec(line);
  if (!m) return null;
  const folder = m[1]!.replace(/\/+$/, "").split("/").pop() ?? "";
  return folder && folder !== "~" ? { folder, command: m[2]! } : null;
}

/** Copies the install line; says so when it did, and says plainly when the browser refused. */
export function CopyCommand({ line }: { line: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const parts = installParts(line);
  const copy = async () => {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(line);
      setState("done");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 2200);
  };
  return (
    <div className="flex flex-col gap-2 min-w-0">
      <div className="flex items-stretch rounded-lg overflow-hidden min-w-0" style={{ background: "var(--surface-1)", boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
        <span data-install-line data-sensitive title={line} className="flex-1 min-w-0 flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2.5">
          {parts ? (
            <>
              <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ash min-w-0">
                <FolderGit2 className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.7} aria-hidden />
                <span className="break-all">{parts.folder}</span>
              </span>
              <ChevronRight className="w-3.5 h-3.5 shrink-0 text-pewter" strokeWidth={1.8} aria-hidden />
              <code className="font-mono text-[13px] text-bone break-all leading-snug">{parts.command}</code>
            </>
          ) : (
            <code className="font-mono text-[13px] text-bone break-all leading-snug">{line}</code>
          )}
        </span>
        <button
          type="button"
          data-copy-install
          onClick={copy}
          className="shrink-0 inline-flex items-center gap-1.5 px-4 text-[13.5px] font-bold cursor-pointer"
          style={{ background: "var(--hand)", color: "var(--abyss)" }}
        >
          {state === "done" ? <Check className="w-4 h-4" strokeWidth={2.2} aria-hidden /> : <Copy className="w-4 h-4" strokeWidth={2} aria-hidden />}
          {state === "done" ? "Copied" : "Copy"}
        </button>
      </div>
      <span className="text-[12.5px] text-pewter" role="status">
        {state === "failed" ? "The browser would not copy it; hover the line to read it and type it in a terminal." : "Copies the whole line: paste it into a terminal on this Mac to build and install it."}
      </span>
    </div>
  );
}

/** The two copies side by side: this Mac's and the repo's (or the version and the build, for a device app), joined by the state. */
export function VersionCompare({ app }: { app: AppCard }) {
  const s = STATE[app.version.state];
  const device = app.platform !== "macos";
  const color = device ? PLATFORM[app.platform].accent : s.color;
  const left = device ? { label: "Version", value: app.version.repo } : { label: "This Mac", value: app.version.installed };
  const right = device ? { label: "Build", value: app.version.build } : { label: "Repo", value: app.version.repo };
  return (
    <div data-version-compare={app.version.state} className="flex items-center gap-3 min-w-0" title={s.sentence(app)}>
      <div className="flex flex-col gap-1 min-w-0">
        <span className="text-[12.5px] font-semibold text-pewter">{left.label}</span>
        <span className="font-mono text-[22px] leading-none" style={{ color: left.value ? "var(--halo)" : "var(--pewter)" }}>{left.value ?? "—"}</span>
      </div>
      <div className="flex-1 flex items-center gap-2 min-w-[60px]" aria-hidden>
        <span className="h-px flex-1" style={{ background: `linear-gradient(90deg, var(--line-2), ${tint(color, 70)})` }} />
        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: color, boxShadow: `0 0 8px ${tint(color, 60)}` }} />
        <span className="h-px flex-1" style={{ background: `linear-gradient(90deg, ${tint(color, 70)}, var(--line-2))` }} />
      </div>
      <div className="flex flex-col gap-1 items-end min-w-0">
        <span className="text-[12.5px] font-semibold text-pewter">{right.label}</span>
        <span className="font-mono text-[22px] leading-none" style={{ color: right.value ? "var(--halo)" : "var(--pewter)" }}>{right.value ?? "—"}</span>
      </div>
    </div>
  );
}

export function GetIt({ app }: { app: AppCard }) {
  const p = PLATFORM[app.platform];
  const DeviceIcon = PLATFORM_ICON[app.platform];
  return (
    <section
      data-get-it
      aria-label={`How to get ${app.name}`}
      className="flex flex-col gap-5 rounded-2xl p-6 min-w-0"
      style={{ background: `linear-gradient(165deg, ${tint(p.accent, 12)}, ${tint("var(--navy)", 45)} 55%, ${tint("var(--abyss)", 40)})`, boxShadow: `inset 0 0 0 1px ${tint(p.accent, 28)}, inset 0 1px 0 var(--rim)` }}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-sans text-[19px] font-bold text-halo">Get it</h2>
        <VersionMark app={app} compact />
      </div>
      <VersionCompare app={app} />
      {app.platform === "macos" && <p className="text-[14px] leading-snug text-ash">{STATE[app.version.state].sentence(app)}</p>}
      {app.platform === "macos" ? (
        app.install
          ? <CopyCommand line={app.install} />
          : <p data-no-install className="text-[14px] text-pewter">The repo names no install line yet, so there is nothing to copy.</p>
      ) : (
        <div data-installs-on={app.platform} className="flex items-center gap-4 rounded-xl px-4 py-3" style={{ background: tint(p.accent, 10), boxShadow: `inset 0 0 0 1px ${tint(p.accent, 30)}` }}>
          <DeviceIcon className="w-8 h-8 shrink-0" strokeWidth={1.4} style={{ color: p.accent }} aria-hidden />
          <div className="flex flex-col min-w-0">
            <span className="text-[15px] font-bold text-halo">Installs on your {p.device}</span>
            <span className="text-[13px] text-ash">Open it from the {p.device}; there is nothing to install on this Mac.</span>
          </div>
        </div>
      )}
      {app.testflight && (
        <a
          data-testflight
          href={app.testflight}
          className="self-start inline-flex items-center gap-2 rounded-full px-5 py-2.5 text-[15px] font-bold transition-transform hover:-translate-y-px"
          style={{ background: p.accent, color: "var(--abyss)", boxShadow: `0 6px 18px ${tint(p.accent, 35)}` }}
        >
          Open in TestFlight
        </a>
      )}
      <span data-ships className="text-[12.5px] text-pewter">{app.ships === "testflight" ? (app.testflight ? (app.platform === "ios" ? "Tap it with Pulse open on your iPhone to install or update it in TestFlight." : "Opens it in TestFlight to install or update.") : app.platform === "tvos" ? "Install or update it from TestFlight on the Apple TV." : "Builds go out through TestFlight.") : "Installed straight from its repo."}</span>
    </section>
  );
}

// ────────── The page ──────────

export function AppDetail({ app, apps, now, onOpen, onBack, sample }: { app: AppCard; apps: AppCard[]; now: number; onOpen?: OpenApp; onBack?: () => void; sample?: SampleTag | null }) {
  const p = PLATFORM[app.platform];
  const f = isaFraction(app.isa?.progress);
  const days = daysSince(app.activity.lastCommit, now);
  const url = safeUrl(app.repo.url);
  const others = apps.filter((a) => a.slug !== app.slug);
  return (
    <article data-app-page={app.slug} className="flex flex-col gap-10 min-w-0" style={{ "--accent": p.accent } as CSSProperties}>
      <a href="/apps" data-apps-back onClick={backHandler(onBack)} className="self-start inline-flex items-center gap-1.5 text-[14px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] pb-0.5">
        <ArrowLeft className="w-4 h-4" strokeWidth={1.8} aria-hidden />
        All apps
      </a>
      {/* A sample app (Pulse ISA F67): its page draws in full under the mark and the step that makes the shelf the reader's. */}
      {sample && <SampleMark sample={sample} className="self-start" />}

      <header className="relative isolate grid gap-x-10 gap-y-8 lg:grid-cols-12 items-start min-w-0">
        <IconAura app={app} className="-inset-x-4 sm:-inset-x-8 -top-24 -bottom-10" />
        <div className="relative lg:col-span-7 flex flex-col sm:flex-row gap-6 sm:gap-8 items-start min-w-0">
          <div className="relative shrink-0">
            <span aria-hidden className="absolute -inset-6 rounded-full blur-2xl" style={{ background: `radial-gradient(closest-side, ${tint(p.accent, 26)}, transparent)` }} />
            <AppIcon app={app} size={app.platform === "tvos" ? 132 : 168} interactive className="relative max-sm:[zoom:0.72]" />
          </div>
          <div className="flex flex-col gap-3 min-w-0">
            <PlatformMark platform={app.platform} />
            <h1 className="font-sans font-light text-[44px] sm:text-[56px] leading-[1.02] text-halo break-words">{app.name}</h1>
            {app.tagline && <p data-app-tagline className="text-[17px] sm:text-[19px] leading-snug text-bone max-w-[62ch]">{app.tagline}</p>}
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1">
              <VersionMark app={app} />
              <IsaMeter app={app} width={88} />
              <ActivityMark app={app} scale={busiest(apps)} now={now} />
            </div>
          </div>
        </div>
        <div className="relative lg:col-span-5 min-w-0">
          <GetIt app={app} />
        </div>
      </header>

      {app.vision && (
        <section data-app-vision aria-label="The idea" className="relative rounded-2xl px-6 py-7 sm:px-10 sm:py-9 min-w-0 overflow-hidden" style={{ background: `linear-gradient(100deg, ${tint(p.accent, 10)}, transparent 70%)`, boxShadow: "inset 0 0 0 1px var(--line-1)" }}>
          <span aria-hidden className="absolute left-0 top-6 bottom-6 w-[3px] rounded-r" style={{ background: p.accent }} />
          <Quote className="w-6 h-6 mb-3" strokeWidth={1.4} style={{ color: p.accent }} aria-hidden />
          <p className="font-sans font-light text-[20px] sm:text-[24px] leading-[1.4] text-halo max-w-[70ch]">{app.vision}</p>
        </section>
      )}

      <div className="grid gap-x-10 gap-y-10 lg:grid-cols-12 min-w-0">
        <section data-app-about className="lg:col-span-7 min-w-0">
          <Heading icon={ListChecks} accent={p.accent}>What it does</Heading>
          {app.about.length > 0 ? (
            <ul className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
              {app.about.map((line, i) => (
                <li key={i} className="flex gap-3 min-w-0">
                  <span aria-hidden className="mt-[8px] w-[7px] h-[7px] rounded-[2px] rotate-45 shrink-0" style={{ background: p.accent }} />
                  <span className="text-[14.5px] leading-snug text-bone">{line}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[14.5px] text-ash">No feature lines written for it yet.</p>
          )}
        </section>

        <section data-app-progress className="lg:col-span-5 min-w-0">
          <Heading icon={FileText} accent={p.accent}>Where it stands</Heading>
          <div className="flex items-start gap-6 min-w-0">
            {f ? (
              <Gauge value={f.done} max={f.total} display={`${Math.round((f.done / f.total) * 100)}`} unit="%" label="Ideal state" delta={`${f.done} of ${f.total}`} size={92} />
            ) : (
              <div className="w-[115px] shrink-0 text-center text-[13px] text-pewter pt-6">No ideal-state count</div>
            )}
            <div className="grid gap-x-6 gap-y-4 grid-cols-2 flex-1 min-w-0">
              <Fact label="Last change"><span className="text-[15px] font-semibold text-halo">{agoWords(days)}</span></Fact>
              <Fact label="Last 30 days"><span className="text-[15px] font-semibold text-halo">{app.activity.commits30d === null ? "—" : plural(app.activity.commits30d, "commit")}</span></Fact>
              <Fact label="Phase"><span className="text-[15px] font-semibold text-halo">{app.isa?.phase ?? "—"}</span></Fact>
              <Fact label="Runs on"><PlatformMark platform={app.platform} /></Fact>
            </div>
          </div>
          <BuildHealthPanel app={app} />
          <div className="flex flex-col gap-2 mt-5 min-w-0">
            {url && (
              <a data-app-url href={url} target="_blank" rel="noopener noreferrer" className="self-start inline-flex items-center gap-1.5 text-[14px] font-semibold text-bone hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] pb-0.5 max-w-full">
                <ExternalLink className="w-4 h-4 shrink-0" strokeWidth={1.7} style={{ color: p.accent }} aria-hidden />
                <span className="truncate" title={url}>{linkLabel(url)}</span>
              </a>
            )}
          </div>
        </section>
      </div>

      <Changes app={app} now={now} />

      {others.length > 0 && (
        <section data-more-apps aria-label="More apps" className="flex flex-col gap-4 items-center min-w-0 pt-2">
          <span className="text-[13px] font-semibold text-pewter">More apps</span>
          <IconRow apps={others} onOpen={onOpen} />
        </section>
      )}
    </article>
  );
}

/** The app's build health (ISC-910): its ISA against the latest template, its last checkup, and its repo as a link. */
export function BuildHealthPanel({ app }: { app: AppCard }) {
  if (!app.isa && !app.repo.github) return null;
  const rows: Array<{ label: string; mark: ReactNode }> = [];
  if (app.isa) {
    const gaps = app.isa.missing.length;
    rows.push({
      label: "ISA template",
      mark: (
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
          <TemplateMark app={app} />
          {app.isa.latest === false && gaps > 0 && <span className="text-[12.5px] text-pewter whitespace-nowrap">{plural(gaps, "thing")} to bring up</span>}
        </span>
      ),
    });
    rows.push({ label: "Last checkup", mark: <CheckupMark app={app} /> });
  }
  if (app.repo.github) rows.push({ label: "Repo", mark: <RepoMark app={app} link full /> });
  return (
    <div data-app-health={app.slug} className="grid gap-y-3 mt-5 rounded-xl px-4 py-3.5 min-w-0" style={{ boxShadow: "inset 0 0 0 1px var(--line-1)", background: tint("var(--navy)", 30) }}>
      {rows.map((r) => (
        <div key={r.label} className="grid grid-cols-[96px_minmax(0,1fr)] items-center gap-x-3 min-w-0">
          <span className="text-[12.5px] font-semibold text-pewter whitespace-nowrap">{r.label}</span>
          <div className="min-w-0">{r.mark}</div>
        </div>
      ))}
    </div>
  );
}

/** Recent changes from the repo's changelog, newest first, in balanced columns; with none, what the commits say instead. */
export function Changes({ app, now }: { app: AppCard; now: number }) {
  const p = PLATFORM[app.platform];
  const list = app.changes.slice(0, 4);
  const cols = balancedCols(list.length, 4);
  return (
    <section data-app-changes className="min-w-0">
      <Heading icon={History} accent={p.accent}>Recent changes</Heading>
      {list.length > 0 ? (
        <ol className="grid gap-x-8 gap-y-6 min-w-0 sm:grid-cols-2 lg:[grid-template-columns:repeat(var(--cols),minmax(0,1fr))]" style={{ "--cols": cols } as CSSProperties}>
          {list.map((c, i) => (
            <li key={c.version + i} className="relative flex flex-col gap-2 pl-5 min-w-0">
              <span aria-hidden className="absolute left-0 top-[7px] w-[9px] h-[9px] rounded-full" style={{ background: i === 0 ? p.accent : "transparent", boxShadow: `inset 0 0 0 1.5px ${p.accent}` }} />
              <span aria-hidden className="absolute left-[4px] top-[20px] bottom-0 w-px" style={{ background: tint(p.accent, 30) }} />
              <div className="flex items-baseline gap-2.5 flex-wrap">
                <span className="font-mono text-[15px] text-halo">{c.version}</span>
                {c.date && <span className="font-mono text-[12px] text-pewter">{changeDate(c.date)}</span>}
              </div>
              {c.notes.length > 0 ? (
                <ul className="flex flex-col gap-1.5">
                  {c.notes.slice(0, 4).map((n, k) => <li key={k} className="text-[13.5px] leading-snug text-ash">{n}</li>)}
                  {c.notes.length > 4 && <li className="text-[12.5px] text-pewter">and {plural(c.notes.length - 4, "more change")}</li>}
                </ul>
              ) : (
                <span className="text-[13.5px] text-pewter">No notes for this version.</span>
              )}
            </li>
          ))}
        </ol>
      ) : (
        <div data-no-changes className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl px-5 py-4" style={{ boxShadow: "inset 0 0 0 1px var(--line-1)" }}>
          <GitCommitHorizontal className="w-5 h-5 shrink-0" strokeWidth={1.6} style={{ color: p.accent }} aria-hidden />
          <span className="text-[14px] text-ash flex-1 min-w-[220px]">
            No release notes in the repo yet. The last commit landed {agoWords(daysSince(app.activity.lastCommit, now))}
            {app.activity.commits30d !== null ? `, with ${plural(app.activity.commits30d, "commit")} in the last 30 days.` : "."}
          </span>
        </div>
      )}
    </section>
  );
}

function changeDate(d: string): string {
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(d) ? d + "T12:00:00" : d);
  return Number.isFinite(t) ? fmtDate(new Date(t).toISOString()) : d;
}

export function AppNotFound({ slug, apps, onOpen, onBack }: { slug: string; apps: AppCard[]; onOpen?: OpenApp; onBack?: () => void }) {
  return (
    <section data-app-not-found className="flex flex-col items-center text-center gap-5 py-14 px-4 min-w-0">
      <span className="relative">
        <IconPlaceholder app={{ name: "?", platform: "ios" }} size={96} />
        <TriangleAlert className="absolute -right-2 -bottom-2 w-7 h-7 text-warn" strokeWidth={1.6} aria-hidden />
      </span>
      <h1 className="font-sans font-light text-[32px] text-halo break-all">No app called &ldquo;{slug}&rdquo;</h1>
      <p className="max-w-lg text-[14.5px] leading-snug text-ash">It may have been renamed, or its project left the projects file. Every app we have is on the apps page.</p>
      <a href="/apps" data-apps-back onClick={backHandler(onBack)} className="inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-[14px] font-bold" style={{ background: "var(--hand)", color: "var(--abyss)" }}>
        <ArrowLeft className="w-4 h-4" strokeWidth={2.2} aria-hidden />
        All apps
      </a>
      {apps.length > 0 && <div className="pt-4"><IconRow apps={apps} onOpen={onOpen} /></div>}
    </section>
  );
}

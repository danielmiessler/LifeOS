"use client";
// The drawn parts of /ledger (Pulse ISA F44, ISC-1034): the versions and every change applied by kind and significance,
// the recent updates and deploys day by day, and the estate deploys by project and outcome, in the marks /work, /life
// and /atlas draw with. Each view takes its data as props so tests/glow-ledger.test.tsx renders them without a server;
// page.tsx reads /api/ledger and mounts them. Colours are theme variables only (HALO-13).
import { useState, type ReactNode } from "react";
import { CalendarDays, GitCommitVertical, Package, Rocket, ScrollText, ShieldCheck, Workflow } from "lucide-react";
import { Capsule, Expander, HaloDial, Legend, QuietState, Region, Swatch, GOOD, fmt, tint } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { HaloRing } from "../velocity/HaloRing";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { deployCaption } from "./deployCaption";
import { SIG_ORDER, byDay, deploysByProject, kindParts, kindWord, sigColor, sigParts, timeAgo, type Deploy, type LedgerPayload, type Update } from "./ledgerData";

export const ACCENT = { changes: SERIES[3], deploys: SERIES[2], days: SERIES[4], updates: SERIES[5] } as const;
const Caption = ({ children }: { children: ReactNode }) => <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;

function Tile({ k, v, sub, c, icon }: { k: string; v: ReactNode; sub?: string; c: string; icon?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
      <div className="flex items-center gap-1.5 text-[12px] font-semibold text-pewter leading-tight"><span style={{ color: c }}>{icon}</span>{k}</div>
      <div className="font-mono text-[17px] font-semibold leading-snug break-words" style={{ color: c }}>{v}</div>
      {sub && <div className="font-mono text-[12px] text-ash leading-snug">{sub}</div>}
    </div>
  );
}

/** Every change applied on the dial by kind, significance on the inner ring, the versions, integrity and drift beside it. */
/** `sample`: the tag of the shipped sample the answer is, so each region shows a compact mark in its header (Pulse ISA F67); the page header carries the one action. */
export function ChangesRegion({ data, now, sample = null }: { data: LedgerPayload; now: Date; sample?: SampleTag | null }) {
  const reg = data.registry;
  const kinds = kindParts(reg?.by_change_type);
  const sigs = sigParts(reg?.by_significance);
  const clean = data.integrity?.clean;
  const drift = data.drift?.count ?? null;
  return (
    <Region name="ledger-changes" accent={ACCENT.changes} title={<><span className="font-mono text-[12.5px] font-normal text-pewter mr-2.5">01</span>Changes applied</>} icon={<GitCommitVertical className="w-4 h-4" />} meta={reg?.last_updated ? "last " + timeAgo(reg.last_updated, now) : undefined} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-6 items-center min-w-0">
        {kinds.length > 0 ? (
          <HaloDial name="ledger-kinds" sectorLabels={false} parts={kinds} inner={sigs} centre={fmt(reg?.total_updates ?? 0)} sub="updates" note={sigs.length ? fmt(sigs[0]!.value) + " " + sigs[0]!.label.toLowerCase() : undefined}
            label={"Updates by kind: " + kinds.map((p) => p.value + " " + p.label.toLowerCase()).join(", ") + "; by significance: " + sigs.map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} />
        ) : (
          <QuietState icon={<GitCommitVertical className="w-4 h-4" />} title="No system updates recorded yet" body="Edits to the system are logged here as they land." />
        )}
        <div className="flex flex-col gap-4 min-w-0">
          <div className="grid grid-cols-2 gap-2.5 min-w-0" data-versions>
            <Tile k="LifeOS" v={data.versions?.lifeos ?? "—"} c={SERIES[3]} icon={<Package className="w-3.5 h-3.5" />} />
            <Tile k="Algorithm" v={data.versions?.algorithm ?? "—"} c={SERIES[4]} icon={<Workflow className="w-3.5 h-3.5" />} />
            <Tile k="Prompt" v={data.versions?.system_prompt ?? "—"} c={SERIES[5]} icon={<ScrollText className="w-3.5 h-3.5" />} />
            <Tile k="Updates" v={reg?.total_updates != null ? fmt(reg.total_updates) : "—"} sub={reg?.last_updated ? "last " + timeAgo(reg.last_updated, now) : undefined} c={ACCENT.changes} icon={<GitCommitVertical className="w-3.5 h-3.5" />} />
            <Tile k="Integrity" v={clean == null ? "—" : clean ? "clean" : "blocked"} sub={data.integrity?.last_run ? timeAgo(data.integrity.last_run.ts, now) + (clean === false ? " · " + fmt(data.integrity.last_run.blocking) + " blocking" : "") : "no run recorded"}
              c={clean == null ? "var(--ash)" : clean ? GOOD : "var(--flare)"} icon={<ShieldCheck className="w-3.5 h-3.5" />} />
            <Tile k="Drift" v={drift == null ? "—" : fmt(drift) + " files"} sub={data.drift?.tag ? "since " + data.drift.tag : undefined} c={drift == null ? "var(--ash)" : drift > 0 ? "var(--warn)" : GOOD} icon={<Rocket className="w-3.5 h-3.5" />} />
          </div>
          {kinds.length > 0 && (
            <div className="flex flex-col gap-1.5 min-w-0">
              <Caption>By kind</Caption>
              <Legend parts={kinds} />
              <Caption>By significance</Caption>
              <Legend parts={sigs} />
            </div>
          )}
        </div>
      </div>
    </Region>
  );
}

/** The last week day by day: the recent updates stacked by significance above the line, the deploys below it,
 *  ok in green and failed in flare. */
export function DaysRegion({ updates, deploys, now, sample = null }: { updates: readonly Update[]; deploys: readonly Deploy[]; now: Date; sample?: SampleTag | null }) {
  const all = byDay(updates, deploys, now, 7);
  // start at the first day that holds anything (at most four days dropped), and say which days were quiet
  const firstBusy = all.findIndex((c) => c.updateCount + c.ok + c.fail > 0);
  const skip = firstBusy < 0 ? 0 : Math.min(firstBusy, all.length - 3);
  const cols = all.slice(skip);
  const quiet = all.slice(0, skip);
  const upMax = Math.max(1, ...cols.map((c) => c.updateCount));
  const dMax = Math.max(1, ...cols.map((c) => c.ok + c.fail));
  const dayWord = (k: string) => { const [y, m, d] = k.split("-").map(Number); return new Date(y!, m! - 1, d!).toLocaleDateString("en-GB", { day: "numeric", month: "short" }); };
  const ups = cols.reduce((n, c) => n + c.updateCount, 0), oks = cols.reduce((n, c) => n + c.ok, 0), fails = cols.reduce((n, c) => n + c.fail, 0);
  return (
    <Region name="ledger-days" accent={ACCENT.days} title={<><span className="font-mono text-[12.5px] font-normal text-pewter mr-2.5">02</span>Day by day</>} icon={<CalendarDays className="w-4 h-4" />} meta={"last " + cols.length + " days"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-ash">
        <span><span className="font-mono text-halo">{fmt(ups)}</span> recent updates</span>
        <span><span className="font-mono" style={{ color: GOOD }}>{fmt(oks)}</span> deploys ok</span>
        <span><span className="font-mono" style={{ color: fails ? "var(--flare)" : "var(--pewter)" }}>{fmt(fails)}</span> failed</span>
      </div>
      <div className="flex flex-col gap-1 min-w-0" data-day-columns role="img" aria-label={"Last 7 days: " + cols.map((c) => dayWord(c.day) + " " + c.updateCount + " updates, " + c.ok + " ok, " + c.fail + " failed").join("; ")}>
        <div className="flex items-end justify-around gap-4 h-[140px] min-w-0">
          {cols.map((c) => (
            <span key={c.day} title={dayWord(c.day) + ": " + c.updateCount + " updates"} className="flex-1 max-w-[64px] min-w-0 h-full flex flex-col justify-end items-stretch gap-1">
              {/* the day's count over its column, so a quiet day reads as a number, not an empty track */}
              <span className={"font-mono text-[12px] text-center tabular-nums " + (c.updateCount ? "text-halo" : "text-pewter")}>{c.updateCount}</span>
              <span className="flex flex-col justify-end rounded-t-[3px] overflow-hidden" style={{ height: c.updateCount ? Math.max(4, Math.round((c.updateCount / upMax) * 126)) : 2, background: c.updateCount ? undefined : "var(--line-2)" }}>
                {[...SIG_ORDER, "unsorted"].filter((s) => c.updates[s]).map((s) => (
                  <span key={s} className="block w-full" style={{ flex: (c.updates[s] ?? 0) + " 0 0", minHeight: 2, background: sigColor(s) }} />
                ))}
              </span>
            </span>
          ))}
        </div>
        <div className="h-px w-full" style={{ background: "var(--line-2)" }} />
        <div className="flex items-start justify-around gap-4 h-[96px] min-w-0">
          {cols.map((c) => (
            <span key={c.day} title={dayWord(c.day) + ": " + c.ok + " deploys ok, " + c.fail + " failed"} className="flex-1 max-w-[64px] min-w-0 h-full flex flex-col justify-start items-stretch gap-1">
              <span className="flex flex-col rounded-b-[3px] overflow-hidden" style={{ height: c.ok + c.fail ? Math.max(4, Math.round(((c.ok + c.fail) / dMax) * 68)) : 2, background: c.ok + c.fail ? undefined : "var(--line-2)" }}>
                {c.ok > 0 && <span className="block w-full" style={{ flex: c.ok + " 0 0", background: GOOD }} />}
                {c.fail > 0 && <span className="block w-full" style={{ flex: c.fail + " 0 0", background: "var(--flare)" }} />}
              </span>
              <span className="font-mono text-[12px] text-center tabular-nums whitespace-nowrap"><span style={{ color: c.ok ? GOOD : "var(--pewter)" }}>{c.ok}</span><span className="text-pewter">/</span><span style={{ color: c.fail ? "var(--flare)" : "var(--pewter)" }}>{c.fail}</span></span>
            </span>
          ))}
        </div>
        {/* a phone column is narrower than "30 Nov": it names the day of the month, with the short month under the first day and wherever the month turns */}
        <div className="flex justify-around gap-4 text-[12px] font-mono text-pewter">{cols.map((c, i) => <span key={c.day} title={dayWord(c.day)} className="flex-1 max-w-[64px] min-w-0 text-center whitespace-nowrap">{i === cols.length - 1 ? "today" : <><span className="sm:hidden flex flex-col items-center leading-tight"><span>{Number(c.day.slice(8))}</span>{(i === 0 || c.day.slice(5, 7) !== cols[i - 1]!.day.slice(5, 7)) && <span data-day-month className="text-[11px] text-ash">{dayWord(c.day).split(" ")[1]}</span>}</span><span className="hidden sm:inline">{dayWord(c.day)}</span></>}</span>)}</div>
        {quiet.length > 0 && <div className="text-[12.5px] text-pewter">Nothing recorded on {quiet.length === 1 ? dayWord(quiet[0]!.day) : dayWord(quiet[0]!.day) + "–" + dayWord(quiet[quiet.length - 1]!.day)}.</div>}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
        <span className="inline-flex items-center gap-1.5 text-ash"><Caption>Above the line, updates:</Caption></span>
        {SIG_ORDER.map((s) => <span key={s} className="inline-flex items-center gap-1.5 text-ash"><Swatch color={sigColor(s)} />{s}</span>)}
        <span className="inline-flex items-center gap-1.5 text-ash"><Caption>below, deploys ok/failed:</Caption></span>
        <span className="inline-flex items-center gap-1.5 text-ash"><Swatch color={GOOD} />ok</span>
        <span className="inline-flex items-center gap-1.5 text-ash"><Swatch color="var(--flare)" />failed</span>
      </div>
    </Region>
  );
}

/** The latest system updates: significance tiles that filter the list, each update with its significance and kind. */
export function UpdatesRegion({ recent, now, limit = 12, sample = null }: { recent: readonly Update[]; now: Date; limit?: number; sample?: SampleTag | null }) {
  const [sigFilter, setSigFilter] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const counts: Record<string, number> = {};
  for (const u of recent) counts[u.significance ?? "?"] = (counts[u.significance ?? "?"] ?? 0) + 1;
  const sigs = Object.keys(counts).sort((a, b) => (SIG_ORDER as readonly string[]).indexOf(a) - (SIG_ORDER as readonly string[]).indexOf(b));
  const filtered = sigFilter ? recent.filter((u) => (u.significance ?? "?") === sigFilter) : recent;
  const shown = open ? filtered : filtered.slice(0, limit);
  return (
    <Region name="ledger-updates" accent={ACCENT.updates} title={<><span className="font-mono text-[12.5px] font-normal text-pewter mr-2.5">03</span>System updates</>} icon={<GitCommitVertical className="w-4 h-4" />} meta={"latest " + recent.length} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      {recent.length === 0 ? (
        <QuietState title="No system updates recorded yet" body="Edits to the system are logged here as they land." />
      ) : (
        <>
          {sigs.length > 1 && (
            <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 min-w-0" data-sig-tiles>
              {sigs.map((s) => {
                const on = sigFilter === s, c = sigColor(s);
                return (
                  <button key={s} type="button" aria-pressed={on} onClick={() => setSigFilter(on ? null : s)} title={on ? "Show every update" : "Show only " + s + " updates"}
                    className="text-left rounded-md px-2.5 py-1.5 min-w-0 cursor-pointer" style={{ background: tint(c, on ? 22 : 10), boxShadow: "inset 0 0 0 " + (on ? 2 : 1) + "px " + tint(c, on ? 70 : 26) }}>
                    <div className="text-[12px] font-semibold text-pewter leading-tight">{s}</div>
                    <div className="font-mono text-[16px] font-semibold leading-snug" style={{ color: c }}>{counts[s]}</div>
                  </button>
                );
              })}
            </div>
          )}
          <ul className="flex flex-col divide-y divide-[color:var(--line-1)] min-w-0" data-updates>
            {shown.map((u, i) => (
              <li key={i} className="py-2 flex items-center gap-3 min-w-0">
                <span className="w-[84px] shrink-0"><Capsule color={sigColor(u.significance)}>{u.significance ?? "?"}</Capsule></span>
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold text-bone break-words sm:truncate" title={u.title}>{u.title}</div>
                  <div className="text-[12.5px] text-pewter font-mono">
                    {timeAgo(u.timestamp, now)}{u.version ? " · v" + u.version : ""}{u.change_type ? " · " + kindWord(u.change_type).toLowerCase() : ""}{u.files ? " · " + u.files + (u.files === 1 ? " file" : " files") : ""}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {filtered.length > limit && <Expander name="ledger-updates" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + filtered.length + " updates"} less={"The latest " + limit} />}
        </>
      )}
    </Region>
  );
}

/** The estate deploys: the ring of the latest deploys, newest under the hand, each failure a flare notch; ok and fail tiles
 *  that filter the list; deploys by project; and each deploy. */
export function DeploysRegion({ deploys, loaded, now, limit = 10, sample = null }: { deploys: readonly Deploy[]; loaded: boolean; now: Date; limit?: number; sample?: SampleTag | null }) {
  const [filter, setFilter] = useState<"ok" | "fail" | null>(null);
  const [open, setOpen] = useState(false);
  const okN = deploys.filter((d) => d.ok).length, failN = deploys.length - okN;
  const oldestFirst = [...deploys].sort((a, b) => a.ts.localeCompare(b.ts));
  const projects = deploysByProject(deploys);
  const pMax = Math.max(1, ...projects.map((p) => p.total));
  const filtered = filter ? deploys.filter((d) => (filter === "ok" ? d.ok : !d.ok)) : deploys;
  const shown = open ? filtered : filtered.slice(0, limit);
  return (
    <Region name="ledger-deploys" accent={ACCENT.deploys} title={<><span className="font-mono text-[12.5px] font-normal text-pewter mr-2.5">04</span>Site and app deploys</>} icon={<Rocket className="w-4 h-4" />} meta={loaded ? "your own sites and apps · latest " + deploys.length : "your own sites and apps"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      <div className="grid grid-cols-1 md:grid-cols-[minmax(240px,320px)_minmax(0,1fr)] gap-6 items-center min-w-0">
        {deploys.length ? (
          <HaloRing ariaLabel={okN + " of " + deploys.length + " deploys ok; " + failN + " failed"}
            slots={oldestFirst.map((d, i) => ({ key: d.ts + "-" + i, value: 1, alarm: !d.ok, title: d.project + " · " + d.target + " · " + (d.ok ? "ok" : "fail") + " · " + timeAgo(d.ts, now) }))}
            value={okN} unit={"of " + deploys.length} caption={deployCaption(deploys.length)}
            sub={failN ? <span className="text-flare">{failN} fail</span> : undefined}
            nowLabel={oldestFirst.length ? timeAgo(oldestFirst[oldestFirst.length - 1]!.ts, now) : undefined}
            startLabel={oldestFirst.length > 1 ? timeAgo(oldestFirst[0]!.ts, now) : undefined} />
        ) : (
          <HaloRing ariaLabel="No deploy events yet" slots={[]} value="—" caption={deployCaption(0, loaded)} />
        )}
        <div className="flex flex-col gap-3 min-w-0">
          {deploys.length > 0 && (
            <div className="grid grid-cols-2 gap-2 min-w-0" data-deploy-tiles>
              {(["ok", "fail"] as const).map((k) => {
                const on = filter === k, c = k === "ok" ? GOOD : failN ? "var(--flare)" : "var(--ash)", v = k === "ok" ? okN : failN;
                return (
                  <button key={k} type="button" aria-pressed={on} onClick={() => setFilter(on ? null : k)} title={on ? "Show every deploy" : "Show only " + k}
                    className="text-left rounded-md px-3 py-1.5 min-w-0 cursor-pointer" style={{ background: tint(c, on ? 22 : 10), boxShadow: "inset 0 0 0 " + (on ? 2 : 1) + "px " + tint(c, on ? 70 : 26) }}>
                    <div className="text-[12px] font-semibold text-pewter leading-tight">{k}</div>
                    <div className="font-mono text-[18px] font-semibold leading-snug" style={{ color: c }}>{v}</div>
                  </button>
                );
              })}
            </div>
          )}
          {projects.length > 0 && (
            <div className="flex flex-col gap-1 min-w-0" data-projects>
              <Caption>By project</Caption>
              {projects.slice(0, 7).map((p) => (
                <div key={p.project} className="grid grid-cols-[minmax(0,1.2fr)_minmax(60px,1fr)_auto] items-center gap-x-3 min-w-0" title={p.project + ": " + p.total + " deploys, " + p.fail + " failed"}>
                  <span className="text-[13px] text-bone truncate">{p.project}</span>
                  <span aria-hidden className="h-[8px] rounded-full overflow-hidden flex" style={{ width: Math.max(8, (p.total / pMax) * 100) + "%", background: "var(--lead)" }}>
                    <span style={{ width: ((p.total - p.fail) / p.total) * 100 + "%", background: GOOD }} />
                    <span style={{ width: (p.fail / p.total) * 100 + "%", background: "var(--flare)" }} />
                  </span>
                  <span className="font-mono text-[12.5px] text-halo tabular-nums">{p.total}</span>
                </div>
              ))}
              {projects.length > 7 && <span className="text-[12.5px] text-pewter">and {projects.length - 7} more projects</span>}
            </div>
          )}
        </div>
      </div>
      {deploys.length === 0 ? (
        <QuietState title="No deploy events yet" body="Every gated deploy records here as projects ship." />
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-[color:var(--line-1)] min-w-0" data-deploys>
            {shown.map((d, i) => (
              <li key={i} className="py-2 flex items-center gap-3 min-w-0">
                <span className="w-[48px] shrink-0"><Capsule color={d.ok ? GOOD : "var(--flare)"}>{d.ok ? "ok" : "fail"}</Capsule></span>
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold text-bone truncate" title={d.project + (d.domain ? " · " + d.domain : "")}>{d.project}{d.domain ? <span className="text-pewter font-medium"> · {d.domain}</span> : null}</div>
                  <div className="text-[12.5px] text-pewter font-mono [overflow-wrap:anywhere] sm:truncate" title={d.target}>{timeAgo(d.ts, now)} · {d.target}{d.version ? " · v" + d.version : d.sha ? " · " + d.sha : ""}</div>
                </div>
              </li>
            ))}
          </ul>
          {filtered.length > limit && <Expander name="ledger-deploys" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + filtered.length + " deploys"} less={"The latest " + limit} />}
        </>
      )}
    </Region>
  );
}

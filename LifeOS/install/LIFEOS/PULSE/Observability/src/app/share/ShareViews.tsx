"use client";
// The drawn parts of /share (Pulse ISA F44, ISC-986): what is on share by kind and size, the storage it uses, uploads by
// day, how often links are opened and when they expire, in the marks /work, /life and /atlas draw with. Each view takes
// its data as props so tests/glow-share.test.tsx renders them without a server; page.tsx reads /api/share and mounts
// them. Colours are theme variables only (HALO-13): role tokens for state, the series palette for kinds.
import { useState, type ReactNode } from "react";
import { CalendarClock, Eye, HardDrive, Layers, Link2, Upload } from "lucide-react";
import { BarRow, Donut, HaloDial, Legend, MiniTiles, QuietState, Region, Ring, SegmentBar, Swatch, GOOD, QUIET, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { kindOf } from "./Preview";
import { fmtDateTime } from "@/lib/time";
import {
  KIND_COLOR, KIND_WORD, byKind, expiryCounts, humanSize, mostViewed, nextToExpire, sizeBands, untilWords, uploadsByDay,
  type ShareRow,
} from "./shareData";

export const ACCENT = { glance: SERIES[3], storage: SERIES[5], uploads: SERIES[4], views: SERIES[2], expiry: "var(--warn)", library: SERIES[1] } as const;

const plural = (n: number, one: string, many = one + "s") => fmt(n) + " " + (n === 1 ? one : many);

/** A short caption over a mark. */
function Caption({ children }: { children: ReactNode }) {
  return <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;
}

/** The headline: every link by kind on the dial, opened against never opened on its inner ring, the four counts beside it. */
export function ShareGlance({ rows, total, bytes, now }: { rows: readonly ShareRow[]; total: number; bytes: number; now: Date }) {
  const kinds = byKind(rows);
  const opened = rows.filter((r) => r.views > 0).length;
  const views = rows.reduce((s, r) => s + (r.views || 0), 0);
  const expiring = rows.filter((r) => r.expires_at).length;
  const parts: Part[] = kinds.map((k) => ({ key: k.kind, label: k.label, value: k.files, color: k.color }));
  const inner: Part[] = [
    { key: "opened", label: "opened at least once", value: opened, color: GOOD },
    { key: "unopened", label: "never opened", value: rows.length - opened, color: QUIET },
  ];
  const listed = rows.length < total ? "the newest " + fmt(rows.length) + " listed" : undefined;
  return (
    <Region name="share-glance" accent={ACCENT.glance} title="What is on share" icon={<Link2 className="w-4 h-4" />} meta={listed}>
      <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-5 items-center min-w-0">
        <HaloDial name="share-kinds" parts={parts} inner={inner} centre={fmt(total)} sub="live links" note={listed}
          label={"Links by kind: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ") + "; " + opened + " opened at least once"} />
        <div className="flex flex-col gap-4 min-w-0">
          <MiniTiles name="share-counts" tiles={[
            { k: "Shares", v: fmt(total), c: ACCENT.glance, title: "live links" },
            { k: "Stored", v: humanSize(bytes), c: ACCENT.storage, title: "in object storage" },
          ]} />
          <MiniTiles name="share-counts-2" tiles={[
            { k: "Views", v: fmt(views), c: ACCENT.views, title: "preview opens, all time, across the listed links" },
            { k: "Expiring", v: fmt(expiring), c: ACCENT.expiry, title: "links with an expiry set" },
          ]} />
          <div className="flex flex-col gap-1.5 min-w-0">
            <Caption>By kind</Caption>
            <ul className="flex flex-col gap-1 min-w-0" data-kind-legend>
              {kinds.map((k) => (
                <li key={k.kind} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px]">
                  <Swatch color={k.color} />
                  <span className="text-bone min-w-0 break-words">{k.label}</span>
                  <span className="font-mono text-halo tabular-nums">{fmt(k.files)}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex items-center gap-3 text-[13px] text-ash min-w-0">
            <span className="inline-flex items-center gap-1.5"><Swatch color={GOOD} round /> {fmt(opened)} opened</span>
            <span className="inline-flex items-center gap-1.5"><Swatch color={QUIET} round /> {fmt(rows.length - opened)} never opened</span>
          </div>
        </div>
      </div>
      <LatestAdded rows={rows} now={now} />
    </Region>
  );
}

/** "3 hours ago", "2 days ago": how long since a time, in words. */
function agoWords(iso: string, now: Date): string {
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  const h = ms / 36e5;
  if (h < 1) return "under an hour ago";
  if (h < 48) return Math.round(h) + (Math.round(h) === 1 ? " hour ago" : " hours ago");
  return Math.round(h / 24) + " days ago";
}

/** The newest links: each its kind's colour, its name, size and how long ago it went up. */
export function LatestAdded({ rows, now, n = 4 }: { rows: readonly ShareRow[]; now: Date; n?: number }) {
  const newest = [...rows].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, n);
  if (newest.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 min-w-0 border-t pt-3" style={{ borderColor: tint(ACCENT.glance, 22) }} data-latest-added>
      <Caption>Added lately</Caption>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 min-w-0">
        {newest.map((r) => {
          const k = kindOf(r.mime, r.filename);
          return (
            <div key={r.slug} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px] min-w-0 py-0.5">
              <Swatch color={KIND_COLOR[k]} round />
              <a href={r.url} target="_blank" rel="noreferrer" title={r.filename + " (" + KIND_WORD[k] + ")"} className="text-bone hover:text-halo truncate min-w-0">{r.filename}</a>
              <span className="font-mono text-[12px] text-pewter whitespace-nowrap" title={fmtDateTime(r.created_at)}>{humanSize(r.size)} · {agoWords(r.created_at, now)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Storage used: the total, how it splits by kind, and how many files fall in each size band. */
export function StoragePanel({ rows, total, bytes }: { rows: readonly ShareRow[]; total: number; bytes: number }) {
  const kinds = [...byKind(rows)].sort((a, b) => b.bytes - a.bytes);
  const listedBytes = kinds.reduce((s, k) => s + k.bytes, 0);
  const maxBytes = Math.max(1, ...kinds.map((k) => k.bytes));
  const bands = sizeBands(rows);
  const maxBand = Math.max(1, ...bands.map((b) => b.files));
  const largest = rows.reduce<ShareRow | null>((m, r) => (!m || r.size > m.size ? r : m), null);
  const parts: Part[] = kinds.map((k) => ({ key: k.kind, label: k.label, value: k.bytes, color: k.color }));
  return (
    <Region name="share-storage" accent={ACCENT.storage} title="Storage used" icon={<HardDrive className="w-4 h-4" />}>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-1 min-w-0">
        <span className="font-sans font-light text-[40px] leading-none tabular-nums" style={{ color: ACCENT.storage }}>{humanSize(bytes)}</span>
        <span className="text-[13px] text-ash pb-1">in object storage across {plural(total, "link")}</span>
      </div>
      <div className="flex flex-col gap-2 min-w-0">
        <Caption>Bytes by kind{rows.length < total ? ", the listed " + fmt(rows.length) + " hold " + humanSize(listedBytes) : ""}</Caption>
        <SegmentBar name="share-bytes" parts={parts} height={12} label={"Bytes by kind: " + kinds.map((k) => k.label + " " + humanSize(k.bytes)).join(", ")} />
        <div className="flex flex-col min-w-0" data-bytes-by-kind>
          {kinds.map((k) => (
            <div key={k.kind} className="grid items-center gap-x-3 py-1 min-w-0 grid-cols-[minmax(0,1.3fr)_minmax(48px,1fr)_auto]" title={k.label + ": " + humanSize(k.bytes) + " in " + plural(k.files, "file")}>
              <span className="min-w-0 text-[13px] text-bone break-words">{k.label} <span className="text-pewter">{plural(k.files, "file")}</span></span>
              <span aria-hidden className="h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                <span className="block h-full rounded-full" style={{ width: Math.max(3, (k.bytes / maxBytes) * 100) + "%", background: k.color }} />
              </span>
              <span className="font-mono text-[12.5px] text-halo text-right tabular-nums">{humanSize(k.bytes)}</span>
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-2 min-w-0">
        <Caption>Files by size</Caption>
        <div data-size-bands className="grid grid-cols-5 gap-2 items-start min-w-0" role="img" aria-label={"Files by size: " + bands.map((b) => b.files + " " + b.label.toLowerCase()).join(", ")}>
          {bands.map((b, i) => (
            <div key={b.key} className="flex flex-col items-stretch gap-1 min-w-0" title={b.label + ": " + plural(b.files, "file")}>
              <span className="font-mono text-[12.5px] text-halo text-center tabular-nums">{fmt(b.files)}</span>
              <span className="h-[64px] flex items-end rounded-[4px]" style={{ background: tint(ACCENT.storage, 6) }}>
                <span className="block w-full rounded-[4px]" style={{ height: (b.files > 0 ? Math.max(4, (b.files / maxBand) * 100) : 0) + "%", background: tint(ACCENT.storage, 45 + i * 12) }} />
              </span>
              <span className="text-[12px] text-ash text-center leading-tight break-words min-h-[30px]">{b.label}</span>
            </div>
          ))}
        </div>
        {largest && (
          <div className="text-[13px] text-ash min-w-0 break-words">
            Largest: <a href={largest.url} target="_blank" rel="noreferrer" className="text-bone hover:text-halo break-all">{largest.filename}</a>{" "}
            <span className="font-mono text-halo">{humanSize(largest.size)}</span>
          </div>
        )}
      </div>
    </Region>
  );
}

const dayWords = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
};

/** Uploads per day for the last 30 days, each column split by kind, with the busiest day and this week against last. */
export function UploadsByDay({ rows, now }: { rows: readonly ShareRow[]; now: Date }) {
  const cols = uploadsByDay(rows, now, 30);
  const max = Math.max(1, ...cols.map((c) => c.total));
  const sum = cols.reduce((s, c) => s + c.total, 0);
  const week = cols.slice(-7).reduce((s, c) => s + c.total, 0);
  const prior = cols.slice(-14, -7).reduce((s, c) => s + c.total, 0);
  const busiest = cols.reduce((m, c) => (c.total > m.total ? c : m), cols[0]!);
  const kinds = byKind(rows).map((k) => k.kind);
  return (
    <Region name="share-uploads" accent={ACCENT.uploads} title="Uploads by day" icon={<Upload className="w-4 h-4" />} meta="last 30 days">
      {sum === 0 ? (
        <QuietState title="Nothing uploaded in the last 30 days" body="Drop a file below and it lands here as today's column." />
      ) : (
        <>
          <MiniTiles name="share-weeks" tiles={[
            { k: "This week", v: fmt(week), c: ACCENT.uploads },
            { k: "Week before", v: fmt(prior), c: "var(--ash)" },
            { k: "30 days", v: fmt(sum), c: ACCENT.glance },
          ]} />
          <div className="flex flex-col gap-1.5 min-w-0">
            <div data-upload-columns role="img" aria-label={"Uploads per day over the last 30 days, " + sum + " in all; busiest " + dayWords(busiest.day) + " with " + busiest.total}
              className="flex items-end gap-[3px] h-[132px] min-w-0">
              {cols.map((c) => (
                <span key={c.day} title={dayWords(c.day) + ": " + plural(c.total, "upload")} className="flex-1 min-w-0 h-full flex flex-col justify-end rounded-[3px]" style={{ background: tint(ACCENT.uploads, 5) }}>
                  {kinds.filter((k) => c.byKind[k]).map((k) => (
                    <span key={k} className="block w-full first:rounded-t-[3px]" style={{ height: ((c.byKind[k] ?? 0) / max) * 100 + "%", background: KIND_COLOR[k] }} />
                  ))}
                </span>
              ))}
            </div>
            <div className="flex justify-between text-[12px] font-mono text-pewter">
              <span>{dayWords(cols[0]!.day)}</span><span>{dayWords(cols[15]!.day)}</span><span>today</span>
            </div>
          </div>
          <div className="text-[13px] text-ash">
            Busiest day <span className="text-bone">{dayWords(busiest.day)}</span>, <span className="font-mono text-halo">{fmt(busiest.total)}</span> uploads
          </div>
          <Legend parts={byKind(rows).map((k) => ({ key: k.kind, label: k.label, value: k.files, color: k.color }))} />
        </>
      )}
    </Region>
  );
}

/** How often links are opened: the share opened at least once as a ring, and the most-opened links as bars. */
export function ViewsPanel({ rows }: { rows: readonly ShareRow[] }) {
  const opened = rows.filter((r) => r.views > 0).length;
  const views = rows.reduce((s, r) => s + (r.views || 0), 0);
  const top = mostViewed(rows, 6);
  const max = Math.max(1, ...top.map((r) => r.views));
  const pct = rows.length ? (opened / rows.length) * 100 : null;
  return (
    <Region name="share-views" accent={ACCENT.views} title="Views" icon={<Eye className="w-4 h-4" />} meta={fmt(views) + " preview opens"}>
      <div className="flex items-center gap-4 min-w-0">
        <Ring pct={pct} color={ACCENT.views} size={76} label={fmt(opened) + " of " + fmt(rows.length) + " links opened at least once"} />
        <div className="min-w-0 text-[13px] text-ash leading-snug">
          <span className="font-mono text-halo">{fmt(opened)}</span> of <span className="font-mono text-halo">{fmt(rows.length)}</span> links opened at least once;
          {" "}<span className="font-mono text-halo">{fmt(rows.length - opened)}</span> never opened
        </div>
      </div>
      <div className="flex flex-col gap-0.5 min-w-0" data-most-viewed>
        <Caption>Most opened</Caption>
        {top.length === 0 ? (
          <QuietState title="No link has been opened yet" body="Opens of a link's preview page are counted here." />
        ) : (
          top.map((r) => (
            <BarRow key={r.slug} value={r.views} max={max} color={ACCENT.views} title={r.filename + ": " + plural(r.views, "view")}
              label={<a href={r.url} target="_blank" rel="noreferrer" title={r.filename} className="block [overflow-wrap:anywhere] sm:truncate hover:text-halo">{r.filename}</a>} />
          ))
        )}
      </div>
    </Region>
  );
}

/** When links expire: every link by expiry band on a donut, and the next ones to go. */
export function ExpiryPanel({ rows, now }: { rows: readonly ShareRow[]; now: Date }) {
  const bands = expiryCounts(rows, now);
  const setCount = rows.filter((r) => r.expires_at).length;
  const next = nextToExpire(rows, now, 5);
  return (
    <Region name="share-expiry" accent={ACCENT.expiry} title="Expiry" icon={<CalendarClock className="w-4 h-4" />} meta={plural(setCount, "link") + " with an expiry"}>
      <div className="flex items-center gap-5 min-w-0">
        <Donut name="share-expiry" parts={bands} size={128} thickness={16} centre={fmt(setCount)} sub="expiring"
          label={"Links by expiry: " + bands.map((b) => b.value + " " + b.label.toLowerCase()).join(", ")} />
        <ul className="flex flex-col gap-1 min-w-0 flex-1">
          {bands.map((b) => (
            <li key={b.key} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px]">
              <Swatch color={b.color} />
              <span className={(b.value ? "text-bone" : "text-pewter") + " min-w-0 break-words"}>{b.label}</span>
              <span className="font-mono text-halo tabular-nums">{fmt(b.value)}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-col gap-1 min-w-0" data-next-expiry>
        <Caption>Next to expire</Caption>
        {next.length === 0 ? (
          <QuietState tone="good" title="Nothing is due to expire" body="Every link stays up until it is deleted." />
        ) : (
          next.map((r) => (
            <div key={r.slug} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 items-baseline text-[13px] min-w-0 py-0.5">
              <a href={r.url} target="_blank" rel="noreferrer" title={r.filename} className="text-bone hover:text-halo truncate min-w-0">{r.filename}</a>
              <span className="font-mono text-[12.5px] whitespace-nowrap" style={{ color: ACCENT.expiry }} title={fmtDateTime(r.expires_at!)}>{untilWords(r.expires_at!, now)}</span>
            </div>
          ))
        )}
      </div>
    </Region>
  );
}

/** The compact band at the top of /share (ISC-1145): the five counts, bytes by kind on one bar and the last 30 days of
 *  uploads as a short strip, in one row on a wide screen, so the Library starts in the top half of the window. The
 *  full panels open under it from its "More stats" toggle. */
export function ShareSummary({ rows, total, bytes, now, open, onToggle }: {
  rows: readonly ShareRow[]; total: number; bytes: number; now: Date; open: boolean; onToggle: () => void;
}) {
  const kinds = byKind(rows);
  const opened = rows.filter((r) => r.views > 0).length;
  const views = rows.reduce((s, r) => s + (r.views || 0), 0);
  const expiring = rows.filter((r) => r.expires_at && new Date(r.expires_at).getTime() > now.getTime()).length;
  const cols = uploadsByDay(rows, now, 30);
  const max = Math.max(1, ...cols.map((c) => c.total));
  const sum = cols.reduce((s, c) => s + c.total, 0);
  const week = cols.slice(-7).reduce((s, c) => s + c.total, 0);
  const partial = rows.length < total;
  const of = partial ? ", across the newest " + fmt(rows.length) + " listed" : "";
  const tiles = [
    { k: "Links", v: fmt(total), c: ACCENT.glance, title: "live links" },
    { k: "Stored", v: humanSize(bytes), c: ACCENT.storage, title: "in object storage" },
    { k: "Views", v: fmt(views), c: ACCENT.views, title: "preview opens, all time" + of },
    { k: "Opened", v: (rows.length ? Math.round((opened / rows.length) * 100) : 0) + "%", c: GOOD, title: fmt(opened) + " of " + fmt(rows.length) + " links opened at least once" + of },
    { k: "Expiring", v: fmt(expiring), c: ACCENT.expiry, title: "links with an expiry still ahead" + of },
  ];
  return (
    <Region name="share-summary" accent={ACCENT.glance}>
      <div data-share-summary className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1.4fr)_minmax(0,0.6fr)] gap-x-6 gap-y-4 items-center min-w-0">
        <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 min-w-0">
          {tiles.map((t) => (
            <div key={t.k} title={t.title} className="min-w-0 rounded-md px-2.5 py-1" style={{ background: tint(t.c, 10), boxShadow: "inset 0 0 0 1px " + tint(t.c, 24) }}>
              <div className="text-[12px] font-semibold text-pewter leading-tight">{t.k}</div>
              <div className="font-mono text-[16px] font-semibold leading-snug truncate" style={{ color: t.c }}>{t.v}</div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-1.5 min-w-0">
          <SegmentBar name="share-summary-bytes" parts={kinds.map((k) => ({ key: k.kind, label: k.label, value: k.bytes, color: k.color }))} height={10}
            label={"Bytes by kind: " + kinds.map((k) => k.label + " " + humanSize(k.bytes)).join(", ")} />
          <Legend parts={kinds.map((k) => ({ key: k.kind, label: k.label, value: k.files, color: k.color }))} className="!gap-x-3 gap-y-0.5 !text-[12px]" />
          <span className="sr-only">Bytes by kind</span>
        </div>
        <div className="flex flex-col gap-1.5 min-w-0">
          <div className="flex items-baseline justify-between gap-3 min-w-0">
            <span title={"Uploads: " + fmt(sum) + " in the last 30 days, " + fmt(week) + " this week" + of} className="min-w-0 truncate"><Caption>30 days: <span className="font-mono text-halo">{fmt(sum)}</span><span className="sr-only">, {fmt(week)} uploads this week</span></Caption></span>
            <button type="button" aria-expanded={open} onClick={onToggle} data-share-more
              className="shrink-0 inline-flex items-center gap-1 text-[12.5px] font-semibold text-ash hover:text-halo cursor-pointer transition-colors whitespace-nowrap">
              {open ? "Fewer stats" : "More stats"}<span aria-hidden className={"inline-block transition-transform " + (open ? "-rotate-90" : "rotate-90")}>›</span>
            </button>
          </div>
          <div data-summary-uploads role="img" aria-label={"Uploads per day over the last 30 days, " + sum + " in all, " + week + " this week"} className="flex items-end gap-[2px] h-[24px] min-w-0">
            {cols.map((c) => (
              <span key={c.day} title={dayWords(c.day) + ": " + plural(c.total, "upload")} className="flex-1 min-w-0 h-full flex flex-col justify-end rounded-[2px]" style={{ background: tint(ACCENT.uploads, 5) }}>
                {c.total > 0 && <span className="block w-full rounded-t-[2px]" style={{ height: Math.max(6, (c.total / max) * 100) + "%", background: ACCENT.uploads }} />}
              </span>
            ))}
          </div>
        </div>
      </div>
    </Region>
  );
}

/** The whole drawn overview, or the plain-words state that stands in for it when the library is unset, unread or empty. */
export function ShareOverview({ state, rows, total, bytes, now, reason, error, initialOpen = false }: {
  state: "ready" | "loading" | "unconfigured" | "failed";
  rows: readonly ShareRow[]; total: number; bytes: number; now: Date; reason?: string; error?: string; initialOpen?: boolean;
}) {
  const [open, setOpen] = useState(initialOpen);
  if (state === "unconfigured")
    return <QuietState icon={<Link2 className="w-4 h-4" />} title="Share is not set up on this machine" body={reason ?? "Once a share host is configured, its links, storage and views draw here."} />;
  if (state === "failed")
    return (
      <div title={error}>
        <QuietState tone="warn" icon={<Layers className="w-4 h-4" />} title="The share library could not be read" body="Pulse asked for the list of links and got no answer. Refresh tries again; the links themselves keep working." />
      </div>
    );
  if (state === "loading") return <QuietState icon={<Layers className="w-4 h-4" />} title="Reading the share library" body="Links, storage and views draw here in a moment." />;
  if (rows.length === 0) return <QuietState icon={<Link2 className="w-4 h-4" />} title="No links yet" body="Drop a file below to make the first one; its kind, size and views draw here." />;
  return (
    <div className="flex flex-col gap-3 min-w-0" data-share-overview>
      <ShareSummary rows={rows} total={total} bytes={bytes} now={now} open={open} onToggle={() => setOpen((o) => !o)} />
      {open && (
        <div className="flex flex-col gap-5 min-w-0" data-share-details>
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-5 min-w-0">
        <ShareGlance rows={rows} total={total} bytes={bytes} now={now} />
        <StoragePanel rows={rows} total={total} bytes={bytes} />
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 min-w-0">
        <UploadsByDay rows={rows} now={now} />
        <ViewsPanel rows={rows} />
        <ExpiryPanel rows={rows} now={now} />
      </div>
        </div>
      )}
    </div>
  );
}


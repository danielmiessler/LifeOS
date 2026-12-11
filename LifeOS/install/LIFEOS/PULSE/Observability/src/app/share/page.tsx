"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, apiKey, apiQuery, apiSend, useApi } from "@/lib/api";
import {
  Link2,
  Upload,
  Download,
  Copy,
  Check,
  ExternalLink,
  Trash2,
  RefreshCw,
  Search,
  AlertTriangle,
} from "lucide-react";
import { PageShell, PageHeader, Panel, PanelHeader, TickRule, Pill, EmptyState } from "@/components/ui/chrome";
import { Region, Swatch } from "@/app/atlas/atlasMarks";
import { fmtClock, fmtDate, fmtDateTime } from "@/lib/time";
import { Preview, kindOf } from "./Preview";
import { KIND_COLOR, KIND_WORD, humanSize, type ShareRow } from "./shareData";
import { ACCENT, ShareOverview } from "./ShareViews";
import SampleMark from "@/components/SampleMark";
import { notSetUp, sampleOf } from "@/lib/samples";

/**
 * Share tab — the library behind the principal's file-sharing links.
 *
 * Holds ZERO truth: /api/share returns the rows (each carrying its own absolute
 * url from the project CLI), uploads stream to /api/share/upload, deletes hit
 * DELETE /api/share/<slug>. Each card carries a large preview (./Preview.tsx): images and
 * GIFs from <url>/raw, videos playing muted from <url>/raw, else <url>/og — never the bare
 * preview URL, which counts a view.
 */

const SHARE_PATH = "/api/share";

/** The `error` text from a JSON error body the share routes send, else the fallback (default: the status). */
function apiErrorText(e: ApiError, fallback: string | number = e.status): string {
  try {
    const b = JSON.parse(e.body) as { error?: string };
    return b.error ?? String(fallback);
  } catch {
    return String(fallback);
  }
}

interface Payload {
  available: boolean;
  configured?: boolean;
  reason?: string;
  error?: string;
  shares: ShareRow[];
  stats: { shares: number; bytes: number } | null;
  fetched_at: string | null;
  cache_age_ms: number | null;
}
/** Live upload state, read by /api/share/status from the CLI's status file (the CLI is the one writer). */
interface LiveStatus {
  state: "idle" | "uploading" | "failed";
  filename?: string;
  size?: number;
  started_at?: string;
  finished_at?: string;
  link?: string;
  error?: string;
  elapsed_ms: number | null;
}
interface UploadJob {
  id: string;
  name: string;
  size: number;
  state: "uploading" | "done" | "error";
  url?: string;
  error?: string;
}

const EXPIRY_CHOICES: Array<{ value: string; label: string }> = [
  { value: "", label: "Never expires" },
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
];

const LIBRARY_PAGE = 48;

function relative(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "—";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d}d ago`;
  return fmtDate(iso);
}

function IconButton({
  label,
  onClick,
  href,
  download,
  danger,
  children,
}: {
  label: string;
  onClick?: () => void;
  href?: string;
  download?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}) {
  const cls =
    // Ghost icon buttons: no rim and no fill, just the glyph, lit on hover.
    "inline-flex items-center justify-center w-8 h-8 bg-transparent cursor-pointer transition-colors " +
    (danger ? "text-pewter hover:text-flare" : "text-pewter hover:text-halo");
  if (href) {
    return (
      <a href={href} title={label} aria-label={label} className={cls} target={download ? undefined : "_blank"} rel="noreferrer" download={download ? "" : undefined}>
        {children}
      </a>
    );
  }
  return (
    <button type="button" title={label} aria-label={label} onClick={onClick} className={cls}>
      {children}
    </button>
  );
}

/** The live light, in Halo's colour jobs: chartreuse while bytes move (now), calm jade when the link is real,
 *  flare on a failure (an alarm) until the next upload. */
function LiveLight({ status, onCopy }: { status: LiveStatus | null; onCopy: (link: string) => void }) {
  const st = status?.state ?? "idle";
  const color = st === "uploading" ? "var(--hand)" : st === "failed" ? "var(--flare)" : "var(--ok)";
  const secs = status?.elapsed_ms != null ? Math.round(status.elapsed_ms / 1000) : null;
  const label =
    st === "uploading"
      ? `Uploading ${status?.filename ?? "…"}${secs != null ? ` · ${secs}s` : ""}`
      : st === "failed"
        ? `Failed · ${status?.error ?? "unknown error"}`
        : "Idle";
  return (
    <div className="flex items-center gap-2 text-[13px] font-semibold min-w-0" data-live-state={st} title={status?.filename ?? "No upload running"}>
      <span
        aria-hidden
        className={`inline-block w-2 h-2 rounded-full shrink-0 ${st === "uploading" ? "animate-pulse" : ""}`}
        style={{ background: color, boxShadow: st === "idle" ? "none" : `0 0 6px ${color}` }}
      />
      <span className={`truncate ${st === "idle" ? "text-ash" : st === "failed" ? "text-flare" : "text-hand"}`}>{label}</span>
      {st === "idle" && status?.link && (
        <button
          type="button"
          onClick={() => onCopy(status.link!)}
          className="text-ash hover:text-halo cursor-pointer underline decoration-dotted underline-offset-2 shrink-0"
          title="Copy the last link"
        >
          last link
        </button>
      )}
    </div>
  );
}

export default function SharePage() {
  const queryClient = useQueryClient();
  const shareQuery = useApi<Payload>(SHARE_PATH);
  const [reloading, setReloading] = useState(false);
  const data: Payload | null =
    shareQuery.data ?? (shareQuery.isError ? { available: false, error: String(shareQuery.error), shares: [], stats: null, fetched_at: null, cache_age_ms: null } : null);
  const loading = shareQuery.isPending || reloading;
  const lastLive = useRef<LiveStatus | null>(null);
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [expire, setExpire] = useState("");
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [dragging, setDragging] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  // The library renders one page at a time, so the grid stays short and only the previews on the
  // page ask the share host for a thumbnail. "Show more" reveals the next page.
  const [shown, setShown] = useState(LIBRARY_PAGE);
  useEffect(() => setShown(LIBRARY_PAGE), [query]);

  const load = useCallback(
    async (force = false) => {
      setReloading(true);
      try {
        if (force) await apiSend(`${SHARE_PATH}/refresh`, "POST").catch(() => {});
        await queryClient.fetchQuery({ ...apiQuery<Payload>(SHARE_PATH), staleTime: 0 });
      } catch (e) {
        queryClient.setQueryData<Payload>(apiKey(SHARE_PATH), { available: false, error: String(e), shares: [], stats: null, fetched_at: null, cache_age_ms: null });
      } finally {
        setReloading(false);
      }
    },
    [queryClient],
  );

  // Poll the live state: fast while something is moving, slow when idle. On the
  // uploading→idle edge the library re-reads so the new row appears without a click.
  // A failed poll keeps the last light (Pulse restarting).
  const liveQuery = useApi<LiveStatus>(`${SHARE_PATH}/status`, {
    refetchInterval: (q) => (q.state.data?.state === "uploading" ? 1000 : 5000),
    staleTime: 0,
  });
  const live = liveQuery.data ?? null;
  useEffect(() => {
    const next = liveQuery.data;
    if (!next) return;
    const prev = lastLive.current;
    if (prev?.state === "uploading" && next.state !== "uploading") void load();
    lastLive.current = next;
  }, [liveQuery.data, load]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const rows = useMemo(() => {
    const all = data?.shares ?? [];
    const q = query.trim().toLowerCase();
    const filtered = q ? all.filter((r) => r.filename.toLowerCase().includes(q) || r.slug.toLowerCase().includes(q) || r.mime.includes(q)) : all;
    return [...filtered].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  }, [data, query]);

  // The clock the expiry and per-day marks read, taken again whenever the library is re-read.
  const now = useMemo(() => new Date(), [data]);

  const copyLink = useCallback(async (row: ShareRow) => {
    try {
      await navigator.clipboard.writeText(row.url);
      setCopied(row.slug);
      setTimeout(() => setCopied((c) => (c === row.slug ? null : c)), 1500);
    } catch {
      setToast("Clipboard unavailable — copy the link from the Open tab instead.");
    }
  }, []);

  const remove = useCallback(
    async (row: ShareRow) => {
      if (!window.confirm(`Delete "${row.filename}"?\n\nThe link ${row.url} stops working (minus up to an hour of edge cache). This cannot be undone.`)) return;
      setBusy((b) => new Set(b).add(row.slug));
      try {
        await apiSend(`${SHARE_PATH}/${encodeURIComponent(row.slug)}`, "DELETE");
        queryClient.setQueryData<Payload>(apiKey(SHARE_PATH), (d) =>
          d ? { ...d, shares: d.shares.filter((s) => s.slug !== row.slug), stats: d.stats ? { shares: d.stats.shares - 1, bytes: d.stats.bytes - row.size } : null } : d,
        );
      } catch (e) {
        setToast(e instanceof ApiError ? `Delete failed: ${apiErrorText(e)}` : `Delete failed: ${String(e)}`);
      } finally {
        setBusy((b) => {
          const n = new Set(b);
          n.delete(row.slug);
          return n;
        });
      }
    },
    [queryClient],
  );

  const uploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      for (const file of list) {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        setJobs((j) => [{ id, name: file.name, size: file.size, state: "uploading" }, ...j]);
        try {
          const params = new URLSearchParams({ name: file.name });
          if (expire) params.set("expire", expire);
          let body: { url: string };
          try {
            body = await apiFetch<{ url: string }>(`${SHARE_PATH}/upload?${params}`, { method: "POST", body: file });
          } catch (e) {
            if (!(e instanceof ApiError)) throw e;
            setJobs((j) => j.map((x) => (x.id === id ? { ...x, state: "error", error: apiErrorText(e, `HTTP ${e.status}`) } : x)));
            continue;
          }
          setJobs((j) => j.map((x) => (x.id === id ? { ...x, state: "done", url: body.url } : x)));
          try {
            await navigator.clipboard.writeText(body.url);
          } catch {
            /* clipboard is a nicety */
          }
        } catch (e) {
          setJobs((j) => j.map((x) => (x.id === id ? { ...x, state: "error", error: String(e) } : x)));
        }
      }
      load();
    },
    [expire, load],
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragging(false);
      if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
    },
    [uploadFiles],
  );

  const stats = data?.stats;
  // A share host never set up draws the shipped sample library under its mark (Pulse ISA F67). Its links lead nowhere,
  // so a sample card offers no open, download or delete, and uploads stay off until a share command is installed.
  const sample = sampleOf(data);
  const unset = notSetUp(data);

  return (
    <PageShell>
      <div
        className="contents"
        onDragOver={(e) => {
          if (data?.configured === false || !e.dataTransfer?.types?.includes("Files")) return;
          e.preventDefault();
          setDragging(true);
        }}
      >
      {dragging && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ background: "color-mix(in srgb, var(--midnight) 70%, transparent)", boxShadow: "inset 0 0 0 3px var(--hand)" }}
          onDragOver={(e) => e.preventDefault()}
          onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
          onDrop={onDrop}
        >
          <div className="flex items-center gap-3 text-[18px] font-bold text-hand pointer-events-none">
            <Upload className="w-6 h-6" strokeWidth={1.6} /> Drop to upload{expire ? " · " + EXPIRY_CHOICES.find((c) => c.value === expire)?.label : ""}
          </div>
        </div>
      )}
      <PageHeader
        title="Share"
        icon={Link2}
        actions={
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 min-w-0">
          {sample && <SampleMark sample={sample} />}
          <div className="flex items-center gap-3 min-w-0" data-share-library-head>
            <span className="text-[13px] font-semibold text-ash whitespace-nowrap" title={data?.fetched_at ? "as of " + fmtClock(data.fetched_at) : undefined}>
              Library <span className="font-mono text-halo">{rows.length}</span>{query ? <> of <span className="font-mono">{data?.shares.length ?? 0}</span></> : null}
              {data?.fetched_at ? <span className="text-pewter font-normal"> · as of {fmtClock(data.fetched_at)}</span> : null}
            </span>
            <div className="relative min-w-0">
              <Search className="w-3.5 h-3.5 text-pewter absolute left-2.5 top-1/2 -translate-y-1/2" strokeWidth={1.6} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter by name or type"
                aria-label="Filter the library"
                className="bg-transparent border-0 border-b border-line-2 w-[13rem] max-w-full pl-8 pr-3 py-1.5 text-[13px] text-bone placeholder:text-pewter focus:outline-none focus:border-line-3"
              />
            </div>
          </div>
          <LiveLight
            status={live}
            onCopy={async (link) => {
              try {
                await navigator.clipboard.writeText(link);
                setToast("Link copied.");
              } catch {
                setToast("Clipboard unavailable.");
              }
            }}
          />
          {data?.configured !== false && (
            <div className="flex items-center gap-3" data-region="share-drop">
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                title="Choose files to upload, or drop them anywhere on this page. The link lands on your clipboard when the upload finishes."
                className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-semibold text-hand cursor-pointer transition-colors hover:text-halo"
                style={{ boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--hand) 45%, transparent)", background: "color-mix(in srgb, var(--hand) 10%, transparent)" }}
              >
                <Upload className="w-3.5 h-3.5" strokeWidth={1.8} /> Upload
              </button>
              <select
                value={expire}
                onChange={(e) => setExpire(e.target.value)}
                aria-label="Link lifetime"
                className="bg-transparent border-0 border-b border-line-2 px-1 py-1 text-[13px] font-semibold text-bone focus:outline-none focus:border-line-3 cursor-pointer"
              >
                {EXPIRY_CHOICES.map((c) => (
                  <option key={c.value} value={c.value} className="bg-[color:var(--midnight)] text-bone">
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          <button
            type="button"
            onClick={() => load(true)}
            disabled={loading}
            className="flex items-center gap-1.5 text-[13px] font-semibold text-ash hover:text-halo cursor-pointer disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
          </button>
          </div>
        }
      />

      {/* The answer first, drawn: what is on share by kind and size, the storage it uses, uploads by day, how often
          links are opened and when they expire (ShareViews.tsx). An unset, unread or empty library draws its own plain state. */}
      <div className="flex flex-col gap-3 min-w-0">
      <ShareOverview
        state={unset ? "unconfigured" : data && !data.available ? "failed" : !data ? "loading" : "ready"}
        rows={data?.shares ?? []}
        total={stats?.shares ?? data?.shares.length ?? 0}
        bytes={stats?.bytes ?? 0}
        now={now}
        reason={data?.reason}
        error={data?.error}
      />

      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) uploadFiles(e.target.files);
          e.target.value = "";
        }}
      />

      {jobs.length > 0 && (
        <Panel>
          <PanelHeader title="Uploads" meta={`${jobs.filter((j) => j.state === "uploading").length} in flight`} actions={
            <button type="button" onClick={() => setJobs((j) => j.filter((x) => x.state === "uploading"))} className="text-[13px] font-semibold text-ash hover:text-halo cursor-pointer transition-colors">
              Clear finished
            </button>
          } />
          <TickRule
            total={jobs.length}
            lit={jobs.filter((j) => j.state === "done").length}
            bad={jobs.filter((j) => j.state === "error").length}
            label={`${jobs.filter((j) => j.state === "done").length} of ${jobs.length} uploads finished`}
          />
          <div className="flex flex-col">
            {jobs.map((j) => (
              <div key={j.id} className="flex items-center justify-between gap-3 border-b border-line-1 min-h-[30px] py-1 last:border-0 min-w-0">
                <span className="text-[14px] font-semibold text-bone truncate min-w-0">{j.name} <span className="font-mono font-normal text-pewter text-[12px]">{humanSize(j.size)}</span></span>
                {j.state === "uploading" && (
                  <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-hand whitespace-nowrap shrink-0">
                    <RefreshCw className="w-3 h-3 animate-spin" /> uploading
                  </span>
                )}
                {j.state === "done" && j.url && (
                  <a href={j.url} target="_blank" rel="noreferrer" className="font-mono text-[12px] text-ash hover:text-halo truncate max-w-[40%]">{j.url}</a>
                )}
                {j.state === "error" && <Pill dim="err" title={j.error} className="min-w-0 truncate"><AlertTriangle className="w-3 h-3 shrink-0" /> {j.error}</Pill>}
              </div>
            ))}
          </div>
        </Panel>
      )}

      <Region name="share-library" accent={ACCENT.library}>
        {sample && <div className="mb-4"><SampleMark sample={sample} /></div>}

        {unset ? (
          <EmptyState icon={Link2} title="Share is not set up here" hint={data?.reason} />
        ) : data && !data.available ? (
          <EmptyState icon={AlertTriangle} title="Share CLI unavailable" hint={data.error} />
        ) : loading && !data ? (
          <EmptyState icon={RefreshCw} title="Loading the library…" hint="Reading the share index." />
        ) : rows.length === 0 ? (
          <EmptyState icon={Link2} title={query ? "Nothing matches" : "No shares yet"} hint={query ? "Try a different filter." : "Drop a file above to make the first link."} />
        ) : (
          <div className="grid grid-cols-1 gap-x-8 gap-y-7 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" data-share-grid>
            {rows.slice(0, shown).map((r) => {
              const isBusy = busy.has(r.slug);
              const expired = r.expires_at ? new Date(r.expires_at).getTime() < Date.now() : false;
              return (
                <div key={r.slug} className={`flex flex-col gap-2 min-w-0 ${isBusy ? "opacity-40" : ""}`} data-share-card={r.slug}>
                  {sample ? (
                    <Preview row={r} still />
                  ) : (
                    <a href={r.url} target="_blank" rel="noreferrer" title={`Open ${r.filename}`} className="block">
                      <Preview row={r} />
                    </a>
                  )}
                  <div className="min-w-0">
                    <div className="text-[15px] font-bold text-halo truncate" title={r.filename}>{r.filename}</div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 text-[12px] font-semibold text-pewter">
                      <span className="inline-flex items-center gap-1.5" title={KIND_WORD[kindOf(r.mime, r.filename)]}>
                        <Swatch color={KIND_COLOR[kindOf(r.mime, r.filename)]} round />
                        <span className="font-mono font-normal text-ash">{humanSize(r.size)}</span>
                      </span>
                      <span aria-hidden className="text-pewter">·</span>
                      <span title={fmtDateTime(r.created_at)}>{relative(r.created_at)}</span>
                      <span aria-hidden className="text-pewter">·</span>
                      <span><span className="font-mono font-normal text-ash">{r.views}</span> {r.views === 1 ? "view" : "views"}</span>
                      <span aria-hidden className="text-pewter">·</span>
                      {r.expires_at ? (
                        <span className={expired ? "text-warn" : ""} title={fmtDateTime(r.expires_at)}>
                          {expired ? "Expired" : `Expires ${fmtDate(r.expires_at)}`}
                        </span>
                      ) : (
                        <span>Never expires</span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-line-1 pt-2 min-w-0">
                    {sample ? (
                      <span className="font-mono text-[12px] text-pewter truncate min-w-0" title={r.mime}>{r.slug}</span>
                    ) : (
                      <a href={r.url} target="_blank" rel="noreferrer" className="font-mono text-[12px] text-pewter hover:text-halo truncate min-w-0" title={r.mime}>{r.slug}</a>
                    )}
                    {!sample && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <IconButton label={copied === r.slug ? "Copied" : "Copy link"} onClick={() => copyLink(r)}>
                        {copied === r.slug ? <Check className="w-4 h-4 text-ok" /> : <Copy className="w-4 h-4" />}
                      </IconButton>
                      <IconButton label="Open" href={r.url}>
                        <ExternalLink className="w-4 h-4" />
                      </IconButton>
                      <IconButton label="Download" href={`${r.url}/raw?dl=1`} download>
                        <Download className="w-4 h-4" />
                      </IconButton>
                      <IconButton label="Delete" onClick={() => !isBusy && remove(r)} danger>
                        <Trash2 className="w-4 h-4" />
                      </IconButton>
                    </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {rows.length > shown && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-1 mt-7 pt-3 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">
              Showing <span className="font-mono font-normal text-ash">{shown}</span> of <span className="font-mono font-normal text-ash">{rows.length}</span>
            </span>
            <div className="flex items-center gap-5">
              <button type="button" onClick={() => setShown((n) => n + LIBRARY_PAGE)} className="text-[13px] font-semibold text-ash hover:text-halo cursor-pointer transition-colors">
                Show {Math.min(LIBRARY_PAGE, rows.length - shown)} more
              </button>
              <button type="button" onClick={() => setShown(rows.length)} className="text-[13px] font-semibold text-pewter hover:text-halo cursor-pointer transition-colors">
                Show all
              </button>
            </div>
          </div>
        )}
      </Region>

      </div>
      </div>
      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 glass-raised rounded-md px-4 py-2 text-[14px] font-semibold text-bone z-50 max-w-[calc(100vw-32px)]" role="status">
          {toast}
        </div>
      )}
    </PageShell>
  );
}

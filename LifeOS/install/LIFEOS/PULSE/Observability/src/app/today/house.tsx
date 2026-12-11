"use client";

/**
 * The House card on Today (Pulse ISA F69, ISC-1360 to ISC-1364): the camera detections worth a look as pictures, and a
 * line saying how many cameras are live. It reads /api/homesecurity itself, on its own poll.
 *
 *   - The pictures come from one rule (src/lib/today-detections.ts): suspicious, then animals, then unnamed people at a
 *     door or outdoors, one per camera, four at most.
 *   - Live swaps them for still frames of the first four cameras, on his tap only: off on every load, so no live frame is
 *     asked for until then. The cameras serve one frame at a time, so this is refreshed stills, not video.
 *   - Observer mode (the stream-safe mode) draws no picture and asks for none; the counts stay.
 *   - A module that is switched off leaves the card out; a never-set-up one draws from the shipped sample, which asks for nothing.
 *
 * Pictures need the preview header, so they load through src/lib/camera-media.ts, the same loaders as the /house wall.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Cat, Cctv, CircleDot, Radio, User, VideoOff, type LucideIcon } from "lucide-react";
import { useApi } from "@/lib/api";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { notSetUp, sampleOf, type SampleTag } from "@/lib/samples";
import { countWord } from "@/lib/count-words";
import { fmtClock } from "@/lib/time";
import { shownAs } from "@/lib/detection-groups";
import { useFrame, useMedia } from "@/lib/camera-media";
import { pickDetections, cameraOf, type PickReason } from "@/lib/today-detections";
import SampleMark from "@/components/SampleMark";
import { SERIES } from "@/lib/halo-series";
import { ACCENT, Capsule, Dot, Section, SectionHead } from "./marks";
import { FeedFailed, ago } from "./sections";

/** The card's poll. A live frame refreshes with it: the frame loader re-asks every 12 s, so the two keep step. */
export const HOUSE_POLL_MS = 12_000;
export const HOUSE_ACCENT = ACCENT.house;
const LINK = "/house#cameras";

export interface HouseCamera { id: string; name: string; placement: string; state: string }
export interface HouseEvent {
  id: string; cameraId: string | null; camera: string; label: string; name: string | null; start: string; hasSnapshot: boolean;
  suspicious?: "door" | "prowler" | null;
}
/** The part of /api/homesecurity this card reads. */
export interface HouseStatus {
  cameras: HouseCamera[]; events: HouseEvent[]; configured?: boolean; reason?: string; sample?: SampleTag | null;
}

/** One picture on the card: what it is of, and the route its picture comes from (null when nothing is to be fetched). */
export interface Tile {
  key: string; kind: "snapshot" | "frame"; camera: string; cameraId: string | null; what: string; at: string | null;
  reason: PickReason | null; path: string | null; state: string | null; icon: LucideIcon;
}

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
const ICON: Record<string, LucideIcon> = { person: User, cat: Cat };

/** How the cameras stand: live of the total, and the ones that did not answer by name. */
export function cameraLine(cameras: HouseCamera[]): { live: number; total: number; offline: string[]; text: string } {
  const live = cameras.filter((c) => c.state === "live").length;
  const offline = cameras.filter((c) => c.state === "offline").map((c) => c.name);
  const text = `${live} of ${countWord(cameras.length, "camera")} live${offline.length ? ` · ${offline.join(", ")} offline` : ""}`;
  return { live, total: cameras.length, offline, text };
}

/**
 * The pictures the card draws and the route each is loaded from. Pure. Nothing is drawn in Observer mode; a sample draws
 * its rows with no route, so it asks for no picture; Live lists the first four cameras in the security order.
 */
export function houseTiles(a: { cameras: HouseCamera[]; events: HouseEvent[]; now: number; live: boolean; observer: boolean; sample: boolean }): Tile[] {
  if (a.observer) return [];
  if (a.live) {
    return a.cameras.slice(0, 4).map((c) => ({
      key: "live-" + c.id, kind: "frame", camera: c.name, cameraId: c.id, what: c.state === "live" ? "Live" : "No frame", at: null, reason: null,
      path: !a.sample && c.state === "live" ? c.id : null, state: c.state, icon: Cctv,
    }));
  }
  return pickDetections(a.events, a.cameras, a.now).map(({ d, reason }) => ({
    key: d.id, kind: "snapshot", camera: d.camera, cameraId: d.cameraId, what: cap(shownAs(d)), at: d.start, reason,
    path: !a.sample && d.hasSnapshot ? `/api/homesecurity/snapshot?event=${encodeURIComponent(d.id)}` : null,
    state: cameraOf(d, a.cameras)?.state ?? null, icon: ICON[d.label.toLowerCase()] ?? CircleDot,
  }));
}

/** The picture area of one tile: the picture when it loaded, else a placeholder that names the camera. */
function Frame({ tile, src, failed, onFail }: { tile: Tile; src: string | null; failed: boolean; onFail: () => void }) {
  const Icon = tile.icon;
  return src && !failed ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={`${tile.what} on ${tile.camera}`} onError={onFail} className="absolute inset-0 w-full h-full object-cover" />
  ) : (
    <div data-placeholder={tile.camera} className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-pewter" style={{ background: "var(--surface-1)" }}>
      <Icon className="w-5 h-5" strokeWidth={1.4} aria-hidden />
      <span className="text-[12px] font-semibold text-ash max-w-full px-2 truncate">{tile.camera}</span>
      <span className="font-mono text-[11px]">{tile.path === null && tile.state !== null && tile.state !== "live" ? "Not streaming" : "No picture"}</span>
    </div>
  );
}

function SnapshotPicture({ tile }: { tile: Tile }) {
  const src = useMedia(tile.path);
  const [failed, setFailed] = useState(false);
  return <Frame tile={tile} src={src} failed={failed} onFail={() => setFailed(true)} />;
}

function LivePicture({ tile }: { tile: Tile }) {
  const frame = useFrame(tile.cameraId, tile.path !== null);
  const [failed, setFailed] = useState(false);
  return <Frame tile={tile} src={frame.data?.image ?? null} failed={failed} onFail={() => setFailed(true)} />;
}

const REASON: Record<PickReason, { text: string; color: string }> = {
  suspicious: { text: "Suspicious", color: "var(--warn)" },
  animal: { text: "Animal", color: SERIES[4] },
  person: { text: "Person", color: SERIES[3] },
};

function TileView({ tile, now }: { tile: Tile; now: number }) {
  return (
    <li className="min-w-0">
      <Link href={LINK} data-tile={tile.key} data-picture={tile.path ?? ""} data-kind={tile.kind} title={`${tile.what} · ${tile.camera}`}
        className="relative block overflow-hidden rounded-md" style={{ aspectRatio: "16 / 9", background: "var(--surface-1)", boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
        {tile.kind === "frame" ? <LivePicture tile={tile} /> : <SnapshotPicture tile={tile} />}
        {tile.reason === "suspicious" && <span className="absolute top-1.5 left-1.5"><Capsule color={REASON.suspicious.color}>{REASON.suspicious.text}</Capsule></span>}
        {tile.kind === "frame" && <span className="absolute top-1.5 left-1.5"><Capsule color="var(--ok)"><Radio className="w-3 h-3" strokeWidth={2} aria-hidden />Live</Capsule></span>}
        <span className="absolute inset-x-0 bottom-0 flex flex-col px-2 pt-4 pb-1 min-w-0" style={{ background: "linear-gradient(to top, color-mix(in srgb, var(--abyss) 90%, transparent), transparent)" }}>
          <span className="text-[12.5px] font-semibold text-halo truncate">{tile.camera}</span>
          {tile.at && <span className="font-mono text-[11px] text-ash truncate" title={fmtClock(tile.at)}>{tile.what} · {ago(tile.at, now)}</span>}
        </span>
      </Link>
    </li>
  );
}

export interface HouseViewProps {
  data: HouseStatus | null; error?: boolean; pending?: boolean; observer: boolean; live: boolean; onLive?: (on: boolean) => void; now: number; className?: string;
}

/** The card from its inputs: the state is held by HouseCard, so a test draws every state from props. */
export function HouseView({ data, error = false, pending = false, observer, live, onLive, now, className }: HouseViewProps) {
  const sample = data ? sampleOf(data) : null;
  const head = (actions?: React.ReactNode) => (
    <SectionHead title="House" icon={Cctv} accent={HOUSE_ACCENT} actions={<>{sample && <SampleMark sample={sample} compact />}{actions}</>} />
  );
  const shell = (children: React.ReactNode, actions?: React.ReactNode) => (
    <Section name="house" accent={HOUSE_ACCENT} id="today-house" sampled={!!sample} className={className}>{head(actions)}{children}</Section>
  );
  if (!data) {
    if (error) return shell(<FeedFailed feed="Cameras" />);
    return shell(<div className="text-ash text-[14px]">{pending ? "Reading the cameras…" : "No camera status yet."}</div>);
  }
  if (notSetUp(data)) {
    return shell(<div className="text-ash text-[14px]">{data.reason ?? "No cameras set up. They appear here once a camera recorder is connected to Pulse."}</div>);
  }
  const cameras = data.cameras ?? [];
  const line = cameraLine(cameras);
  const tiles = houseTiles({ cameras, events: data.events ?? [], now, live, observer, sample: !!sample });
  const canLive = !observer && !sample && cameras.length > 0;
  return shell(
    <>
      <div data-camera-line className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] min-w-0">
        <Dot color={cameras.length > 0 && line.live === line.total ? "var(--ok)" : "var(--warn)"} />
        <span className="text-bone font-semibold">{cameras.length === 0 ? "No cameras" : line.text}</span>
      </div>
      {observer ? (
        <div data-pictures-hidden className="flex items-center gap-2 text-[13px] text-ash"><VideoOff className="w-4 h-4 shrink-0" strokeWidth={1.6} aria-hidden />Pictures hidden while observer mode is on.</div>
      ) : tiles.length > 0 ? (
        <ul className="grid grid-cols-2 gap-2 min-w-0" data-tiles={live ? "live" : "detections"}>{tiles.map((t) => <TileView key={t.key} tile={t} now={now} />)}</ul>
      ) : (
        <div className="text-ash text-[14px]">{live ? "No cameras to show." : "Nothing worth a look from the cameras in the last 24 hours."}</div>
      )}
    </>,
    <>
      {canLive && (
        <button type="button" data-live-control aria-pressed={live} onClick={() => onLive?.(!live)} title={live ? "Back to the detections" : "Show a live still from each camera"}
          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-px text-[12px] font-semibold border cursor-pointer"
          style={{ color: live ? "var(--ok)" : "var(--ash)", borderColor: live ? "var(--ok)" : "var(--line-2)" }}>
          <Radio className="w-3 h-3" strokeWidth={2} aria-hidden />Live
        </button>
      )}
      <Link href={LINK} className="text-[12.5px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)]">Cameras</Link>
    </>,
  );
}

/** Today's House card. Absent when the home security module is off; Live is off on every load. */
export function HouseCard({ className }: { className?: string }) {
  const modules = useApi<{ modules?: Record<string, boolean> } | null>("/api/config/modules");
  const off = modules.data?.modules?.homesecurity === false;
  const status = useApi<HouseStatus>(off ? null : "/api/homesecurity", { refetchInterval: HOUSE_POLL_MS });
  const { observerMode } = useObserverMode();
  const [live, setLive] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000); // not-data: clock tick for the ages and the 24-hour window
    return () => clearInterval(t);
  }, []);
  // Observer mode ends Live: when it goes off again the card is back on detections and he asks again.
  useEffect(() => { if (observerMode) setLive(false); }, [observerMode]);
  if (off) return null;
  return <HouseView data={status.data ?? null} error={status.isError} pending={status.isPending} observer={observerMode} live={live} onLive={setLive} now={now} className={className} />;
}

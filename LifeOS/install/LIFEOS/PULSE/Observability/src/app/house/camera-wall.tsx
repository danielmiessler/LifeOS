"use client";

/**
 * The camera wall and the detections gallery on /house (Pulse ISA F33, ISC-696..700, ISC-703, ISC-708, ISC-709). Reads /api/homesecurity
 * (modules/homesecurity.ts), frames from /api/homesecurity/frame, and each detection's snapshot and clip. Holds no data of
 * its own. The verdict reads "Watching" only while the module says the recorder is running, never a green "secure".
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Play, Cat, Car, User, Dog } from "lucide-react";
import { useQueryClient, keepPreviousData } from "@tanstack/react-query";
import { Cctv, Lock, WifiOff, Cloud, Radio, CircleDot, Film, PowerOff, ShieldAlert, PawPrint, ListFilter, X, ChevronDown } from "lucide-react";
import { Panel, PanelHeader, Pill, EmptyState } from "@/components/ui/chrome";
import { ApiError, invalidateApi, useApi } from "@/lib/api";
import { PREVIEW, useFrame, useMedia } from "@/lib/camera-media";
import { notSetUp, own, sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { fmtClock } from "@/lib/time";
import { SERIES } from "@/lib/halo-series";
import { BAD, GOOD, QUIET, WARN, BarRow, Donut, Legend, QuietState, Region } from "@/app/atlas/atlasMarks";
import { tint } from "@/app/work/workPalette";
import { groupDetections, filterDetections, countBy, shownAs, categoryOf, windowStart, NO_FILTER, WINDOWS, WINDOW_LABEL, CATEGORY_LABEL, type DetectionCategory, type DetectionFilter, type DetectionWindow } from "@/lib/detection-groups";

type CameraState = "live" | "login" | "rtsp-off" | "offline" | "cloud";
interface Camera {
  id: string; name: string; model: string; state: CameraState;
  /** Where the camera is mounted, as the camera table names it ("outdoor", "door", ...); any word is drawn as written. */
  placement: string;
  stream: { width: number; height: number; codec: string } | null; lastFrameAt: string | null;
  recording: { fps: number; detectFps: number } | null;
}
interface Detection { id: string; cameraId: string | null; camera: string; label: string; name: string | null; score: number | null; start: string; end: string | null; hasSnapshot: boolean; hasClip: boolean; suspicious?: "door" | "prowler" | null }
/** `kinds`: the other things a detection can be marked as (dog, possum, car…), listed by the module once it takes them. */
interface Known { people: string[]; cats: string[]; kinds?: string[] }
const NO_KNOWN: Known = { people: [], cats: [] };
interface Status {
  generatedAt: string; cameras: Camera[];
  /** false when no camera recorder is set up on this install; `reason` then says so in plain words. */
  configured?: boolean; reason?: string;
  counts: { total: number; live: number; login: number; rtspOff: number; offline: number; cloud: number };
  recorder: { running: boolean; name: string | null; note: string; statsAt: string | null; inferenceMs: number | null; cameras: Record<string, { fps: number; detectFps: number }> };
  events: Detection[]; errors: Record<string, string>; known?: Known;
}

const STATE: Record<CameraState, { label: string; color: string; icon: typeof Lock; hint: string }> = {
  live: { label: "Streaming", color: "var(--ok)", icon: Radio, hint: "Login stored, frames flowing" },
  login: { label: "Login needed", color: "var(--warn)", icon: Lock, hint: "RTSP is on; the camera's login is kept in the camera's own app" },
  "rtsp-off": { label: "RTSP off", color: "var(--err)", icon: PowerOff, hint: "Turn on the local RTSP preview in the camera's own app" },
  offline: { label: "No answer", color: "var(--err)", icon: WifiOff, hint: "The camera did not answer on the network" },
  cloud: { label: "Cloud only", color: "var(--ink-3)", icon: Cloud, hint: "This camera has no local stream to read" },
};

function ago(iso: string | null, now: number): string {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
}

const LABEL_ICON: Record<string, typeof User> = { person: User, car: Car, cat: Cat, dog: Dog };
const GROUP_ICON: Record<DetectionCategory, typeof User> = { security: ShieldAlert, animals: PawPrint, other: CircleDot };
/** The gallery opens on the last week: a useful span that stays a small read as the record grows toward a year. */
const START: DetectionFilter = { ...NO_FILTER, window: "week" };
const PER_GROUP = 8;
const PAGE = 24;

const FIRST = /^[A-Z][A-Za-z-]{0,23}$/;
const MENU_WIDTH = 300;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** What the recorder did with a correction, in one plain line. */
function savedNote(j: { face?: string; dataset?: string }): string {
  if (j.face === "learned") return "Saved. The recorder learned this face.";
  if (typeof j.face === "string" && j.face.startsWith("not learned: ")) return `Saved. Face not learned: ${j.face.slice(13)}.`;
  if (j.dataset) return "Saved. Added to the cat pictures.";
  return "Saved.";
}
function MenuGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-ink-3">{title}</div>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}
/**
 * The correction menu (Pulse ISC-831, recorder ISA C1): says what a detection really is. It opens where the picture was
 * right-clicked, or under the card's Fix button on a touch screen, and stays inside the screen. A person (known or a new
 * first name), a cat (a known one or another), and once the module lists them another kind of thing or nothing at all.
 * The recorder learns the face or the cat from this detection, and what the detection was marked before is kept as a miss.
 */
function CorrectMenu({ d, known, at, trigger, onClose }: { d: Detection; known: Known; at: { x: number; y: number }; trigger?: HTMLElement | null; onClose: () => void }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxH: number } | null>(null);
  // The keyboard goes back to the button that opened the menu when the menu is closed on purpose (Escape, the X, a save),
  // never when a press somewhere else closed it: that press chose where the keyboard goes.
  const giveBack = useRef(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [other, setOther] = useState("");
  // Kept inside what is actually visible: on a phone the keyboard shrinks that, and a status line makes the menu taller.
  const place = useCallback(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const vv = window.visualViewport;
    const top0 = vv?.offsetTop ?? 0, tall = vv?.height ?? window.innerHeight;
    // Never taller than what is visible, so with a phone keyboard up the menu scrolls inside itself instead of hiding its last lines.
    const maxH = Math.max(120, Math.floor(tall - 16));
    const next = { left: Math.max(8, Math.min(at.x, window.innerWidth - r.width - 8)), top: Math.max(top0 + 8, Math.min(at.y, top0 + tall - Math.min(r.height, maxH) - 8)), maxH };
    setPos((p) => (p && p.left === next.left && p.top === next.top && p.maxH === next.maxH ? p : next));
  }, [at.x, at.y]);
  useLayoutEffect(place, [place, busy, done, err]);
  useEffect(() => {
    const vv = window.visualViewport;
    vv?.addEventListener("resize", place); vv?.addEventListener("scroll", place);
    return () => { vv?.removeEventListener("resize", place); vv?.removeEventListener("scroll", place); };
  }, [place]);
  const placed = pos !== null;
  // Once it is placed and visible the keyboard lands on the menu itself, never on a choice: a choice teaches the recorder,
  // so it takes a Tab and then a press, not one stray Enter.
  useEffect(() => { if (placed) ref.current?.focus({ preventScroll: true }); }, [placed]);
  useEffect(() => {
    // A press on the button that opened it is that button's to handle: it closes the menu, where this would reopen it.
    const away = (e: Event) => { const t = e.target as Node; if (!ref.current?.contains(t) && !trigger?.contains(t)) { giveBack.current = false; onClose(); } };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key);
    // Scrolling and resizing leave it open: on a phone the keyboard does both when the name field takes focus.
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key); };
  }, [onClose, trigger]);
  // When it closes, the keyboard goes back to the button that opened it.
  useEffect(() => () => { if (giveBack.current && trigger?.isConnected) trigger.focus({ preventScroll: true }); }, [trigger]);
  useEffect(() => { if (!done) return; const t = setTimeout(onClose, 1400); return () => clearTimeout(t); }, [done, onClose]);
  const send = async (name: string) => {
    setBusy(true); setErr(null);
    try {
      const r = await fetch("/api/homesecurity/label", { method: "POST", headers: { "content-type": "application/json", ...PREVIEW }, body: JSON.stringify({ event: d.id, name }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) { setErr(j.error ?? "Not saved"); return; }
      await invalidateApi(qc, "/api/homesecurity");
      setDone(savedNote(j));
    } catch { setErr("Not saved"); } finally { setBusy(false); }
  };
  const now = shownAs(d);
  const kinds = (known.kinds ?? []).filter((k) => k !== "cat");
  const chip = (value: string, text: string, warn = false) => {
    const on = now === value;
    return (
      <button key={value} type="button" aria-pressed={on} disabled={busy || !!done} onClick={() => void send(value)} data-correct-option={value}
        className="h-7 px-2.5 rounded-full text-[12.5px] font-semibold disabled:opacity-40 hover:brightness-125"
        style={{ color: warn ? "var(--warn)" : "var(--ink-1)", background: on ? "var(--surface-3)" : "var(--surface-2)", border: `1px solid ${on ? "var(--line-3)" : "var(--line-2)"}` }}>
        {text}
      </button>
    );
  };
  return createPortal(
    <div ref={ref} role="dialog" tabIndex={-1} aria-label={`Correct the ${d.label} detection from ${d.camera}`} data-correct-menu onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
      className="fixed z-[80] rounded-xl p-3 flex flex-col gap-3 shadow-2xl outline-none"
      style={{ width: MENU_WIDTH, maxWidth: "calc(100vw - 16px)", maxHeight: pos?.maxH ?? "calc(100vh - 16px)", overflowY: "auto", left: pos?.left ?? at.x, top: pos?.top ?? at.y, visibility: pos ? "visible" : "hidden", background: "var(--raised-bg)", border: "1px solid var(--line-3)", backdropFilter: "blur(10px)" }}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-ink-1">What is this really?</div>
          <div className="text-[11.5px] text-ink-3 truncate">Marked <span className="capitalize">{now}</span> · {d.camera} · {fmtClock(d.start)}</div>
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className="text-ink-3 hover:text-ink-1 shrink-0"><X className="w-4 h-4" /></button>
      </div>
      <MenuGroup title="A person">
        {known.people.map((p) => chip(p, p))}
        <form onSubmit={(e) => { e.preventDefault(); if (FIRST.test(other.trim())) void send(other.trim()); }} className="flex gap-1.5 w-full">
          <input value={other} onChange={(e) => setOther(e.target.value.replace(/^\s+/, "").replace(/^./, (c) => c.toUpperCase()))} placeholder="Someone else (first name)" maxLength={24} aria-label="Someone else, first name"
            className="flex-1 min-w-0 h-7 px-2 rounded-md text-[12.5px] text-ink-1 placeholder:text-ink-3" style={{ background: "var(--surface-1)", border: "1px solid var(--line-2)" }} />
          <button type="submit" disabled={busy || !!done || !FIRST.test(other.trim())} className="h-7 px-2.5 rounded-md text-[12.5px] font-semibold text-ink-1 disabled:opacity-40" style={{ border: "1px solid var(--line-2)" }}>Save</button>
        </form>
      </MenuGroup>
      <MenuGroup title="A cat">
        {known.cats.map((c) => chip(c, c))}
        {chip("cat", "Another cat")}
      </MenuGroup>
      {kinds.length > 0 && (
        <MenuGroup title="Something else">
          {kinds.map((k) => chip(k, k === "person" ? "A stranger" : cap(k)))}
        </MenuGroup>
      )}
      {(kinds.length > 0 || (d.label === "person" && d.name)) && (
        <div className="flex flex-wrap gap-1.5 pt-2.5" style={{ borderTop: "1px solid var(--line-1)" }}>
          {kinds.length > 0 && chip("nothing", "Nothing there", true)}
          {d.label === "person" && d.name && chip("unknown", `Not ${d.name}`, true)}
        </div>
      )}
      {!busy && !done && !err && <span className="text-[11.5px] text-ink-3">The recorder learns from your answer.</span>}
      {busy && <span className="text-[11.5px] text-ink-3">Teaching the recorder…</span>}
      {done && <span role="status" className="text-[11.5px]" style={{ color: "var(--ok)" }}>{done}</span>}
      {err && <span role="alert" className="text-[11.5px]" style={{ color: "var(--warn)" }}>{err}</span>}
    </div>,
    document.body,
  );
}

type OpenMenu = (d: Detection, at: { x: number; y: number }, trigger?: HTMLElement) => void;
function DetectionCard({ d, now, onCamera, onCorrect, correcting = false }: { d: Detection; now: number; onCamera?: (camera: string) => void; onCorrect: OpenMenu; correcting?: boolean }) {
  const snap = useMedia(d.hasSnapshot ? `/api/homesecurity/snapshot?event=${encodeURIComponent(d.id)}` : null);
  const [play, setPlay] = useState(false);
  const clip = useMedia(play && d.hasClip ? `/api/homesecurity/clip?event=${encodeURIComponent(d.id)}` : null);
  const Icon = LABEL_ICON[d.label] ?? CircleDot;
  const unnamed = !d.name && (d.label === "person" || d.label === "cat");
  return (
    <li className="rounded-xl overflow-hidden min-w-0" style={{ background: "var(--surface-2)", border: `1px solid ${correcting ? "var(--line-3)" : "var(--line-1)"}` }} data-detection={d.id}
      onContextMenu={(e) => { e.preventDefault(); onCorrect(d, { x: e.clientX, y: e.clientY }); }}>
      <div className="relative" style={{ aspectRatio: "16 / 9", background: "var(--surface-1)" }} title="Right-click to say what this really is">
        {play && clip ? (
          <video src={clip} controls autoPlay playsInline className="absolute inset-0 w-full h-full object-cover rounded-t-xl" />
        ) : snap ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={snap} alt={`${d.label} on ${d.camera}`} className="absolute inset-0 w-full h-full object-cover rounded-t-xl" />
        ) : (
          <div className="hs-static absolute inset-0 flex items-center justify-center rounded-t-xl"><Icon className="w-6 h-6 text-ink-3" strokeWidth={1.4} /></div>
        )}
        {d.hasClip && !play && (
          <button type="button" onClick={() => setPlay(true)} aria-label={`Play the ${d.label} clip from ${d.camera}`}
            className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-mono text-[11px] text-ink-1"
            style={{ background: "color-mix(in srgb, var(--abyss) 72%, transparent)", border: "1px solid var(--line-2)" }}><Play className="w-3 h-3" />Clip</button>
        )}
        {play && !clip && <span className="absolute inset-0 flex items-center justify-center font-mono text-[11px] text-ink-3">Loading clip…</span>}
      </div>
      <div className="px-3 py-2 flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-1 min-w-0">
        <Icon className="w-4 h-4 shrink-0" strokeWidth={1.6} style={{ color: d.label === "person" ? "var(--warn)" : "var(--ink-2)" }} />
        <span className="shrink-0 whitespace-nowrap text-[13px] font-semibold text-ink-1 capitalize" data-shown={shownAs(d)} title={shownAs(d)}>{shownAs(d)}</span>
        {d.name && <span className="text-[11.5px] text-ink-3 shrink-0 hidden sm:inline">{d.label}</span>}
        {/* The camera takes the row's free space and is cut only when there is none; the label beside it never breaks, so
            no word is cut or pushed under the card's edge (F73 round 4: "Bi…", a clipped "Garden"). */}
        {onCamera ? <button type="button" onClick={() => onCamera(d.camera)} title={`Only ${d.camera}`} className="flex-1 min-w-0 text-left whitespace-nowrap truncate text-[12px] text-ink-3 hover:text-ink-1">· {d.camera}</button> : <span className="flex-1 min-w-0 whitespace-nowrap truncate text-[12px] text-ink-3">· {d.camera}</span>}
        <span className="ml-auto font-mono text-[11px] text-ink-3 shrink-0">{fmtClock(d.start)} · {ago(d.start, now)}</span>
        <button type="button" aria-haspopup="dialog" aria-expanded={correcting} data-name-button title="Say what this really is"
          onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onCorrect(d, { x: r.right - MENU_WIDTH, y: r.bottom + 6 }, e.currentTarget); }}
          className="shrink-0 h-6 px-2 rounded-full text-[11.5px] font-semibold text-ink-2 hover:text-ink-1" style={{ border: "1px solid var(--line-2)" }}>{unnamed ? "Who?" : "Fix"}</button>
      </div>
    </li>
  );
}

/** Four L-shaped corner marks over a feed. */
function Brackets() {
  const c = "absolute w-5 h-5 pointer-events-none";
  const s = { borderColor: "var(--ink-2)" } as const;
  return (
    <>
      <span className={c + " top-3 left-3 border-t border-l"} style={s} />
      <span className={c + " top-3 right-3 border-t border-r"} style={s} />
      <span className={c + " bottom-3 left-3 border-b border-l"} style={s} />
      <span className={c + " bottom-3 right-3 border-b border-r"} style={s} />
    </>
  );
}

function Chip({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <span className={"absolute inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-mono text-[11px] tracking-[0.04em] text-ink-1 " + className}
      style={{ background: "color-mix(in srgb, var(--abyss) 72%, transparent)", border: "1px solid var(--line-2)", backdropFilter: "blur(6px)" }}>
      {children}
    </span>
  );
}

function Feed({ camera, now, sampled = false }: { camera: Camera | null; now: number; sampled?: boolean }) {
  // A sample camera has no stream behind it, so no frame is asked for.
  const frame = useFrame(camera?.id ?? null, camera?.state === "live" && !sampled);
  const st = camera ? STATE[camera.state] : null;
  return (
    <div className="hs-feed relative w-full overflow-hidden rounded-2xl" style={{ aspectRatio: camera?.stream ? camera.stream.width + " / " + camera.stream.height : "16 / 9", background: "var(--surface-1)", border: "1px solid var(--line-2)", boxShadow: "0 0 60px -36px var(--warn)" }}>
      {frame.data?.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={frame.data.image} alt={`${camera?.name} camera`} className="absolute inset-0 w-full h-full object-cover rounded-2xl" />
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-ink-3">
          {st ? <st.icon className="w-8 h-8" strokeWidth={1.3} style={{ color: st.color }} /> : <Cctv className="w-8 h-8" strokeWidth={1.3} />}
          <span className="font-mono text-[12px] tracking-[0.12em] uppercase">{camera?.state === "live" ? (sampled ? "Sample camera · no feed" : frame.isError ? "No frame from this camera" : "Pulling a frame…") : st?.hint ?? "No camera selected"}</span>
        </div>
      )}
      <div className="hs-scan absolute inset-0 pointer-events-none rounded-2xl" />
      <Brackets />
      {camera && (
        <Chip className="top-4 left-4">
          <span className={"w-1.5 h-1.5 rounded-full" + (camera.state === "live" ? " hs-blink" : "")} style={{ background: st!.color }} />
          {camera.state === "live" ? "LIVE" : st!.label.toUpperCase()} · {camera.name.toUpperCase()}
        </Chip>
      )}
      {camera?.stream && <Chip className="top-4 right-4 hidden md:inline-flex">{camera.recording ? <><span className="w-1.5 h-1.5 rounded-full hs-blink" style={{ background: "var(--err)" }} />REC · {camera.recording.fps.toFixed(0)} FPS · </> : null}{camera.stream.width}×{camera.stream.height} · {camera.stream.codec}</Chip>}
      {frame.data && <Chip className="bottom-4 left-4">FRAME {fmtClock(frame.data.capturedAt)} · {ago(frame.data.capturedAt, now)}</Chip>}
      {camera && <Chip className="bottom-4 right-4 hidden sm:inline-flex">{camera.model.toUpperCase()}</Chip>}
    </div>
  );
}

function Thumb({ camera, selected, onSelect, sampled = false }: { camera: Camera; selected: boolean; onSelect: () => void; sampled?: boolean }) {
  const frame = useFrame(camera.id, camera.state === "live" && !sampled);
  const st = STATE[camera.state];
  return (
    <button type="button" onClick={onSelect} aria-pressed={selected}
      className="relative w-full min-w-0 overflow-hidden rounded-xl text-left transition-transform hover:-translate-y-0.5"
      style={{ aspectRatio: "16 / 9", background: "var(--surface-2)", border: `${selected ? 2 : 1}px solid ${selected ? "var(--warn)" : "var(--line-2)"}`, boxShadow: selected ? "0 0 28px -6px var(--warn)" : undefined, opacity: selected ? 1 : 0.88 }}>
      {frame.data?.image ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={frame.data.image} alt="" className="absolute inset-0 w-full h-full object-cover rounded-xl" />
      ) : (
        <div className="hs-static absolute inset-0 rounded-xl flex items-center justify-center">
          <st.icon className="w-5 h-5" strokeWidth={1.4} style={{ color: st.color }} />
        </div>
      )}
      <span className="absolute inset-x-0 bottom-0 flex items-center gap-1.5 px-2.5 py-1.5 text-[12px] font-semibold text-ink-1" style={{ background: "linear-gradient(to top, color-mix(in srgb, var(--abyss) 90%, transparent), transparent)" }}>
        <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: st.color }} />
        <span className="truncate">{camera.name}</span>
      </span>
    </button>
  );
}

/** A row of mutually exclusive choices. */
function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: { id: T; text: string; count?: number }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap sm:flex-nowrap max-w-full rounded-lg p-0.5 gap-0.5" style={{ background: "var(--surface-1)", border: "1px solid var(--line-1)" }}>
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={on} onClick={() => onChange(o.id)}
            className={"h-8 px-3 rounded-md text-[13px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors " + (on ? "text-ink-1" : "text-ink-3 hover:text-ink-1")}
            style={on ? { background: "var(--surface-3)", boxShadow: "inset 0 0 0 1px var(--line-3)" } : undefined}>
            {o.text}{typeof o.count === "number" && <span className="font-mono text-[11px] text-ink-3">{o.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

function useCameraStatus() {
  return useApi<Status>("/api/homesecurity", { refetchInterval: 15000 });
}

/** One window's detections from the recorder (ISC-710). The start is rounded to the minute so the key holds still between ticks. */
function useWindowEvents(window: DetectionWindow, now: number, enabled: boolean) {
  const since = Math.floor((windowStart(window, now) ?? 0) / 60_000) * 60_000;
  return useApi<{ since: string; events: Detection[]; truncated: boolean }>(enabled ? `/api/homesecurity/events?since=${since}` : null, { refetchInterval: 30000, placeholderData: keepPreviousData });
}

/** Each detection kind in its own theme colour, used by every mark on the wall. */
const CAT_COLOR: Record<DetectionCategory, string> = { security: WARN, animals: SERIES[4]!, other: SERIES[1]! };
const STATE_TONE: Record<CameraState, string> = { live: GOOD, login: WARN, "rtsp-off": BAD, offline: BAD, cloud: QUIET };

/** Detections per hour of the day, each hour split by kind. Pure. */
export function hourStacks(events: ReadonlyArray<{ label: string; start: string; suspicious?: "door" | "prowler" | null }>): Array<Record<DetectionCategory, number>> {
  const out = Array.from({ length: 24 }, () => ({ security: 0, animals: 0, other: 0 }));
  for (const e of events) {
    const t = new Date(e.start);
    if (Number.isNaN(t.getTime())) continue;
    out[t.getHours()]![categoryOf(e.label, e.suspicious)]++;
  }
  return out;
}

/** The day as 24 columns, one per hour, each stacked by kind; the current hour marked in the hand colour. */
function HourColumns({ hours, nowHour }: { hours: Array<Record<DetectionCategory, number>>; nowHour: number }) {
  const max = Math.max(1, ...hours.map((h) => h.security + h.animals + h.other));
  const cats: DetectionCategory[] = ["security", "animals", "other"];
  return (
    <div data-hour-columns className="flex flex-col gap-1 min-w-0" role="img" aria-label={"Today's detections by hour: " + hours.map((h, i) => i + ":00 " + (h.security + h.animals + h.other)).join(", ")}>
      <div className="flex items-end gap-[3px] h-[150px] min-w-0">
        {hours.map((h, i) => {
          const total = h.security + h.animals + h.other;
          return (
            <div key={i} title={String(i).padStart(2, "0") + ":00 · " + total + " (" + h.security + " security, " + h.animals + " animals, " + h.other + " other)"}
              className="flex-1 min-w-[3px] h-full flex flex-col justify-end rounded-t-[3px] overflow-hidden"
              style={{ background: i === nowHour ? tint("var(--hand)", 10) : tint(SERIES[1]!, 4), boxShadow: i === nowHour ? "inset 0 -2px 0 var(--hand)" : undefined }}>
              {cats.map((c) => h[c] > 0 && <span key={c} style={{ height: (h[c] / max) * 100 + "%", background: CAT_COLOR[c] }} />)}
            </div>
          );
        })}
      </div>
      <div className="flex justify-between font-mono text-[11.5px] text-pewter">
        {["00", "06", "12", "18", "24"].map((t) => <span key={t}>{t}</span>)}
      </div>
    </div>
  );
}

export function CameraWall() {
  const { data, isPending, isError, error } = useCameraStatus();
  const [now, setNow] = useState(() => Date.now());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<DetectionFilter>(START);
  const [shown, setShown] = useState(PAGE);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000); // not-data: clock tick for relative ages and time windows
    return () => clearInterval(t);
  }, []);
  useEffect(() => setShown(PAGE), [filter]);
  // Security order, most critical first, as the camera table in the USER config lists them (ISC-714); a down camera keeps its place.
  const cameras = useMemo(() => data?.cameras ?? [], [data]);
  const selected = cameras.find((c) => c.id === selectedId) ?? cameras.find((c) => c.state === "live") ?? cameras[0] ?? null;
  const known0 = data?.known ?? NO_KNOWN;
  // The detections routes are asked only once the camera service has answered with cameras: a machine without it is not
  // polled. A wall drawn from the shipped sample asks for nothing; its detections are the sample's own (Pulse ISA F67).
  const sample = sampleOf(data);
  const serving = !!data && data.configured !== false && !sample;
  const win = useWindowEvents(filter.window, now, serving);
  const todayQ = useWindowEvents("today", now, serving);
  const events = sample ? data?.events ?? [] : win.data?.events ?? [];
  const today = filterDetections(todayQ.data?.events ?? data?.events ?? [], { ...NO_FILTER, window: "today" }, now);
  const todayBy = (cat: DetectionCategory) => today.filter((e) => categoryOf(e.label, e.suspicious) === cat).length;
  const lastPerson = (data?.events ?? []).filter((e) => e.label === "person" && !(e.name && known0.people.includes(e.name))).sort((a, b) => Date.parse(b.start) - Date.parse(a.start))[0] ?? null;
  const onSelectedToday = selected ? today.filter((e) => e.camera === selected.name).length : 0;

  const matches = filterDetections(events, filter, now);
  const catCounts = filterDetections(events, filter, now, "category");
  const labelCounts = countBy(filterDetections(events, filter, now, "labels"), shownAs);
  const known = data?.known ?? NO_KNOWN;
  // One correction menu for the whole wall, held here and not in the card: a correction can move its card to another group
  // or out of the filter, and the menu has to outlive that to say what the recorder did with the answer.
  const [menu, setMenu] = useState<{ d: Detection; at: { x: number; y: number }; trigger?: HTMLElement } | null>(null);
  const openMenu = useCallback<OpenMenu>((d, at, trigger) => setMenu((m) => (trigger && m?.trigger === trigger ? null : { d, at, trigger })), []);
  const closeMenu = useCallback(() => setMenu(null), []);
  const cameraCounts = new Map(countBy(filterDetections(events, filter, now, "camera"), (e) => e.camera));
  const filtered = filter.category !== "all" || filter.labels.length > 0 || !!filter.camera;
  const oldest = events.length ? events.reduce((m, e) => (Date.parse(e.start) < Date.parse(m.start) ? e : m)) : null;
  const windowNote = `${WINDOW_LABEL[filter.window] === "All" ? "all kept" : WINDOW_LABEL[filter.window].toLowerCase()}${win.data?.truncated ? ", newest 2000" : ""}`;
  const set = (patch: Partial<DetectionFilter>, scroll = false) => {
    setFilter((f) => ({ ...f, ...patch }));
    if (scroll) document.getElementById("detections")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const toggleLabel = (l: string) => set({ labels: filter.labels.includes(l) ? filter.labels.filter((x) => x !== l) : [...filter.labels, l] });

  if (isPending && !data) {
    return <section id="cameras" className="scroll-mt-24"><Panel><PanelHeader title="Cameras" icon={Cctv} meta="probing…" /></Panel></section>;
  }
  // A route that is not there (404) or a recorder never set up is an invitation, not a fault; only a failed read of one that exists is "unavailable".
  if (notSetUp(data) || (isError && error instanceof ApiError && error.status === 404)) {
    return <section id="cameras" className="scroll-mt-24"><Panel><PanelHeader title="Cameras" icon={Cctv} /><EmptyState icon={Cctv} title="No cameras set up" hint={data?.reason ?? "Cameras and their detections appear here once a camera recorder is connected to Pulse."} /></Panel></section>;
  }
  if (isError || !data) {
    return <section id="cameras" className="scroll-mt-24"><Panel><PanelHeader title="Cameras" icon={Cctv} /><EmptyState icon={Cctv} title="Cameras unavailable" hint="The camera service did not answer. Reloading the page asks again." /></Panel></section>;
  }
  const c = data.counts;
  const watching = data.recorder.running;
  const recordingCount = cameras.filter((x) => x.recording && x.recording.fps > 0).length;

  return (
    <section id="cameras" aria-label="Cameras" className="flex flex-col gap-5 min-w-0 scroll-mt-24">
      <style>{`
        .hs-scan { background: repeating-linear-gradient(to bottom, rgba(255,255,255,0.025) 0 1px, transparent 1px 3px); mix-blend-mode: overlay; }
        .hs-static { background: radial-gradient(120% 90% at 50% 40%, var(--surface-3), var(--surface-1)); }
        .hs-blink { animation: hs-blink 1.6s ease-in-out infinite; box-shadow: 0 0 8px currentColor; }
        @keyframes hs-blink { 0%,100% { opacity: 1 } 50% { opacity: 0.25 } }
        @media (prefers-reduced-motion: reduce) { .hs-blink { animation: none } }
      `}</style>

      {/* ── Header: one line of status replaces the old ring, pipeline and stat strip ── */}
      <div className="flex items-end justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2.5 text-[24px] font-semibold tracking-[-0.02em] text-ink-1"><Cctv className="w-6 h-6" strokeWidth={1.6} />Cameras</h2>
          <p className="mt-1 text-[13.5px] text-ink-3">Local RTSP, recorded locally, no vendor cloud · status read {ago(data.generatedAt, now)}</p>
          {sample && <div className="mt-2 min-w-0"><SampleMark sample={sample} /></div>}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Pill dim={watching ? "ok" : "warn"}>{watching ? "Watching" : "Not watching"}</Pill>
          <Pill dim={c.live ? "ok" : "neutral"}>{c.live}/{c.total} live</Pill>
          <Pill dim={watching && recordingCount ? "ok" : "warn"}>{recordingCount} recording</Pill>
          {typeof data.recorder.inferenceMs === "number" && watching && <Pill dim="neutral">Detect {data.recorder.inferenceMs.toFixed(0)} ms</Pill>}
          {c.login > 0 && <Pill dim="warn">{c.login} need a login</Pill>}
          {(c.rtspOff + c.offline) > 0 && <Pill dim="err">{c.rtspOff + c.offline} off or silent</Pill>}
        </div>
      </div>

      {/* ── The one camera list: a grid of live tiles (ISC-704, ISC-708) ── */}
      <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-2 min-w-0" role="list" aria-label="Camera grid" data-camera-grid>
        {cameras.map((cam) => <Thumb key={cam.id} camera={cam} selected={cam.id === selected?.id} onSelect={() => setSelectedId(cam.id)} sampled={!!sample} />)}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 min-w-0">
        <div className="xl:col-span-8 min-w-0">
          <Feed camera={selected} now={now} sampled={!!sample} />
        </div>

        {/* ── Today: the verdict and the counts, each a shortcut into the gallery ── */}
        <Panel variant="crystal" className="xl:col-span-4 min-w-0 flex flex-col gap-5 relative overflow-hidden" style={{ backgroundImage: "linear-gradient(160deg, " + tint(watching ? GOOD : WARN, 9) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(watching ? GOOD : WARN, 20) }}>
          <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + (watching ? GOOD : WARN) + ", transparent)" }} />
          <div>
            <div className="font-mono text-[11px] tracking-[0.18em] uppercase text-ink-3">Watch status</div>
            <div className="mt-1.5 text-[30px] leading-none font-semibold tracking-[-0.02em]" style={{ color: watching ? "var(--ok)" : "var(--warn)" }}>{watching ? "Watching" : "Not watching"}</div>
            <p className="mt-2.5 text-[13.5px] leading-relaxed text-ink-2">{data.recorder.note}</p>
          </div>
          <div>
            <div className="font-mono text-[11px] tracking-[0.18em] uppercase text-ink-3 mb-2">Today · {today.length} detections</div>
            <div className="grid grid-cols-3 gap-2">
              {(["security", "animals", "other"] as DetectionCategory[]).map((cat) => {
                const Icon = GROUP_ICON[cat];
                return (
                  <button key={cat} type="button" onClick={() => set({ ...NO_FILTER, category: cat, window: "today" }, true)} data-today={cat}
                    className="rounded-xl px-3 py-2.5 text-left transition-colors min-w-0"
                    style={{ background: "linear-gradient(140deg, " + tint(CAT_COLOR[cat], 14) + ", " + tint(CAT_COLOR[cat], 2) + " 80%)", boxShadow: "inset 0 0 0 1px " + tint(CAT_COLOR[cat], 28) }}>
                    <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: CAT_COLOR[cat] }}><Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} />{CATEGORY_LABEL[cat]}</div>
                    <div className="mt-1 text-[26px] leading-none font-light tabular-nums" style={{ color: todayBy(cat) ? CAT_COLOR[cat] : "var(--pewter)" }}>{todayBy(cat)}</div>
                  </button>
                );
              })}
            </div>
          </div>
          <dl className="flex flex-col gap-2 text-[13.5px]">
            <div className="flex justify-between gap-3"><dt className="text-ink-3">Last unknown person</dt><dd className="text-ink-1 text-right truncate">{lastPerson ? `${lastPerson.camera} · ${fmtClock(lastPerson.start)} · ${ago(lastPerson.start, now)}` : "None recent"}</dd></div>
            {selected && (
              <div className="flex justify-between gap-3 items-center"><dt className="text-ink-3 truncate">On {selected.name} today</dt>
                <dd><button type="button" onClick={() => set({ ...NO_FILTER, camera: selected.name, window: "today" }, true)} disabled={!onSelectedToday} data-on-camera
                  className="font-semibold text-ink-1 hover:underline disabled:text-ink-3 disabled:no-underline">{onSelectedToday} {onSelectedToday === 1 ? "detection" : "detections"}{onSelectedToday ? " →" : ""}</button></dd></div>
            )}
          </dl>
          <div className="flex flex-col gap-2 min-w-0" data-camera-state>
            <div className="font-mono text-[11px] tracking-[0.18em] uppercase text-ink-3">Camera state · {c.live} of {c.total} streaming</div>
{(() => {
            const parts = (Object.keys(STATE) as CameraState[]).map((s) => ({ key: s, label: STATE[s].label.toLowerCase(), value: cameras.filter((x) => x.state === s).length, color: STATE_TONE[s] })).filter((p) => p.value > 0);
            return (
              <div className="flex flex-col sm:flex-row items-center gap-5 min-w-0">
                <Donut parts={parts} name="camera-state" size={120} centre={c.live + "/" + c.total} sub="streaming" label={parts.map((p) => p.label + " " + p.value).join(", ")} />
                <div className="flex flex-col gap-1.5 min-w-0 flex-1 w-full">
                  {cameras.map((cam) => (
                    <button key={cam.id} type="button" onClick={() => setSelectedId(cam.id)} title={cam.name + ": " + STATE[cam.state].label + " · " + STATE[cam.state].hint}
                      className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 text-[12.5px] text-left min-w-0 rounded hover:bg-[color:var(--surface-1)]">
                      <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: STATE_TONE[cam.state] }} />
                      <span className={"truncate min-w-0 " + (cam.id === selected?.id ? "text-hand" : "text-bone")}>{cam.name}</span>
                      <span className="font-mono text-[11.5px]" style={{ color: cam.state === "live" ? "var(--pewter)" : STATE_TONE[cam.state] }}>{cam.state === "live" ? (cam.recording ? cam.recording.fps + " fps" : "live") : STATE[cam.state].label.toLowerCase()}</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
          </div>
        </Panel>
      </div>

      {/* ── The cameras' state, today's detections by hour, and the week by camera and kind, drawn ── */}
      <div data-band="security-overview" className="grid gap-5 grid-cols-1 lg:grid-cols-2 min-w-0">
        <Region name="today-by-hour" accent={todayBy("security") > 0 ? WARN : SERIES[1]!} icon={<CircleDot size={15} />} title="Today by hour" meta={today.length + " detections"}>
          {today.length === 0
            ? <QuietState title="Nothing detected today yet" body={watching ? "Each hour's detections draw here as the recorder sees them." : "Detections draw here once the recorder is running."} />
            : <HourColumns hours={hourStacks(today)} nowHour={new Date(now).getHours()} />}
          <Legend parts={(["security", "animals", "other"] as DetectionCategory[]).map((k) => ({ key: k, label: CATEGORY_LABEL[k].toLowerCase(), value: todayBy(k), color: CAT_COLOR[k] }))} />
          {lastPerson && <p className="text-[12.5px] text-pewter">Last unknown person: <span className="text-bone">{lastPerson.camera}</span> at {fmtClock(lastPerson.start)}, {ago(lastPerson.start, now)}</p>}
        </Region>
        <Region name="where-and-what" accent={SERIES[4]!} icon={<PawPrint size={15} />} title={"Where and what · " + WINDOW_LABEL[filter.window].toLowerCase()} meta={events.length + " detections"}>
          {events.length === 0
            ? <QuietState title="Nothing in this window" body="Widen the time window in the detections below." />
            : (() => {
              const byCam = [...cameraCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
              const maxC = Math.max(1, ...byCam.map(([, n]) => n));
              const labels = labelCounts.slice(0, 6);
              const maxL = Math.max(1, ...labels.map(([, n]) => n));
              return (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 min-w-0">
                  <div className="flex flex-col min-w-0">
                    <span className="text-[12.5px] font-semibold text-pewter mb-1">By camera</span>
                    {byCam.map(([cam, n], i) => <BarRow key={cam} label={cam} value={n} max={maxC} color={SERIES[[1, 4, 5, 2, 6, 3][i % 6]!]!} onClick={() => set({ camera: filter.camera === cam ? null : cam }, true)} title={"Show only " + cam + " below"} />)}
                  </div>
                  <div className="flex flex-col min-w-0">
                    <span className="text-[12.5px] font-semibold text-pewter mb-1">By what was seen</span>
                    {labels.map(([l, n]) => <BarRow key={l} label={<span className="capitalize">{l}</span>} value={n} max={maxL} color={CAT_COLOR[categoryOf(l, null)]} onClick={() => toggleLabel(l)} title={"Filter the detections below by " + l} />)}
                  </div>
                </div>
              );
            })()}
        </Region>
      </div>

      {/* ── Detections: full width, one filter bar (ISC-709) ── */}
      <div id="detections" className="min-w-0 scroll-mt-24" aria-label="Detections" role="region">
      <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={{ backgroundImage: "linear-gradient(160deg, " + tint(SERIES[5]!, 7) + ", transparent 45%)", boxShadow: "inset 0 0 0 1px " + tint(SERIES[5]!, 18) }}>
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + SERIES[5] + ", transparent)" }} />
        <PanelHeader title="Detections" icon={CircleDot}
          meta={`${filtered ? `${matches.length} of ${events.length}` : events.length} · ${windowNote}${oldest ? ` · since ${new Date(oldest.start).toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${fmtClock(oldest.start)}` : ""}${win.isFetching && !win.isPending ? " · updating" : ""}`} />
        <div className="flex flex-col gap-3 mb-5" data-detection-filters>
          <div className="flex items-center gap-3 flex-wrap">
            <Segmented label="Category" value={filter.category} onChange={(v) => set({ category: v, labels: [] })}
              options={[{ id: "all", text: "All", count: catCounts.length }, ...(["security", "animals", "other"] as DetectionCategory[]).map((cat) => ({ id: cat, text: CATEGORY_LABEL[cat], count: catCounts.filter((e) => categoryOf(e.label, e.suspicious) === cat).length }))]} />
            <Segmented<DetectionWindow> label="Time window" value={filter.window} onChange={(v) => set({ window: v })}
              options={WINDOWS.map((w) => ({ id: w, text: WINDOW_LABEL[w] }))} />
            <label className="relative inline-flex items-center">
              <span className="sr-only">Camera</span>
              <select value={filter.camera ?? ""} onChange={(e) => set({ camera: e.target.value || null })} data-camera-filter
                className="h-9 pl-3 pr-8 rounded-lg text-[13px] font-semibold text-ink-1 appearance-none cursor-pointer"
                style={{ background: "var(--surface-1)", border: `1px solid ${filter.camera ? "var(--line-3)" : "var(--line-1)"}` }}>
                <option value="">All cameras</option>
                {cameras.map((cam) => <option key={cam.id} value={cam.name}>{cam.name} ({cameraCounts.get(cam.name) ?? 0})</option>)}
              </select>
              <ChevronDown className="w-3.5 h-3.5 absolute right-2.5 pointer-events-none text-ink-3" />
            </label>
            {(filtered || filter.window !== START.window) && (
              <button type="button" onClick={() => set(START)} className="h-9 px-3 rounded-lg inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink-3 hover:text-ink-1">
                <X className="w-3.5 h-3.5" />Clear
              </button>
            )}
          </div>
          {labelCounts.length > 1 || filter.labels.length ? (
            <div className="flex items-center gap-1.5 flex-wrap" aria-label="Labels">
              <ListFilter className="w-3.5 h-3.5 text-ink-3 mr-1" />
              {labelCounts.map(([l, n]) => {
                const on = filter.labels.includes(l);
                const LIcon = LABEL_ICON[l] ?? (known.people.includes(l) ? User : known.cats.includes(l) ? Cat : CircleDot);
                return (
                  <button key={l} type="button" aria-pressed={on} onClick={() => toggleLabel(l)} data-label-chip={l}
                    className={"h-7 px-2.5 rounded-full inline-flex items-center gap-1.5 text-[12.5px] font-semibold capitalize transition-colors " + (on ? "text-ink-1" : "text-ink-2 hover:text-ink-1")}
                    style={{ background: on ? "var(--surface-3)" : "var(--surface-1)", border: `1px solid ${on ? "var(--line-3)" : "var(--line-1)"}` }}>
                    <LIcon className="w-3.5 h-3.5" strokeWidth={1.7} />{l}<span className="font-mono text-[11px] text-ink-3">{n}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {win.isPending && !sample ? (
          <p role="status" className="py-6 text-[14px] text-ink-3">Loading detections…</p>
        ) : win.isError && !sample ? (
          <EmptyState icon={Film} title="Detections unavailable" hint="The recorder did not answer for this window." />
        ) : !events.length ? (
          <EmptyState icon={Film} title={watching ? "Nothing detected in this window" : "No detections"} hint={watching ? "People, cars, animals show up here with a snapshot and a clip as the recorder sees them." : "Detections appear once the recorder is running."} />
        ) : !matches.length ? (
          <EmptyState icon={ListFilter} title="No detections match" hint="Widen the time window or clear a filter." />
        ) : filter.category === "all" && !filter.labels.length ? (
          <div className="space-y-6">
            {groupDetections(matches).map((g) => {
              const GIcon = GROUP_ICON[g.category];
              return (
                <section key={g.category} aria-label={`${g.title} detections`}>
                  <h3 className="flex items-center gap-2 mb-2.5 font-mono text-[11px] tracking-[0.16em] uppercase" style={{ color: CAT_COLOR[g.category] }}>
                    <GIcon className="w-3.5 h-3.5" strokeWidth={1.8} />{g.title}
                    <span className="text-ink-3">· {g.items.length}</span>
                    {g.items.length > PER_GROUP && <button type="button" onClick={() => set({ category: g.category })} className="ml-auto normal-case tracking-normal text-[12px] font-semibold text-ink-2 hover:text-ink-1">Show all {g.items.length} →</button>}
                  </h3>
                  <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-3">
                    {g.items.slice(0, PER_GROUP).map((d) => <DetectionCard key={d.id} d={d} now={now} onCorrect={openMenu} correcting={menu?.d.id === d.id} onCamera={(cam) => set({ camera: cam })} />)}
                  </ul>
                </section>
              );
            })}
          </div>
        ) : (
          <>
            <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-3" data-detection-gallery>
              {matches.slice(0, shown).map((d) => <DetectionCard key={d.id} d={d} now={now} onCorrect={openMenu} correcting={menu?.d.id === d.id} onCamera={(cam) => set({ camera: cam })} />)}
            </ul>
            {matches.length > shown && (
              <div className="mt-4 flex justify-center">
                <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-9 px-4 rounded-lg text-[13px] font-semibold text-ink-2 hover:text-ink-1" style={{ border: "1px solid var(--line-2)" }}>
                  Show {Math.min(PAGE, matches.length - shown)} more of {matches.length - shown}
                </button>
              </div>
            )}
          </>
        )}
      </Panel>
      </div>
      {menu && <CorrectMenu key={`${menu.d.id}:${menu.at.x}:${menu.at.y}`} d={menu.d} known={known} at={menu.at} trigger={menu.trigger} onClose={closeMenu} />}
    </section>
  );
}

/** The per-camera table, for the closed Camera details section at the foot of /house (ISC-708). */
export function CameraTable() {
  const { data } = useCameraStatus();
  const now = Date.now();
  // The recorder's view lists the reader's own cameras only: a sample's cameras stay on the wall above, under its mark
  // (Pulse ISA F67, ISC-1326), and never reach this table.
  const mine = own(data);
  const cameras = mine?.cameras ?? [];
  if (!cameras.length) return <p className="text-[13px] text-pewter">{data && !mine ? "Your recorder's own cameras list here once one is set up; the wall above shows a sample." : "No cameras to list yet."}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-left font-mono text-[10px] tracking-[0.14em] uppercase text-ink-3">
            <th className="py-2 pr-3 font-normal">Camera</th><th className="py-2 pr-3 font-normal">Model</th><th className="py-2 pr-3 font-normal hidden sm:table-cell">Where</th><th className="py-2 pr-3 font-normal">State</th><th className="py-2 pr-3 font-normal hidden sm:table-cell">Recording</th><th className="py-2 font-normal hidden sm:table-cell">Last frame</th>
          </tr>
        </thead>
        <tbody>
          {cameras.map((cam) => (
            <tr key={cam.id} className="border-t" style={{ borderColor: "var(--line-1)" }}>
              <td className="py-2 pr-3 text-ink-1 font-semibold whitespace-nowrap">{cam.name}</td>
              <td className="py-2 pr-3 text-ink-2 whitespace-nowrap">{cam.model}</td>
              <td className="py-2 pr-3 text-ink-2 capitalize hidden sm:table-cell">{cam.placement}</td>
              <td className="py-2 pr-3 whitespace-nowrap"><span className="inline-flex items-center gap-1.5" style={{ color: STATE[cam.state].color }}><span className="w-1.5 h-1.5 rounded-full" style={{ background: STATE[cam.state].color }} />{STATE[cam.state].label}</span></td>
              <td className="py-2 pr-3 font-mono hidden sm:table-cell" style={{ color: cam.recording?.fps ? "var(--ok)" : "var(--ink-3)" }}>{cam.recording?.fps ? `${cam.recording.fps.toFixed(1)} fps` : cam.state === "cloud" ? "—" : "Not recording"}</td>
              <td className="py-2 font-mono text-ink-3 hidden sm:table-cell">{cam.lastFrameAt ? ago(cam.lastFrameAt, now) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

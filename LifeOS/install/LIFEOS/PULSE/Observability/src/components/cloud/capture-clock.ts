// Capture clock (Pulse ISA ISC-74, shared by every graph cloud page): with ?capture=1 the page runs on virtual time, so a
// recorder can advance exactly one frame period, let the page render once, grab the frame,
// and repeat. Motion is then perfectly even however long each grab takes, and the whole
// choreography is deterministic. Off by default; nothing changes without the parameter.

type Fn = (...args: unknown[]) => void;
interface Timer { at: number; fn: Fn; args: unknown[]; every: number | null; seq: number }

/** A virtual clock: timers and animation frames that run only when advanced. */
export class VirtualClock {
  now: number;
  private seq = 0;
  private timers = new Map<number, Timer>();
  private frames = new Map<number, (t: number) => void>();
  constructor(start = 0) { this.now = start; }

  setTimeout(fn: Fn, ms = 0, ...args: unknown[]): number {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + Math.max(0, Number(ms) || 0), fn, args, every: null, seq: id });
    return id;
  }
  setInterval(fn: Fn, ms = 0, ...args: unknown[]): number {
    const every = Math.max(1, Number(ms) || 0);
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + every, fn, args, every, seq: id });
    return id;
  }
  clear(id: number) { this.timers.delete(id); }
  requestFrame(cb: (t: number) => void): number { const id = ++this.seq; this.frames.set(id, cb); return id; }
  cancelFrame(id: number) { this.frames.delete(id); }

  /** Run every timer due within `ms` in time order (intervals repeat), then each pending frame once. */
  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      let next: [number, Timer] | null = null;
      for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at || (e[1].at === next[1].at && e[1].seq < next[1].seq))) next = e;
      if (!next) break;
      const [id, tm] = next;
      this.now = Math.max(this.now, tm.at);
      if (tm.every !== null) tm.at += tm.every; else this.timers.delete(id);
      try { tm.fn(...tm.args); } catch (err) { console.error("capture clock timer", err); }
    }
    this.now = end;
    const due = [...this.frames.values()];
    this.frames.clear();
    for (const cb of due) { try { cb(this.now); } catch (err) { console.error("capture clock frame", err); } }
  }
}

/** Installs the clock over the page's time sources when the URL asks for it. Idempotent. */
export function installCaptureClock(): boolean {
  if (typeof window === "undefined") return false;
  if (new URLSearchParams(window.location.search).get("capture") !== "1") return false;
  const w = window as unknown as Record<string, unknown> & Window;
  if (w.__vt) return true;
  const real = {
    now: performance.now.bind(performance), dateNow: Date.now, raf: window.requestAnimationFrame.bind(window),
    setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
  };
  const clock = new VirtualClock(real.now());
  const dateBase = real.dateNow() - clock.now;
  performance.now = () => clock.now;
  Date.now = () => Math.round(dateBase + clock.now);
  w.setTimeout = ((fn: Fn, ms?: number, ...a: unknown[]) => clock.setTimeout(fn, ms, ...a)) as unknown as typeof setTimeout;
  w.setInterval = ((fn: Fn, ms?: number, ...a: unknown[]) => clock.setInterval(fn, ms, ...a)) as unknown as typeof setInterval;
  w.clearTimeout = ((id: number) => clock.clear(id)) as unknown as typeof clearTimeout;
  w.clearInterval = ((id: number) => clock.clear(id)) as unknown as typeof clearInterval;
  w.requestAnimationFrame = ((cb: (t: number) => void) => clock.requestFrame(cb)) as unknown as typeof requestAnimationFrame;
  w.cancelAnimationFrame = ((id: number) => clock.cancelFrame(id)) as unknown as typeof cancelAnimationFrame;
  // CSS transitions and keyframes run on the compositor's real clock, so they are off while capturing
  const st = document.createElement("style");
  st.textContent = "*,*::before,*::after{transition:none!important;animation:none!important}";
  document.head.append(st);
  w.__vt = { clock, advance: (ms: number) => clock.advance(ms), real };
  return true;
}

/** True while the capture clock is installed: the render loop then runs a fixed layout budget per frame. */
export function capturing(): boolean {
  return typeof window !== "undefined" && !!(window as unknown as { __vt?: unknown }).__vt;
}

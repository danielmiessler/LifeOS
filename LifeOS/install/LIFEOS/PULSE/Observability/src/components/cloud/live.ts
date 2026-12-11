// The graph cloud live bus (shared by /memory/graph and /atlas): the cloud publishes camera telemetry and events, the scanner
// publishes its step, and each live panel subscribes to just what it draws, so a
// panel ticking five times a second never re-renders the page or the cloud.
import { useEffect, useRef, useState } from "react";

export interface Telemetry { typeAz: Record<string, number>; az: number; el: number; z: number; inView: number; fps: number; layout: number | null; t: number }
export interface ScanStep { id: string; i: number; n: number }
export interface LogLine { t: number; tag: string; text: string; key: number }

type L<T> = (v: T) => void;

export interface CloudBus {
  tele: Set<L<Telemetry>>;
  scan: Set<L<ScanStep | null>>;
  log: Set<L<LogLine>>;
  lastTele: Telemetry | null;
  lastScan: ScanStep | null;
  lines: LogLine[];
  t0: number;
  seq: number;
  emitTele(t: Telemetry): void;
  emitScan(s: ScanStep | null): void;
  event(tag: string, text: string): void;
}

export function createBus(): CloudBus {
  const bus: CloudBus = {
    tele: new Set(), scan: new Set(), log: new Set(), lastTele: null, lastScan: null, lines: [], t0: performance.now(), seq: 0,
    emitTele(t) { bus.lastTele = t; bus.tele.forEach((f) => f(t)); },
    emitScan(s) { bus.lastScan = s; bus.scan.forEach((f) => f(s)); },
    event(tag, text) {
      const line = { t: (performance.now() - bus.t0) / 1000, tag, text, key: bus.seq++ };
      bus.lines = [...bus.lines.slice(-40), line];
      bus.log.forEach((f) => f(line));
    },
  };
  return bus;
}

export function useTelemetry(bus: CloudBus): Telemetry | null {
  const [v, set] = useState<Telemetry | null>(bus.lastTele);
  useEffect(() => { bus.tele.add(set); return () => { bus.tele.delete(set); }; }, [bus]);
  return v;
}

export function useScan(bus: CloudBus): ScanStep | null {
  const [v, set] = useState<ScanStep | null>(bus.lastScan);
  useEffect(() => { bus.scan.add(set); return () => { bus.scan.delete(set); }; }, [bus]);
  return v;
}

export function useLog(bus: CloudBus, keep = 11): LogLine[] {
  const [v, set] = useState<LogLine[]>(bus.lines.slice(-keep));
  useEffect(() => {
    const f = () => set(bus.lines.slice(-keep));
    bus.log.add(f);
    return () => { bus.log.delete(f); };
  }, [bus, keep]);
  return v;
}

export function useReducedMotion(): boolean {
  const [r, set] = useState(false);
  useEffect(() => {
    const m = window.matchMedia("(prefers-reduced-motion: reduce)");
    set(m.matches);
    const f = () => set(m.matches);
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, []);
  return r;
}

/** A number that counts up to its target over about 0.9 s (instant under reduced motion). */
export function useCountUp(target: number): number {
  const reduced = useReducedMotion();
  const [v, set] = useState(() => (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches ? target : 0));
  const from = useRef(0);
  const shown = useRef(0);
  useEffect(() => {
    if (reduced) { set(target); return; }
    const start = performance.now(), a = from.current;
    let raf = 0;
    const step = () => {
      const k = Math.min(1, (performance.now() - start) / 900);
      const e = 1 - Math.pow(1 - k, 3);
      const cur = Math.round(a + (target - a) * e);
      set(cur);
      shown.current = cur;
      if (k < 1) raf = requestAnimationFrame(step); else from.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(raf); from.current = shown.current; };
  }, [target, reduced]);
  return v;
}

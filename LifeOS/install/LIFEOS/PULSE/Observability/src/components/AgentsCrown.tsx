"use client";

// The Agents crown (Pulse ISA ISC-916): the pinned link to /agents, drawn as a live orrery with no text beside it.
// Inner ring: a dot per live session, filled while it works, hollow while it waits for you. Outer ring: a dot per
// working subagent or team member, in its colour. Each ring turns the faster the more is working on it (log scale,
// never quicker than one turn in fifteen seconds), the core breathes while anything works, and the whole picture
// stands still for reduced motion, a hidden tab, or a read that failed (then the rings go dashed).
import { useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/lib/api";
import { own } from "@/lib/samples";
import { summarize, periodFor, type DevRun, type TeamRun } from "@/lib/agentsCrown";

const R_IN = 9.5, R_OUT = 15.5;

export function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const q = window.matchMedia("(prefers-reduced-motion: reduce)");
    const on = () => setReduced(q.matches);
    on();
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return reduced;
}

export function AgentsCrown({ active: pageActive }: { active: boolean }) {
  const dev = useApi<{ runs: DevRun[] }>("/api/dev", { refetchInterval: 10_000 });
  const teams = useApi<{ runs: TeamRun[] }>("/api/teams", { refetchInterval: 20_000 });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t); }, []);
  // A track that never ran answers its shipped sample (Pulse ISA F67); the crown counts only the reader's own (ISC-1326).
  const s = useMemo(() => summarize(own(dev.data)?.runs, own(teams.data)?.runs, now), [dev.data, teams.data, now]);
  const blind = dev.isError && !dev.data;
  const reduced = useReducedMotion();

  // Turn the rings by hand on animation frames, easing each ring's speed toward its target so a change in the work
  // never makes the picture jump. Written straight to the DOM, so React does not re-render every frame.
  const inner = useRef<SVGGElement>(null), outer = useRef<SVGGElement>(null);
  const target = useRef({ inner: 0, outer: 0 });
  target.current = blind || reduced ? { inner: 0, outer: 0 }
    : { inner: 360 / (periodFor(s.active) * 1.6), outer: -360 / periodFor(s.working) };
  useEffect(() => {
    let raf = 0, last = performance.now();
    const st = { a: 0, b: 0, va: 0, vb: 0 };
    const tick = (t: number) => {
      const dt = Math.min(0.1, (t - last) / 1000); last = t;
      const k = 1 - Math.exp(-dt / 1.2);
      st.va += (target.current.inner - st.va) * k; st.vb += (target.current.outer - st.vb) * k;
      st.a = (st.a + st.va * dt) % 360; st.b = (st.b + st.vb * dt) % 360;
      inner.current?.setAttribute("transform", `rotate(${st.a.toFixed(2)})`);
      outer.current?.setAttribute("transform", `rotate(${st.b.toFixed(2)})`);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  const busy = s.active > 0 && !blind;
  const lit = pageActive ? "var(--hand)" : "var(--halo)";
  const core = blind ? "var(--ash)" : busy || pageActive ? lit : "var(--pewter)";
  const coreR = 2.4 + Math.min(1.4, s.active * 0.25) + (s.overflow ? 0.4 : 0);
  return (
    <svg viewBox="-18 -18 36 36" className="w-9 h-9 overflow-visible" role="img" aria-label={s.label} data-crown data-active={s.active} data-waiting={s.waiting} data-working={s.working}>
      <title>{blind ? "Agents: activity unavailable" : s.label}</title>
      <circle r={R_IN} fill="none" stroke={lit} strokeOpacity={busy ? 0.32 : 0.18} strokeWidth={0.8} strokeDasharray={blind ? "1.5 2.5" : undefined} />
      <circle r={R_OUT} fill="none" stroke={lit} strokeOpacity={s.working ? 0.3 : 0.2} strokeWidth={0.7} strokeDasharray={blind ? "1.5 2.5" : "0.6 2.2"} strokeLinecap="round" />
      <g ref={outer}>
        {s.agents.map((a, i) => {
          const t = (i / s.agents.length) * 2 * Math.PI - Math.PI / 2;
          return <circle key={i} cx={R_OUT * Math.cos(t)} cy={R_OUT * Math.sin(t)} r={1.35} fill={a.color} style={{ filter: `drop-shadow(0 0 1.5px ${a.color})` }} />;
        })}
      </g>
      <g ref={inner}>
        {s.sessions.map((x, i) => {
          const t = (i / s.sessions.length) * 2 * Math.PI - Math.PI / 2;
          const cx = R_IN * Math.cos(t), cy = R_IN * Math.sin(t);
          return x.active
            ? <circle key={i} cx={cx} cy={cy} r={1.75} fill={lit} />
            : <circle key={i} cx={cx} cy={cy} r={1.4} fill="var(--abyss)" stroke={lit} strokeOpacity={0.55} strokeWidth={0.8} />;
        })}
      </g>
      <circle r={coreR} fill={core} className={busy && !reduced ? "crown-breathe" : undefined} style={busy ? { filter: `drop-shadow(0 0 2.5px ${lit})` } : undefined} />
    </svg>
  );
}

"use client";

import { useEffect, useState, type ReactNode } from "react";

/**
 * Unified's own small pieces: a ticking clock, its motion styles, the empty state and the loading shape. The Team tab
 * has equivalents in src/components/teams/TeamsBoard.tsx, but that module's import graph carries the decision write, and
 * nothing Unified imports may (ISC-774).
 */

export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** Motion: flows and sparks along live lines, a ring around a working avatar, a sheen on live rails, the rotation's countdown. All stilled for reduced motion. */
const UNIFIED_CSS = `
.uv-title { font-family: var(--jura); font-size: 17px; font-weight: 700; letter-spacing: 0.01em; text-transform: none; color: var(--halo); }
.uv-flow { stroke-dasharray: 3 5; animation: uv-flow 0.9s linear infinite; }
@keyframes uv-flow { to { stroke-dashoffset: -16; } }
.uv-live { background-size: 200% 100% !important; animation: uv-live 2.6s linear infinite; }
@keyframes uv-live { from { background-position: 100% 0; } to { background-position: -100% 0; } }
.uv-countdown { width: 0; animation-name: uv-countdown; animation-timing-function: linear; animation-fill-mode: forwards; }
@keyframes uv-countdown { from { width: 0; } to { width: 100%; } }
.uv-spark { position: absolute; left: 0; top: 0; width: 7px; height: 7px; margin: -3.5px 0 0 -3.5px; border-radius: 999px; offset-rotate: 0deg; animation: uv-spark 2.6s linear infinite; }
@keyframes uv-spark { 0% { offset-distance: 0%; opacity: 0; } 10% { opacity: 1; } 90% { opacity: 1; } 100% { offset-distance: 100%; opacity: 0; } }
.uv-breathe { animation: uv-breathe 1.8s ease-in-out infinite; }
@keyframes uv-breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.uv-ring { animation: uv-ring 2.2s ease-out infinite; }
@keyframes uv-ring { 0% { transform: scale(1); opacity: 0.8; } 100% { transform: scale(1.35); opacity: 0; } }
.uv-tile { transition: box-shadow 200ms ease-out, transform 200ms ease-out; }
.uv-tile:hover { transform: translateY(-1px); }
@media (prefers-reduced-motion: reduce) {
  .uv-flow, .uv-live, .uv-countdown, .uv-breathe, .uv-ring { animation: none; }
  .uv-spark { animation: none; offset-distance: 50%; opacity: 0.9; }
  .uv-ring { opacity: 0; }
  .uv-tile, .uv-tile:hover { transition: none; transform: none; }
}
`;

export function UnifiedStyles() {
  return <style>{UNIFIED_CSS}</style>;
}

export function UnifiedSkeleton({ label }: { label: string }) {
  return (
    <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(280px,1fr))]" aria-busy="true" aria-label={label}>
      {[0, 1, 2].map((i) => (
        <div key={i} className="rounded-md bg-surface-1 animate-pulse" style={{ height: 300 }} />
      ))}
    </div>
  );
}

export function UnifiedEmpty({ children }: { children: ReactNode }) {
  return (
    <section data-empty="unified" className="halo-section">
      <div className="py-8 max-w-[720px]">
        <div className="text-[12.5px] font-semibold text-pewter">Unified · both tracks</div>
        <h2 className="mt-2 text-halo font-light" style={{ fontSize: "clamp(1.8rem, 3vw, 2.6rem)", textTransform: "none" }}>
          Nothing Is Being Built Right Now
        </h2>
        {children}
      </div>
    </section>
  );
}

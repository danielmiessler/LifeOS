"use client";

import { useState } from "react";
import type { Telos } from "./data";
import { BandSampleMark, useTelosSample } from "./sample-context";
import { FoldPreview, useBandFold } from "./glow";

// Subordinate tabs — warm, sentence-led.

interface SparkProps {
  points: readonly number[];
  color?: string;
}

interface SubTabsProps {
  telos: Telos;
}

export function Spark({ points, color='var(--accent)' }: SparkProps) {
  if (points.length < 2) return null; // a line needs measured points; none are invented
  const W=160, H=36, max=Math.max(...points), min=Math.min(...points);
  const norm = (v: number, i: number)=>{
    const x = (i/(points.length-1))*W;
    const y = H - ((v-min)/Math.max(1,(max-min)))*H;
    return `${x},${y}`;
  };
  const last = points.at(-1) ?? points[points.length - 1] ?? 0;
  return (
    <svg width={W} height={H} className="spark">
      <polyline fill="none" stroke={color} strokeWidth="1.6" points={points.map(norm).join(' ')}/>
      <circle cx={W} cy={H-((last-min)/Math.max(1,(max-min)))*H} r="2.8" fill={color}/>
    </svg>
  );
}

type SubtabId = string;

/**
 * The band on the reader's own TELOS when nothing records the corners yet (public issue #3307): no source stores each area's
 * current value, ideal or monthly change, so it says so quietly instead of leaving the page or inventing a figure.
 */
export function CornersNotTracked() {
  return (
    <section className="subtabs" data-corners-untracked="">
      <header className="band-head">
        <div>
          <h2 className="band-title">The corners of life</h2>
          <p className="band-sub">Each area reports back to one of the six.</p>
        </div>
      </header>
      <p className="muted">Not tracked yet. Nothing in this setup records where each area stands, its ideal or how it moves month to month, so this stays empty until something does.</p>
    </section>
  );
}

export function SubTabs({ telos }: SubTabsProps) {
  const [picked, setActive] = useState<SubtabId | null>(null);
  const fold = useBandFold();
  const sample = useTelosSample();
  // The shipped sample carries its own corners; the reader's own TELOS with none gets the quiet note.
  if (telos.subtabs.length === 0) return sample ? null : <CornersNotTracked />;
  const active = picked ?? telos.subtabs[0]?.id;
  const tab = telos.subtabs.find(t=>t.id===active);
  const dim = telos.dimensions.find(d=>d.id===tab?.dim);
  if (!tab || !dim) return null;
  const veloText =
    tab.velo > 0.2 ? `climbing about ${tab.velo.toFixed(1)}% a month` :
    tab.velo < -0.2 ? `slipping about ${Math.abs(tab.velo).toFixed(1)}% a month` :
    'holding roughly flat';
  const eta = tab.velo>0 ? Math.ceil((tab.ideal-tab.cur)/tab.velo) : null;
  // Folded on a phone, the band shows the top of what it holds above its "Show" control (Pulse ISA F67, 390).
  const body = (
    <>
    <div className="sub-nav">
      {telos.subtabs.map(t=>{
        const d = telos.dimensions.find(x=>x.id===t.dim);
        return (
          <button key={t.id} className={'sub-tab'+(t.id===active?' on':'')} onClick={()=>setActive(t.id as SubtabId)}>
            <span className="sub-swatch" style={{background:`var(${d?.color ?? '--accent'})`}}/>
            {t.label}
          </button>
        );
      })}
    </div>

    <div className="sub-card">
      <p className="sub-cite">
        {tab.label} feeds <span style={{color:`var(${dim.color})`}}>{dim.label}</span>,
        currently sitting at <span className="mono">{tab.cur}</span> out of {tab.ideal} —
        &nbsp;{veloText}.{eta && ` At this pace it lands on ideal in about ${eta} months.`}
      </p>
      <div className="sub-body">
        <div className="sub-l">
          <p className="sub-top">{tab.top}</p>
          <div className="sub-kpis">
            <div className="kpi"><div className="k">where it is</div><div className="v mono">{tab.cur}<span className="u">/{tab.ideal}</span></div></div>
            <div className="kpi"><div className="k">the gap</div><div className="v mono">{tab.ideal-tab.cur}</div></div>
            <div className="kpi"><div className="k">per month</div><div className="v mono" style={{color:tab.velo>0?'var(--ok)':tab.velo<0?'var(--bad)':'var(--text-3)'}}>{tab.velo>0?'+':''}{tab.velo.toFixed(1)}</div></div>
            <div className="kpi"><div className="k">ideal by</div><div className="v mono">{eta?eta+'mo':'—'}</div></div>
          </div>
        </div>
        <div className="sub-r">
          {/* Measured values only: no history is stored for a corner, so the gauge shows where it is against its ideal. */}
          <div className="spark-head">where it is against ideal</div>
          <div className="bar" style={{marginTop:10,width:"100%"}} role="img" aria-label={`${tab.cur} of ${tab.ideal}`}>
            <div className="bar-fill" style={{width:`${tab.ideal>0?Math.max(0,Math.min(100,(tab.cur/tab.ideal)*100)):0}%`,background:`var(${dim.color})`}}/>
          </div>
        </div>
      </div>
    </div>
    </>
  );
  return (
    <section className="subtabs">
      <header className="band-head">
        <div>
          <h2 className="band-title">The corners of life<BandSampleMark /></h2>
          <p className="band-sub">Each area reports back to one of the six.</p>
        </div>
      </header>
      {fold.folded ? <FoldPreview label="The corners of life" onOpen={fold.open}>{body}</FoldPreview> : body}
    </section>
  );
}

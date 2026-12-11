/**
 * Workflows page styles. Every selector carries the `wf-` prefix so nothing
 * here can reach another page; colours come from the Pulse tokens in
 * globals.css plus the runtime/executor palettes in shared.tsx (set inline).
 */

const CSS = `
.wf-section { display: flex; flex-direction: column; gap: 0; min-width: 0; }
.wf-muted { color: var(--ink-3); }
.wf-center { display: flex; justify-content: center; padding-bottom: 20px; }
.wf-generated { font-size: 12px; font-family: var(--mono); white-space: nowrap; flex-shrink: 0; }
.wf-break { overflow-wrap: break-word; }
.wf-inline { display: inline-flex; align-items: center; gap: 7px; }
.wf-block { display: block; margin-top: 2px; }
/* Header actions stay on the right beside the title, as on other Pulse pages. */
.pulse-page-header.wf-header { flex-wrap: nowrap; align-items: flex-end; }
.pulse-page-header.wf-header > div:first-child { flex: 1 1 auto; }

/* Buttons that read as text */
.wf-linkbtn { background: none; border: 0; padding: 2px 4px; color: var(--accent-soft); cursor: pointer; font-size: 12px; text-decoration: underline; text-underline-offset: 3px; }
.wf-linkbtn:hover { color: var(--ink-1); }
.wf-refresh { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; flex-shrink: 0; padding: 5px 12px; border-radius: 6px; font-size: 13px; font-weight: 600; cursor: pointer;
  color: var(--bone); background: transparent; border: 1px solid var(--line-2); }
.wf-refresh:hover:not(:disabled) { color: var(--ink-1); border-color: var(--line-3); }
.wf-refresh:disabled { opacity: 0.6; cursor: default; }
.wf-spin { animation: wf-spin 1s linear infinite; }
@keyframes wf-spin { to { transform: rotate(360deg); } }
:where(.wf-refresh, .wf-linkbtn, .wf-reclink, .wf-close):focus-visible {
  outline: 2px solid var(--accent-blue); outline-offset: 2px; }

/* Notices: sample data, reload errors, collector errors */
.wf-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding: 8px 12px; border-radius: 10px; font-size: 13px; color: var(--ink-2);
  border: 1px solid var(--line-1); background: rgba(255,255,255,0.02); }
.wf-notice[data-tone="err"] { border-color: color-mix(in srgb, var(--flare) 45%, transparent); background: color-mix(in srgb, var(--flare) 7%, transparent); }
.wf-notice[data-tone="warn"] { border-color: color-mix(in srgb, var(--warn) 32%, transparent); background: color-mix(in srgb, var(--warn) 5%, transparent); }
.wf-notice[data-tone="info"] { border-color: color-mix(in srgb, var(--halo) 30%, transparent); background: color-mix(in srgb, var(--halo) 3.6%, transparent); }
.wf-notice code { font-family: var(--mono); font-size: 12px; }

.wf-loading { display: flex; flex-direction: column; gap: 10px; padding: 8px 0; font-size: 13px; }
.wf-skeleton { display: block; height: 12px; border-radius: 6px; background: linear-gradient(90deg, color-mix(in srgb, var(--halo) 6%, transparent), color-mix(in srgb, var(--halo) 14%, transparent), color-mix(in srgb, var(--halo) 6%, transparent));
  background-size: 200% 100%; animation: wf-shimmer 1.4s ease-in-out infinite; }
@keyframes wf-shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }

/* ── Overview ── */

/* ── Panels with rows run edge to edge ── */

/* ── Attention ── */

.wf-findings { list-style: none; margin: 0; padding: 0; }
.wf-finding { display: grid; grid-template-columns: 78px 108px minmax(0, 1fr) auto; align-items: center; gap: 6px 14px; padding: 11px 18px; font-size: 14px;
  border-top: 1px solid var(--line-1); }
.wf-findings > .wf-finding:first-child { border-top: 0; }
.wf-finding[data-quiet="1"] { opacity: 0.62; font-size: 13px; }
.wf-findings-card .wf-finding { grid-template-columns: 78px minmax(0, 1fr) auto; padding: 9px 0; }
.wf-sev { display: inline-flex; align-items: center; gap: 7px; font-size: 11px; letter-spacing: 0.01em; color: var(--ink-2); }

.wf-finding-text { color: var(--ink-1); line-height: 1.45; min-width: 0; }
.wf-finding-links { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; max-width: 440px; }
.wf-reclink { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 12px; color: var(--ink-1);
  border: 1px solid var(--line-2); background: rgba(255,255,255,0.03); cursor: pointer; white-space: nowrap; max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
.wf-reclink:hover { filter: brightness(1.25); }
.wf-reclink[data-missing="1"] { cursor: default; color: var(--ink-3); border-style: dashed; }
.wf-reclink .mono { font-size: 11px; }
.wf-reclink-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-reclink-dot { width: 7px; height: 7px; border-radius: 2px; flex: none; }

/* ── Catalog ── */

/* Rows: status, title, the compact strip, last run, card slots. Heads use the same grid and cell classes. */

.wf-tag { display: inline-block; padding: 0 6px; border-radius: 4px; font-size: 11px; letter-spacing: 0.01em; color: var(--ink-3);
  border: 1px solid var(--line-2); flex: none; }

.wf-group-swatch { width: 10px; height: 10px; border-radius: 3px; flex: none; display: inline-block; }

.wf-exec-chip { display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 6px; font-size: 11.5px; color: var(--ink-2);
  background: rgba(255,255,255,0.03); border: 1px solid var(--line-1); white-space: nowrap; }

/* On demand */

/* ── The card ── */
.wf-overlay { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 24px;
  background: color-mix(in srgb, var(--abyss) 62%, transparent); -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); animation: wf-fade 180ms ease-out both; }
.wf-drawer { position: relative; width: min(1000px, 100%); max-height: calc(100dvh - 48px); overflow-y: auto; border-radius: 10px; background: color-mix(in srgb, var(--navy) 90%, transparent);
  animation: wf-rise 240ms cubic-bezier(0.16, 1, 0.3, 1) both; color: var(--ink-1); }
@keyframes wf-fade { from { opacity: 0.6; } to { opacity: 1; } }
@keyframes wf-rise { from { opacity: 0.6; } to { opacity: 1; } }
.wf-drawer-top { padding: 18px 28px 20px; border-bottom: 1px solid var(--line-1); }
.wf-drawer-eyebrow { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 12.5px; color: var(--ink-2); }
.wf-drawer-eyebrow .mono { font-size: 12px; color: var(--ink-3); overflow-wrap: break-word; }
.wf-sep { color: var(--line-3); opacity: 0.6; }
.wf-drawer-health { display: inline-flex; align-items: center; gap: 7px; margin-left: auto; font-size: 12px; color: var(--ink-2); }
.wf-close { display: flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 8px; cursor: pointer; color: var(--ink-2);
  background: rgba(255,255,255,0.04); border: 1px solid var(--line-2); margin-left: 6px; }
.wf-close:hover { color: var(--ink-1); border-color: var(--line-3); }
.wf-sop { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; margin-top: 14px; padding: 8px 12px; border-radius: 9px; font-size: 13px;
  color: var(--accent-soft); background: color-mix(in srgb, var(--halo) 4.8%, transparent); border: 1px solid color-mix(in srgb, var(--halo) 28%, transparent); }
.wf-sop[data-empty="1"] { color: var(--ink-3); background: transparent; border: 1.5px dashed color-mix(in srgb, var(--ash) 40%, transparent); }
.wf-sop-label { font-size: 11px; font-weight: 700; letter-spacing: 0.01em; }
.wf-sop-value { display: inline-flex; flex-wrap: wrap; gap: 4px 10px; color: var(--ink-1); min-width: 0; overflow-wrap: break-word; }
.wf-sop-value .mono { font-size: 12px; }
.wf-sop[data-inferred="1"] .wf-sop-value, .wf-purpose-title[data-inferred="1"], .wf-box[data-inferred="1"] .wf-box-text, .wf-steps[data-inferred="1"] .wf-step-label { text-decoration: underline dotted; text-decoration-color: var(--ink-3); text-underline-offset: 3px; }
.wf-dashed-text { color: var(--ink-3) !important; font-style: italic; }
.wf-purpose { margin-top: 16px; }
.wf-purpose-kicker { font-size: 12px; letter-spacing: 0.01em; color: var(--ink-3); font-family: var(--jura); }
.wf-purpose-title { margin: 4px 0 0; text-transform: none; letter-spacing: 0; font-family: var(--jura); font-weight: 300; font-size: 30px; line-height: 1.22; color: var(--halo); }
.wf-purpose-title[data-empty="1"] { font-size: 1.15rem; color: var(--ink-3); font-style: italic; padding: 8px 12px; border: 1.5px dashed color-mix(in srgb, var(--ash) 40%, transparent);
  border-radius: 9px; display: inline-block; }
.wf-drawer-body { padding: 22px 28px 40px; display: flex; flex-direction: column; gap: 22px; }

/* Boxes size to their content and share one row height, so a short stage never
   stretches to the transforms list and no box is mostly empty space. */
.wf-strip { display: flex; align-items: flex-start; min-width: 0; }
.wf-stage-wrap { display: flex; flex: 1 1 0; min-width: 0; }
.wf-stage { display: flex; flex-direction: column; gap: 7px; flex: 1 1 0; min-width: 0; }
.wf-stage-label { display: block; font-size: 11px; font-weight: 700; letter-spacing: 0.01em; color: var(--ink-3); padding-left: 2px; }
.wf-box { display: flex; flex-direction: column; justify-content: center; gap: 3px; min-height: 64px; padding: 10px 12px; border-radius: 10px; font-size: 13px; line-height: 1.4;
  background: var(--surface-1); border: 1px solid var(--line-2); box-shadow: inset 0 1px 0 var(--glass-edge); overflow-wrap: break-word; }
.wf-box[data-empty="1"] { align-items: center; text-align: center; color: var(--ink-3); font-style: italic; font-size: 12.5px; white-space: nowrap;
  border: 1.5px dashed color-mix(in srgb, var(--ash) 42%, transparent); box-shadow: none;
  background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--ash) 4.5%, transparent) 0 6px, transparent 6px 12px); }
.wf-box-text { color: var(--ink-1); }
.wf-box-strong { font-size: 15px; font-weight: 600; color: var(--ink-1); }
.wf-box-meta { font-size: 11px; letter-spacing: 0.1em; color: var(--ink-3); }
.wf-connector { flex: none; width: 30px; display: flex; align-items: center; height: 64px; margin-top: 22px; color: var(--line-3); }
.wf-connector svg { width: 100%; height: 12px; overflow: visible; }
.wf-flow { stroke: currentColor; stroke-width: 1.4; stroke-dasharray: 3 4; animation: wf-flow 1.4s linear infinite; }
@keyframes wf-flow { to { stroke-dashoffset: -14; } }
.wf-steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.wf-step { display: grid; grid-template-columns: 16px minmax(0, 1fr); column-gap: 8px; row-gap: 2px; padding: 7px 10px 7px 11px; border-radius: 8px; border: 1px solid; }
.wf-step-n { grid-row: 1 / 3; font-size: 11px; color: var(--ink-3); padding-top: 1px; }
.wf-step-label { font-size: 13px; color: var(--ink-1); line-height: 1.35; }
.wf-step-exec { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; letter-spacing: 0.01em; }
.wf-strip-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px; margin-top: -10px; font-size: 12px; }
.wf-legend-inline { display: flex; flex-wrap: wrap; gap: 6px; }

/* ── Compact strip: the same strip at one box height, inside a catalog row ── */
.wf-strip[data-compact="1"] { flex: 1 1 auto; align-items: stretch; }
.wf-strip[data-compact="1"] .wf-stage { gap: 0; }
.wf-strip[data-compact="1"] .wf-box { min-height: 0; height: 40px; padding: 4px 8px; gap: 1px; border-radius: 7px; font-size: 11.5px; line-height: 1.3;
  overflow: hidden; overflow-wrap: normal; }
.wf-strip[data-compact="1"] .wf-box-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.wf-strip[data-compact="1"] .wf-box-strong { font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wf-strip[data-compact="1"] .wf-box-meta { font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wf-strip[data-compact="1"] .wf-box[data-empty="1"] { font-size: 11px; padding: 4px 6px; }
.wf-strip[data-compact="1"] .wf-box[data-empty="1"] > span { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.wf-strip[data-compact="1"] .wf-connector { width: 14px; height: 40px; margin-top: 0; }
.wf-strip[data-compact="1"] .wf-steps { flex-direction: row; gap: 3px; height: 40px; }
.wf-strip[data-compact="1"] .wf-step { flex: 1 1 0; min-width: 0; display: flex; align-items: center; gap: 5px; padding: 3px 7px 3px 9px; border-radius: 7px; }
.wf-strip[data-compact="1"] .wf-step-icon { flex: none; }
.wf-strip[data-compact="1"] .wf-step-label { min-width: 0; font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wf-strip[data-compact="1"] .wf-step-more { flex: none; justify-content: center; padding: 3px 8px; font-family: var(--mono); font-size: 11.5px;
  color: var(--ink-2); border-color: var(--line-2); background: rgba(255,255,255,0.03); }

.wf-facts-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.wf-facts { margin: 0; padding: 14px 16px; border-radius: 10px; background: color-mix(in srgb, var(--abyss) 35%, transparent); border: 1px solid var(--line-1); display: flex; flex-direction: column; gap: 8px; }
.wf-facts-title { font-size: 11px; font-weight: 700; letter-spacing: 0.01em; color: var(--ink-3); margin-bottom: 4px; }
.wf-fact { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 10px; font-size: 13px; align-items: baseline; }
.wf-fact dt { color: var(--ink-3); font-size: 12px; }
.wf-fact dd { margin: 0; color: var(--ink-1); min-width: 0; overflow-wrap: break-word; }
.wf-fact .mono { font-size: 12px; }
.wf-card-section { display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
.wf-card-section .wf-finding-links { justify-content: flex-start; max-width: none; }

/* ── Narrow screens ── */
@media (max-width: 1100px) {
  
  
  
}
@media (max-width: 860px) {
  
  .wf-strip[data-compact="0"] { flex-direction: column; }
  .wf-strip[data-compact="0"] > .wf-stage-wrap { flex: none !important; }
  .wf-strip[data-compact="0"] .wf-box { min-height: 44px; }
  .wf-strip[data-compact="0"] > .wf-connector { width: 100%; height: 26px; margin-top: 0; justify-content: center; }
  .wf-strip[data-compact="0"] > .wf-connector svg { width: 26px; transform: rotate(90deg); }
  .wf-facts-grid { grid-template-columns: minmax(0, 1fr); }
  .wf-finding { grid-template-columns: 78px minmax(0, 1fr); }
  
  .wf-finding .wf-finding-text { grid-column: 1 / -1; }
  .wf-finding .wf-finding-links { grid-column: 1 / -1; justify-content: flex-start; }
}
/* Beside the title the header actions keep their own width, so the inventory stamp and Reload sit on one line. */
@media (min-width: 721px) {
  .pulse-page-header.wf-header > div:last-child { flex: 0 0 auto; }
}
@media (max-width: 720px) {
  .pulse-page-header.wf-header { flex-wrap: wrap; }
  
  
  .wf-strip[data-compact="1"] > .wf-connector, .wf-strip[data-compact="1"] > .wf-stage-wrap:not([data-stage="transforms"]) { display: none; }
  .wf-overlay { padding: 0; }
  .wf-drawer { border-radius: 0; max-height: 100dvh; height: 100dvh; }
  .wf-drawer-top, .wf-drawer-body { padding-left: 16px; padding-right: 16px; }
  .wf-finding { padding-left: 14px; padding-right: 14px; }
}
@media (max-width: 520px) {
  
  
  
}

@media (prefers-reduced-motion: reduce) {
  .wf-flow, .wf-spin, .wf-skeleton, .wf-overlay, .wf-drawer { animation: none !important; }
  
}
`;

export function WorkflowsStyles() {
  return <style>{CSS}</style>;
}

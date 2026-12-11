/**
 * Workflows V2 styles. Every selector carries the `wf2-` prefix (plus scoped
 * overrides of React Flow's own classes under `.wf2-canvas`), so nothing here
 * reaches V1 or any other page. Colours are Pulse tokens from globals.css; the
 * runtime and executor palettes come from ../shared and are set inline.
 * The canvas loads React Flow's structural base.css only; every visible
 * surface (controls, minimap, handles) is painted dark here.
 */

const CSS = `
.wf2 .wf2-badge { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 3px; font-size: 12px; font-family: var(--mono);
  color: var(--ash); background: transparent; border: 1px solid var(--line-2); vertical-align: middle; }
.wf2-muted { color: var(--ink-2); }
.wf2-block { display: block; margin-top: 2px; }
.wf2-pad { padding: 4px 2px 8px; font-size: 13px; }
.wf2-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.wf2-dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; flex: none; }
.wf2-chip { display: inline-block; padding: 0 8px; border-radius: 6px; font-size: 12px; color: var(--ink-2); border: 1px solid var(--line-2); background: color-mix(in srgb, var(--abyss) 40%, transparent); }
.wf2-spin { animation: wf2-spin 1s linear infinite; }
@keyframes wf2-spin { to { transform: rotate(360deg); } }

/* ── Tab row, search, runtime chips ── */
.wf2-state-title { display: block; font-size: 16px; line-height: 1.35; white-space: nowrap; }
.wf2-state-hint { display: block; line-height: 1.6; margin-top: 4px; }
.wf2-bar { display: flex; flex-direction: column; gap: 10px; margin-top: -6px; }
.wf2-search { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 999px; min-width: 240px;
  background: color-mix(in srgb, var(--abyss) 55%, transparent); border: 1px solid var(--line-2); color: var(--ink-2); }
.wf2-search:focus-within { border-color: var(--line-3); }
.wf2-search input { flex: 1; min-width: 0; background: transparent; border: 0; outline: 0; color: var(--ink-1); font-size: 13px; }
.wf2-search input::-webkit-search-cancel-button { display: none; }
.wf2-search button { background: none; border: 0; padding: 0; color: var(--ink-2); cursor: pointer; display: inline-flex; }
.wf2-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 4px; }
.wf2-chips::before { content: "Sources"; font-size: 12.5px; font-weight: 600; color: var(--pewter); margin-right: 8px; }
.wf2-chips .wf2-legend-item { padding: 3px 8px; height: 26px; font-size: 13px; font-weight: 600; color: var(--ash); border-color: transparent; background: transparent; }
.wf2-chips .wf2-legend-item:hover { color: var(--halo); border-color: transparent; }
.wf2-chips .wf2-legend-item[aria-pressed="true"] { color: var(--hand); border-color: transparent; border-bottom-color: var(--hand); background: transparent; }
.wf2-chips .wf2-dot { width: 6px; height: 6px; }
/* Filter legend: a bead and a word, no capsule. The applied filter is "current": chartreuse with an underline. */
.wf2-legend-item { display: inline-flex; align-items: center; gap: 7px; padding: 4px 8px; border-radius: 0; font-size: 13px; font-weight: 600; cursor: pointer;
  color: var(--bone); background: transparent; border: 0; border-bottom: 2px solid transparent; white-space: nowrap; }
.wf2-legend-item:hover { color: var(--halo); }
.wf2-legend-item[aria-pressed="true"] { color: var(--hand); border-bottom-color: var(--hand); background: transparent; }
.wf2-legend-item[data-dim="1"] { opacity: 0.45; }
.wf2-toggle { display: inline-flex; align-items: center; gap: 8px; padding: 5px 12px; border-radius: 999px; font-size: 12.5px; cursor: pointer;
  color: var(--ink-1); background: color-mix(in srgb, var(--midnight) 85%, transparent); border: 1px solid var(--line-2); white-space: nowrap; }
.wf2-toggle:hover { border-color: var(--line-3); }
.wf2-switch { position: relative; width: 26px; height: 14px; border-radius: 999px; background: var(--line-2); flex: none; transition: background 120ms; }
.wf2-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 10px; height: 10px; border-radius: 50%; background: var(--ink-2); transition: transform 120ms; }
.wf2-switch[data-on="1"] { background: var(--accent-blue); }
.wf2-switch[data-on="1"]::after { transform: translateX(12px); background: var(--ink-1); }

/* ── Buttons ── */
.wf2-act { display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px; border-radius: 7px; font-size: 12.5px; cursor: pointer; white-space: nowrap;
  color: var(--ink-2); background: transparent; border: 1px solid transparent; }
.wf2-act:hover:not(:disabled) { color: var(--ink-1); border-color: var(--line-2); background: rgba(255,255,255,0.03); }
.wf2-act[data-tone="go"] { color: var(--ash); }
.wf2-act[data-tone="go"]:hover:not(:disabled) { color: var(--halo); }
.wf2-act[data-tone="view"] { color: var(--accent-soft); }
/* Disabled stays at pewter, the dimmest legible text: never fade it below that. */
.wf2-act:disabled { color: var(--pewter); opacity: 1; cursor: not-allowed; }
.wf2-icon { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 7px; cursor: pointer;
  color: var(--ink-2); background: transparent; border: 1px solid transparent; }
.wf2-icon:hover { color: var(--ink-1); border-color: var(--line-2); }
.wf2-btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 16px; border-radius: 9px; font-size: 13px; cursor: pointer;
  color: var(--ink-1); background: color-mix(in srgb, var(--midnight) 90%, transparent); border: 1px solid var(--line-2); }
.wf2-btn:hover { border-color: var(--line-3); }
/* The dialog's confirm is the one primary action in view: chartreuse. */
.wf2-btn[data-tone="go"] { background: var(--hand); border-color: var(--hand); color: var(--abyss); font-weight: 700; }
.wf2-btn[data-tone="go"]:hover { filter: brightness(1.08); }
:where(.wf2-act, .wf2-icon, .wf2-btn, .wf2-toggle, .wf2-legend-item, .wf2-name, .wf2-log-line, .wf2-skill-list button, .wf2-search button):focus-visible {
  outline: 2px solid var(--accent-blue); outline-offset: 2px; }
.wf2-run { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.wf2-run-result { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; max-width: 260px; min-width: 0; }
.wf2-run-result span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-run-result[data-tone="ok"] { color: var(--ok); }
.wf2-run-result[data-tone="error"] { color: var(--err); }

/* ── Confirm dialog ── */
.wf2-modal-back { position: fixed; inset: 0; z-index: 70; display: flex; align-items: center; justify-content: center; padding: 24px;
  background: color-mix(in srgb, var(--abyss) 72%, transparent); backdrop-filter: blur(3px); }
.wf2-confirm { width: min(520px, 100%); padding: 22px 24px; border-radius: 10px; background: color-mix(in srgb, var(--navy) 86%, transparent); border: 1px solid var(--line-2);
  -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px); box-shadow: inset 0 1px 0 var(--glass-edge); display: flex; flex-direction: column; gap: 12px; }
.wf2-confirm-eyebrow { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--ink-2); }
.wf2-confirm-title { margin: 0; font-size: 18px; color: var(--ink-1); line-height: 1.35; }
.wf2-confirm-body { margin: 0; font-size: 13.5px; color: var(--ink-2); line-height: 1.55; }
.wf2-confirm-body code { font-family: var(--mono); font-size: 12.5px; color: var(--ink-1); }
.wf2-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }

/* ── Dashboard ── */
.wf2-dash { display: flex; flex-direction: column; gap: 14px; }
/* Hero: the 24-hour ring is the first thing read; the four readouts sit beside it. */
.wf2-hero { display: grid; grid-template-columns: minmax(0, 420px) minmax(0, 1fr); gap: 24px 48px; align-items: center; margin-bottom: 10px; }
.wf2-ring { margin: 0; display: flex; flex-direction: column; align-items: center; gap: 6px; min-width: 0; }
.wf2-ring-svg { width: 100%; max-width: 420px; height: auto; overflow: visible; }
/* Each phrase is an unbreakable group: lines break only between groups, and every line is centred. */
.wf2-ring-cap { font-family: var(--mono); font-size: 12px; line-height: 1.6; color: var(--pewter); max-width: 420px;
  display: flex; flex-wrap: wrap; justify-content: center; column-gap: 0.6ch; }
.wf2-nowrap { white-space: nowrap; }
.wf2-tiles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 28px 40px; align-content: center; }
.wf2-section-title { position: relative; display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 0; padding-top: 14px; margin-top: 18px;
  border-top: 1px solid var(--line-2); font-family: var(--jura); font-size: 17px; line-height: 22px; font-weight: 700; color: var(--halo); }
.wf2-section-title::before { content: ""; position: absolute; left: 0; top: -2px; width: 3px; height: 9px; background: var(--halo); box-shadow: 0 0 6px color-mix(in srgb, var(--halo) 45%, transparent); }
.wf2-section-title .mono { letter-spacing: 0; margin-left: 10px; font-size: 12px; font-weight: 400; color: var(--pewter); }
.wf2-section-title .wf2-muted { font-size: 12.5px; font-weight: 600; color: var(--pewter); }
.wf2-section-title + .wf2-table { border-top: 0; }
.wf2-flat { margin-top: 0; }
.wf2-table { display: flex; flex-direction: column; border-top: 1px solid var(--line-1); }
/* Size Last run and Runs to fit a status with timestamps and a multi-digit count without overlap.
   Every track is fixed or fr, never auto: each row is its own grid, so an auto actions track sized by its row's
   buttons let the header (whose Actions label is screen-reader only) resolve its fr tracks wider than the rows'. */
.wf2-tr { display: grid; grid-template-columns: 22px minmax(200px, 2fr) minmax(104px, 0.6fr) minmax(130px, 1fr) 178px 64px 152px;
  align-items: center; gap: 12px; padding: 8px 6px; border-bottom: 1px solid var(--line-1); font-size: 13.5px; color: var(--ink-1); }
.wf2-tr:not(.wf2-th):hover { background: color-mix(in srgb, var(--halo) 2.7%, transparent); }
.wf2-th { font-size: 12.5px; font-weight: 600; color: var(--pewter); padding-top: 6px; padding-bottom: 6px; }
/* No row-wide failure mark: a failing value turns flare inside its own cell (Status, Last run). */
.wf2-td-name { display: flex; flex-direction: column; min-width: 0; }
.wf2-name { background: none; border: 0; padding: 0; text-align: left; color: var(--halo); font-size: 14.5px; font-weight: 600; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-name:hover { text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--line-3); }
.wf2-name-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.wf2-name-row .wf2-name { min-width: 0; }
.wf2-sub { font-size: 12px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-td-status { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--ink-2); min-width: 0; }
/* The words are never clipped: the longest ("no record yet", "open finding") fit the Status column, and the glyph keeps its size. */
.wf2-td-status span { white-space: nowrap; flex: 0 0 auto; }
.wf2-td-trigger { font-size: 13px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-td-last { font-size: 12.5px; white-space: nowrap; }
.wf2-num { text-align: right; font-size: 12.5px; }
/* A first boot (Pulse ISA ISC-1340): names, places, triggers and the not-run-yet words wrap rather than clip. */
.wf2-table[data-first-boot] .wf2-name, .wf2-table[data-first-boot] .wf2-sub, .wf2-table[data-first-boot] .wf2-td-trigger, .wf2-table[data-first-boot] .wf2-td-last { white-space: normal; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; }
.wf2-row-actions { display: flex; align-items: center; justify-content: flex-end; gap: 4px; min-width: 0; }
.wf2-row-actions .wf2-run { flex: 0 1 auto; min-width: 0; }
.wf2-row-actions .wf2-run-result { min-width: 0; }
/* Row glyph actions are bare pewter glyphs with no box, so 300 rows do not become a column of squares. */
.wf2-iconact { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 0; cursor: pointer; flex: none;
  color: var(--pewter); background: transparent; border: 0; }
.wf2-iconact:hover { color: var(--halo); }
.wf2-iconact:focus-visible { outline: 2px solid var(--accent-blue); outline-offset: 2px; }
.wf2-active { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.wf2-active li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 7px 6px; border-bottom: 1px solid var(--line-1); font-size: 13px; }
.wf2-active li .mono { font-size: 12px; }
.wf2-active li .wf2-act { margin-left: auto; }

/* ── Status mark ── */
.wf2-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; white-space: nowrap; }
.wf2-status-dot { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid; flex: none; }

/* \u2500\u2500 Canvas \u2500\u2500 */
/* Fills the viewport below the tab bar (the page scrolls the bar to the top on this tab). */
.wf2-canvas-wrap { height: max(720px, calc(100dvh - 88px)); display: flex; flex-direction: column; border-radius: 8px; overflow: hidden;
  border: 1px solid var(--line-1); background: var(--surface-1); }
.wf2-canvas-bar { flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 8px 12px;
  border-bottom: 1px solid var(--line-1); background: var(--surface-1); }
.wf2-legend { display: flex; flex-wrap: wrap; gap: 6px; }
.wf2-where { display: inline-flex; padding: 0; gap: 14px; border-radius: 0; border: 0; background: transparent; }
.wf2-where-tab { display: inline-flex; align-items: center; gap: 7px; padding: 5px 2px; border-radius: 0; border: 0; border-bottom: 2px solid transparent; background: transparent;
  color: var(--ash); font-size: 14px; font-weight: 600; cursor: pointer; }
.wf2-where-tab:hover { color: var(--halo); }
.wf2-where-tab[aria-selected="true"] { color: var(--hand); font-weight: 700; border-bottom-color: var(--hand); }
.wf2-where-tab:focus-visible { outline: 2px solid var(--accent-soft); outline-offset: 1px; }
.wf2-bar-hint { margin-left: auto; font-size: 12.5px; color: var(--ink-2); }
.wf2-credit { font-size: 12px; color: var(--ink-2); text-decoration: none; opacity: 0.75; }
.wf2-credit:hover { opacity: 1; text-decoration: underline; }
.wf2-stage { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.wf2-canvas { position: relative; flex: 1; min-height: 0; }
.wf2-canvas .react-flow { background: transparent; --xy-background-color: transparent; }
.wf2-canvas .react-flow__node { cursor: pointer; }
.wf2-canvas .react-flow__node-frame { cursor: default; pointer-events: none; }
.wf2-canvas .react-flow__node:focus-visible { outline: 2px solid var(--accent-blue); outline-offset: 3px; border-radius: 10px; }
.wf2-canvas .react-flow__controls { display: flex; flex-direction: column; border-radius: 9px; overflow: hidden; border: 1px solid var(--line-2);
  background: color-mix(in srgb, var(--midnight) 95%, transparent); box-shadow: 0 6px 18px rgba(0,0,0,0.35); }
.wf2-canvas .react-flow__controls-button { width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; padding: 0; cursor: pointer;
  background: transparent; border: 0; border-bottom: 1px solid var(--line-1); color: var(--ink-1); }
.wf2-canvas .react-flow__controls-button:last-child { border-bottom: 0; }
.wf2-canvas .react-flow__controls-button:hover { background: color-mix(in srgb, var(--halo) 8.4%, transparent); }
.wf2-canvas .react-flow__controls-button svg { width: 14px; height: 14px; max-width: 14px; max-height: 14px; }
.wf2-canvas .react-flow__controls-button svg:not([class*="lucide"]) { fill: currentColor; }
.wf2-canvas .react-flow__minimap { margin: 16px; border-radius: 9px; overflow: hidden; border: 1px solid var(--line-2); box-shadow: 0 6px 18px rgba(0,0,0,0.35);
  opacity: 0.7; transition: opacity 120ms; }
.wf2-canvas .react-flow__minimap:hover, .wf2-canvas .react-flow__minimap:focus-within { opacity: 1; }
.wf2-canvas .react-flow__minimap-mask { stroke: color-mix(in srgb, var(--halo) 50%, transparent); stroke-width: 2; }
.wf2-canvas-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 8px; color: var(--ink-2); font-size: 14px; pointer-events: none; }

/* Frames */
.wf2-frame { width: 100%; height: 100%; border-radius: 12px; border: 1px dashed; position: relative; }
.wf2-frame-label { position: absolute; top: 13px; left: 16px; padding: 3px 10px; border-radius: 5px; border: 1px solid; font-family: var(--mono);
  font-size: 15px; font-weight: 700; letter-spacing: 0.01em; white-space: nowrap;
  }
/* Zoomed out, the in-frame label and count give way to screen-space labels (.wf2-flabel). */
.wf2-canvas[data-far="1"] .wf2-frame-label, .wf2-canvas[data-far="1"] .wf2-frame-sub { visibility: hidden; }
/* Zoomed out, glows cost a full-canvas repaint for nothing visible: drop them. */
.wf2-canvas[data-far="1"] .wf2-pill, .wf2-canvas[data-far="1"] .wf2-node { box-shadow: none !important; }
.wf2-canvas > .react-flow { isolation: isolate; }
.wf2-flabels { position: absolute; inset: 0; pointer-events: none; overflow: hidden; z-index: 6; }
.wf2-flabel { position: absolute; transform: translate(5px, 5px); padding: 2px 7px; border-radius: 4px; border: 1px solid;
  font-family: var(--mono); font-size: 12px; font-weight: 700; letter-spacing: 0.01em;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wf2-frame-sub { position: absolute; top: 17px; right: 16px; font-size: 13px; color: var(--ink-2); white-space: nowrap; }

/* Trigger pill */
.wf2-pill { position: relative; width: 288px; height: 62px; display: flex; align-items: center; gap: 0; border-radius: 999px; border: 2px solid;
  outline: 0 solid transparent; outline-offset: 3px; overflow: visible; color: var(--ink-1); }
.wf2-pill[data-ring] { outline-width: 2px; outline-style: solid; }
.wf2-pill[data-ring="low"] { outline-style: dotted; }
.wf2-pill[data-health="fail"] { box-shadow: 0 0 0 1px color-mix(in srgb, var(--flare) 35%, transparent), 0 0 18px color-mix(in srgb, var(--flare) 28%, transparent); }
.wf2-pill[data-selected="1"] { box-shadow: 0 0 0 2px var(--accent-soft), 0 0 22px color-mix(in srgb, var(--halo) 30%, transparent); }
.wf2-pill-cap { width: 38px; height: 100%; border-radius: 999px 0 0 999px; display: flex; align-items: center; justify-content: center; color: color-mix(in srgb, var(--abyss) 85%, transparent); flex: none; }
.wf2-pill-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; padding: 0 6px 0 11px; }
.wf2-pill-title { display: flex; align-items: center; gap: 7px; font-size: 14px; font-weight: 600; min-width: 0; }
.wf2-pill-title .wf2-pill-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.wf2-apps { display: inline-flex; align-items: center; gap: 4px; flex: none; vertical-align: middle; }
.wf2-app-icon { display: block; border-radius: 3px; object-fit: contain; flex: none; }
.wf2-pill-sub { font-size: 12px; color: var(--ink-2); font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-pill-run { flex: none; padding-right: 10px; }
.wf2-pill-run .wf2-act { padding: 5px; }
.wf2-pill-run .wf2-run-result { display: none; }

/* Step / destination nodes */
.wf2-node { position: relative; width: 224px; height: 62px; display: flex; align-items: stretch; border-radius: 8px; overflow: visible;
  background: var(--navy); border: 2px solid color-mix(in srgb, var(--ash) 22%, transparent); color: var(--ink-1); }
.wf2-node[data-kind="dest"] { width: 264px; }
.wf2-node[data-empty="1"] { background: transparent; border: 1.5px dashed color-mix(in srgb, var(--ash) 45%, transparent); }
.wf2-node[data-empty="1"] .wf2-node-title { color: var(--ink-2); font-style: italic; font-weight: 400; }
.wf2-node[data-selected="1"] { border-color: var(--accent-soft); box-shadow: 0 0 14px color-mix(in srgb, var(--halo) 22%, transparent); }
.wf2-node-bar { width: 28px; border-radius: 6px 0 0 6px; flex: none; display: flex; align-items: center; justify-content: center; color: color-mix(in srgb, var(--abyss) 80%, transparent); }
.wf2-node-body { display: flex; flex-direction: column; justify-content: center; gap: 4px; min-width: 0; padding: 0 11px; flex: 1; }
.wf2-node-title { display: flex; align-items: center; gap: 6px; font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-node-sub { display: flex; align-items: center; gap: 5px; font-size: 12px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-canvas .wf2-handle { width: 14px; height: 14px; border-radius: 50%; border: 3px solid var(--midnight); z-index: 3; }
.wf2-canvas .react-flow__handle-left.wf2-handle { left: -8px; }
.wf2-canvas .react-flow__handle-right.wf2-handle { right: -8px; }

/* Floating pipeline legend (Cue's): top-centre over the canvas. */
.wf2-plegend { position: absolute; top: 12px; left: 0; right: 0; margin: 0 auto; width: fit-content; z-index: 7; max-width: min(96%, 1480px);
  display: flex; flex-wrap: wrap; justify-content: center; gap: 2px 4px; padding: 8px 10px; border-radius: 10px;
  background: color-mix(in srgb, var(--midnight) 96%, transparent); border: 1px solid var(--line-2); box-shadow: 0 8px 24px rgba(0,0,0,0.4); }
.wf2-plegend-item { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 6px; border: 1px solid transparent;
  background: transparent; color: var(--ink-1); font-family: var(--mono); font-size: 12.5px; cursor: pointer; white-space: nowrap; }
.wf2-plegend-item:hover { background: rgba(255,255,255,0.05); }
.wf2-plegend-item[aria-pressed="true"] { border-color: color-mix(in srgb, var(--halo) 55%, transparent); background: color-mix(in srgb, var(--halo) 8.4%, transparent); }
.wf2-plegend-item[data-all="1"] { font-weight: 700; }
.wf2-plegend-item:focus-visible { outline: 2px solid var(--accent-soft); outline-offset: 1px; }
.wf2-plegend-fail { color: var(--err); font-weight: 700; }

/* Skill tiles */
.wf2-skill { width: 236px; height: 52px; display: flex; align-items: center; gap: 9px; padding: 0 14px; border-radius: 999px;
  background: color-mix(in srgb, var(--ash) 8%, transparent); border: 1px solid color-mix(in srgb, var(--ash) 40%, transparent); color: var(--ink-1); }
.wf2-skill[data-selected="1"] { border-color: var(--accent-soft); box-shadow: 0 0 14px color-mix(in srgb, var(--halo) 25%, transparent); }
.wf2-skill-title { flex: 1; min-width: 0; font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-skill-count { font-size: 12.5px; color: var(--ink-2); }

/* \u2500\u2500 Drawer (below the canvas, never over it) \u2500\u2500 */
.wf2-drawer { flex: none; height: 42%; display: flex; flex-direction: column; min-height: 0;
  background: var(--midnight); border-top: 2px solid var(--line-2); animation: wf2-rise 160ms ease-out; }
.wf2-drawer[data-collapsed="1"] { height: auto; }
@keyframes wf2-rise { from { opacity: 0.6; } to { opacity: 1; } }
.wf2-drawer-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; padding: 10px 16px; border-top: 2px solid transparent; margin-top: -2px;
  border-bottom: 1px solid var(--line-1); font-size: 13px; }
.wf2-drawer-title { margin: 0; font-size: 16px; font-weight: 600; color: var(--ink-1); }
.wf2-health { display: inline-flex; align-items: center; gap: 6px; color: var(--ink-2); }
.wf2-drawer-actions { margin-left: auto; display: flex; align-items: center; gap: 4px; }
.wf2-drawer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px 18px; display: flex; flex-direction: column; gap: 14px; }
.wf2-slots { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.wf2-slot { padding: 10px 12px; border-radius: 9px; border: 1px solid var(--line-1); background: color-mix(in srgb, var(--abyss) 60%, transparent); min-width: 0; }
.wf2-slot[data-empty="1"] { border-style: dashed; background: transparent; }
.wf2-slot[data-empty="1"] .wf2-slot-value { color: var(--ink-2); font-style: italic; }
.wf2-slot-label { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 700; letter-spacing: 0.1em; color: var(--ink-2); margin-bottom: 5px; }
.wf2-slot-flag { font-size: 12px; letter-spacing: 0.02em; text-transform: none; font-weight: 500; color: var(--warn); }
.wf2-slot-value { font-size: 13.5px; line-height: 1.45; color: var(--ink-1); overflow-wrap: break-word; }
.wf2-slot-value.mono, .wf2 .mono { font-family: var(--mono); }
.wf2-steps { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }
.wf2-steps li { display: flex; align-items: center; gap: 7px; font-size: 13px; min-width: 0; }
.wf2-steps li .mono { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-drawer-cols { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.wf2-facts { margin: 0; padding: 10px 12px; border-radius: 9px; border: 1px solid var(--line-1); background: color-mix(in srgb, var(--abyss) 60%, transparent); display: flex; flex-direction: column; gap: 6px; font-size: 13px; min-width: 0; }
.wf2-facts-title { font-size: 12px; font-weight: 700; letter-spacing: 0.1em; color: var(--ink-2); }
.wf2-facts > div:not(.wf2-facts-title) { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 8px; }
.wf2-facts dt { color: var(--ink-2); font-size: 12.5px; }
.wf2-facts dd { margin: 0; color: var(--ink-1); overflow-wrap: anywhere; }
.wf2-findings, .wf2-mini-runs { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.wf2-findings li { display: flex; gap: 8px; align-items: baseline; line-height: 1.4; }
.wf2-findings li[data-quiet="1"] { opacity: 0.6; }
.wf2-mini-runs li { display: flex; align-items: center; gap: 10px; }
.wf2-skill-list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.wf2-skill-list button { width: 100%; display: grid; grid-template-columns: 12px minmax(0, 0.8fr) minmax(0, 1.6fr); align-items: center; gap: 8px; text-align: left;
  padding: 7px 10px; border-radius: 8px; border: 1px solid var(--line-1); background: color-mix(in srgb, var(--abyss) 45%, transparent); color: var(--ink-1); font-size: 12.5px; cursor: pointer; }
.wf2-skill-list button:hover { border-color: var(--line-3); }
.wf2-skill-list button > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf2-skill-list .wf2-skill-cell { display: flex; align-items: center; gap: 6px; min-width: 0; }
.wf2-skill-cell .wf2-skill-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.wf2-skill-name { font-weight: 600; }

/* ── Activity log ── */
.wf2-log { display: flex; flex-direction: column; gap: 10px; }
.wf2-log-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; font-size: 12.5px; }
.wf2-log-tools { display: flex; align-items: center; gap: 8px; padding-left: 12px; border-left: 1px solid var(--line-2); }
.wf2-log-head { padding-bottom: 8px; border-bottom: 1px solid var(--line-1); }
.wf2-log-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; border-top: 1px solid var(--line-1); }
.wf2-log-day { padding: 12px 6px 4px; font-size: 12px; font-weight: 700; letter-spacing: 0.01em; color: var(--ink-2); font-family: var(--mono); }
.wf2-log-row { border-bottom: 1px solid var(--line-1); }
.wf2-log-stages { display: inline-flex; align-items: center; justify-self: start; font-style: normal; line-height: 1; }
.wf2-log-stages i { font-style: normal; font-size: 11px; width: 12px; text-align: center; color: var(--bone); }
.wf2-log-stages i[data-x="trigger"] { color: var(--freedom); }
.wf2-log-stages i[data-x="model"] { color: var(--relationships); }
.wf2-log-stages i[data-x="judgment"] { color: var(--money); }
.wf2-log-stages i[data-x="human"] { color: var(--creative); }
.wf2-log-stages i[data-x="output"], .wf2-log-stages i[data-x="unknown"] { color: var(--ash); }
.wf2-log-stages span { display: inline-flex; align-items: center; }
.wf2-log-stages b { display: inline-block; width: 10px; border-top: 1px solid var(--slate); margin: 0 2px; }
.wf2-log-line { width: 100%; display: grid; grid-template-columns: 14px 46px 10px minmax(0, max-content) minmax(0, 1fr) 150px 118px 64px; align-items: center; gap: 10px;
  padding: 6px 6px; background: none; border: 0; text-align: left; color: var(--ink-1); font-size: 13px; cursor: pointer; font-family: var(--mono); }
.wf2-log-line:hover { background: color-mix(in srgb, var(--halo) 2.7%, transparent); }
.wf2-log-time { color: var(--ink-2); font-size: 12.5px; }
.wf2-log-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.wf2-log-titlecell { display: flex; align-items: center; gap: 6px; min-width: 0; }
.wf2-log-titlecell .wf2-log-title { min-width: 0; }
.wf2-log-trigger { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.wf2-log-dur { text-align: right; font-size: 12px; }
.wf2-log-detail { margin: 0 6px 10px 30px; padding: 10px 14px; border-radius: 9px; border: 1px solid var(--line-1); background: color-mix(in srgb, var(--abyss) 50%, transparent); display: flex; flex-direction: column; gap: 10px; }
.wf2-log-detail dl { margin: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 24px; font-size: 12.5px; }
.wf2-log-detail dl > div { display: grid; grid-template-columns: 80px minmax(0, 1fr); gap: 8px; }
.wf2-log-detail dt { color: var(--accent-soft); }
.wf2-log-detail dd { margin: 0; color: var(--ink-1); overflow-wrap: anywhere; }
.wf2-log-note { font-family: var(--mono); font-size: 12px; }
.wf2-log-actions { display: flex; gap: 4px; }

@media (max-width: 1100px) {
  .wf2-hero { grid-template-columns: minmax(0, 1fr); justify-items: center; }
  .wf2-hero > .wf2-tiles { width: 100%; }
  .wf2-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .wf2-tr { grid-template-columns: 22px minmax(0, 1fr) minmax(0, 0.6fr) 178px; }
  .wf2-tr > :nth-child(4), .wf2-tr > :nth-child(6) { display: none; }
  .wf2-row-actions { grid-column: 2 / -1; justify-content: flex-start; }
  .wf2-slots, .wf2-drawer-cols { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .wf2-drawer { height: 55%; }
}
@media (max-width: 640px) {
  .wf2-search { min-width: 0; width: 100%; }
  /* Phone: name and last run share the first line, status sits under the name, actions under that. */
  .wf2-th { display: none; }
  .wf2-tr { grid-template-columns: 14px minmax(0, 1fr) auto; gap: 4px 10px; }
  .wf2-tr > :nth-child(1) { grid-row: 1; grid-column: 1; }
  .wf2-tr > :nth-child(2) { grid-row: 1; grid-column: 2; }
  .wf2-tr > :nth-child(5) { grid-row: 1; grid-column: 3; font-size: 12px; }
  .wf2-tr > :nth-child(3) { grid-row: 2; grid-column: 2 / -1; }
  .wf2-tr > .wf2-row-actions { grid-row: 3; grid-column: 2 / -1; }
  .wf2-table[data-first-boot] .wf2-tr > :nth-child(5) { max-width: 9.5em; text-align: right; }
  .wf2-log-line { grid-template-columns: 14px 44px 10px minmax(0, 1fr) auto; }
  .wf2-log-trigger, .wf2-log-dur, .wf2-log-stages { display: none; }
  .wf2-slots, .wf2-drawer-cols, .wf2-skill-list, .wf2-log-detail dl { grid-template-columns: minmax(0, 1fr); }
}
@media (prefers-reduced-motion: reduce) {
  .wf2-spin, .wf2-drawer { animation: none !important; }
  .wf2-canvas .react-flow__minimap { transition: none; }
  .wf2-switch, .wf2-switch::after { transition: none; }
}
`;

export function V2Styles() {
  return <style>{CSS}</style>;
}

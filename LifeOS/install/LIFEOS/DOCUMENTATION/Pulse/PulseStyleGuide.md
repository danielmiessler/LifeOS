---
last_updated: 2026-11-12T00:00:00Z
last_updated_by: da
convention: lifeos-freshness-v1
version: 1.0.0.5
---

# Pulse Style Guide — A Glass Sheet in a Night Room

> The standing visual system for every Pulse surface (2026-08-17 redo as a futuristic transparent-dashboard register; retuned since to the blue technical dashboard the code now draws: drafting grid, near-opaque sheet, Advocate type). The live, rendered version of this guide is the dashboard's own `/styleguide` route — that page is built from the real chrome primitives, so it is both spec and regression canary. This doc records the rules; the tokens live in ONE place.

## Sources of truth

- **Tokens + material classes:** `LIFEOS/PULSE/Observability/src/app/globals.css` (`:root` block + `.glass` / `.glass-raised` / `.glass-sunken` / `.glass-hover` / `.page-enter` / `.data-glow`)
- **Primitives:** `src/components/ui/chrome.tsx` (PageShell, PageHeader, Panel, PanelHeader, StatTile, TabBar, Pill, EmptyState) — pages consume these, never hand-rolled cards
- **Live guide:** `http://localhost:31337/styleguide` (System nav → Style)

## The register

Futuristic transparent dashboard, kept human. Six rules:

1. **The page is a glass object in a room.** Every route renders as ONE sheet (`.glass-sheet`: `--sheet-bg` at 0.96 alpha, a 1px `--line-1` edge, `rounded-xl`, page margins, 1680px max width) on the ground; the app header is a detached floating `rounded-2xl` bar above it (28px backdrop blur). Never full-bleed content on the ground, except the full-bleed dashboards (`PageShell fullBleed`).
2. **Glass is light, not paint.** Four tiers, edge-lit (inset 1px white highlight) and shadowed into depth, the sheet near-opaque and the others translucent: `glass-sheet` (the page), `glass` (smoke-glass cards), `glass-raised` (palette/modals), `glass-sunken` (wells), plus `glass-silver` — the bright gradient KPI tier, at most one per view.
3. **One ground, one grid.** The atmosphere is global: a super-dark-blue ground (`--ground`) on `html`, and on `body::before` a faint blue radial wash over a 48px drafting grid. There is no bokeh, lamp glow, vignette or film grain any more (`body::after` and `html::before` are empty). Pages never paint their own backdrops; the ground lives on `html` only and `body` stays transparent (paint order: an opaque body hides the negative-z backdrop).
4. **The instrument layer is non-negotiable.** A short hairline under every PageHeader title (accent blue fading to transparent), numbered section headers (the `.pulse-page` counter and `.pulse-section-header::before`), and tabular mono data. Without these the blue frame reads flat.
5. **Two voices, Advocate display.** Page titles (`h1`) are Advocate N34 at weight 400 and section heads are lower-cased Advocate; data is Triplicate mono (`.mono`, tabular numerals; `.data-glow` is kept for consumers and adds no glow); narrative body is Concourse T3. Voices never swap roles.
6. **Three motion gestures, no more.** Page-enter rise (480ms, PageShell), hover lift (−1px + edge brighten, 250ms) and the loading skeleton shimmer (1.5s). There is no backdrop drift or breathing cycle any more. All CSS time-based (frame-rate independent). The shipped `globals.css` stills the page-enter rise under `prefers-reduced-motion: reduce`; whether an install drops or widens that gate is its own design preference. Body text never moves.

## Token names are the API

`--ground`, `--surface-1..3`, `--line-1..3`, `--ink-1..3`, `--accent-blue`, `--accent-soft`, `--ember`, the six life-dimension hues, and the glass knobs (`--glass-blur`, `--glass-edge`, `--glass-edge-hover`, `--glass-shadow`, `--sheet-bg`, `--sheet-blur`). Values may be retuned (the aurora→dusk-room pivot changed only values and backdrop layers); names are stable so 30+ consumer files never change. The DA accent blue stays the interactive accent; amber/ember is the atmosphere, never a status color.

## Don't

- No opaque hand-rolled card backgrounds; no second palette anywhere.
- No page-local backdrops or bespoke auroras.
- No light/near-white grounds.
- No purple-mesh-on-white glassmorphism clichés; the ember stays ambient, never a status color.

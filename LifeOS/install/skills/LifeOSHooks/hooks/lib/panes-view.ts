/**
 * panes-view.ts — which other herdr sessions need the principal (FUNCTIONHOOKS ISC-202..206).
 *
 * Pure: no `$`, no I/O. The plugin runs `herdr agent list` and hands its JSON here. A session needs the principal only
 * when its agent is `blocked` (an approval or a question is open). A `done` session is not listed: herdr's sidebar
 * already shows it, and a row per finished turn crowded every prompt.
 * The pane this session runs in is left out: the principal is already looking at it.
 */

import { blankLabelControls } from "./route-label";

export type PaneAttention = { pane: string; session: string; title: string; status: "blocked" };

/** At most this many sessions get a row of their own; the rest fold into one `+N more` line. */
export const MAX_PANE_ROWS = 4;

/** Strip the pane's leading status glyph while retaining the full title. */
export function paneTitle(title: string): string {
  return title.replace(/^[^\p{L}\p{N}]+/u, "").trim() || "Session";
}

/** The sessions needing the principal, from `herdr agent list` output. Unreadable output is none. */
export function attentionPanes(json: string, ownPane: string): PaneAttention[] {
  let agents: unknown;
  try { agents = (JSON.parse(json) as { result?: { agents?: unknown } }).result?.agents; } catch { return []; }
  if (!Array.isArray(agents)) return [];
  const out: PaneAttention[] = [];
  for (const a of agents as Array<Record<string, unknown>>) {
    const status = a.agent_status;
    if (status !== "blocked" || a.pane_id === ownPane) continue;
    const session = (a.agent_session as { value?: unknown } | undefined)?.value;
    out.push({ pane: String(a.pane_id ?? ""), session: typeof session === "string" ? session : "", title: paneTitle(String(a.terminal_title_stripped ?? a.terminal_title ?? "")), status });
  }
  return out;
}

/** The row text: `⏸ Needs you`, the full title, then what the session waits on when known. */
export function attentionRow(p: PaneAttention, note?: string): { icon: string; title: string; note: string | null } {
  return {
    icon: "⏸ Needs you",
    title: blankLabelControls(p.title),
    note: note ? blankLabelControls(String(note)) : note ?? null,
  };
}

/** A stable key for the set, so an unchanged poll redraws nothing. */
export function attentionKey(xs: readonly PaneAttention[]): string {
  return xs.map((x) => `${x.status}:${x.pane}:${x.title}`).join("|");
}

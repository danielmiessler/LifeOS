// Priority order for /risk (Cassandra ISA ISC-39). Pure, so the numbers the page shows are tested.
// Scenarios: hot first, then score, then id. Register: open rows first, then score, then id.

export interface Brief { id: string; title: string; level: string; score: number; status: string }
export interface ScenarioNode { id: string; title: string; level: string; score: number; hot: { hot: boolean; achilles: string[]; incidents: string[] }; estate: Brief[] }

const byId = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export function rankScenarios<T extends ScenarioNode>(tree: T[]): Array<{ node: T; rank: number }> {
  return [...tree]
    .sort((a, b) => Number(b.hot.hot) - Number(a.hot.hot) || b.score - a.score || byId(a.id, b.id))
    .map((node, i) => ({ node, rank: i + 1 }));
}

/** Every estate row once: those nested under a scenario (with that scenario as parent) and the unparented ones. */
export function rankEstate(tree: ScenarioNode[], unparented: Brief[]): Array<{ row: Brief; rank: number; parent: string | null }> {
  const seen = new Map<string, { row: Brief; parent: string | null }>();
  for (const n of tree) for (const e of n.estate) if (!seen.has(e.id)) seen.set(e.id, { row: e, parent: n.id });
  for (const e of unparented) if (!seen.has(e.id)) seen.set(e.id, { row: e, parent: null });
  return [...seen.values()]
    .sort((a, b) => Number(b.row.status === "open") - Number(a.row.status === "open") || b.row.score - a.row.score || byId(a.row.id, b.row.id))
    .map((x, i) => ({ ...x, rank: i + 1 }));
}

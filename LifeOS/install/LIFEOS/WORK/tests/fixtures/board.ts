/**
 * Test board for the dispatcher, decomposer and worker tests: the in-memory fake gh plus the three reads the dispatcher
 * adds (issue timeline, body-edit history, comments), a captured Replay writer, a fake spawner and a fake clock.
 * Nothing here reaches a real repo, process or Vigil.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFakeGh, type FakeIssue } from "./fake-gh";
import type { GhRunner } from "../../lib/gh";
import { openContext, type WorkCtx } from "../../lib/work";
import type { DispatchLimits } from "../../lib/config";
import type { BoardRow } from "../../Decompose";
import type { ReplayInput } from "../../../REPLAY/index";
import type { VigilEvent } from "../../../TOOLS/lib/VigilOptional";

export const T0 = Date.parse("2026-03-01T12:00:00Z");
export const LABEL = "da-can-take";
export const CFG: DispatchLimits = {
  approvedLabelers: ["alice"], maxWorkers: 2, maxAttempts: 3, staleAfterMinutes: 20,
  maxRunsPerCard: 5, maxRunsPerDay: 20, deadManMinutes: 30, decompositionDepth: 1,
};

export interface TEvent { event: string; created_at: string; actor?: { login: string }; label?: { name: string } }
export interface Edits { lastEditedAt: string | null; editor: string | null; nodes: Array<{ createdAt: string; editor: string | null }> }

export function makeBoard(over: { cfg?: Partial<DispatchLimits>; env?: Record<string, string | undefined> } = {}) {
  const gh = makeFakeGh();
  const timeline = new Map<number, TEvent[]>();
  const edits = new Map<number, Edits>();
  /** `editors`: every account that edited the comment, in order (omit for a comment nobody edited). */
  const comments = new Map<number, Array<{ user: { login: string }; body: string; editors?: string[] }>>();
  const replayed: ReplayInput[] = [];
  const rows: BoardRow[] = [];
  const events: VigilEvent[] = [];
  const spawns: Array<{ card: number; session: string; pid: number }> = [];
  const livePids = new Set<number>();
  let nowMs = T0;
  let nextPid = 40_000;
  let uuid = 0;

  const runner: GhRunner = async (a, stdin) => {
    const joined = a.join(" ");
    const tl = joined.match(/issues\/(\d+)\/timeline/);
    if (a[0] === "api" && tl) return { code: 0, stderr: "", stdout: (timeline.get(Number(tl[1])) ?? []).map((e) => JSON.stringify(e)).join("\n") };
    const cm = joined.match(/issues\/(\d+)\/comments/);
    if (a[0] === "api" && cm) return { code: 0, stderr: "", stdout: (comments.get(Number(cm[1])) ?? []).map((c) => JSON.stringify(c)).join("\n") };
    if (a[0] === "api" && a[1] === "graphql" && (a.find((x) => x.startsWith("query=")) ?? "").includes("comments(")) {
      const n = Number(a[a.indexOf("-F") + 1]!.replace("number=", ""));
      const nodes = (comments.get(n) ?? []).map((c) => ({
        author: { login: c.user.login }, body: c.body,
        lastEditedAt: c.editors?.length ? "2026-03-01T11:00:00Z" : null,
        editor: c.editors?.length ? { login: c.editors[c.editors.length - 1] } : null,
        userContentEdits: { totalCount: c.editors?.length ?? 0, nodes: (c.editors ?? []).map((login) => ({ editor: { login } })) },
      }));
      return { code: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } }) };
    }
    if (a[0] === "api" && a[1] === "graphql") {
      const n = Number(a[a.indexOf("-F") + 1]!.replace("number=", ""));
      const e = edits.get(n) ?? { lastEditedAt: null, editor: null, nodes: [] };
      const issue = { lastEditedAt: e.lastEditedAt, editor: e.editor ? { login: e.editor } : null, userContentEdits: { totalCount: e.nodes.length, nodes: e.nodes.map((x) => ({ createdAt: x.createdAt, editor: x.editor ? { login: x.editor } : null })) } };
      return { code: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { issue } } }) };
    }
    return gh.runner(a, stdin);
  };

  const ctx: WorkCtx = openContext({
    repo: "o/r", runner, env: over.env ?? {}, dispatchLabel: LABEL, actor: async () => "alice",
    privateCheck: () => ({ ok: true }),
    replay: (row) => { replayed.push(row); rows.push({ ts: new Date(nowMs).toISOString(), data: row.data as Record<string, any> }); return { ok: true, row: {} as any }; },
  });

  const stateDir = mkdtempSync(join(tmpdir(), "work-dispatch-state-"));
  const cfg: DispatchLimits = { ...CFG, ...(over.cfg ?? {}) };

  /** Seed a card. `labeledBy` puts the dispatch label on it with a timeline event at `labeledAt`. */
  function card(n: number, o: { status?: string; labels?: string[]; labeledBy?: string; labeledAt?: string; body?: string; board?: boolean; state?: "open" | "closed"; subs?: number[]; title?: string; author?: string } = {}): FakeIssue {
    const labels = [...(o.status ? [`Status:${o.status}`] : []), ...(o.board ? ["work-board"] : []), ...(o.labels ?? [])];
    if (o.labeledBy) {
      labels.push(LABEL);
      timeline.set(n, [...(timeline.get(n) ?? []), { event: "labeled", created_at: o.labeledAt ?? "2026-03-01T10:00:00Z", actor: { login: o.labeledBy }, label: { name: LABEL } }]);
    }
    return gh.seed({ number: n, labels, body: o.body ?? `instructions for ${n}`, state: o.state ?? "open", subs: o.subs ?? [], title: o.title ?? `card ${n}`, author: o.author });
  }

  const deps = (extra: Record<string, unknown> = {}) => ({
    ctx, runner, cfg, stateDir, decompose: false as const,
    now: () => nowMs,
    rows: () => rows,
    emit: (e: VigilEvent) => { events.push(e); },
    uuid: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
    spawn: (j: { card: number; session: string }) => { const pid = nextPid++; spawns.push({ ...j, pid }); livePids.add(pid); return { pid }; },
    alive: (pid: number) => livePids.has(pid),
    ...extra,
  });

  return {
    gh, ctx, runner, cfg, stateDir, timeline, edits, comments, replayed, rows, events, spawns, livePids, card, deps,
    labelsOf: (n: number) => gh.issues.get(n)!.labels,
    statusOf: (n: number) => gh.issues.get(n)!.labels.find((l) => l.startsWith("Status:"))?.slice(7) ?? null,
    advance: (ms: number) => { nowMs += ms; },
    now: () => nowMs,
  };
}
export type Board = ReturnType<typeof makeBoard>;

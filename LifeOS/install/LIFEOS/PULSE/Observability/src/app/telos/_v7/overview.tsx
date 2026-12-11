"use client";

// The TELOS at a glance (Pulse ISA ISC-819): one tile per primitive, each its count and a drawn mark of its state, in the
// band's accent, linking down to its section. Every number here is counted from the TELOS the page already reads.
import type { CSSProperties, ReactNode } from "react";
import type { Telos } from "./data";
import { seriesColor } from "@/lib/halo-series";
import { noun } from "@/lib/count-words";
import { idealShare } from "./charts";
import { ACCENT, PartLine, Ring, SegmentBar, STATUS_TONE, SEVERITY_TONE, goalState, GOAL_STATE_TONE, ratioTone, parseMetric, tint, type Part } from "./glow";

function Tile({ href, label, value, accent, mark, note, name }: { href: string; label: string; value: ReactNode; accent: string; mark: ReactNode; note: ReactNode; name: string }) {
  const style: CSSProperties = {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    gap: 7,
    minWidth: 0,
    borderRadius: 10,
    padding: "10px 12px 11px",
    background: `linear-gradient(160deg, ${tint(accent, 14)}, ${tint(accent, 3)} 80%)`,
    boxShadow: `inset 0 0 0 1px ${tint(accent, 26)}`,
    textDecoration: "none",
  };
  return (
    <a
      href={href}
      data-glance={name}
      data-accent={accent}
      style={style}
      onClick={(e) => {
        const el = typeof document !== "undefined" ? document.getElementById(href.slice(1)) : null;
        if (el) { e.preventDefault(); el.scrollIntoView({ behavior: "smooth", block: "start" }); }
      }}
    >
      <span style={{ fontSize: 12.5, fontWeight: 700, color: accent, letterSpacing: ".02em" }}>{label}</span>
      <span style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ fontSize: 28, lineHeight: "30px", fontWeight: 300, color: "var(--halo)", fontFamily: "var(--mono)" }}>{value}</span>
        {mark}
      </span>
      <span style={{ fontSize: 11.5, color: "var(--ash)", fontFamily: "var(--mono)", lineHeight: "15px" }}>{note}</span>
    </a>
  );
}

export function Glance({ telos }: { telos: Telos }) {
  const { problems, missions, goals, metrics, challenges, strategies, projects, team } = telos;
  if (problems.length + goals.length + projects.length + challenges.length === 0) return null;
  const work = projects.flatMap((p) => p.work);
  const count = <T,>(xs: readonly T[], f: (x: T) => boolean) => xs.filter(f).length;

  const sevParts: Part[] = (["high", "med", "low"] as const).map((s) => ({ key: s, label: s, value: count(problems, (p) => p.severity === s), color: SEVERITY_TONE[s]! }));
  const addressed = new Set(missions.flatMap((m) => m.addresses ?? []));
  const goalParts: Part[] = (["active", "achieved", "dropped"] as const).map((s) => ({ key: s, label: s, value: count(goals, (g) => goalState(g.title) === s), color: GOAL_STATE_TONE[s] }));
  const answered = count(challenges, (c) => strategies.some((s) => s.overcomes.includes(c.id)));
  const stratParts: Part[] = [
    { key: "doing", label: "doing now", value: count(strategies, (s) => !!s.active), color: "var(--hand)" },
    { key: "linked", label: "linked", value: count(strategies, (s) => !s.active && s.overcomes.length + s.implements.length > 0), color: ACCENT.strategies },
    { key: "idle", label: "unlinked", value: count(strategies, (s) => !s.active && s.overcomes.length + s.implements.length === 0), color: tint(ACCENT.strategies, 35) },
  ];
  const projParts: Part[] = (["green", "amber", "red"] as const).map((s) => ({ key: s, label: s === "green" ? "moving" : s === "amber" ? "need a look" : "stuck", value: count(projects, (p) => p.status === s), color: STATUS_TONE[s] }));
  const workParts: Part[] = (["green", "amber", "red"] as const).map((s) => ({ key: s, label: s === "green" ? "moving" : s === "amber" ? "need a look" : "stuck", value: count(work, (w) => w.status === s), color: STATUS_TONE[s] }));
  const teamParts: Part[] = [
    { key: "human", label: noun(count(team, (t) => t.kind === "human"), "human"), value: count(team, (t) => t.kind === "human"), color: "var(--hand)" },
    { key: "agent", label: noun(count(team, (t) => t.kind === "agent"), "agent"), value: count(team, (t) => t.kind === "agent"), color: ACCENT.team },
  ];
  const metricDots = metrics.map((m) => {
    const p = parseMetric(m.value, m.label);
    return { id: m.id, color: p.kind === "ratio" ? ratioTone(p.a / Math.max(1, p.b)) : ACCENT.metrics, title: `${m.id} ${m.label}: ${m.value}${m.unit}` };
  });
  const bar = (parts: Part[], name: string) => <SegmentBar parts={parts} name={name} height={6} />;
  const sentence = (parts: Part[]) => { const items = parts.filter((p) => p.value > 0).map((p) => `${p.value} ${p.label}`); return items.length ? <PartLine items={items} style={{ columnGap: 8 }} /> : <span style={{ display: "block", marginTop: 5 }}>none yet</span>; };

  return (
    <div data-glance-strip style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(128px, 100%), 1fr))", gap: 10, minWidth: 0 }}>
      <Tile name="problems" href="#sec-problems" label="Problems" value={problems.length} accent={ACCENT.problems}
        mark={<Ring value={addressed.size} max={problems.length} accent={ACCENT.problems} size={30} stroke={3} center="" title={`${addressed.size} of ${problems.length} addressed by a mission`} />}
        note={<>{bar(sevParts, "glance-problems")}{sentence(sevParts)}</>} />
      <Tile name="missions" href="#sec-mission" label="Missions" value={missions.length} accent={ACCENT.mission}
        mark={<span aria-hidden style={{ display: "inline-flex", gap: 3 }}>{missions.map((m) => <span key={m.id} title={m.title} style={{ width: 9, height: 9, borderRadius: 999, background: ACCENT.mission, boxShadow: `0 0 8px ${tint(ACCENT.mission, 60)}` }} />)}</span>}
        note={`${goals.length} goals serve them`} />
      <Tile name="goals" href="#sec-goals" label="Goals" value={goals.length} accent={ACCENT.mission}
        mark={<Ring value={goalParts[0]!.value} max={goals.length} accent={ACCENT.mission} size={30} stroke={3} center="" title={`${goalParts[0]!.value} of ${goals.length} goals active`} />}
        note={<>{bar(goalParts, "glance-goals")}{sentence(goalParts)}</>} />
      <Tile name="metrics" href="#sec-metrics" label="Metrics" value={metrics.length} accent={ACCENT.metrics}
        mark={<span style={{ display: "inline-flex", gap: 3 }}>{metricDots.map((d) => <span key={d.id} title={d.title} role="img" aria-label={d.title} style={{ width: 9, height: 9, borderRadius: 2, background: d.color }} />)}</span>}
        note="measured live" />
      <Tile name="challenges" href="#sec-challenges" label="Challenges" value={challenges.length} accent={ACCENT.challenges}
        mark={<Ring value={answered} max={challenges.length} accent={ACCENT.challenges} size={30} stroke={3} center="" title={`${answered} of ${challenges.length} answered by a strategy`} />}
        note={`${answered}/${challenges.length} answered`} />
      <Tile name="strategies" href="#sec-strategies" label="Strategies" value={strategies.length} accent={ACCENT.strategies}
        mark={<Ring value={stratParts[0]!.value + stratParts[1]!.value} max={strategies.length} accent={ACCENT.strategies} size={30} stroke={3} center="" title={`${stratParts[0]!.value + stratParts[1]!.value} of ${strategies.length} strategies doing or linked`} />}
        note={<>{bar(stratParts, "glance-strategies")}{sentence(stratParts)}</>} />
      <Tile name="projects" href="#sec-projects" label="Projects" value={projects.length} accent={ACCENT.projects}
        mark={<Ring value={projParts[0]!.value} max={projects.length} accent={STATUS_TONE.green} size={30} stroke={3} center="" title={`${projParts[0]!.value} of ${projects.length} projects moving`} />}
        note={<>{bar(projParts, "glance-projects")}{sentence(projParts)}</>} />
      <Tile name="threads" href="#sec-projects" label="Threads" value={work.length} accent={ACCENT.projects}
        mark={<Ring value={workParts[0]!.value} max={work.length} accent={STATUS_TONE.green} size={30} stroke={3} center="" title={`${workParts[0]!.value} of ${work.length} threads moving`} />}
        note={<>{bar(workParts, "glance-threads")}{sentence(workParts)}</>} />
      <Tile name="team" href="#sec-team" label="Team" value={team.length} accent={ACCENT.team}
        mark={<span aria-hidden style={{ display: "inline-flex" }}>{team.slice(0, 4).map((t, i) => <span key={t.id} style={{ width: 22, height: 22, marginLeft: i ? -6 : 0, borderRadius: 999, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 12, lineHeight: "22px", fontWeight: 700, color: "var(--abyss)", background: t.kind === "human" ? "var(--hand)" : seriesColor(i + 1), boxShadow: "0 0 0 2px var(--midnight)" }}>{t.avatar}</span>)}</span>}
        note={<>{bar(teamParts, "glance-team")}{sentence(teamParts)}</>} />
    </div>
  );
}

/** The title band's key numbers, as Today and Life carry theirs: how close to ideal, the active goals, the stuck
 *  projects and the threads in flight, each a drawn mark with its word. */
export function TitleStats({ telos, calm = false }: { telos: Telos; calm?: boolean }) {
  const share = idealShare(telos.dimensions);
  const active = telos.goals.filter((g) => goalState(g.title) === "active").length;
  const stuck = telos.projects.filter((p) => p.status === "red").length;
  const threads = telos.projects.reduce((a, p) => a + p.work.length, 0);
  const stat = (key: string, value: string, label: string, tone: string, mark: ReactNode) => (
    <span key={key} data-title-stat={key} style={{ display: "inline-flex", alignItems: "center", gap: 8, whiteSpace: "nowrap" }}>
      {mark}
      <span style={{ fontFamily: "var(--mono)", fontSize: 18, fontWeight: 300, color: "var(--halo)" }}>{value}</span>
      <span style={{ fontSize: 12.5, fontWeight: 600, color: tone }}>{label}</span>
    </span>
  );
  return (
    <span data-title-stats style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 20px" }}>
      {share.pct !== null && stat("ideal", `${share.pct}%`, "of ideal", "var(--hand)", <Ring value={share.pct} max={100} accent="var(--hand)" size={26} stroke={3} center="" title={`${share.pct}% of your ideal state`} />)}
      {stat("goals", String(active), "active goals", ACCENT.mission, <Ring value={active} max={telos.goals.length} accent={ACCENT.mission} size={26} stroke={3} center="" title={`${active} of ${telos.goals.length} goals active`} />)}
      {/* The shipped sample (calm) names no "0 projects stuck" alarm when nothing is stuck (Pulse ISA F67). */}
      {(!calm || stuck > 0) && stat("stuck", String(stuck), "projects stuck", "var(--flare)", <Ring value={stuck} max={telos.projects.length} accent="var(--flare)" size={26} stroke={3} center="" title={`${stuck} of ${telos.projects.length} projects stuck`} />)}
      {stat("threads", String(threads), "threads", ACCENT.projects, <Ring value={telos.projects.flatMap((p) => p.work).filter((w) => w.status === "green").length} max={threads} accent={ACCENT.projects} size={26} stroke={3} center="" title={`${threads} threads in flight`} />)}
    </span>
  );
}

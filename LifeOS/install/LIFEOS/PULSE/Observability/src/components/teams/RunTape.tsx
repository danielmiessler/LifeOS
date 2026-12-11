"use client";

import { alpha, fmtClock, isNative, nameLabel, type TeamViewWire } from "./model";

const ROW = 28;

/**
 * The tape's time labels: the start, the quarters and the end, minus any whose clock reads the same as the label
 * before it. A two-minute session that would have read "14:29" five times reads "14:29 · 14:30 · 14:31"; the end
 * is kept whenever it differs from the label before it.
 */
export function tapeTicks(t0: number, span: number): Array<{ f: number; at: string; label: string }> {
  const all = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const at = new Date(t0 + f * span).toISOString();
    return { f, at, label: fmtClock(at) };
  });
  const out: typeof all = [];
  for (const t of all) {
    if (out.length && out[out.length - 1].label === t.label) {
      // Keep the end mark over a quarter that reads the same minute, so the axis still closes at the right edge.
      if (t.f === 1 && out.length > 1) out[out.length - 1] = t;
      continue;
    }
    out.push(t);
  }
  return out;
}
/** The lane key for every member without a lane of its own. Not a roster name: roster names never hold a space. */
const OTHERS = "others lane";

/**
 * The run as a tape: one lane per member, its active span shaded in its color, and every message a stroke from
 * the sender's lane to the recipient's at the moment it was sent. Clicking a stroke jumps to that message.
 *
 * `lanes` names the members that get a lane of their own (the stage's cards); everyone else shares one last lane,
 * so a session with a hundred agents stays a tape a dozen lanes tall. Without it every member has a lane.
 */
export function RunTape({ view, now, live, lanes: own }: { view: TeamViewWire; now: number; live: boolean; lanes?: string[] }) {
  const t0 = Date.parse(view.run.started);
  const t1 = Math.max(t0 + 60_000, view.run.ended ? Date.parse(view.run.ended) : live ? now : Math.max(t0, ...view.messages.map((m) => Date.parse(m.at))));
  const span = t1 - t0;
  const x = (iso: string | null) => {
    if (!iso) return null;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? Math.min(100, Math.max(0, ((t - t0) / span) * 100)) : null;
  };
  const ownSet = own ? new Set(own) : null;
  const laneMembers = ownSet ? view.members.filter((m) => ownSet.has(m.name)) : view.members;
  const rest = ownSet ? view.members.filter((m) => !ownSet.has(m.name)) : [];
  const lanes = [...laneMembers.map((m) => m.name), ...(rest.length ? [OTHERS] : [])];
  const laneOf = (n: string) => {
    const i = lanes.indexOf(n);
    return i >= 0 || !rest.length ? i : lanes.length - 1;
  };
  const ticks = tapeTicks(t0, span);
  const native = isNative(view);

  return (
    <section aria-labelledby="team-tape-title" className="halo-section">
      <div className="flex items-baseline justify-between gap-2">
        <h3 id="team-tape-title" className="team-section-title">{native ? "Session Tape" : "Run Tape"}</h3>
        <span className="font-mono text-[12px] text-pewter">{view.messages.length} messages over time</span>
      </div>
      <div className="mt-3 grid" style={{ gridTemplateColumns: "76px minmax(0,1fr)" }}>
        <div>
          {laneMembers.map((m) => (
            <div key={m.name} className="text-[12.5px] truncate flex items-center" style={{ height: ROW, color: m.color }}>{nameLabel(m.name, view.run.track)}</div>
          ))}
          {rest.length > 0 && (
            <div data-tape-others={rest.length} className="text-[12.5px] truncate flex items-center text-ash" style={{ height: ROW }} title={`${rest.length} more agents share this lane`}>
              {rest.length} more
            </div>
          )}
        </div>
        <div className="relative" style={{ height: lanes.length * ROW }}>
          {laneMembers.map((m, i) => {
            const a = x(m.started);
            const b = m.state === "working" ? 100 : x(m.lastActive);
            return (
              <div key={m.name} className="absolute left-0 right-0" style={{ top: i * ROW + ROW / 2, height: 1, background: "var(--line-1)" }}>
                {a !== null && b !== null && (
                  <div className="absolute rounded-full" style={{ left: `${a}%`, width: `${Math.max(0.6, b - a)}%`, top: -4, height: 9, background: alpha(m.color, 0.2), border: `1px solid ${alpha(m.color, 0.4)}` }} />
                )}
              </div>
            );
          })}
          {rest.length > 0 && (
            <div className="absolute left-0 right-0" style={{ top: laneMembers.length * ROW + ROW / 2, height: 1, background: "var(--line-1)" }} />
          )}
          {view.messages.map((msg) => {
            const px = x(msg.at);
            const from = laneOf(msg.from);
            const to = laneOf(msg.to);
            if (px === null || from < 0 || to < 0) return null;
            const c = view.run.roster.find((r) => r.name === msg.from)?.color ?? "var(--ash)";
            const othersLane = rest.length ? lanes.length - 1 : -1;
            if (from === othersLane || to === othersLane) {
              // To or from an agent without a lane: a bead on the named lane and a tick on the shared one, no stroke
              // between them, so a hundred briefs to folded agents read as a rhythm instead of a wall.
              const own = from === othersLane ? to : from;
              return (
                <a
                  key={msg.id}
                  href={`#team-msg-${msg.id}`}
                  data-tape-folded-msg
                  title={`${fmtClock(msg.at)} · ${nameLabel(msg.from, view.run.track)} → ${nameLabel(msg.to, view.run.track)}${msg.summary ? `: ${msg.summary}` : ""}`}
                  className="absolute"
                  style={{ left: `calc(${px}% - 3px)`, top: 0, width: 6, height: lanes.length * ROW }}
                >
                  {own !== othersLane && (
                    <span className="absolute left-1/2 -translate-x-1/2 rounded-full" style={{ top: own * ROW + ROW / 2 - 2, width: 4, height: 4, background: alpha(c, 0.7) }} />
                  )}
                  <span className="absolute left-1/2 -translate-x-1/2" style={{ top: othersLane * ROW + ROW / 2 - 4, width: 1.5, height: 8, background: alpha(c, 0.6) }} />
                </a>
              );
            }
            const top = Math.min(from, to) * ROW + ROW / 2;
            const h = Math.abs(to - from) * ROW;
            return (
              <a
                key={msg.id}
                href={`#team-msg-${msg.id}`}
                title={`${fmtClock(msg.at)} · ${nameLabel(msg.from, view.run.track)} → ${nameLabel(msg.to, view.run.track)}${msg.summary ? `: ${msg.summary}` : ""}`}
                className="absolute group"
                style={{ left: `calc(${px}% - 5px)`, top: top - 5, width: 10, height: h + 10 }}
              >
                <span className="absolute left-1/2 -translate-x-1/2" style={{ top: 5, height: h, width: 1.5, background: `linear-gradient(${from < to ? 180 : 0}deg, ${c}, ${alpha(c, 0.25)})` }} />
                <span className="absolute left-1/2 -translate-x-1/2 rounded-full group-hover:scale-150 transition-transform" style={{ top: from < to ? 1 : h + 1, width: 8, height: 8, background: c, boxShadow: `0 0 6px ${alpha(c, 0.8)}` }} />
                <span className="absolute left-1/2 -translate-x-1/2 rounded-full" style={{ top: from < to ? h + 2 : 2, width: 6, height: 6, border: `1.5px solid ${c}` }} />
              </a>
            );
          })}
        </div>
        <div />
        <div className="relative h-5 mt-1">
          {ticks.map((t) => (
            <span key={t.f} className="absolute font-mono text-[12px] text-pewter" style={{ left: `${t.f * 100}%`, transform: t.f === 0 ? "none" : t.f === 1 ? "translateX(-100%)" : "translateX(-50%)" }}>
              {t.label}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}

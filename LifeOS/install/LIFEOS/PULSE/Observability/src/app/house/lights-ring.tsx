"use client";

/**
 * The house as one halo: every light is a segment on the ring, grouped by
 * room, lit where it is on. The brightest room sits at twelve under the hand.
 * Drawn only from the /api/house rooms passed in; no data of its own.
 * Concept: pulse-redesign/halo/09-house.html.
 */

interface RingLight { id: string; on: boolean; reachable: boolean }
interface RingRoom { id: string; name: string; anyOn: boolean; bri: number | null; lights: RingLight[] }

const P = (cx: number, cy: number, r: number, phi: number): [number, number] => [
  cx + r * Math.sin((phi * Math.PI) / 180),
  cy - r * Math.cos((phi * Math.PI) / 180),
];
const arc = (cx: number, cy: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = P(cx, cy, r, a0);
  const [x1, y1] = P(cx, cy, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};

const briPct = (bri: number | null) => (bri === null ? null : Math.round((bri / 254) * 100));

export function LightsRing({ rooms, labels }: { rooms: RingRoom[]; labels: boolean }) {
  // Presentation order only: lit rooms first, brightest first, so the
  // brightest room starts at twelve under the hand.
  const ordered = rooms
    .filter((r) => r.lights.length > 0)
    .map((r, i) => ({ r, i }))
    .sort((a, b) =>
      Number(b.r.anyOn) - Number(a.r.anyOn) ||
      (b.r.anyOn ? (b.r.bri ?? 0) - (a.r.bri ?? 0) : 0) ||
      a.i - b.i,
    )
    .map(({ r }) => r);

  const total = ordered.reduce((n, r) => n + r.lights.length, 0);
  const on = ordered.reduce((n, r) => n + r.lights.filter((l) => l.on).length, 0);
  const brightest = ordered[0]?.anyOn ? ordered[0] : null;

  const W = 640, H = 460, cx = 320, cy = 230, R = 150;
  const ROOM_GAP = ordered.length > 1 ? 3 : 0;
  const START = 2;
  const avail = 360 - START - ROOM_GAP * ordered.length;
  const per = total > 0 ? avail / total : 0;
  const lightGap = Math.min(0.9, per * 0.25);

  let phi = START;
  const segs: { key: string; a0: number; a1: number; on: boolean; reachable: boolean }[] = [];
  const roomArcs: { room: RingRoom; a0: number; a1: number }[] = [];
  for (const room of ordered) {
    const a0 = phi;
    for (const l of room.lights) {
      segs.push({ key: `${room.id}:${l.id}`, a0: phi + lightGap / 2, a1: phi + per - lightGap / 2, on: l.on, reachable: l.reachable });
      phi += per;
    }
    roomArcs.push({ room, a0, a1: phi });
    phi += ROOM_GAP;
  }

  // Room labels: greedy placement, widest rooms first; a label that would
  // overlap one already placed is left to the room list beside the ring.
  const placed: { x0: number; x1: number; y0: number; y1: number }[] = [];
  const labelFor = new Set<string>();
  if (labels) {
    for (const { room, a0, a1 } of [...roomArcs].sort((p, q) => (q.a1 - q.a0) - (p.a1 - p.a0))) {
      if (a1 - a0 < 9) continue;
      const m = (a0 + a1) / 2;
      const s = Math.sin((m * Math.PI) / 180);
      const anchor = Math.abs(s) < 0.2 ? "middle" : s > 0 ? "start" : "end";
      const [tx, ty] = P(cx, cy, R + 30, m);
      const below = Math.cos((m * Math.PI) / 180) < -0.2;
      const y = below ? ty + 10 : ty - 4;
      const w = Math.max(room.name.length * 8, 90);
      const x0 = anchor === "start" ? tx : anchor === "end" ? tx - w : tx - w / 2;
      const box = { x0: x0 - 4, x1: x0 + w + 4, y0: y - 15, y1: y + 21 };
      const hitsHand = box.x0 < cx + 10 && box.x1 > cx - 10 && box.y0 < cy - R + 10;
      if (hitsHand || placed.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1)) continue;
      placed.push(box);
      labelFor.add(room.id);
    }
  }

  const viewBox = labels ? `0 0 ${W} ${H}` : `${cx - R - 26} ${cy - R - 42} ${2 * R + 52} ${2 * R + 68}`;

  return (
    <svg
      viewBox={viewBox}
      className="block w-full h-auto overflow-visible"
      role="img"
      aria-label={`The house as a ring of ${total} lights grouped by room, ${on} on`}
    >
      {/* the ring */}
      <circle cx={cx} cy={cy} r={R + 26} fill="none" stroke="var(--halo)" strokeOpacity={0.06} strokeWidth={22} />
      <circle cx={cx} cy={cy} r={R} fill="none" stroke="var(--halo)" strokeOpacity={0.5} strokeWidth={1.2} />

      {/* one tick per light, inside the ring */}
      {segs.map((s) => {
        const m = (s.a0 + s.a1) / 2;
        const [x0, y0] = P(cx, cy, R - 22, m);
        const [x1, y1] = P(cx, cy, R - (s.on ? 12 : 16), m);
        return (
          <line key={`t-${s.key}`} x1={x0} y1={y0} x2={x1} y2={y1}
            stroke={s.on ? "var(--halo)" : "var(--ash)"} strokeOpacity={s.on ? 1 : 0.34} strokeWidth={s.on ? 1.6 : 1} />
        );
      })}

      {/* one segment per light: lit = halo, off = halo at 34%, not answering = dotted */}
      {segs.map((s) =>
        !s.reachable ? (
          <path key={s.key} d={arc(cx, cy, R, s.a0, s.a1)} fill="none" stroke="var(--pewter)" strokeWidth={1.2} strokeDasharray="1.5 3" />
        ) : (
          <path key={s.key} d={arc(cx, cy, R, s.a0, s.a1)} fill="none" strokeWidth={10}
            stroke={s.on ? "var(--halo)" : "var(--ash)"} strokeOpacity={s.on ? 1 : 0.34}
            style={s.on ? { filter: "drop-shadow(0 0 4px color-mix(in srgb, var(--halo) 55%, transparent))" } : undefined} />
        ),
      )}

      {/* room labels, upright, anchored away from the centre with a 1 px leader */}
      {labels &&
        roomArcs.map(({ room, a0, a1 }) => {
          if (!labelFor.has(room.id)) return null;
          const m = (a0 + a1) / 2;
          const s = Math.sin((m * Math.PI) / 180);
          const anchor = Math.abs(s) < 0.2 ? "middle" : s > 0 ? "start" : "end";
          const [lx0, ly0] = P(cx, cy, R + 9, m);
          const [lx1, ly1] = P(cx, cy, R + 24, m);
          const [tx, ty] = P(cx, cy, R + 30, m);
          const lit = room.lights.filter((l) => l.on).length;
          const pct = briPct(room.bri);
          const below = Math.cos((m * Math.PI) / 180) < -0.2;
          const y = below ? ty + 10 : ty - 4;
          return (
            <g key={`l-${room.id}`}>
              <line x1={lx0} y1={ly0} x2={lx1} y2={ly1} stroke={room.anyOn ? "var(--halo)" : "var(--pewter)"} strokeWidth={1} />
              <text x={tx} y={y} textAnchor={anchor} fontFamily="var(--jura)" fontSize={13.5}
                fontWeight={room.anyOn ? 700 : 500} fill={room.anyOn ? "var(--halo)" : "var(--ash)"}>{room.name}</text>
              <text x={tx} y={y + 15} textAnchor={anchor} fontFamily="var(--mono)" fontSize={12.5}
                fill={room.anyOn ? "var(--bone)" : "var(--pewter)"}>
                {lit}/{room.lights.length} on{room.anyOn && pct !== null ? ` · ${pct}%` : ""}
              </text>
            </g>
          );
        })}

      {/* the hand: now, over the brightest room */}
      <line x1={cx} y1={cy - R + 46} x2={cx} y2={cy - R - 30} stroke="var(--hand)" strokeOpacity={0.16} strokeWidth={10} />
      <line x1={cx} y1={cy - R + 46} x2={cx} y2={cy - R - 30} stroke="var(--hand)" strokeWidth={2.6} />
      <circle cx={cx} cy={cy - R + 46} r={4.5} fill="var(--hand)" />
      <path d={`M${cx} ${cy - R - 38}L${cx - 6} ${cy - R - 27}L${cx + 6} ${cy - R - 27}Z`} fill="var(--hand)" />

      {/* the readout */}
      <text x={cx} y={cy + 8} textAnchor="middle" fontFamily="var(--jura)" fontWeight={300} fontSize={48} fill="var(--halo)">
        {on}
        <tspan fontSize={24} fill="var(--ash)"> of </tspan>
        {total}
      </text>
      <text x={cx} y={cy + 32} textAnchor="middle" fontFamily="var(--jura)" fontWeight={600} fontSize={13.5} fill="var(--ash)">
        lights on
      </text>
      {brightest && (
        <>
          <text x={cx} y={cy + 62} textAnchor="middle" fontFamily="var(--jura)" fontSize={14} fill="var(--bone)">
            <tspan fontFamily="var(--mono)" fontSize={12} fill="var(--ash)">Brightest </tspan>
            <tspan fontWeight={700} fontSize={15} fill="var(--halo)">{brightest.name}</tspan>
          </text>
          <text x={cx} y={cy + 80} textAnchor="middle" fontFamily="var(--mono)" fontSize={12.5} fill="var(--bone)">
            {briPct(brightest.bri) !== null ? `${briPct(brightest.bri)}% · ` : ""}
            {brightest.lights.length} light{brightest.lights.length === 1 ? "" : "s"}
          </text>
        </>
      )}
    </svg>
  );
}

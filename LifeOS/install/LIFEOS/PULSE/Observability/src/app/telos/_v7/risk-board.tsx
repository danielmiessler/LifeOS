"use client";

// The Life risk register, drawn for /telos (Pulse ISA ISC-827): a likelihood × impact matrix with every risk placed
// in its cell, coverage bars for prevent, detect and respond, and each risk as a card whose detail opens in place. It
// reads the same /api/telos/risks data through useLifeRisks and keeps the register's behaviours: the domain filter,
// ?risk= selection with "Show all risks", the scroll to #sec-risks, the open-findings link and every reference link.
// Achilles and Socrates keep the shared table (src/components/TelosRiskRegister.tsx).
import { useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/lib/api";
import { isScaffoldRow, notSetUp as unsetAnswer, sampleOf, type SampleTag } from "@/lib/samples";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { parseLifeRiskData, riskHref, riskQuery, selectRisks, type LifeRisk, type LifeRiskData } from "@/lib/telos-risks";
import { plainWords, sourceLabel } from "./plain";
import { SERIES } from "@/lib/halo-series";
import { Capsule, GlowBand, PartLine, Ring, SegmentBar, StatCell, tint, type Part } from "./glow";
import { useTelosSample } from "./sample-context";

const A = "var(--warn)";
const levelTone = (score: number) => (score >= 15 ? "var(--flare)" : score >= 10 ? "var(--warn)" : SERIES[3]);
const COVER_TONE: Record<string, string> = { have: SERIES[2], partial: SERIES[3], none: "var(--flare)", unknown: "var(--pewter)" };

/**
 * The board's tones. The reader's own register heats by score and flags missing coverage in the alarm colours; the shipped
 * sample (Pulse ISA F67) draws the same marks in calm series colours, so an invented example never reads as a live alarm.
 */
interface Tones { accent: string; level: (score: number) => string; cover: Record<string, string>; findings: string; calm: boolean }
const ALARM_TONES: Tones = { accent: A, level: levelTone, cover: COVER_TONE, findings: "var(--warn)", calm: false };
const CALM_TONES: Tones = {
  calm: true,
  accent: SERIES[4],
  level: (score) => (score >= 15 ? SERIES[4] : score >= 10 ? SERIES[1] : SERIES[5]),
  cover: { have: SERIES[2], partial: SERIES[1], none: "var(--pewter)", unknown: "var(--pewter)" },
  findings: SERIES[1],
};
const LAYERS = ["prevent", "detect", "respond"] as const;

/** A sample risk's id in words, "R0" → "Risk 1", and its number alone for a matrix dot (Pulse ISA F67: no raw tokens).
 *  Calm tones are the sample's, so the reader's own register keeps its ids as written. */
function riskLabel(id: string, tones: Tones, short = false): string {
  const m = tones.calm ? /^R(\d{1,3})$/.exec(id) : null;
  if (!m) return id;
  const n = Number(m[1]) + 1;
  return short ? String(n) : "Risk " + n;
}

/** Likelihood across, impact up: every risk sits in its cell as its id, the cell heated by likelihood × impact. */
function RiskMatrix({ risks, onPick, tones }: { risks: readonly LifeRisk[]; onPick: (id: string) => void; tones: Tones }) {
  const levelTone = tones.level;
  const cell = 46, pad = 26;
  const S = pad + cell * 5;
  return (
    <svg data-risk-matrix viewBox={`0 0 ${S + 4} ${S + 22}`} role="img" aria-label={`${risks.length} risks by likelihood and impact`} style={{ width: "100%", maxWidth: 300, height: "auto", display: "block", overflow: "visible" }}>
      {Array.from({ length: 25 }, (_, k) => {
        const l = (k % 5) + 1, im = Math.floor(k / 5) + 1;
        const x = pad + (l - 1) * cell, y = (5 - im) * cell;
        const heat = l * im;
        return <rect key={k} x={x + 1.5} y={y + 1.5} width={cell - 3} height={cell - 3} rx={5} fill={tint(levelTone(heat), 6 + heat * 1.6)} stroke={tint(levelTone(heat), 25)} />;
      })}
      {[1, 2, 3, 4, 5].map((v) => (
        <g key={v}>
          <text x={pad + (v - 0.5) * cell} y={S + 14} textAnchor="middle" fontSize={11} fill="var(--pewter)" fontFamily="var(--mono)">{v}</text>
          <text x={pad - 8} y={(5 - v + 0.5) * cell + 4} textAnchor="end" fontSize={11} fill="var(--pewter)" fontFamily="var(--mono)">{v}</text>
        </g>
      ))}
      <text x={pad + 2.5 * cell} y={S + 30} textAnchor="middle" fontSize={11} fill="var(--ash)">likelihood →</text>
      <text x={8} y={2.5 * cell} textAnchor="middle" fontSize={11} fill="var(--ash)" transform={`rotate(-90 8 ${2.5 * cell})`}>impact →</text>
      {[1, 2, 3, 4, 5].flatMap((l) => [1, 2, 3, 4, 5].map((im) => {
        const here = risks.filter((r) => r.likelihood === l && r.impact === im);
        if (here.length === 0) return null;
        const x = pad + (l - 1) * cell, y = (5 - im) * cell;
        return here.slice(0, 4).map((r, j) => {
          const cx = x + cell / 2 + (here.length > 1 ? (j % 2 ? 9 : -9) : 0);
          const cy = y + cell / 2 + (here.length > 2 ? (j < 2 ? -9 : 9) : 0);
          return (
            <g key={r.id} data-matrix-risk={r.id} style={{ cursor: "pointer" }} onClick={() => onPick(r.id)}>
              <title>{`${riskLabel(r.id, tones)} ${r.title} · ${r.level} ${r.score}/25`}</title>
              <circle cx={cx} cy={cy} r={here.length > 1 ? 9 : 13} fill={levelTone(r.score)} stroke="var(--midnight)" strokeWidth={1.5} />
              <text x={cx} y={cy + 3.5} textAnchor="middle" fontSize={here.length > 1 ? 8.5 : 10} fontWeight={700} fill="var(--abyss)" fontFamily="var(--mono)">{riskLabel(r.id, tones, true)}</text>
            </g>
          );
        }).concat(here.length > 4 ? [<text key="more" x={x + cell - 4} y={y + 10} textAnchor="end" fontSize={9} fill="var(--halo)">{`+${here.length - 4}`}</text>] : []);
      }))}
    </svg>
  );
}

function RiskCard({ r, open, onToggle, tones }: { r: LifeRisk; open: boolean; onToggle: () => void; tones: Tones }) {
  const tone = tones.level(r.score);
  const COVER_TONE = tones.cover;
  return (
    <article data-risk-id={r.id} data-accent={tone} style={{ position: "relative", minWidth: 0, borderRadius: 10, padding: "10px 12px 10px 14px", background: `linear-gradient(135deg, ${tint(tone, 10)}, ${tint(tone, 2)} 78%)`, boxShadow: open ? `inset 0 0 0 1.5px ${tint(tone, 55)}` : `inset 0 0 0 1px ${tint(tone, 22)}`, gridColumn: open ? "1 / -1" : undefined }}>
      <span aria-hidden style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 3, borderTopLeftRadius: 10, borderBottomLeftRadius: 10, background: tone }} />
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start", minWidth: 0 }}>
        <Ring value={r.score} max={25} accent={tone} size={38} center={<tspan fontSize={13}>{r.score}</tspan>} title={`${r.level} · ${r.score}/25 (L ${r.likelihood}/5 × I ${r.impact}/5)`} name={`risk-${r.id}`} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <a href={riskHref(r.id) ?? "/telos"} className="mono" style={{ fontSize: 12, color: "var(--pewter)", whiteSpace: "nowrap", textDecoration: "underline", textDecorationColor: "var(--slate)", textUnderlineOffset: 2 }}>{riskLabel(r.id, tones)}</a>
            {/* A sample names its score, never a "Critical" or "High" alarm word (Pulse ISA F67). */}
            <Capsule color={tone} name="risk-level">{tones.calm ? `score ${r.score}/25` : `${r.level} · ${r.score}/25`}</Capsule>
            <Capsule color="var(--ash)">{r.domain}</Capsule>
            <span className="mono" style={{ fontSize: 11.5, color: "var(--pewter)", whiteSpace: "nowrap" }}>{`L ${r.likelihood}/5 × I ${r.impact}/5`}</span>
          </div>
          <button type="button" aria-expanded={open} aria-controls={`risk-details-${r.id}`} onClick={onToggle}
            style={{ display: "flex", gap: 8, alignItems: "flex-start", width: "100%", textAlign: "left", marginTop: 4, fontSize: 13.5, lineHeight: 1.35, fontWeight: 700, color: "var(--halo)", cursor: "pointer", minHeight: 24 }}>
            <span aria-hidden style={{ color: "var(--pewter)" }}>{open ? "▾" : "▸"}</span>
            <span style={{ overflowWrap: "break-word" }}>{plainWords(r.title)}</span>
          </button>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4, marginTop: 6 }}>
            <span role="img" data-coverage-strip aria-label={LAYERS.map((key) => `${key} ${r[key]?.state ?? "unknown"}`).join(", ")} style={{ display: "inline-flex", gap: 2 }}>
              {LAYERS.map((key) => {
                const state = r[key]?.state ?? "unknown";
                const c = COVER_TONE[state] ?? "var(--pewter)";
                return (
                  <span key={key} data-cover={key} data-cover-state={state} title={`${key}: ${state}`}
                    style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", minWidth: 50, height: 20, padding: "0 5px", borderRadius: 4, fontSize: 11, fontWeight: 700, color: c, background: tint(c, 14), boxShadow: `inset 0 0 0 1px ${tint(c, 35)}`, whiteSpace: "nowrap" }}>
                    {`${key[0]!.toUpperCase()} · ${state}`}
                  </span>
                );
              })}
            </span>
            <span data-testid="open-findings">
              {r.open_findings === null ? <span className="mono" style={{ color: "var(--pewter)" }}>—</span>
                : r.open_findings > 0 ? <a href="/achilles#audit-report" style={{ textDecoration: "none" }}><Capsule color={tones.findings} name="findings">{`${r.open_findings} open`}</Capsule></a>
                : <Capsule color={SERIES[2]} name="findings">0 open</Capsule>}
            </span>
          </div>
          <div className="mono" style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px", marginTop: 6, fontSize: 11.5, color: "var(--ash)" }}>
            <span style={{ whiteSpace: "nowrap" }}>{`owner ${r.owner || "unknown"}`}</span>
            <span style={{ whiteSpace: "nowrap" }}>{`review ${r.review_by || "unknown"}`}</span>
          </div>
        </div>
      </div>
      <div id={`risk-details-${r.id}`} hidden={!open} style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--line-1)" }}>
        <p style={{ margin: "0 0 12px", fontSize: 14, lineHeight: 1.55, color: "var(--bone)", maxWidth: "90ch" }}>{r.scenario ? plainWords(r.scenario) : "Scenario unknown"}</p>
        <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))", gap: 14, margin: 0 }}>
          {LAYERS.map((key) => {
            const coverage = r[key];
            const state = coverage?.state ?? "unknown";
            return (
              <div key={key}>
                <dt style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 700, color: "var(--halo)", textTransform: "capitalize" }}>{key}<Capsule color={COVER_TONE[state] ?? "var(--pewter)"}>{state}</Capsule></dt>
                <dd style={{ margin: "4px 0 0", fontSize: 13, color: "var(--ash)", lineHeight: 1.5 }}>{coverage?.text ? plainWords(coverage.text) : "No current description recorded."}</dd>
              </div>
            );
          })}
        </dl>
        {r.links.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12, fontSize: 12.5, fontWeight: 600 }}>
            {r.links.map((l, i) => {
              const href = riskHref(l.ref);
              if (href) return <a key={i} href={href} style={{ color: "var(--halo)", textDecoration: "underline", textDecorationColor: "var(--slate)", textUnderlineOffset: 2 }}>{l.raw}</a>;
              const label = sourceLabel(l.kind, l.ref);
              if (label === l.ref && !l.ref.includes("/")) return <span key={i} style={{ color: "var(--pewter)" }}>{l.raw}</span>;
              const c = /runbook/i.test(l.kind) ? "var(--warn)" : SERIES[1];
              // A source in plain words; the path it names stays in the title.
              return (
                <span key={i} data-source={l.kind} title={l.raw}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%", padding: "1px 8px", borderRadius: 999, fontSize: 12.5, lineHeight: "18px", color: "var(--bone)", background: tint(c, 10), boxShadow: `inset 0 0 0 1px ${tint(c, 28)}`, overflowWrap: "anywhere" }}>
                  <span aria-hidden style={{ width: 6, height: 6, borderRadius: 999, background: c, flexShrink: 0 }} />
                  {label}
                </span>
              );
            })}
          </div>
        )}
      </div>
    </article>
  );
}

/**
 * The register without the shipped scaffold's `(sample) …` placeholder risks (Pulse ISA F67): those are the template's,
 * not the reader's, and no Sample mark covers them. A register that holds only placeholders was never set up.
 */
export function ownRisks(data: LifeRiskData): { data: LifeRiskData; scaffoldOnly: boolean } {
  const risks = data.risks.filter((r) => !isScaffoldRow(r.title));
  if (risks.length === data.risks.length) return { data, scaffoldOnly: false };
  return { data: { ...data, risks, count: risks.length }, scaffoldOnly: risks.length === 0 };
}

/**
 * The board's reading of one /api/telos/risks answer. Pure. `configured: false` means no risks were ever written down:
 * not set up, not a failed read. When the dashboard laid the shipped sample over that answer (Pulse ISA F67), the sample's
 * risks draw under its mark, and `sample` carries the tag.
 */
export function telosRisksView(body: unknown, failed = false): { data: LifeRiskData | null; error: boolean; notSetUp: boolean; sample: SampleTag | null } {
  const sample = sampleOf(body);
  const unset = unsetAnswer(body);
  const read = body === undefined || unset ? null : parseLifeRiskData(body);
  const parsed = read ? ownRisks(read) : null;
  const notSetUp = unset || !!parsed?.scaffoldOnly;
  const error = failed || (body !== undefined && !unset && !parsed);
  return { data: error || !parsed ? null : parsed.data, error, notSetUp, sample };
}

export function TelosRiskBoard() {
  const query = useApi<unknown>("/api/telos/risks", { refetchInterval: 60_000 });
  const { data, error, notSetUp, sample } = useMemo(() => telosRisksView(query.data, query.isError), [query.data, query.isError]);
  const pageSample = useTelosSample();
  const [domain, setDomain] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => { setSelected(riskQuery(window.location.search)); }, []);
  useEffect(() => {
    const target = selected || (new URLSearchParams(window.location.search).get("section") === "risks" ? "all" : null);
    if (data && target && scrolledTo.current !== target) {
      document.getElementById("sec-risks")?.scrollIntoView({ block: "start" });
      scrolledTo.current = target;
    }
  }, [selected, data]);
  const source = data?.risks ?? [];
  const risks = selectRisks(source, domain, selected);
  const pick = (id: string) => setExpanded((p) => ({ ...p, [id]: true }));
  const levelColor = (score: number) => (sample ? CALM_TONES : ALARM_TONES).level(score);
  const levels: Part[] = [
    { key: "critical", label: sample ? "scoring 15+" : "critical (15+)", value: risks.filter((r) => r.score >= 15).length, color: levelColor(15) },
    { key: "high", label: sample ? "scoring 10–14" : "high (10–14)", value: risks.filter((r) => r.score >= 10 && r.score < 15).length, color: levelColor(10) },
    { key: "lower", label: "below 10", value: risks.filter((r) => r.score < 10).length, color: levelColor(0) },
  ];
  const cover = (key: (typeof LAYERS)[number]): Part[] => ["have", "partial", "none", "unknown"].map((s) => ({ key: s, label: s, value: risks.filter((r) => (r[key]?.state ?? "unknown") === s).length, color: (sample ? CALM_TONES : ALARM_TONES).cover[s]! }));
  const findings = risks.reduce((a, r) => a + (r.open_findings ?? 0), 0);
  if (notSetUp) return null;
  const tones = sample ? CALM_TONES : ALARM_TONES;
  return (
    <div id="sec-risks" data-sensitive {...sampledScope(sample)} style={{ scrollMarginTop: 120 }}>
      <GlowBand
        name="risks"
        accent={tones.accent}
        sampleMark={false}
        title="Life risk register"
        meta={data ? `${risks.length} ${risks.length === 1 ? "risk" : "risks"} · highest score first` : undefined}
        sub="What could knock your life off course, and the current state of prevention, detection, and response."
        actions={
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
            {/* Under /telos's own sample the page header holds the one make-it-yours action, so the register carries the
                compact mark; drawn over a TELOS the reader set up, it keeps its own "Write your risks" action (Pulse ISA F67). */}
            {sample && <SampleMark sample={sample} compact={!!pageSample} />}
            <label style={{ fontSize: 12.5, fontWeight: 600, color: "var(--pewter)" }}>Domain
              <select aria-label="Risk domain" value={domain} onChange={(e) => { setDomain(e.target.value); setSelected(null); }}
                style={{ marginLeft: 8, background: "var(--surface-1)", border: "1px solid var(--line-2)", borderRadius: 6, padding: "6px 8px", fontSize: 13, fontWeight: 600, color: "var(--bone)" }}>
                <option value="all">All domains</option>
                {[...new Set(source.map((r) => r.domain))].sort().map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
            {selected && <button type="button" onClick={() => { setSelected(null); window.history.replaceState(null, "", "/telos?section=risks"); }} style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ash)", textDecoration: "underline", cursor: "pointer" }}>Show all risks</button>}
            <a href="/telos?section=risks" className="mono" style={{ fontSize: 12, color: "var(--ash)", textDecoration: "underline", textDecorationColor: "var(--slate)" }}>TELOS</a>
          </div>
        }
      >
        {error ? <p role="alert">Life risk register unavailable. Try reloading the page.</p> : !data ? <p role="status">Loading life risks…</p> : (
          <>
            {data.errors.length > 0 && <div role="alert" style={{ fontSize: 12.5, fontWeight: 600, color: "var(--warn)", marginBottom: 12 }}>Register needs attention: {data.errors.join("; ")}</div>}
            {risks.length === 0 ? (
              <p style={{ fontSize: 14, color: "var(--ash)" }}>{selected ? `Risk ${selected} is not in this register.` : "No risks recorded in this view."}</p>
            ) : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 20, alignItems: "flex-start" }}>
                <div style={{ flex: "0 1 270px", minWidth: 0, margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}>
                  <RiskMatrix risks={risks} onPick={pick} tones={tones} />
                  <StatCell name="risk-levels" label="by score" value={risks.length} accent={tones.accent} note={<><SegmentBar parts={levels} name="risk-levels" /><PartLine items={levels.filter((p) => p.value > 0).map((p) => `${p.value} ${p.label}`)} /></>} />
                  {LAYERS.map((key) => (
                    <div key={key} data-coverage-bar={key}>
                      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: "0 8px", fontSize: 12, color: "var(--ash)", marginBottom: 4 }}>
                        <span style={{ textTransform: "capitalize", fontWeight: 700, color: "var(--bone)" }}>{key}</span>
                        <span className="mono" style={{ whiteSpace: "nowrap" }}>{cover(key).filter((p) => p.value > 0).map((p) => `${p.value} ${p.label}`).join(" · ")}</span>
                      </div>
                      <SegmentBar parts={cover(key)} name={`cover-${key}`} />
                    </div>
                  ))}
                  <div className="mono" style={{ fontSize: 12, color: findings ? tones.findings : "var(--ash)" }}>{`${findings} open findings across these risks`}</div>
                </div>
                <div style={{ flex: "1 1 560px", minWidth: 0, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(290px, 100%), 1fr))", gap: 8, alignItems: "start" }}>
                  {risks.map((r) => {
                    const open = expanded[r.id] ?? selected === r.id;
                    return <RiskCard key={r.id} r={r} open={open} tones={tones} onToggle={() => setExpanded((p) => ({ ...p, [r.id]: !open }))} />;
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </GlowBand>
    </div>
  );
}

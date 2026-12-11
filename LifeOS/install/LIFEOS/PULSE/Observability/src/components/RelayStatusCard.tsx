"use client";

/**
 * Relay status card — the texting bridge drawn (Relay F26; Pulse ISA F44, ISC-1046): the grade, each health check as a
 * pass or fail tile, the last 24 hours as a time strip (bridge started, last inbound text, last reply, last self-check,
 * this check), the guard's denies over 24h by kind, and the lock, senders and options. Reads /api/relay/status
 * (modules/relay.ts), which carries no sender number and no hash, and holds no message counts by direction or channel,
 * so the page draws none. A down bridge, other than one bridge, a failed or stale self-check, or a loose state-file mode
 * reads red; unanswered texts or a missing config read amber; everything else green. Colours are theme variables only.
 */

import { useMemo, type ReactNode } from "react";
import { useApi } from "@/lib/api";
import { Activity, Clock, Inbox, KeyRound, Lock, LockOpen, MessageSquare, Reply, ShieldCheck, Users } from "lucide-react";
import { BarRow, Capsule, Donut, QuietState, Region, Swatch, GOOD, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import type { Dim } from "@/components/ui/chrome";
import SampleMark from "@/components/SampleMark";
import { sampleOf, type SampleTag } from "@/lib/samples";

export interface RelayStatus {
  available: boolean;
  reason?: string;
  checked_at?: string;
  service: "up" | "down";
  pid?: number;
  started?: string;
  startedAgo: string;
  lastInboundAt?: string;
  lastReplyAt?: string;
  lastInbound: string;
  lastReply: string;
  unansweredInbound: number;
  senders: number;
  lockState: string[];
  configOk: boolean;
  countersignSalted: boolean;
  tapEnabled: boolean;
  deniesLast24h: number;
  deniesByKind: Record<string, number>;
  looseModes: string[];
  /** Relay F26: bridge processes running, and the bridge's own last self-check. */
  bridges?: number;
  selfCheck?: "ok" | "failed" | "pending" | "stale";
  selfCheckAgo?: string;
  selfCheckProblems?: string[];
}

/** The card's grade: red when the bridge is down or a state file is world-readable, amber when attention is due. */
export function relayGrade(s: Pick<RelayStatus, "service" | "looseModes" | "unansweredInbound" | "configOk" | "bridges" | "selfCheck">): { dim: Dim; label: string } {
  if (s.service === "down" || s.looseModes.length > 0) return { dim: "err", label: s.service === "down" ? "Bridge down" : "Loose file modes" };
  if (s.bridges !== undefined && s.bridges !== 1) return { dim: "err", label: `${s.bridges} bridges running` };
  if (s.selfCheck === "failed" || s.selfCheck === "stale") return { dim: "err", label: s.selfCheck === "failed" ? "Self-check failed" : "Self-check stale" };
  if (!s.configOk) return { dim: "warn", label: "Config missing" };
  if (s.unansweredInbound > 0) return { dim: "warn", label: `${s.unansweredInbound} unanswered` };
  return { dim: "ok", label: "Healthy" };
}

const GRADE_COLOR: Record<string, string> = { err: "var(--flare)", warn: "var(--warn)", ok: GOOD };

export interface RelayCheck { key: string; label: string; pass: boolean; detail: string; warnOnly?: boolean }

/** Each health check the grade reads, as pass or fail with its detail, in the order the grade weighs them. Pure. */
export function relayChecks(s: RelayStatus): RelayCheck[] {
  return [
    { key: "bridge", label: "Bridge", pass: s.service === "up", detail: s.service === "up" ? "up, started " + s.startedAgo : "down" },
    { key: "bridges", label: "One bridge", pass: s.bridges === undefined || s.bridges === 1, detail: s.bridges === undefined ? "not reported" : s.bridges + " running" },
    { key: "self", label: "Self-check", pass: s.selfCheck !== "failed" && s.selfCheck !== "stale", detail: s.selfCheck ? s.selfCheck + (s.selfCheckAgo && (s.selfCheck === "ok" || s.selfCheck === "failed") ? " " + s.selfCheckAgo : "") : "not reported" },
    { key: "modes", label: "File modes", pass: s.looseModes.length === 0, detail: s.looseModes.length ? s.looseModes.length + " loose" : "tight" },
    { key: "config", label: "Config", pass: s.configOk, detail: s.configOk ? "present" : "missing", warnOnly: true },
    { key: "answered", label: "Answered", pass: s.unansweredInbound === 0, detail: s.unansweredInbound ? s.unansweredInbound + " unanswered" : "all answered", warnOnly: true },
  ];
}

export interface StripMark { key: string; label: string; at: number; color: string }

/** The events of the last 24 hours as marks on a strip, 0 at 24h ago and 1 now; events older than a day are left off. Pure. */
export function stripMarks(s: RelayStatus, now: number): StripMark[] {
  const raw: Array<[string, string, string | undefined, string]> = [
    ["started", "Bridge started", s.started, SERIES[3]],
    ["inbound", "Last text in", s.lastInboundAt, SERIES[4]],
    ["reply", "Last reply", s.lastReplyAt, SERIES[2]],
    ["checked", "Checked", s.checked_at, SERIES[5]],
  ];
  const out: StripMark[] = [];
  for (const [key, label, iso, color] of raw) {
    const t = iso ? new Date(iso).getTime() : NaN;
    if (!Number.isFinite(t)) continue;
    const at = 1 - (now - t) / 864e5;
    if (at >= 0 && at <= 1.001) out.push({ key, label, at: Math.min(1, at), color });
  }
  return out;
}

const KIND_COLORS = [SERIES[4], "var(--warn)", SERIES[5], SERIES[3], SERIES[7], SERIES[1]];
const kindWord = (k: string) => k.toLowerCase().replace(/_/g, " ");
const Caption = ({ children }: { children: ReactNode }) => <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;

/**
 * The option capsules' words. A sample (Pulse ISA F67) reads them in plain words for someone who has never set Relay up;
 * the reader's own bridge keeps the short forms it has always shown.
 */
const CAPSULE_WORDS = {
  own: { salted: "countersign salted", unsalted: "countersign not salted", tapOn: "tap on", tapOff: "tap off", configOk: "config ok", configMissing: "config missing" },
  sample: { salted: "Countersign protected", unsalted: "Countersign not protected", tapOn: "Tapback replies on", tapOff: "Tapback replies off", configOk: "Settings found", configMissing: "Settings missing" },
} as const;

/** A passing check's words on a sample, for a reader who has never seen the bridge's own short forms (Pulse ISA F67). */
const SAMPLE_CHECK_WORDS: Record<string, { label: string; detail: string }> = {
  bridges: { label: "One bridge", detail: "running" },
  modes: { label: "Private files", detail: "locked down" },
  config: { label: "Settings", detail: "found" },
};

/** A compact Sample tag for a card header; the page header carries the one action (Pulse ISA F67). */
const chipFor = (sample: SampleTag | null | undefined) => (sample ? <SampleMark sample={sample} compact /> : undefined);

/** The grade as the page line, each health check as a tile, and the inbound, reply, lock and sender readouts. */
export function RelayHealth({ s, sample = null }: { s: RelayStatus; sample?: SampleTag | null }) {
  const words = sample ? CAPSULE_WORDS.sample : CAPSULE_WORDS.own;
  const grade = relayGrade(s);
  const col = GRADE_COLOR[grade.dim] ?? "var(--halo)";
  const checks = relayChecks(s).map((c) => (sample && c.pass && SAMPLE_CHECK_WORDS[c.key] ? { ...c, ...SAMPLE_CHECK_WORDS[c.key] } : c));
  const passed = checks.filter((c) => c.pass).length;
  const unlocked = s.lockState.some((l) => l.startsWith("unlocked"));
  return (
    <Region name="relay-health" accent={col} title="Bridge health" icon={<MessageSquare className="w-4 h-4" />} meta={passed + " of " + checks.length + " checks pass"} actions={chipFor(sample)}>
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 min-w-0">
        <span className="font-sans font-light text-[34px] leading-none" style={{ color: col }}>{grade.label}</span>
        <span className="font-mono text-[12px] text-pewter min-w-0">
          {s.service === "up" ? "Bridge up" + (s.pid ? ", pid " + s.pid : "") + ", started " + s.startedAgo : "Bridge down"}
          {s.checked_at ? " · checked " + new Date(s.checked_at).toISOString().slice(11, 16) + " UTC" : ""}
        </span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-2.5 min-w-0" data-relay-checks>
        {checks.map((c) => {
          const cc = c.pass ? GOOD : c.warnOnly ? "var(--warn)" : "var(--flare)";
          return (
            <div key={c.key} className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(cc, 10), boxShadow: "inset 0 0 0 1px " + tint(cc, 26) }}>
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-bone"><Swatch color={cc} round />{c.label}</div>
              <div className="font-mono text-[13px] leading-snug" style={{ color: cc }}>{c.detail}</div>
            </div>
          );
        })}
      </div>
      {s.selfCheckProblems && s.selfCheckProblems.length > 0 && (
        <ul className="flex flex-col gap-1 text-[13px] text-ash min-w-0" data-literal>{s.selfCheckProblems.map((p) => <li key={p}>{p}</li>)}</ul>
      )}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 min-w-0" data-relay-readouts>
        {[
          ["Inbound", s.lastInbound, s.unansweredInbound ? s.unansweredInbound + " unanswered" : "all answered", s.unansweredInbound ? "var(--warn)" : SERIES[4], <Inbox key="i" className="w-3.5 h-3.5" />],
          ["Reply", s.lastReply, "your assistant's last text back", SERIES[2], <Reply key="r" className="w-3.5 h-3.5" />],
          ["Lock", s.lockState.length ? s.lockState.join(", ") : "none", unlocked ? "unlocked for now" : "texts need the countersign", unlocked ? "var(--warn)" : GOOD, unlocked ? <LockOpen key="l" className="w-3.5 h-3.5" /> : <Lock key="l" className="w-3.5 h-3.5" />],
          ["Senders", fmt(s.senders), s.senders === 1 ? "one sender allowed" : s.senders + " senders allowed", SERIES[3], <Users key="u" className="w-3.5 h-3.5" />],
        ].map(([k, v, sub, c, ic]) => (
          <div key={k as string} className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c as string, 9), boxShadow: "inset 0 0 0 1px " + tint(c as string, 22) }}>
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-pewter"><span style={{ color: c as string }}>{ic}</span>{k}</div>
            <div className="font-mono text-[17px] font-semibold leading-snug break-words" style={{ color: c as string }}>{v}</div>
            <div className="text-[12px] text-ash leading-snug">{sub}</div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2 min-w-0">
        <Capsule color={s.countersignSalted ? GOOD : "var(--pewter)"}><KeyRound className="w-3 h-3" /> {s.countersignSalted ? words.salted : words.unsalted}</Capsule>
        <Capsule color={s.tapEnabled ? SERIES[4] : "var(--pewter)"}>{s.tapEnabled ? words.tapOn : words.tapOff}</Capsule>
        <Capsule color={s.configOk ? GOOD : "var(--warn)"}>{s.configOk ? words.configOk : words.configMissing}</Capsule>
      </div>
    </Region>
  );
}

/** The last 24 hours as a strip, now at the right: when the bridge started, the last text in, the last reply and this check. */
export function RelayDay({ s, now, sample = null }: { s: RelayStatus; now: number; sample?: SampleTag | null }) {
  const marks = stripMarks(s, now);
  const hours = [24, 18, 12, 6, 0];
  return (
    <Region name="relay-day" accent={SERIES[4]} title="The last 24 hours" icon={<Clock className="w-4 h-4" />} meta={marks.length + " events"} actions={chipFor(sample)}>
      {marks.length === 0 ? (
        <QuietState title="Nothing in the last day" body="The bridge, the last text in and the last reply all fall further back; they show here once they happen again." />
      ) : (
        <div className="flex flex-col gap-2 min-w-0" data-relay-strip role="img" aria-label={"The last 24 hours: " + marks.map((m) => m.label + " " + Math.round((1 - m.at) * 24) + " hours ago").join(", ")}>
          <div className="relative h-[86px] rounded-md min-w-0" style={{ background: "linear-gradient(90deg, " + tint(SERIES[4], 3) + ", " + tint(SERIES[4], 12) + ")", boxShadow: "inset 0 0 0 1px " + tint(SERIES[4], 18) }}>
            {hours.map((h) => <span key={h} aria-hidden className="absolute top-0 bottom-0 w-px" style={{ left: ((24 - h) / 24) * 100 + "%", background: "var(--line-1)" }} />)}
            {s.started && marks.some((m) => m.key === "started") && (
              <span aria-hidden className="absolute top-[38px] h-[10px] rounded-full" style={{ left: marks.find((m) => m.key === "started")!.at * 100 + "%", right: 0, background: tint(GOOD, 45) }} title="Bridge up since it started" />
            )}
            {marks.map((m, i) => (
              <span key={m.key} title={m.label} className="absolute flex flex-col items-center" style={{ left: m.at * 100 + "%", top: i % 2 ? 50 : 4, transform: "translateX(-50%)" }}>
                <span className="w-[12px] h-[12px] rounded-full" style={{ background: m.color, boxShadow: "0 0 0 3px " + tint(m.color, 25) }} />
              </span>
            ))}
          </div>
          <div className="relative h-[16px] text-[12px] font-mono text-pewter min-w-0" aria-hidden>
            {hours.map((h) => <span key={h} className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: ((24 - h) / 24) * 100 + "%" }}>{h === 0 ? "now" : h + "h"}</span>)}
          </div>
          <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 min-w-0">
            {marks.map((m) => (
              <li key={m.key} className="grid grid-cols-[12px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px]">
                <Swatch color={m.color} round /><span className="text-bone">{m.label}</span>
                <span className="font-mono text-ash">{m.key === "started" ? s.startedAgo : m.key === "inbound" ? s.lastInbound : m.key === "reply" ? s.lastReply : Math.max(0, Math.round((1 - m.at) * 1440)) + "m ago"}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {/* A note about what the reader's own bridge does not report; a sample has no gap to explain. */}
      {!sample && <QuietState title="Message counts are not recorded yet" body="The bridge reports its last text in and last reply, not how many messages went each way or on which channel, so those counts are not drawn." />}
    </Region>
  );
}

/** The guard's denies over the last 24 hours, by kind, as a donut and a bar each. */
export function RelayDenies({ s, sample = null }: { s: RelayStatus; sample?: SampleTag | null }) {
  const parts: Part[] = Object.entries(s.deniesByKind).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v], i) => ({ key: k, label: kindWord(k), value: v, color: KIND_COLORS[i % KIND_COLORS.length]! }));
  return (
    <Region name="relay-denies" accent="var(--warn)" title="What the guard stopped" icon={<ShieldCheck className="w-4 h-4" />} meta={"24h: " + fmt(s.deniesLast24h)} actions={chipFor(sample)}>
      {parts.length === 0 ? (
        <QuietState tone="good" title="Nothing denied in the last day" body="Every text the guard read went through." />
      ) : (
        <div className="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0 flex-1">
          <Donut name="relay-denies" parts={parts} size={140} thickness={16} centre={fmt(s.deniesLast24h)} sub="denies, 24h" label={"Denies in 24 hours by kind: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
          <div className="flex flex-col gap-0.5 min-w-0 flex-1" data-relay-deny-kinds>
            <Caption>By kind</Caption>
            {parts.map((p) => <BarRow key={p.key} label={p.label} value={p.value} max={Math.max(1, parts[0]!.value)} color={p.color} />)}
          </div>
        </div>
      )}
    </Region>
  );
}

export default function RelayStatusCard() {
  const { data, isError, dataUpdatedAt } = useApi<RelayStatus>("/api/relay/status", { refetchInterval: 15_000, staleTime: 5_000 });
  const now = useMemo(() => Date.now(), [dataUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isError || !data || data.available === false) {
    return (
      <QuietState tone={isError ? "warn" : "quiet"} icon={<Activity className="w-4 h-4" />}
        title={isError ? "Relay status is unavailable" : data?.reason ?? "Reading Relay's status"}
        body={isError ? "The bridge keeps running on its own; its health draws here when Pulse answers." : "The bridge, its checks and the guard draw here in a moment."} />
    );
  }

  // A bridge never set up is drawn from the shipped sample (Pulse ISA F67): each card carries a compact Sample tag, and
  // the whole card sits in the calm-sample scope, so the guard's denies and every other tone read as a calm example.
  const sample = sampleOf(data);
  // The health card runs the full width, its checks in one row; the day and the guard's denies sit side by side under it,
  // two cards of one height, so no column ends early and leaves the page bare beside it.
  return (
    <div data-testid="relay-card" data-sampled={sample ? "" : undefined} className="flex flex-col gap-5 min-w-0">
      <RelayHealth s={data} sample={sample} />
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch min-w-0">
        <RelayDay s={data} now={now} sample={sample} />
        <RelayDenies s={data} sample={sample} />
      </div>
    </div>
  );
}

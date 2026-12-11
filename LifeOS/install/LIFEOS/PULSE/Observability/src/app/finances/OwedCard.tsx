"use client";
/**
 * "Owed to you" card for Pulse /finances. Renders the output of `Recover.ts summary --json`.
 *
 * Everything here is React text with no raw-HTML sink. Titles come from sender-controlled
 * mail and state records, so they are drawn as text children (escaped by React); observer mode withholds them at the
 * daemon (Pulse ISA F73). The summary has no claim URLs, mailboxes or ids by contract, so rows carry none.
 */
import {
  Clock,
  Gavel,
  HandCoins,
  Landmark,
  Plane,
  Receipt,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Panel, Pill } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";

// ─── Types: the Recover.ts summary --json contract (version 1) ───

export type OwedAmount =
  | { type: "exact"; value: number; currency: string }
  | { type: "range"; min: number; max: number | null; currency: string }
  | { type: "unknown" };

export interface OwedRow {
  id: string;
  kind: string;
  title: string;
  status: string;
  amount: OwedAmount;
  deadline: string | null;
  days_left: number | null;
  evidence: { kind: "email" | "state-record"; date: string | null; count: number; state: string | null };
  prepared: "gmail-draft" | "web-form" | null;
  claim_link: boolean;
  blocked: boolean;
}

export interface OwedCurrencyTotals {
  exact: number;
  exact_count: number;
  range_min: number;
  range_max: number | null;
  range_count: number;
}

export interface OwedSummaryData {
  version: 1;
  generated_at: string;
  last_run: { at: string; scope: string; outcome: string } | null;
  last_full_run: { at: string; outcome: string } | null;
  totals: {
    by_currency: Record<string, OwedCurrencyTotals>;
    unknown_count: number;
    open_count: number;
    owed_count: number;
    to_verify_count: number;
    untrusted_count: number;
    expired_count: number;
  };
  nearest_deadline: { date: string; days_left: number; kind: string; status: string } | null;
  deadlines_within_window: number;
  states: { state: string; status: string; at: string | null }[];
  states_complete: boolean;
  top: OwedRow[];
  more: number;
}

// ─── Formatting ───

/** Whole units when the amount is whole ($412), cents otherwise ($412.50). The currency code picks the symbol. */
export function fmtMoney(value: number, currency: string): string {
  const whole = Number.isInteger(value);
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${currency} ${value.toFixed(whole ? 0 : 2)}`;
  }
}

export function fmtAmount(a: OwedAmount): string {
  if (a.type === "exact") return `${fmtMoney(a.value, a.currency)} exact`;
  if (a.type === "range") {
    return a.max === null ? `${fmtMoney(a.min, a.currency)}+` : `${fmtMoney(a.min, a.currency)}–${fmtMoney(a.max, a.currency)}`;
  }
  return "amount unknown";
}

/** "$412 exact + $50–$300 range + 2 unknown", one segment group per currency. */
export function totalsLine(t: OwedSummaryData["totals"]): string {
  const perCurrency = Object.entries(t.by_currency).map(([cur, c]) => {
    const parts: string[] = [];
    if (c.exact_count > 0) parts.push(`${fmtMoney(c.exact, cur)} exact`);
    if (c.range_count > 0) {
      parts.push(
        `${c.range_max === null ? `${fmtMoney(c.range_min, cur)}+` : `${fmtMoney(c.range_min, cur)}–${fmtMoney(c.range_max, cur)}`} range`,
      );
    }
    return parts.join(" + ");
  }).filter(Boolean);
  const unknown = t.unknown_count > 0 ? [`${t.unknown_count} unknown`] : [];
  const all = [...perCurrency, ...unknown];
  return all.length > 0 ? all.join(" + ") : "Nothing priced yet";
}

/** Short month-day for a YYYY-MM-DD date, in the mock's style ("11-16"). */
function monthDay(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso.slice(5) : iso;
}

const KIND_ICON: Record<string, LucideIcon> = {
  "unclaimed-property": Landmark,
  flight: Plane,
  refund: Receipt,
  settlement: Gavel,
  insurance: ShieldCheck,
};

const KIND_LABEL: Record<string, string> = {
  "unclaimed-property": "Unclaimed",
  flight: "Flight",
  refund: "Refund",
  settlement: "Settlement",
  insurance: "Insurance",
};

const DEADLINE_WINDOW_DAYS = 14;
// The card shows the first rows of the summary's list; the rest fold into "… N more" so the card stays short on a phone.
const CARD_ROWS = 5;

/** The kind label, unless the title already names the kind in its first words ("Unclaimed property held…", "Cancelled flight…"). */
function kindPrefix(kind: string, title: string): string | null {
  const label = KIND_LABEL[kind] ?? kind;
  const head = title.toLowerCase().split(/\s+/).slice(0, 3).join(" ");
  return head.includes(label.toLowerCase()) ? null : label;
}

function statusPhrase(r: OwedRow): string {
  if (r.status === "filed") return "claim filed";
  if (r.status === "likely") return "likely, verify";
  if (r.status === "possible") return "possible, verify";
  // The title carries the reason (new sender, forwarded, off-domain claim site); every verify row needs the same act.
  if (r.status === "verify") return "verify sender first";
  if (r.prepared === "gmail-draft") return "Email draft ready";
  if (r.prepared === "web-form") return "claim drafted";
  if (r.blocked) return "claim blocked";
  return "no claim yet";
}

function evidencePhrase(r: OwedRow): string {
  if (r.evidence.kind === "email") {
    const n = r.evidence.count;
    const what = n > 1 ? `${n} emails` : "email";
    return `evidence: ${what}${r.evidence.date ? ` ${r.evidence.date}` : ""}`;
  }
  return r.claim_link ? "claim link" : `state record${r.evidence.state ? ` · ${r.evidence.state}` : ""}`;
}

const STATE_MARK: Record<string, { mark: string; color: string; word: string }> = {
  searched: { mark: "✓", color: "var(--ok)", word: "searched" },
  "human-step": { mark: "✋", color: "var(--warn)", word: "needs a human step" },
  blocked: { mark: "⚠", color: "var(--warn)", word: "blocked" },
  failed: { mark: "✗", color: "var(--flare)", word: "failed" },
  "not-run": { mark: "–", color: "var(--pewter)", word: "not run yet" },
};

// ─── Rows ───

/**
 * The summary cuts long titles with an ellipsis ("… BANK N.A (•…"). Draw the words it kept as a whole name: the ellipsis
 * goes, and so does a fragment the cut left open (an unclosed bracket, a dangling bullet or colon).
 */
export function wholeTitle(title: string): string {
  return title
    .replace(/\s*\([^)]*…/g, "")
    .replace(/[\s,.:;•(]*…/g, "")
    .replace(/\s+·\s*$/, "")
    .trim();
}

function OwedRowView({ row, accent }: { row: OwedRow; accent: string }) {
  const soon = row.days_left !== null && row.days_left <= DEADLINE_WINDOW_DAYS;
  const Icon = soon ? Clock : (KIND_ICON[row.kind] ?? Receipt);
  const iconColor = soon ? "var(--warn)" : accent;
  const unknownAmount = row.amount.type === "unknown";
  const right = unknownAmount && row.deadline ? `until ${monthDay(row.deadline)}` : fmtAmount(row.amount);
  const alsoDeadline = !unknownAmount && row.deadline ? ` · until ${monthDay(row.deadline)}` : "";
  const title = wholeTitle(row.title);
  const kindLabel = kindPrefix(row.kind, title);
  return (
    <div className="flex items-start gap-3 py-2 border-b border-line-1 last:border-b-0 min-w-0" data-testid="owed-row" data-finding-status={row.status}>
      <span className="inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0" style={{ background: tint(iconColor, 16) }}>
        <Icon className="w-3.5 h-3.5" color={iconColor} strokeWidth={1.8} aria-hidden />
      </span>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="text-[14.5px] font-semibold text-bone min-w-0 flex-1" data-sensitive>
            {kindLabel && <span className="text-ash font-medium">{kindLabel} · </span>}
            {title}
          </span>
          <span
            className="ml-auto font-mono text-[13px] shrink-0 whitespace-nowrap"
            style={{ color: soon && unknownAmount ? "var(--warn)" : unknownAmount ? "var(--ash)" : SERIES[2] }}
            data-sensitive
          >
            {right}
          </span>
        </div>
        <div className="font-mono text-[12px] text-pewter mt-0.5">
          {statusPhrase(row)} · {evidencePhrase(row)}
          {alsoDeadline}
        </div>
      </div>
    </div>
  );
}

// ─── Card ───

/** The card's frame: a glass section with the accent along its top, as /finances and /life draw every section. */
function OwedShell({ accent, children }: { accent: string; children: ReactNode }) {
  return (
    <section data-region="owed" data-accent={accent} className="min-w-0">
      <Panel variant="crystal" className="h-full relative overflow-hidden flex flex-col"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 9) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}>
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        {children}
      </Panel>
    </section>
  );
}

function OwedHead({ accent, children }: { accent: string; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-x-2.5 gap-y-1 flex-wrap mb-3 min-w-0">
      <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
        <HandCoins className="w-4 h-4" strokeWidth={1.8} />
      </span>
      <span className="font-sans text-[17px] leading-[22px] font-bold text-halo whitespace-nowrap">Owed to you</span>
      {children}
    </div>
  );
}

/**
 * `recovery` is what /api/life/finances sends: the summary, null when the tool failed, undefined when it is
 * not installed (the page does not render the card at all then).
 */
export function OwedCard({ recovery, accent = SERIES[4] }: { recovery: OwedSummaryData | null | undefined; accent?: string }) {
  const [open, setOpen] = useState(false);
  if (recovery === undefined) return null;

  if (recovery === null) {
    return (
      <OwedShell accent={accent}>
        <OwedHead accent={accent} />
        <p className="text-[14px] text-warn" data-testid="owed-unavailable">
          The recovery summary could not be read, so nothing is listed here until it can be.
        </p>
      </OwedShell>
    );
  }

  const run = recovery.last_run;
  if (!run) {
    return (
      <OwedShell accent={accent}>
        <OwedHead accent={accent} />
        <p className="text-[14px] text-ash" data-testid="owed-empty">
          No recovery sweep has run yet. Once one has, this card lists unclaimed property, refunds, compensation and settlements, each with its claim drafted.
        </p>
      </OwedShell>
    );
  }

  const t = recovery.totals;
  const near = recovery.nearest_deadline;
  const inWindow = recovery.deadlines_within_window;
  const runDate = run.at.slice(0, 10);
  const full = recovery.last_full_run;
  const degraded = run.outcome !== "complete";

  // open_count counts every listed finding, the ones to verify included; show those apart.
  const countsBits: string[] = [`${t.open_count - t.to_verify_count} open`];
  if (t.to_verify_count > 0) countsBits.push(`${t.to_verify_count} to verify`);
  const deadlineBit =
    inWindow > 0 && near
      ? `${inWindow} deadline${inWindow === 1 ? "" : "s"} within ${DEADLINE_WINDOW_DAYS} days, nearest in ${near.days_left} day${near.days_left === 1 ? "" : "s"}`
      : near
        ? `next deadline in ${near.days_left} days`
        : null;
  const statusParts = [
    { key: "open", label: "Open", value: Math.max(0, t.open_count - t.to_verify_count), color: SERIES[2] },
    { key: "verify", label: "To verify", value: t.to_verify_count, color: "var(--warn)" },
    { key: "untrusted", label: "Untrusted", value: t.untrusted_count, color: "var(--flare)" },
    { key: "expired", label: "Past deadline", value: t.expired_count, color: "var(--pewter)" },
  ].filter((p) => p.value > 0);
  const statusTotal = statusParts.reduce((s, p) => s + p.value, 0);
  const shownRows = open ? recovery.top : recovery.top.slice(0, CARD_ROWS);
  const hiddenTop = Math.max(0, recovery.top.length - CARD_ROWS);
  const moreCount = recovery.more + (open ? 0 : hiddenTop);

  return (
    <OwedShell accent={accent}>
      <OwedHead accent={accent}>
        {degraded && <Pill dim="warn" title="The last run did not finish every leg">{run.outcome}</Pill>}
        <span className="ml-auto font-mono text-[12px] text-pewter whitespace-nowrap shrink-0" data-testid="owed-run">
          run {runDate}
          {run.scope === "inbox-only" && full ? ` · full run ${full.at.slice(0, 10)}` : ""}
        </span>
      </OwedHead>

      <div className="font-sans font-light text-[26px] leading-tight break-words" style={{ color: accent }} data-sensitive data-testid="owed-totals">
        {totalsLine(t)}
      </div>

      {/* Separate flex items that wrap whole: the counts, the deadline phrase and the state list each keep
          their own box, so at phone width one moves to the next line instead of overlaying another. */}
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[14px] text-ash leading-relaxed min-w-0" data-testid="owed-counts">
        <span className="min-w-0">{countsBits.join(" · ")}</span>
        {deadlineBit && (
          <span className="min-w-0 max-w-full" style={inWindow > 0 ? { color: "var(--warn)", fontWeight: 500 } : undefined}>
            <span className="text-pewter" style={{ fontWeight: 400 }} aria-hidden>· </span>
            {deadlineBit}
          </span>
        )}
      </div>

      {statusTotal > 0 && (
        <div className="mt-2.5 min-w-0" data-sensitive>
          <div data-segment-bar="owed-status" role="img" aria-label={statusParts.map((p) => p.label + " " + p.value).join(", ")}
            className="flex rounded-full overflow-hidden gap-px w-full h-[8px]" style={{ background: "var(--lead)" }}>
            {statusParts.map((p) => <span key={p.key} data-segment={p.key} title={p.label + " " + p.value} style={{ width: (p.value / statusTotal) * 100 + "%", background: p.color }} />)}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[12px] text-pewter">
            {statusParts.map((p) => (
              <span key={p.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <span aria-hidden className="w-2 h-2 rounded-[2px]" style={{ background: p.color }} />{p.label.toLowerCase()} {p.value}
              </span>
            ))}
          </div>
        </div>
      )}

      {recovery.states.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 min-w-0" data-testid="owed-states">
          <span className="font-mono text-[12px] text-pewter mr-1">regions searched</span>
          {recovery.states.map((s) => {
            const m = STATE_MARK[s.status] ?? STATE_MARK["not-run"];
            return (
              <span key={s.state} title={`${s.state}: ${m.word}`}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-px text-[12px] font-semibold"
                style={{ color: m.color, backgroundColor: tint(m.color, 12), boxShadow: "inset 0 0 0 1px " + tint(m.color, 28) }}>
                <span data-sensitive className="text-bone">{s.state}</span>{" "}
                <span>{m.mark}</span>{" "}
              </span>
            );
          })}
          {!recovery.states_complete && (
            <span className="text-[12px] whitespace-nowrap" style={{ color: "var(--warn)" }}>search incomplete</span>
          )}
        </div>
      )}

      <div className="mt-3 border-t border-line-1 flex-1">
        {recovery.top.length === 0 ? (
          <p className="text-[14px] text-ash pt-3" data-testid="owed-none">Nothing owed right now. The next run checks again.</p>
        ) : (
          shownRows.map((r) => <OwedRowView key={r.id} row={r} accent={accent} />)
        )}
      </div>

      {(moreCount > 0 || (open && hiddenTop > 0)) && (
        hiddenTop > 0 ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="owed-more"
            className="self-start font-mono text-[12px] text-pewter hover:text-halo pt-2 cursor-pointer">
            {open ? (moreCount > 0 ? `… ${moreCount} more not listed · show fewer` : "show fewer") : `… ${moreCount} more`}
          </button>
        ) : (
          <div className="font-mono text-[12px] text-pewter pt-2" data-testid="owed-more">… {moreCount} more</div>
        )
      )}
      {(t.untrusted_count > 0 || t.expired_count > 0) && (
        <div className="text-[12.5px] font-semibold text-pewter pt-2" data-testid="owed-footnote">
          {[
            t.untrusted_count > 0 ? `${t.untrusted_count} flagged untrusted, nothing drafted` : null,
            t.expired_count > 0 ? `${t.expired_count} past their deadline` : null,
          ].filter(Boolean).join(" · ")}
        </div>
      )}
    </OwedShell>
  );
}

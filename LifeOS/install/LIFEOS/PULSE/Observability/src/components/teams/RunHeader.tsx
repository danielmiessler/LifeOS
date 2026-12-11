"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { Gauge, TickRule } from "@/components/ui/chrome";
import { alpha, criteriaTalk, fmtClock, fmtDuration, fmtTokens, humanizeSlug, isNative, memberLabel, nameLabel, type CriterionItem, type TeamViewWire } from "./model";

/**
 * The run as one slim band under the run list (Pulse ISA F39, ISC-745): the title and its live state on one line,
 * the principal's ask one line under it (the whole of it one click away), and to the right the clock, spend against
 * the ceiling, traffic and criteria, with any alert inline. It gives up height, never a value: the team itself is the
 * first thing on screen after it. The Dossier band above the tabs already carries the title large, so here it is
 * quiet.
 */
export function RunBand({ view, now, live }: { view: TeamViewWire; now: number; live: boolean }) {
  const [askOpen, setAskOpen] = useState(false);
  const elapsed = live ? Math.max(view.totals.elapsedMs, now - Date.parse(view.run.started)) : view.totals.elapsedMs;
  const crit = view.criteria;
  const head = crit ? bandCriteria(crit) : null;
  const ceiling = view.run.tokenCeiling && view.run.tokenCeiling > 0 ? view.run.tokenCeiling : null;
  const alerts = view.alerts ?? [];
  const working = view.members.filter((m) => m.state === "working").length;
  const lead = view.run.roster.find((r) => r.role === "lead");
  const overCeiling = ceiling !== null && view.totals.tokens >= ceiling;
  const native = isNative(view);
  const agents = view.members.filter((m) => m.role !== "lead").length;
  const askPreview = previewOf(view.run.ask, ASK_PREVIEW_CHARS);
  const askPhone = previewOf(view.run.ask, ASK_PREVIEW_PHONE);

  return (
    <section aria-labelledby="team-run-title" data-run-band style={{ marginTop: 10 }}>
      <div className="flex flex-wrap items-end gap-x-8 gap-y-2.5">
        <div className="min-w-0 flex-1 basis-[300px]">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0">
            {/* The title is seen in the run list's entry for the run on screen, right above; here it names the band for
                screen readers only, so it is not printed twice (Pulse ISA F39). */}
            <h2 id="team-run-title" className="sr-only">
              {view.run.title}
            </h2>
            {/* One run of text, so on a phone it wraps between words, never into a line that opens on a dot. */}
            <span className="font-mono text-[12px] leading-snug">
              {live ? (
                <span className="inline-flex items-center gap-1.5 mr-1.5" style={{ color: "var(--hand)" }}>
                  <span aria-hidden className="team-dot-live" style={{ width: 7, height: 7, borderRadius: 99, background: "var(--hand)" }} />
                  Live
                </span>
              ) : (
                <span className="text-pewter mr-1.5">Finished</span>
              )}
              <span className="text-pewter">
                {native
                  ? `· Session · Started ${fmtClock(view.run.started)} · ${agents} ${agents === 1 ? "agent" : "agents"} · ${working} working`
                  : `· ${memberLabel(view.run.team)} roster · Started ${fmtClock(view.run.started)} · ${working} working`}
              </span>
            </span>
          </div>
          {/* The ask, verbatim: its opening words until opened, the whole text always in the page. The preview is cut
              in words, never by overflow, so no label is clipped and no hidden text runs under the stats (ISC-746). A
              session with no first prompt on record has no ask to show. */}
          {view.run.ask && <button
            type="button"
            onClick={() => setAskOpen((v) => !v)}
            aria-expanded={askOpen}
            title={askOpen ? "Fold the ask" : "Show the whole ask"}
            className="mt-1 block w-full text-left text-bone font-medium italic leading-snug pl-3 [overflow-wrap:anywhere]"
            style={{ borderLeft: `2px solid ${lead?.color ?? "var(--halo)"}`, fontSize: 14 }}
          >
            &ldquo;{askOpen || askPhone === view.run.ask ? view.run.ask : (
              // Each width shows its own cut: a phone cuts sooner, so an ask the desktop shows whole is still cut there.
              <>
                <span className="sm:hidden">{askPhone}&hellip;</span>
                <span className="hidden sm:inline">{askPreview === view.run.ask ? view.run.ask : <>{askPreview}&hellip;</>}</span>
                <span hidden>{view.run.ask}</span>
              </>
            )}&rdquo;
          </button>}
        </div>

        <dl className="flex flex-wrap items-end gap-x-4 sm:gap-x-6 gap-y-1 sm:gap-y-2.5">
          <BandStat label="Elapsed" value={fmtDuration(elapsed)} />
          <BandStat
            label="Tokens"
            value={ceiling ? `${fmtTokens(view.totals.tokens)} / ${fmtTokens(ceiling)}` : fmtTokens(view.totals.tokens)}
            title={`${view.totals.tokens.toLocaleString()} tokens billed fresh across the ${native ? "session and its agents" : "team"} (input, output and cache writes; cache reads are not counted)${ceiling ? `, against a ${ceiling.toLocaleString()} ceiling` : ""}`}
            meter={ceiling ? view.totals.tokens / ceiling : undefined}
            warn={overCeiling}
          />
          <BandStat label="Tools" value={view.totals.tools.toLocaleString()} />
          <BandStat label="Messages" value={view.totals.messages.toLocaleString()} />
          {head && (
            <BandStat
              label="Criteria"
              value={`${head.ticked} / ${head.total}`}
              sub={head.evidenced !== head.ticked ? `${head.evidenced} with evidence` : undefined}
              title={`${head.ticked} of ${head.total} criteria ticked in the ISA; ${head.evidenced} of them closed with evidence`}
              meter={head.total ? head.ticked / head.total : 0}
              good
            />
          )}
        </dl>
      </div>

      {alerts.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-2" aria-label="Alerts">
          {alerts.map((a, i) => (
            <li key={`${a.kind}-${i}`} data-alert={a.kind} className="border-l-2 pl-2.5 py-0.5 text-[13px] font-medium leading-snug" style={{ borderColor: "var(--warn)", color: "var(--warn)" }}>
              <span className="font-bold mr-2">{a.kind === "token-ceiling" ? "Over the token ceiling" : a.kind === "ping-pong" ? "Talking, not working" : humanizeSlug(a.kind)}</span>
              {a.detail}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** How much of the ask the folded band shows: one line at 1440, one on a phone. */
const ASK_PREVIEW_CHARS = 96;
const ASK_PREVIEW_PHONE = 52;

/** The opening of a text, cut at the last word break before `max` characters; the text itself when it is that short. */
export function previewOf(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return text;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?-]+$/, "");
}

/**
 * The band's criteria headline (ISC-600): the ticked count, the one the Work board and every other surface shows
 * (IsaClaims), and how many of those carry evidence. `criteria.checked` keeps its meaning (closed = ticked with
 * evidence, Agents ISC-44); only the headline counts ticks. A view without items has only `checked` to go on.
 */
export function bandCriteria(crit: NonNullable<TeamViewWire["criteria"]>): { ticked: number; evidenced: number; total: number } {
  const items = crit.items ?? [];
  const ticked = crit.ticked ?? (items.length ? items.filter((i) => i.ticked ?? i.checked).length : crit.checked);
  return { ticked, evidenced: crit.checked, total: crit.total };
}

function BandStat({ label, value, sub, title, meter, warn, good }: { label: string; value: string; sub?: string; title?: string; meter?: number; warn?: boolean; good?: boolean }) {
  return (
    // A phone reads each stat as one line, label then value, so the band stays short (ISC-751); wider, the label
    // sits over the value with its meter under it.
    <div title={title} className="flex items-baseline gap-x-1.5 sm:block">
      <dt className="text-[12px] font-semibold text-ash leading-tight">{label}</dt>
      <dd className="sm:mt-0.5 font-mono text-[14px] sm:text-[15px] leading-tight whitespace-nowrap" style={{ color: warn ? "var(--warn)" : "var(--halo)" }}>
        {value}
        {sub && <span className="ml-2 text-[12px] text-pewter">{sub}</span>}
      </dd>
      {meter !== undefined && (
        <dd className="hidden sm:block mt-1 h-[2px] bg-lead overflow-hidden" aria-hidden>
          <div className="h-full" style={{ width: `${Math.min(100, meter * 100)}%`, background: warn ? "var(--warn)" : good ? "var(--halo)" : "var(--ash)" }} />
        </dd>
      )}
    </div>
  );
}

/**
 * The road to done, the second focus after the team: criteria ticked out of the ISA's total (closed with evidence
 * the quieter second number), every criterion a
 * cell grouped by feature, lit in the color of whoever named it in a message. That is what the reference board
 * lacks: the team's talk tied to done.
 */
export function RoadToDone({ view }: { view: TeamViewWire }) {
  const crit = view.criteria;
  const talk = useMemo(() => criteriaTalk(view.messages), [view.messages]);
  const talkMap = useMemo(() => new Map(talk.map((t) => [t.id, t])), [talk]);
  const color = (n: string) => view.run.roster.find((r) => r.name === n)?.color ?? "var(--ash)";
  // The headline is the ticked count, as the band's is (ISC-600); closed with evidence is the quieter second number.
  const head = crit ? bandCriteria(crit) : null;
  const pct = head && head.total > 0 ? head.ticked / head.total : 0;

  return (
    <section aria-labelledby="team-done-title" className="halo-section">
      <div className="flex items-end justify-between gap-3 flex-wrap">
        <div>
          <h3 id="team-done-title" className="team-section-title">Road to Done</h3>
          {head ? (
            <div className="mt-1 flex items-baseline gap-2 flex-wrap">
              <span className="font-light text-halo" style={{ fontSize: 44, lineHeight: 1 }}>{head.ticked}</span>
              <span className="font-mono text-pewter text-[16px]">/ {head.total}</span>
              <span className="text-ash font-semibold text-[14px]">criteria ticked</span>
              <span className="font-mono text-[12px] text-pewter">{head.evidenced} with evidence</span>
            </div>
          ) : (
            <div className="mt-1 text-ash font-medium text-[14px]">This {isNative(view) ? "session" : "run"} has no ISA, so there is no measure of done.</div>
          )}
        </div>
        {head && <Gauge value={head.ticked} max={Math.max(1, head.total)} display={`${Math.round(pct * 100)}`} unit="%" label="Ticked" delta={`${head.ticked} of ${head.total}`} size={84} />}
      </div>

      {crit && (crit.items && crit.items.length > 0 ? (
        <div className="mt-4 flex flex-wrap gap-x-6 gap-y-3" aria-label="Criteria by feature">
          {groupByFeature(crit.items).map((g) => (
            <div key={g.feature} className="min-w-0">
              {/* Criteria with no feature heading are the ISA's own: labelled by its name, never "Other" (ISC-612). */}
              <div className="text-[12.5px] font-semibold text-pewter mb-1">{g.feature === "none" ? view.run.title : g.feature} · {g.items.filter((i) => i.ticked ?? i.checked).length}/{g.items.length}</div>
              <ol className="flex flex-wrap gap-[3px]">
                {g.items.map((it) => {
                  const t = talkMap.get(it.id);
                  const c = t ? color(t.by[t.by.length - 1]) : null;
                  return (
                    <li
                      key={it.id}
                      data-criterion-cell={it.id}
                      data-state={it.checked ? "closed" : it.ticked ? "ticked" : "open"}
                      title={`${it.id}${it.checked ? " · closed with evidence" : it.ticked ? " · ticked, no evidence yet" : ""}${t ? ` · raised ${t.count}× by ${t.by.map((n) => nameLabel(n, view.run.track)).join(", ")}` : ""}\n${it.text}`}
                      className="rounded-[3px]"
                      style={{
                        width: 16,
                        height: 16,
                        background: it.checked ? "var(--halo)" : it.ticked ? TICKED_FILL : c ? alpha(c, 0.28) : "var(--lead)",
                        border: `1px solid ${it.checked || it.ticked ? "color-mix(in srgb, var(--halo) 85%, transparent)" : c ? alpha(c, 0.8) : "var(--slate)"}`,
                        boxShadow: it.checked ? "0 0 6px color-mix(in srgb, var(--halo) 35%, transparent)" : "none",
                      }}
                    />
                  );
                })}
              </ol>
            </div>
          ))}
          <div className="w-full flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] font-semibold text-pewter">
            <Legend swatch={{ background: "var(--halo)", border: "1px solid color-mix(in srgb, var(--halo) 85%, transparent)" }} label="Closed with evidence" />
            <Legend swatch={{ background: TICKED_FILL, border: "1px solid color-mix(in srgb, var(--halo) 85%, transparent)" }} label="Ticked, no evidence" />
            <Legend swatch={{ background: "var(--lead)", border: "1px solid var(--slate)" }} label="Open" />
            <Legend swatch={{ background: "color-mix(in srgb, var(--glow) 28%, transparent)", border: "1px solid color-mix(in srgb, var(--glow) 80%, transparent)" }} label="Named in a message, in its sender's color" />
          </div>
        </div>
      ) : (
        <div className="mt-4" role="progressbar" aria-valuemin={0} aria-valuemax={crit.total} aria-valuenow={bandCriteria(crit).ticked} aria-label="Criteria ticked">
          <TickRule total={crit.total} lit={bandCriteria(crit).ticked} label={`${bandCriteria(crit).ticked} of ${crit.total} criteria ticked`} />
        </div>
      ))}

      <div className="mt-4">
        <div className="text-[15.5px] font-bold text-halo">Criteria in the conversation</div>
        {talk.length === 0 ? (
          <p className="mt-1.5 text-[14px] font-medium text-pewter">No message has named a criterion yet.</p>
        ) : (
          <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5" aria-label="Criteria named in messages">
            {talk.slice(0, 24).map((t) => {
              const done = crit?.items?.find((i) => i.id === t.id)?.checked ?? false;
              return (
                <li key={t.id} className="font-mono text-[12.5px] flex items-center gap-1" style={{ color: done ? "var(--halo)" : "var(--ash)" }} title={`Raised ${t.count}× by ${t.by.map((n) => nameLabel(n, view.run.track)).join(", ")}`}>
                  {t.id}
                  <span className="flex -space-x-0.5" aria-hidden>
                    {t.by.slice(0, SENDER_BEADS).map((b) => <span key={b} style={{ width: 6, height: 6, borderRadius: 99, background: color(b), outline: "1px solid var(--midnight)" }} />)}
                  </span>
                  {t.by.length > SENDER_BEADS && <span className="text-pewter">+{t.by.length - SENDER_BEADS}</span>}
                  {t.count > 1 && <span className="text-pewter">×{t.count}</span>}
                </li>
              );
            })}
            {talk.length > 24 && <li className="font-mono text-[12px] text-pewter px-1">and {talk.length - 24} more</li>}
          </ul>
        )}
      </div>
    </section>
  );
}

/** A criterion named by a hundred agents shows this many sender beads and a count, so the row never runs off a phone. */
const SENDER_BEADS = 6;

const TICKED_FILL ="repeating-linear-gradient(135deg, color-mix(in srgb, var(--halo) 40%, transparent) 0 2px, transparent 2px 4px)";

function Legend({ swatch, label }: { swatch: CSSProperties; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span aria-hidden className="rounded-[2px]" style={{ width: 10, height: 10, ...swatch }} />
      {label}
    </span>
  );
}

function groupByFeature(items: CriterionItem[]): Array<{ feature: string; items: CriterionItem[] }> {
  const groups: Array<{ feature: string; items: CriterionItem[] }> = [];
  for (const it of items) {
    const f = it.feature ?? "none";
    const last = groups[groups.length - 1];
    if (last && last.feature === f) last.items.push(it);
    else groups.push({ feature: f, items: [it] });
  }
  return groups;
}

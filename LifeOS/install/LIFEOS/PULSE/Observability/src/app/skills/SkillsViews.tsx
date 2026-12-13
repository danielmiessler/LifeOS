"use client";
// The drawn parts of /skills (Pulse ISA F44, ISC-1058): every skill on a dial by when it was last edited, public against
// private, how many trigger phrases route to each, the edits day by day, and each skill as a card, in the marks /work,
// /life and /atlas draw with. Each view takes its data as props so tests/glow-skills.test.tsx renders them without a
// server; page.tsx reads /api/wiki/skills and mounts them. Colours are theme variables only (HALO-13).
import Link from "next/link";
import type { ReactNode } from "react";
import { CalendarDays, MessageSquareText, Zap } from "lucide-react";
import { BarRow, Capsule, HaloDial, Legend, QuietState, Region, Swatch, GOOD, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { AGE_COLOR, ageBand, ageParts, agoWords, dayKey, editsByDay, isPrivateSkill, skillSummary, triggerBands, triggerCount, type SkillMeta } from "./skillsData";

export const ACCENT = { glance: SERIES[3], triggers: SERIES[4], edits: SERIES[2], pub: SERIES[3], priv: SERIES[5] } as const;
const Caption = ({ children }: { children: ReactNode }) => <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;

function Tile({ k, v, sub, c }: { k: string; v: ReactNode; sub?: string; c: string }) {
  return (
    <div className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
      <div className="text-[12px] font-semibold text-pewter leading-tight">{k}</div>
      <div className="font-sans font-light text-[26px] leading-tight tabular-nums" style={{ color: c }}>{v}</div>
      {sub && <div className="font-mono text-[12px] text-ash leading-snug">{sub}</div>}
    </div>
  );
}

/** Every skill on the dial by when it was last edited, public against private on the inner ring, the counts beside it. */
/** `privateHidden`: observer mode answers only the shipped skills, so every private count reads "hidden", never a number. */
export function SkillsGlance({ skills, now, privateHidden = false }: { skills: readonly SkillMeta[]; now: Date; privateHidden?: boolean }) {
  const parts = ageParts(skills, now);
  const priv = skills.filter(isPrivateSkill).length, pub = skills.length - priv;
  const intents = skills.filter((s) => s.hasIntents).length;
  const week = skills.filter((s) => { const a = ageBand(s.lastModified, now); return a === "today" || a === "week"; }).length;
  const phrases = skills.reduce((n, s) => n + triggerCount(s.description), 0);
  const inner: Part[] = [{ key: "pub", label: "public", value: pub, color: ACCENT.pub }, ...(privateHidden ? [] : [{ key: "priv", label: "private", value: priv, color: ACCENT.priv }])];
  const privWord = privateHidden ? "private hidden" : priv + " private";
  return (
    <Region name="skills-glance" accent={ACCENT.glance} title="Skills" icon={<Zap className="w-4 h-4" />} meta={pub + " public · " + privWord}>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] gap-6 items-center min-w-0">
        {/* no sector captions: the legend beside the dial names every band, and a caption under the ring read too small */}
        <div className="w-full max-w-[300px] mx-auto min-w-0">
          <HaloDial name="skills-ages" parts={parts} inner={inner} centre={fmt(skills.length)} sub="skills" note={fmt(week) + " edited this week"} sectorLabels={false}
            label={"Skills by when they were last edited: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ") + "; " + pub + " public, " + privWord} />
        </div>
        <div className="flex flex-col gap-4 min-w-0">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 min-w-0" data-skill-counts>
            <Tile k="Skills" v={fmt(skills.length)} c={ACCENT.glance} />
            <Tile k="Public" v={fmt(pub)} c={ACCENT.pub} />
            <Tile k="Private" v={privateHidden ? "hidden" : fmt(priv)} c={ACCENT.priv} />
            <Tile k="With intents" v={fmt(intents)} sub={"of " + skills.length} c={GOOD} />
            <Tile k="Edited this week" v={fmt(week)} c={AGE_COLOR.week} />
            <Tile k="Trigger phrases" v={fmt(phrases)} sub="across every skill" c={ACCENT.triggers} />
          </div>
          <Legend parts={parts} />
          <Legend parts={inner} />
        </div>
      </div>
    </Region>
  );
}

/** How many trigger phrases route to each skill: skills by band as columns, and the skills with the most phrases. */
export function TriggersRegion({ skills, limit = 8 }: { skills: readonly SkillMeta[]; limit?: number }) {
  const bands = triggerBands(skills);
  const max = Math.max(1, ...bands.map((b) => b.value));
  const top = [...skills].map((s) => ({ s, n: triggerCount(s.description) })).sort((a, b) => b.n - a.n || a.s.name.localeCompare(b.s.name)).slice(0, limit);
  const topMax = Math.max(1, ...top.map((t) => t.n));
  return (
    <Region name="skills-triggers" accent={ACCENT.triggers} title="Trigger phrases" icon={<MessageSquareText className="w-4 h-4" />} meta="what routes a request to a skill">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-8 gap-y-4 min-w-0">
      <div className="flex flex-col gap-1 min-w-0">
        <Caption>Skills by how many phrases they answer to</Caption>
        <div data-trigger-bands className="grid grid-cols-6 gap-2 items-end h-[110px] min-w-0" role="img" aria-label={"Skills by trigger phrases: " + bands.map((b) => b.value + " with " + b.label).join(", ")}>
          {bands.map((b, i) => (
            <div key={b.key} className="flex flex-col justify-end items-stretch gap-1 h-full min-w-0" title={b.label + " phrases: " + b.value + " skills"}>
              <span className="font-mono text-[12px] text-center text-halo">{b.value}</span>
              <span className="block rounded-[3px]" style={{ height: (b.value / max) * 75 + "%", minHeight: b.value ? 3 : 0, background: tint(ACCENT.triggers, 30 + i * 13) }} />
            </div>
          ))}
        </div>
        <div className="grid grid-cols-6 gap-2 text-[12px] font-mono text-pewter text-center">{bands.map((b) => <span key={b.key}>{b.label}</span>)}</div>
      </div>
      <div className="flex flex-col gap-0.5 min-w-0" data-top-triggers>
        <Caption>Most phrases</Caption>
        {top.map(({ s, n }) => (
          <BarRow key={s.name} label={<span className="block truncate" title={s.name}>{s.name}</span>} value={n} max={topMax} color={isPrivateSkill(s) ? ACCENT.priv : ACCENT.pub} />
        ))}
      </div>
      </div>
    </Region>
  );
}

/** How many skills the "Latest changes" list under the edit columns names. */
const LATEST = 3;

/**
 * Skills last edited on each of the last 30 days, public and private stacked, and the latest changes by name. When every
 * edit falls on one day (a fresh install, whose skills all arrived together), 29 empty columns and one full one say
 * nothing, so the card names the skills that changed that day instead.
 */
export function EditsRegion({ skills, now }: { skills: readonly SkillMeta[]; now: Date }) {
  const cols = editsByDay(skills, now, 30);
  const max = Math.max(1, ...cols.map((c) => c.pub + c.priv));
  const sum = cols.reduce((n, c) => n + c.pub + c.priv, 0);
  const busy = cols.filter((c) => c.pub + c.priv > 0);
  const dayWord = (k: string) => { const [y, m, d] = k.split("-").map(Number); return new Date(y!, m! - 1, d!).toLocaleDateString("en-GB", { day: "numeric", month: "short" }); };
  const latest = [...skills].filter((s) => Number.isFinite(Date.parse(s.lastModified))).sort((a, b) => Date.parse(b.lastModified) - Date.parse(a.lastModified) || a.name.localeCompare(b.name));
  if (sum > 1 && busy.length === 1) {
    const day = busy[0]!.day;
    const together = latest.filter((s) => dayKey(new Date(s.lastModified)) === day);
    const isToday = day === cols.at(-1)!.day;
    return (
      <Region name="skills-edits" accent={ACCENT.edits} title="Last edited" icon={<CalendarDays className="w-4 h-4" />} meta="last 30 days">
        <div data-edits-one-day className="flex flex-col gap-3 min-w-0">
          <div className="flex items-baseline gap-3 min-w-0">
            <span className="font-sans font-light text-[34px] leading-none tabular-nums" style={{ color: ACCENT.edits }}>{fmt(sum)}</span>
            <span className="text-[13.5px] text-ash leading-snug">of {fmt(skills.length)} skills last changed together, {isToday ? "today" : "on " + dayWord(day)}. Each later edit gets its own day here.</span>
          </div>
          <ul data-edits-together className="flex flex-wrap gap-1.5 min-w-0 list-none m-0 p-0">
            {together.map((s) => {
              const c = isPrivateSkill(s) ? ACCENT.priv : ACCENT.pub;
              return (
                <li key={s.name} className="min-w-0">
                  <Link href={"/skills?name=" + encodeURIComponent(s.dir ?? s.name)} className="inline-flex items-center gap-1.5 max-w-full rounded-full px-2.5 py-[3px] text-[12.5px] text-bone hover:text-halo transition-colors"
                    style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 26) }}>
                    <Zap className="w-3 h-3 shrink-0" style={{ color: c }} strokeWidth={1.8} aria-hidden /><span className="min-w-0 [overflow-wrap:anywhere]">{s.name}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
          <div className="flex gap-4 text-[12.5px] text-ash"><span className="inline-flex items-center gap-1.5"><Swatch color={ACCENT.pub} />public</span><span className="inline-flex items-center gap-1.5"><Swatch color={ACCENT.priv} />private</span></div>
        </div>
      </Region>
    );
  }
  return (
    <Region name="skills-edits" accent={ACCENT.edits} title="Last edited" icon={<CalendarDays className="w-4 h-4" />} meta="last 30 days">
      {sum === 0 ? (
        <QuietState title="No skill edited in the last 30 days" body="Each day's column fills as skills change." />
      ) : (
        <div className="flex flex-col gap-1.5 min-w-0">
          <div className="text-[13px] text-ash"><span className="font-mono text-halo">{fmt(sum)}</span> of {fmt(skills.length)} skills were last edited in these 30 days</div>
          <div data-edit-columns role="img" aria-label={"Skills last edited per day: " + cols.filter((c) => c.pub + c.priv).map((c) => dayWord(c.day) + " " + (c.pub + c.priv)).join(", ")} className="flex items-end gap-[3px] h-[130px] min-w-0">
            {cols.map((c) => (
              <span key={c.day} title={dayWord(c.day) + ": " + c.pub + " public, " + c.priv + " private"} className="flex-1 min-w-0 h-full flex flex-col justify-end rounded-[3px]" style={{ background: tint(ACCENT.edits, 5) }}>
                {c.priv > 0 && <span className="block w-full first:rounded-t-[3px]" style={{ height: (c.priv / max) * 100 + "%", background: ACCENT.priv }} />}
                {c.pub > 0 && <span className="block w-full first:rounded-t-[3px]" style={{ height: (c.pub / max) * 100 + "%", background: ACCENT.pub }} />}
              </span>
            ))}
          </div>
          <div className="flex justify-between text-[12px] font-mono text-pewter"><span>{dayWord(cols[0]!.day)}</span><span>{dayWord(cols[15]!.day)}</span><span>today</span></div>
          <div className="flex gap-4 text-[12.5px] text-ash"><span className="inline-flex items-center gap-1.5"><Swatch color={ACCENT.pub} />public</span><span className="inline-flex items-center gap-1.5"><Swatch color={ACCENT.priv} />private</span></div>
          <div data-edits-latest className="flex flex-col gap-0.5 mt-2 min-w-0">
            <Caption>Latest changes</Caption>
            {latest.slice(0, LATEST).map((s) => (
              <Link key={s.name} href={"/skills?name=" + encodeURIComponent(s.dir ?? s.name)} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px] min-w-0 hover:text-halo">
                <Swatch color={isPrivateSkill(s) ? ACCENT.priv : ACCENT.pub} round />
                <span className="text-bone min-w-0 break-words">{s.name}</span>
                <span className="font-mono text-[12px] whitespace-nowrap" style={{ color: AGE_COLOR[ageBand(s.lastModified, now)] }}>{agoWords(s.lastModified, now)}</span>
              </Link>
            ))}
          </div>
        </div>
      )}
    </Region>
  );
}

/**
 * Description text with its code-like tokens (a word holding @, such as pass@k) set in the mono face: the sans face draws @
 * as a boxed glyph that reads as a broken character at card size. Pure.
 */
export function withMonoTokens(text: string): ReactNode[] {
  return text.split(/(\w+@\w+)/).map((part, i) => (i % 2 === 1 ? <span key={i} className="font-mono text-[12.5px]">{part}</span> : part));
}

/** One skill as a card: its name, its intents, its trigger phrases as a bar, how fresh its last edit is, and its description. */
export function SkillCard({ skill, now, maxPhrases }: { skill: SkillMeta; now: Date; maxPhrases: number }) {
  const priv = isPrivateSkill(skill);
  const accent = priv ? ACCENT.priv : ACCENT.pub;
  const n = triggerCount(skill.description);
  const age = ageBand(skill.lastModified, now);
  const summary = skillSummary(skill.description);
  return (
    <Link href={"/skills?name=" + encodeURIComponent(skill.dir ?? skill.name)} data-skill-card={skill.name}
      className="group flex flex-col gap-2 min-w-0 rounded-lg px-3.5 py-3 transition-shadow"
      style={{ background: "linear-gradient(140deg, " + tint(accent, 9) + ", transparent 70%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 20) }}>
      <div className="flex items-center gap-2 min-w-0">
        <Zap className="w-3.5 h-3.5 shrink-0" style={{ color: accent }} strokeWidth={1.8} />
        {/* The name takes the free space beside it, so it is only ever cut when it truly runs out of room (a box sized to
            the word cut "Cortex" to "Cort…" in a page capture). */}
        <span className="flex-1 min-w-0 text-[15px] font-bold text-halo truncate" title={skill.name}>{skill.name}</span>
        {skill.enabled === false && <span className="ml-auto shrink-0"><Capsule color="var(--ash)" title="Turned off in skillOverrides: the model never sees this skill">off</Capsule></span>}
        {skill.hasIntents && <span className={skill.enabled === false ? "shrink-0" : "ml-auto shrink-0"}><Capsule color={GOOD}>intents</Capsule></span>}
      </div>
      {summary && (
        <p data-literal className="text-[13px] leading-snug text-ash group-hover:text-bone transition-colors">
          {withMonoTokens(summary.slice(0, 140))}{summary.length > 140 ? "…" : ""}
        </p>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 mt-auto min-w-0">
        <span className="flex items-center gap-2 min-w-0" title={n + " trigger phrases"}>
          <span aria-hidden className="h-[6px] rounded-full overflow-hidden flex-1" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(3, (n / Math.max(1, maxPhrases)) * 100) + "%", background: accent }} /></span>
          <span className="font-mono text-[12px] text-ash whitespace-nowrap">{n} phrases</span>
        </span>
        <span className="inline-flex items-center gap-1.5 font-mono text-[12px] whitespace-nowrap" style={{ color: AGE_COLOR[age] }}><Swatch color={AGE_COLOR[age]} round />{agoWords(skill.lastModified, now)}</span>
      </div>
    </Link>
  );
}

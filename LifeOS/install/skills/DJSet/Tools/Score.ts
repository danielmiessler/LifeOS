import type { ChannelReading, SyncReading } from "./Meters.ts";

/**
 * Score.ts — turns the observation logs of a DJ set into ratings. Pure: no model call, no file access, no clock.
 *
 * The models only observe (what a hand touched and when, what changed in the sound and when). Everything that decides
 * a rating lives here, so the same observations always give the same numbers, and a rating can be traced to the rows
 * that produced it. The method and its known limits are in ../References/Method.md.
 */

export const CONTROL_CLASSES = [
  "jog_or_platter", "pitch_fader", "play_cue", "hot_cue_or_pad", "loop", "browse_load", "eq", "trim_gain",
  "filter_color_fx", "beat_fx", "channel_fader", "crossfader", "headphone_cue", "sync", "laptop", "other", "none_visible",
] as const;
export type ControlClass = (typeof CONTROL_CLASSES)[number];

export const AUDIO_KINDS = [
  "incoming_track_audible", "bass_swap", "outgoing_track_gone", "bass_cut", "bass_return", "eq_change", "filter_sweep",
  "effect", "loop_or_roll", "cut_or_chop", "scratch", "tempo_change", "volume_change", "beats_out_of_phase", "key_clash",
] as const;
export type AudioKind = (typeof AUDIO_KINDS)[number];

/** Which controls can physically cause each kind of audible change. */
export const CAUSES: Partial<Record<AudioKind, ControlClass[]>> = {
  incoming_track_audible: ["channel_fader", "crossfader", "eq", "filter_color_fx", "beat_fx", "play_cue", "trim_gain", "hot_cue_or_pad", "jog_or_platter"],
  bass_swap: ["eq", "filter_color_fx", "channel_fader", "crossfader"],
  outgoing_track_gone: ["channel_fader", "crossfader", "eq", "filter_color_fx", "beat_fx", "play_cue"],
  bass_cut: ["eq", "filter_color_fx", "channel_fader", "crossfader"],
  bass_return: ["eq", "filter_color_fx", "channel_fader", "crossfader"],
  eq_change: ["eq", "filter_color_fx"],
  filter_sweep: ["filter_color_fx", "eq", "beat_fx"],
  effect: ["beat_fx", "filter_color_fx"],
  loop_or_roll: ["loop", "hot_cue_or_pad", "beat_fx"],
  cut_or_chop: ["crossfader", "channel_fader", "play_cue", "hot_cue_or_pad"],
  scratch: ["jog_or_platter", "crossfader"],
  tempo_change: ["pitch_fader", "jog_or_platter", "sync"],
  volume_change: ["channel_fader", "trim_gain", "crossfader"],
};
/** Changes that cannot happen in a live mix without someone acting: a second track arriving, the low end changing hands. */
export const REQUIRED_KINDS: AudioKind[] = ["incoming_track_audible", "bass_swap"];
export const FLAW_KINDS: AudioKind[] = ["beats_out_of_phase", "key_clash"];
export const MIX_PATH: ControlClass[] = ["eq", "filter_color_fx", "beat_fx", "channel_fader", "crossfader", "trim_gain", "loop", "hot_cue_or_pad", "play_cue", "jog_or_platter"];
export const PREP: ControlClass[] = ["headphone_cue", "browse_load", "pitch_fader", "sync"];
/** Moves whose effect shows up as a level change in a frequency band, so signal measurement can confirm them. */
const MEASURABLE: ControlClass[] = ["eq", "channel_fader", "crossfader", "filter_color_fx", "trim_gain"];

export type Action = { t0: number; t1: number; hand: string; unit: string; cls: ControlClass; control: string; motion: string };
export type AudioEvent = { t0: number; t1: number; kind: AudioKind; note: string };
export type Span = { t0: number; t1: number };
/** What a silent look at the gear says is running. -1 means it could not be read. */
export type GearState = { decks_running: number; meters_active: number; displays_lit: "yes" | "no" | "unknown" };
export type VideoLog = { actions: Action[]; visible: Span[]; state: GearState };
export type ChangePoint = { t: number; band: "low" | "mid" | "high"; db: number };
export type JointReading = {
  couplings: { t: number; control: string; sound: string }[];
  sound_without_hands: { t: number; sound: string; hands: string }[];
  moves_without_sound: { t: number; control: string }[];
  picture_matches_sound: "yes" | "no" | "cannot_tell";
};
export type WindowObs = {
  start: number; dur: number; role: "busy" | "calm";
  videoA: VideoLog; videoB: VideoLog | null; audio: AudioEvent[]; joint: JointReading | null; changes: ChangePoint[];
};
export type SetObs = {
  duration: number;
  /** Seconds of the original video that sit before t=0 of these observations (a set analysed from a start offset). */
  offset: number;
  fullAudio: { events: AudioEvent[]; analysedSecs: number };
  windows: WindowObs[];
  syncLit: "lit" | "unlit" | "not_readable";
  /** Pixel reads of the mixer meters (Meters.ts). Absent on runs made before meters were read, or when none were in frame. */
  meters?: { sync: SyncReading | null; channels: ChannelReading[] };
};

export type EventStatus = "explained_both" | "explained_one" | "unexplained" | "unobservable";
export type Evidence = { t: number; kind: string; status: EventStatus | "contradiction" | "contradiction_single"; detail: string; weight: number };
export type Result = {
  authenticity: { score: number | null; verdict: string; confidence: "high" | "medium" | "low"; pro: number; con: number; required: { explained: number; unexplained: number; unobservable: number }; contradictions: number };
  work: { score: number | null; actionsPerMin: number; mixPerMin: number; prepPerMin: number; handsOnShare: number };
  skill: { score: number | null; tier: string; parts: Record<string, number>; techniques: string[]; note: string };
  coverage: { observableShare: number; observableSecs: number; windowSecs: number; setSecs: number; sampledShare: number };
  vision: { witnessAgreement: number | null; effectiveMoves: { confirmed: number; total: number }; coupling: { changePoints: number; covered: number; chance: number; lift: number | null } };
  joint: { couplings: number; soundWithoutHands: number; movesWithoutSound: number; pictureMismatchWindows: number };
  meters: { sync: SyncReading | null; transitionsRead: number; twoDecks: number; oneDeck: number; physical: boolean };
  set: { transitionsPerHour: number | null; flawsPerTenMin: number | null; kinds: Record<string, number> };
  evidence: Evidence[];
};

const near = (a0: number, a1: number, b0: number, b1: number, tol: number) => a0 - tol <= b1 && b0 <= a1 + tol;

/** Share of [t0,t1] that the spans cover. */
export function coveredShare(spans: Span[], t0: number, t1: number): number {
  if (t1 <= t0) return 0;
  const cut = spans.map((s) => ({ t0: Math.max(s.t0, t0), t1: Math.min(s.t1, t1) })).filter((s) => s.t1 > s.t0).sort((a, b) => a.t0 - b.t0);
  let total = 0, edge = t0;
  for (const s of cut) { const from = Math.max(s.t0, edge); if (s.t1 > from) { total += s.t1 - from; edge = s.t1; } }
  return total / (t1 - t0);
}

const real = (a: Action) => a.cls !== "none_visible";

/** A's actions, each marked with whether the second witness saw the same class of control touched within 2 s, plus what only B saw. */
export function corroborate(a: Action[], b: Action[] | null): { actions: (Action & { both: boolean })[]; agreement: number | null } {
  const A = a.filter(real);
  if (!b) return { actions: A.map((x) => ({ ...x, both: false })), agreement: null };
  const B = b.filter(real);
  const marked = A.map((x) => ({ ...x, both: B.some((y) => y.cls === x.cls && near(x.t0, x.t1, y.t0, y.t1, 2)) }));
  const onlyB = B.filter((y) => !A.some((x) => x.cls === y.cls && near(x.t0, x.t1, y.t0, y.t1, 2))).map((y) => ({ ...y, both: false }));
  return { actions: [...marked, ...onlyB], agreement: A.length ? marked.filter((x) => x.both).length / A.length : null };
}

const zero = (s: GearState) => s.decks_running === 0 || s.meters_active === 0 || s.displays_lit === "no";
function stateProblem(s: GearState): string {
  const parts: string[] = [];
  if (s.displays_lit === "no") parts.push("displays dark");
  if (s.decks_running === 0) parts.push("no deck running");
  if (s.meters_active === 0) parts.push("no channel meter moving");
  return parts.join(", ");
}

export function scoreSet(obs: SetObs): Result {
  const evidence: Evidence[] = [];
  let pro = 0, con = 0, contradictions = 0;
  const required = { explained: 0, unexplained: 0, unobservable: 0 };
  let observableSecs = 0, windowSecs = 0, actionCount = 0, mixCount = 0, prepCount = 0, handsOnSecs = 0;
  let agreeNum = 0, agreeDen = 0, effConfirmed = 0, effTotal = 0, cpTotal = 0, cpCovered = 0, dutyNum = 0;
  const techniques = new Set<string>();
  const joint = { couplings: 0, soundWithoutHands: 0, movesWithoutSound: 0, pictureMismatchWindows: 0 };
  let beatmatchMoves = 0, turntable = 0, hotCues = 0, loops = 0;

  for (const w of obs.windows) {
    windowSecs += w.dur;
    const visShare = coveredShare(w.videoA.visible, 0, w.dur);
    observableSecs += visShare * w.dur;
    const { actions, agreement } = corroborate(w.videoA.actions, w.videoB?.actions ?? null);
    const witnessed = w.videoB ? actions.filter((a) => a.both) : actions;
    if (agreement !== null) { const n = w.videoA.actions.filter(real).length; agreeNum += agreement * n; agreeDen += n; }

    // Work: what the witnesses agree a hand did.
    actionCount += witnessed.length;
    mixCount += witnessed.filter((a) => MIX_PATH.includes(a.cls)).length;
    prepCount += witnessed.filter((a) => PREP.includes(a.cls)).length;
    handsOnSecs += coveredShare(witnessed.map((a) => ({ t0: a.t0, t1: Math.max(a.t1, a.t0 + 0.5) })), 0, w.dur) * w.dur;
    beatmatchMoves += witnessed.filter((a) => a.cls === "pitch_fader" || (a.cls === "jog_or_platter" && /nudg|push|drag|brake|slow|speed/i.test(a.motion))).length;
    hotCues += witnessed.filter((a) => a.cls === "hot_cue_or_pad").length;
    loops += witnessed.filter((a) => a.cls === "loop").length;

    // Each audible change: is there a hand on a control that can cause it?
    for (const e of w.audio) {
      const causes = CAUSES[e.kind];
      if (!causes) continue;
      const isReq = REQUIRED_KINDS.includes(e.kind);
      const tol = isReq ? 4 : 2.5;
      const cand = actions.filter((a) => causes.includes(a.cls) && near(a.t0, a.t1, e.t0, e.t1, tol));
      const seen = coveredShare(w.videoA.visible, Math.max(0, e.t0 - tol), Math.min(w.dur, e.t1 + tol)) >= 0.8;
      const status: EventStatus = cand.some((a) => a.both) ? "explained_both" : cand.length ? "explained_one" : seen ? "unexplained" : "unobservable";
      // Nearby hands are weak evidence because they can coincide with unrelated audio.
      // A required change with its controls visible and no hand near any of them is stronger evidence against.
      const base = isReq ? 0.5 : 0.25;
      let weight = 0;
      if (status === "explained_both") weight = base;
      else if (status === "explained_one") weight = base * 0.6;
      else if (status === "unexplained" && isReq) weight = -2;
      if (weight > 0) pro += weight; else con += -weight;
      if (isReq) required[status.startsWith("explained") ? "explained" : status === "unexplained" ? "unexplained" : "unobservable"]++;
      if (status.startsWith("explained")) {
        const by = cand.find((a) => a.both) ?? cand[0];
        techniques.add(e.kind === "bass_swap" || e.kind === "bass_cut" || e.kind === "bass_return" || e.kind === "eq_change" ? "EQ mixing"
          : e.kind === "filter_sweep" ? "filter work" : e.kind === "effect" ? "effects" : e.kind === "loop_or_roll" ? "loops and rolls"
          : e.kind === "cut_or_chop" ? "cuts" : e.kind === "scratch" ? "scratching" : e.kind === "tempo_change" ? "tempo riding" : "blends");
        if (e.kind === "scratch" || e.kind === "cut_or_chop") turntable++;
        evidence.push({ t: obs.offset + w.start + e.t0, kind: e.kind, status, detail: `${e.note} ← ${by.hand} hand, ${by.control} (${by.motion})`, weight });
      } else if (status === "unexplained" && (isReq || e.kind === "scratch" || e.kind === "cut_or_chop")) {
        evidence.push({ t: obs.offset + w.start + e.t0, kind: e.kind, status, detail: `${e.note} — controls in frame, no hand on a control that could cause it`, weight });
      }
    }

    // Sound with nothing running: both witnesses must say so for it to count in full.
    if (visShare >= 0.5 && zero(w.videoA.state)) {
      const both = w.videoB ? zero(w.videoB.state) : false;
      if (both || !w.videoB) {
        const weight = both ? 6 : 2;
        con += weight; if (both) contradictions++;
        evidence.push({ t: obs.offset + w.start, kind: "gear_state", status: both ? "contradiction" : "contradiction_single", detail: `music is playing with ${stateProblem(w.videoA.state)}`, weight: -weight });
      }
    }

    // Signal measurement against the silent action log.
    const mixActs = witnessed.filter((a) => MIX_PATH.includes(a.cls));
    const expanded = mixActs.map((a) => ({ t0: a.t0 - 1.5, t1: a.t1 + 1.5 }));
    const duty = coveredShare(expanded, 0, w.dur);
    for (const c of w.changes) {
      if (coveredShare(w.videoA.visible, Math.max(0, c.t - 2), Math.min(w.dur, c.t + 2)) < 0.8) continue;
      cpTotal++; dutyNum += duty;
      if (expanded.some((s) => c.t >= s.t0 && c.t <= s.t1)) cpCovered++;
    }
    for (const a of mixActs.filter((x) => MEASURABLE.includes(x.cls) && !/rest|hold|touch|hover/i.test(x.motion))) {
      effTotal++;
      if (w.changes.some((c) => c.t >= a.t0 - 1.5 && c.t <= a.t1 + 1.5)) effConfirmed++;
    }

    if (w.joint) {
      joint.couplings += w.joint.couplings.length;
      joint.soundWithoutHands += w.joint.sound_without_hands.length;
      joint.movesWithoutSound += w.joint.moves_without_sound.length;
      if (w.joint.picture_matches_sound === "no") joint.pictureMismatchWindows++;
    }
  }
  // The meters, read off the pixels: the physical tests.
  const sync = obs.meters?.sync ?? null;
  const readings = obs.meters?.channels ?? [];
  const twoDecks = readings.filter((c) => c.active.length >= 2).length, oneDeck = readings.filter((c) => c.active.length === 1).length;
  if (sync?.verdict === "in_sync") {
    pro += 4;
    evidence.push({ t: obs.offset, kind: "meter_sync", status: "explained_both", detail: `the mixer's master meter rises and falls with this audio over ${sync.secs} s (r ${sync.r} against ${sync.nullMean} for the same audio misaligned)`, weight: 4 });
  } else if (sync?.verdict === "out_of_sync") {
    con += 10; contradictions++;
    evidence.push({ t: obs.offset, kind: "meter_sync", status: "contradiction", detail: `the mixer's master meter moves, but not with this audio (r ${sync.r}, no better than the same audio misaligned at ${sync.nullMean}): the sound was not coming through this mixer when it was filmed`, weight: -10 });
  }
  if (twoDecks >= 2) {
    const w = Math.min(6, twoDecks * 1.5); pro += w;
    evidence.push({ t: obs.offset + readings.find((c) => c.active.length >= 2)!.t, kind: "two_decks", status: "explained_both", detail: `two channel meters lit while a second track was heard arriving, at ${twoDecks} of ${readings.length} transitions`, weight: w });
  } else if (oneDeck >= 3 && twoDecks === 0) {
    con += 8; contradictions++;
    evidence.push({ t: obs.offset + readings.find((c) => c.active.length === 1)!.t, kind: "one_deck", status: "contradiction", detail: `a second track was heard arriving ${oneDeck} times and only one channel meter was ever lit (${readings.find((c) => c.active.length === 1)!.active[0]}): one source was playing both`, weight: -8 });
  }
  const physical = sync?.verdict === "in_sync" || twoDecks >= 2;
  if (hotCues >= 3) techniques.add("hot cue play");
  if (loops >= 2) techniques.add("loops and rolls");

  const weightTotal = pro + con;
  const witnessAgreement = agreeDen ? agreeNum / agreeDen : null;
  const authScore = weightTotal >= 3 ? Math.round((100 * pro) / weightTotal) : null;
  let confidence: Result["authenticity"]["confidence"] = weightTotal >= 12 ? "high" : weightTotal >= 5 ? "medium" : "low";
  if (witnessAgreement !== null && witnessAgreement < 0.4) confidence = confidence === "high" ? "medium" : "low";

  const obsMin = observableSecs / 60;
  const apm = obsMin > 0 ? actionCount / obsMin : 0;
  const workScore = obsMin >= 1 ? Math.round(100 * (1 - Math.exp(-apm / 10))) : null;

  let verdict: string;
  if (authScore === null) verdict = observableSecs >= windowSecs / 2 ? "Too little evidence either way" : "Not enough view of the controls to say";
  else if (authScore < 35 || (contradictions >= 1 && authScore < 50)) verdict = "Likely pre-recorded or mimed";
  else if (authScore <= 65) verdict = "Mixed evidence";
  else if (!physical) { verdict = "Hands active, but nothing on screen ties them to the sound"; confidence = "low"; }
  else verdict = (workScore ?? 0) >= 70 ? "Live, heavy hands-on mixing" : (workScore ?? 0) >= 35 ? "Live mixing" : "Live, light touch";

  // Set-level figures from the full audio pass.
  const kinds: Record<string, number> = {};
  for (const e of obs.fullAudio.events) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  const hours = obs.fullAudio.analysedSecs / 3600;
  const transitionsPerHour = hours > 0 ? (kinds.incoming_track_audible ?? 0) / hours : null;
  const flaws = FLAW_KINDS.reduce((n, k) => n + (kinds[k] ?? 0), 0);
  const flawsPerTenMin = hours > 0 ? flaws / (hours * 6) : null;

  // Skill: only what the hands were seen to do counts. Pace and cleanliness are whole-set figures, so a sample under ten
  // minutes earns them in proportion; the top tier is out of reach without turntable technique or the full range of the rest.
  const transitionsSeen = required.explained;
  const sample = Math.min(1, obs.fullAudio.analysedSecs / 600);
  const parts: Record<string, number> = {
    beatmatching: obs.syncLit === "lit" ? Math.min(3, beatmatchMoves) : Math.round(10 * Math.min(1, transitionsSeen ? beatmatchMoves / (2 * transitionsSeen) : beatmatchMoves / 6)),
    technique_range: Math.min(30, techniques.size * 6),
    pace: transitionsPerHour === null ? 0 : Math.round(10 * sample * Math.min(1, transitionsPerHour / 25)),
    hands_on: Math.round(((workScore ?? 0) / 100) * 15),
    turntablism: Math.min(20, turntable * 2),
    cleanliness: flawsPerTenMin === null ? 0 : Math.round(sample * Math.max(0, 15 - 4 * flawsPerTenMin)),
  };
  const mimed = verdict === "Likely pre-recorded or mimed";
  const rateable = authScore !== null && !mimed;
  const skillScore = rateable ? Object.values(parts).reduce((a, b) => a + b, 0) : null;
  const tier = skillScore === null ? "Not rated" : skillScore < 20 ? "Playback" : skillScore < 40 ? "Basic" : skillScore < 60 ? "Competent" : skillScore < 80 ? "Advanced" : "Elite";
  const note = mimed ? "Not rated: the visible actions do not account for the sound." : authScore === null ? "Not rated: too little of the controls was visible." : "";

  const chance = cpTotal ? dutyNum / cpTotal : 0;
  const coveredRate = cpTotal ? cpCovered / cpTotal : 0;
  return {
    authenticity: { score: authScore, verdict, confidence, pro: +pro.toFixed(1), con: +con.toFixed(1), required, contradictions },
    work: { score: workScore, actionsPerMin: +apm.toFixed(1), mixPerMin: obsMin > 0 ? +(mixCount / obsMin).toFixed(1) : 0, prepPerMin: obsMin > 0 ? +(prepCount / obsMin).toFixed(1) : 0, handsOnShare: observableSecs > 0 ? +(handsOnSecs / observableSecs).toFixed(2) : 0 },
    skill: { score: skillScore, tier, parts, techniques: [...techniques].sort(), note },
    coverage: { observableShare: windowSecs ? +(observableSecs / windowSecs).toFixed(2) : 0, observableSecs: Math.round(observableSecs), windowSecs, setSecs: obs.duration, sampledShare: obs.duration ? +(windowSecs / obs.duration).toFixed(2) : 0 },
    vision: { witnessAgreement: witnessAgreement === null ? null : +witnessAgreement.toFixed(2), effectiveMoves: { confirmed: effConfirmed, total: effTotal }, coupling: { changePoints: cpTotal, covered: cpCovered, chance: +chance.toFixed(2), lift: cpTotal >= 8 && chance > 0 && chance < 0.7 ? +(coveredRate / chance).toFixed(2) : null } },
    joint,
    meters: { sync, transitionsRead: readings.length, twoDecks, oneDeck, physical },
    set: { transitionsPerHour: transitionsPerHour === null ? null : +transitionsPerHour.toFixed(1), flawsPerTenMin: flawsPerTenMin === null ? null : +flawsPerTenMin.toFixed(2), kinds },
    evidence: evidence.sort((a, b) => a.t - b.t),
  };
}

/** Level change points in one band: where the median level of the 3 s after differs from the 3 s before by at least `minDb`. */
export function changePoints(db: ArrayLike<number>, hop: number, band: ChangePoint["band"], minDb = 6, spacing = 4): ChangePoint[] {
  const k = Math.max(2, Math.round(3 / hop));
  const med = (from: number, to: number) => { const xs = Array.from({ length: to - from }, (_, i) => db[from + i]).sort((a, b) => a - b); return xs[xs.length >> 1]; };
  const raw: ChangePoint[] = [];
  for (let i = k; i + k < db.length; i++) {
    const d = med(i + 1, i + 1 + k) - med(i - k, i);
    if (Math.abs(d) >= minDb) raw.push({ t: i * hop, band, db: +d.toFixed(1) });
  }
  const out: ChangePoint[] = [];
  for (const c of raw) {
    const last = out[out.length - 1];
    if (last && c.t - last.t < spacing) { if (Math.abs(c.db) > Math.abs(last.db)) out[out.length - 1] = c; } else out.push(c);
  }
  return out;
}

/** Windows to look at closely: the busiest stretches of the mix, plus calm ones as a baseline. Deterministic. */
export function pickWindows(duration: number, events: AudioEvent[], changes: ChangePoint[], count: number, secs: number): { start: number; role: "busy" | "calm" }[] {
  if (duration <= count * secs) {
    const n = Math.max(1, Math.ceil(duration / secs));
    return Array.from({ length: n }, (_, i) => ({ start: i * secs, role: "busy" as const })).filter((w) => duration - w.start >= Math.min(20, duration));
  }
  const step = 15;
  const cands: { start: number; score: number }[] = [];
  for (let s = 0; s + secs <= duration; s += step) {
    let score = 0;
    for (const e of events) if (e.t0 >= s + 5 && e.t0 <= s + secs - 5) score += REQUIRED_KINDS.includes(e.kind) ? 3 : FLAW_KINDS.includes(e.kind) ? 0 : 1;
    for (const c of changes) if (c.t >= s && c.t <= s + secs) score += 0.25;
    cands.push({ start: s, score });
  }
  const calmN = Math.max(1, Math.round(count / 5));
  const picked: { start: number; role: "busy" | "calm" }[] = [];
  const free = (s: number) => picked.every((p) => Math.abs(p.start - s) >= secs);
  for (const c of [...cands].sort((a, b) => b.score - a.score || a.start - b.start)) { if (picked.length >= count - calmN) break; if (free(c.start)) picked.push({ start: c.start, role: "busy" }); }
  for (const c of [...cands].sort((a, b) => a.score - b.score || a.start - b.start)) { if (picked.length >= count) break; if (free(c.start)) picked.push({ start: c.start, role: "calm" }); }
  return picked.sort((a, b) => a.start - b.start);
}

/**
 * The telos source's sample (Pulse ISA F67): a whole /api/telos/overview answer for a TELOS never set up. Every entry is
 * invented and belongs to no one: no real person, company, figure, place or account. The ids cross-reference one another
 * (problems affect missions, strategies overcome challenges and implement goals, projects follow strategies) so every chip
 * on /telos and /telos/item resolves.
 *
 * It is one invented person, and /life tells the same story: the life sample reads its missions, goals, problems,
 * challenges and strategies from here, so both pages count the same goals at the same progress. A sample reads as a calm,
 * healthy example of what the page will hold: every project is moving, nothing is stuck, overdue or stranded.
 */

const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "long" });

/** The missions the person serves. */
export const MISSIONS = [
  { id: "M0", title: "Make useful, calm things that last", horizon: "Lifetime", addresses: ["P0", "P2"], active: true },
  { id: "M1", title: "Stay healthy enough to enjoy the long game", horizon: "Ten years", addresses: ["P1"], active: false },
] as const;

/** The problems above the missions; each is named calmly, at low severity. */
export const PROBLEMS = [
  { id: "P0", title: "Good ideas die in the gap between a weekend and a working week", note: "Most side projects stall in their second month.", affects: ["M0"] },
  { id: "P1", title: "Busy days crowd out sleep and movement", note: "Energy is the first thing a full calendar spends.", affects: ["M1"] },
  { id: "P2", title: "Money stress makes every choice feel urgent", note: "A thin buffer turns small surprises into big ones.", affects: ["M0", "M1"] },
] as const;

export const CHALLENGES = [
  { id: "C0", title: "Evenings disappear into email", note: "The best hours go to the least important work.", blocks: ["G0"] },
  { id: "C1", title: "Late screens push bedtime back", note: "Most short nights start after 23:00 with a phone.", blocks: ["G1"] },
  { id: "C2", title: "Irregular income months", note: "Two quiet months a year empty the buffer.", blocks: ["G2"] },
  { id: "C3", title: "Weekends fill up before they start", note: "Plans made by others take the free evenings first.", blocks: ["G4"] },
] as const;

export const STRATEGIES = [
  { id: "S0", title: "Protect two building mornings a week", overcomes: ["C0"], implements: ["G0", "G5"], active: true },
  { id: "S1", title: "A wind-down alarm at 22:30", overcomes: ["C1"], implements: ["G1", "G3"], active: true },
  { id: "S2", title: "Pay the buffer first, every month", overcomes: ["C2"], implements: ["G2"], active: false },
  { id: "S3", title: "Keep Thursday evenings for friends", overcomes: ["C3"], implements: ["G4"], active: true },
] as const;

/**
 * The goals, the one list both /telos and /life draw. Three name the year they aim for, always ahead of the reader's own
 * clock, so the goal orbit spreads across horizons and no goal ever reads as late.
 */
export function storyGoals(now: Date): Array<{ id: string; title: string; pct: number; delta: number; kpi: string; target: string; addresses: string[]; dims: string[]; metrics: string[] }> {
  const y = now.getFullYear();
  return [
    { id: "G0", title: `Ship the first version of a small tool people pay for by ${y + 1}`, pct: 36, delta: 4, kpi: "Paying users", target: "25", addresses: ["P0"], dims: ["creative_freedom", "finances"], metrics: ["K0", "K1"] },
    { id: "G1", title: "Sleep seven hours on most nights", pct: 62, delta: 6, kpi: "Nights over 7h", target: "5 of 7", addresses: ["P1"], dims: ["health"], metrics: ["K2"] },
    { id: "G2", title: `Build a six-month cash buffer by ${y + 2}`, pct: 45, delta: 3, kpi: "Months of runway", target: "6", addresses: ["P2"], dims: ["finances"], metrics: ["K3"] },
    { id: "G3", title: "Train three times a week", pct: 70, delta: 5, kpi: "Sessions a week", target: "3", addresses: ["P1"], dims: ["health"], metrics: ["K4"] },
    { id: "G4", title: "One long, unhurried evening with friends each week", pct: 50, delta: 2, kpi: "Evenings a month", target: "4", addresses: [], dims: ["relationships"], metrics: [] },
    { id: "G5", title: `Grow the newsletter to 15,000 readers by ${y + 1}`, pct: 83, delta: 4, kpi: "Readers", target: "15,000", addresses: ["P0"], dims: ["creative_freedom"], metrics: [] },
  ];
}

function overview(now: Date): Record<string, unknown> {
  const goals = storyGoals(now);
  return {
    meta: { isPersonalized: false },
    owner: { name: "", day: WEEKDAY.format(now), streak: 5 },
    idealState: { horizon: "Three years out", note: "Rested, fit and unhurried, doing calm creative work on my own terms, with time for the people who matter." },
    dimensions: [
      { id: "health", label: "Health", color: "--health", cur: 58, ideal: 85, velo: 1.2 },
      { id: "creative_freedom", label: "Creative Freedom", color: "--creative", cur: 46, ideal: 80, velo: 0.8 },
      { id: "relationships", label: "Relationships", color: "--relationships", cur: 64, ideal: 85, velo: 0.4 },
      { id: "finances", label: "Finances", color: "--money", cur: 52, ideal: 75, velo: 0.6 },
    ],
    // Out of ten, as the check-in records them: /telos draws them as rings and /life's dial reads mood and energy.
    snapshot: [
      { id: "mood", label: "Mood", v: 7, of: 10 },
      { id: "energy", label: "Energy", v: 7, of: 10 },
      { id: "focus", label: "Focus", v: 8, of: 10 },
      { id: "sleep", label: "Sleep", v: 7, of: 10 },
    ],
    problems: PROBLEMS.map((p) => ({ id: p.id, title: p.title, summary: "", references: [...p.affects], note: p.note, severity: "low", affects: [...p.affects] })),
    missions: MISSIONS.map((m) => ({ id: m.id, title: m.title, summary: "", references: [...m.addresses], horizon: m.horizon, active: m.active, addresses: [...m.addresses] })),
    goals: goals.map((g) => ({ id: g.id, title: g.title, summary: "", references: g.addresses, addresses: g.addresses, kpi: g.kpi, target: g.target, pct: g.pct, delta: g.delta, dims: g.dims, metrics: g.metrics })),
    metrics: [
      { id: "K0", label: "Paying users", value: "9", unit: "users", trend: 3, spark: [2, 3, 3, 5, 6, 8, 9], feeds: ["G0"], color: "--creative" },
      { id: "K1", label: "Hours shipped", value: "11", unit: "h/wk", trend: 2, spark: [6, 8, 7, 9, 10, 9, 11], feeds: ["G0"], color: "--creative" },
      { id: "K2", label: "Average sleep", value: "7.2", unit: "h", trend: 0.3, spark: [6.6, 6.8, 6.7, 6.9, 7.1, 7.0, 7.2], feeds: ["G1"], color: "--health" },
      { id: "K3", label: "Runway", value: "2.7", unit: "months", trend: 0.2, spark: [2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7], feeds: ["G2"], color: "--money" },
      { id: "K4", label: "Training sessions", value: "2", unit: "a week", trend: 1, spark: [1, 1, 2, 1, 2, 2, 2], feeds: ["G3"], color: "--health" },
    ],
    challenges: CHALLENGES.map((c) => ({ id: c.id, title: c.title, summary: "", references: [...c.blocks], note: c.note, blocks: [...c.blocks] })),
    strategies: STRATEGIES.map((s) => ({ id: s.id, title: s.title, summary: "", references: [...s.overcomes, ...s.implements], overcomes: [...s.overcomes], implements: [...s.implements], active: s.active })),
    // Each thread's eta is how long it has been open.
    projects: [
      { id: "J0", title: "Small tool, first release", strategy: "S0", dims: ["creative_freedom", "finances"], status: "green", work: [
        { id: "W0", title: "Write the onboarding flow", strategy: "S0", eta: "3d", status: "green", owner: "you" },
        { id: "W1", title: "Set up payments", strategy: "S0", eta: "2w", status: "green", owner: "you" },
        { id: "W2", title: "Draft the launch note", strategy: "S0", eta: "2d", status: "green", owner: "assistant" },
      ] },
      { id: "J1", title: "Sleep and training reset", strategy: "S1", dims: ["health"], status: "green", work: [
        { id: "W3", title: "Move the phone charger out of the bedroom", strategy: "S1", eta: "12h", status: "green", owner: "you" },
        { id: "W4", title: "Book three training slots", strategy: "S1", eta: "5d", status: "green", owner: "you" },
      ] },
      { id: "J2", title: "Cash buffer", strategy: "S2", dims: ["finances"], status: "green", work: [
        { id: "W5", title: "Set the automatic monthly transfer", strategy: "S2", eta: "1w", status: "green", owner: "you" },
      ] },
    ],
    team: [
      { id: "T0", name: "You", role: "Owner", kind: "human", owns: ["J0", "J2"], avatar: "Y", note: "Sets the direction and does the building." },
      { id: "T1", name: "Your assistant", role: "Digital assistant", kind: "agent", owns: [], avatar: "A", note: "Drafts, researches and keeps the plan current." },
      { id: "T2", name: "Training partner", role: "Accountability", kind: "human", owns: ["J1"], avatar: "T", note: "Meets you for two of the three sessions." },
    ],
    budget: [
      { id: "B0", kind: "time", label: "Building hours", value: "11h", of: "14h", pct: 79, funds: ["J0"], note: "Two mornings plus one evening a week." },
      { id: "B1", kind: "money", label: "Monthly tools", value: "60", of: "80", pct: 75, funds: ["J0"], note: "Hosting, domain and design tools." },
      { id: "B2", kind: "attention", label: "Evenings protected", value: "3", of: "5", pct: 60, funds: ["J1"], note: "Screens off after the wind-down alarm." },
    ],
    recommendations: [
      { id: "R0", action: "Set the automatic buffer transfer before anything else this week", because: "One transfer a month grows the buffer without another decision.", upstream: ["W5", "S2", "G2"], effort: "10 min", impact: "high" },
      { id: "R1", action: "Keep Tuesday and Thursday mornings free of calls", because: "Shipping hours rise in the weeks both building mornings hold.", upstream: ["S0", "G0"], effort: "weekly", impact: "high" },
      { id: "R2", action: "Move the phone charger out of the bedroom tonight", because: "Late screens are the main reason sleep falls short of seven hours.", upstream: ["W3", "C1", "G1"], effort: "2 min", impact: "high" },
    ],
    stranded: { work_no_goal: [], goals_no_strategy: [], strategies_idle: [] },
    // A corner reports one dimension, so it carries that dimension's own numbers.
    subtabs: [
      { id: "sleep", label: "Sleep", dim: "health", cur: 58, ideal: 85, velo: 1.2, target: "7h on 5 of 7 nights", top: "Average sleep is up to 7.2 hours, from 6.6 a month ago." },
      { id: "studio", label: "Studio", dim: "creative_freedom", cur: 46, ideal: 80, velo: 0.8, target: "25 paying users", top: "Nine paying users after the first private beta." },
    ],
    preferences: {
      books: ["A slow book about craft", "A field guide to habits"],
      films: ["A quiet documentary about makers"],
      anime: [],
      characters: [],
      aphorisms: ["Small steps, every day.", "Make the next action obvious."],
      hobbies: ["Hiking", "Cooking", "Sketching"],
      literature: [],
    },
    narrativeSeed: null,
    workNarrative: { summary: "Six pieces of work across three projects, all moving; the buffer transfer is next.", inProgress: 4, done: 7, ready: 1, inbox: 1, blocked: 0, inReview: 0 },
    currentStateNarrative: "Sleep is improving toward seven hours, the first tool has nine paying users, and the cash buffer covers under three months.",
    idealStateNarrative: "Rested and fit, a small tool that pays its way, six months of runway, and an evening a week with friends.",
    currentStateBullets: [
      { label: "Health", value: "7.2h average sleep, training twice a week." },
      { label: "Finances", value: "2.7 months of runway, income uneven." },
      { label: "Creative", value: "First tool in private beta with 9 paying users." },
    ],
    idealStateBullets: [
      { label: "Health", value: "Seven hours on most nights, training three times a week." },
      { label: "Finances", value: "Six months of runway, paid first every month." },
      { label: "Creative", value: "A small tool with 25 paying users, built in calm mornings." },
    ],
    synthesisParagraph: "Health and the studio are both moving the right way; the cash buffer is the slowest climb, and a single automatic transfer would speed it up.",
    synthesisSegments: [
      { kind: "text", text: "Health and the studio are both moving the right way; " },
      { kind: "goal", text: "the cash buffer", id: "G2" },
      { kind: "text", text: " is the slowest climb, and " },
      { kind: "work", text: "a single automatic transfer", id: "W5" },
      { kind: "text", text: " would speed it up." },
    ],
    recommendedNextAction: "Set the automatic buffer transfer before anything else this week.",
  };
}

export const routes = {
  "/api/telos/overview": overview,
};

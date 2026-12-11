/**
 * The life source's sample (Pulse ISA F67): whole /api/life/home and /api/life/goals answers for a TELOS never set up,
 * the same invented person the telos sample describes. Its missions, goals with their progress, problems, challenges and
 * strategies are read from the telos sample itself, so /life and /telos count the same goals at the same progress; the
 * Current State by domain, the next actions and a spark tell the same story in words. /life's banner, goal cards and
 * panels and /growth's audience goal draw from it. The Current State is dated three days before the reader's today.
 * Nothing here is anyone's.
 */
import { CHALLENGES, MISSIONS, PROBLEMS, STRATEGIES, storyGoals } from "./telos";

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const DOMAINS: Array<[string, string]> = [
  ["Health", "Sleep is up to 7.2 hours a night since the wind-down alarm; two training sessions most weeks, aiming for three."],
  ["Finances", "Income is uneven but steady enough; the buffer covers 2.7 months, and an automatic transfer would keep it growing."],
  ["Relationships", "Sunday calls home are holding; a long Thursday evening with friends is the habit to protect."],
  ["Creative", "Two building mornings a week on the small tool; nine people pay for it so far."],
  ["Work", "Eleven building hours a week, and saying no to extra work is getting easier."],
];

/** The goals as /api/life/goals serves them: id, text and progress. */
function lifeGoals(now: Date): Array<{ id: string; text: string; progress: number }> {
  return storyGoals(now).map((g) => ({ id: g.id, text: g.title, progress: g.pct }));
}

function home(now: Date): Record<string, unknown> {
  const written = new Date(now);
  written.setDate(written.getDate() - 3);
  return {
    oneSentence: null,
    updated: dayKey(written),
    updatedBy: "interview",
    domains: DOMAINS.map(([name, summary]) => ({ name, summary, body: summary })),
    current: {
      focus: "Writing the onboarding flow for the small tool",
      location: "Home studio",
      sleep_last_night: "7h 43m",
      calendar_load: "Light afternoon",
      top_intent: "Finish the paid beta before the end of the month",
    },
    topGoals: lifeGoals(now).slice(0, 3).map(({ id, text }) => ({ id, text })),
    nextActions: [
      "Set the automatic buffer transfer",
      "Write the onboarding flow for the small tool",
      "Book three training slots",
      "Send this week's newsletter",
      "Move the phone charger out of the bedroom",
      "Keep Thursday evening free for friends",
    ],
    spark: "Teach a pottery evening for friends",
    sparkCount: 9,
    timelineBlockCount: 4,
    topIntent: "Finish the paid beta before the end of the month",
  };
}

const section = (heading: string, body: string) => ({ heading, body });

function goals(now: Date): Record<string, unknown> {
  return {
    mission: MISSIONS.map((m) => section(m.id, m.title)),
    goals: lifeGoals(now),
    problems: PROBLEMS.map((p) => section(p.id, p.title)),
    strategies: STRATEGIES.map((s) => section(s.id, s.title)),
    narratives: [],
    challenges: CHALLENGES.map((c) => section(c.id, c.title)),
    beliefs: [], models: [], wisdom: [], predictions: [], frames: [], wrong: [], learned: [], ideas: [], authors: [], books: [], movies: [], traumas: [],
    status: [
      section("Health", "Average sleep up to 7.2 hours, from 6.6 a month ago."),
      section("Creative", "The small tool has nine paying users."),
      section("Finances", "The buffer covers 2.7 of six months."),
    ],
    telosProjects: [],
  };
}

export const routes = {
  "/api/life/home": home,
  "/api/life/goals": goals,
};

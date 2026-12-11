/**
 * The affirmation source's sample (Pulse ISA F67): a whole /api/life/affirmation answer for an install where no
 * affirmation was ever chosen. One invented affirmation, started nine days before the reader's today, with a streak and
 * a short queue, so /life's affirmation card and its week of pips draw. Nothing here is anyone's.
 */

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function affirmation(now: Date): Record<string, unknown> {
  const started = new Date(now);
  started.setDate(started.getDate() - 9);
  const queue = ["I finish what matters before what is loud.", "Rest is part of the work.", "I make one small thing better every day."];
  return {
    active: "I keep the promises I make to myself.",
    target: "Write it by hand five times every morning",
    started: dayKey(started),
    streak: 5,
    todayDone: true,
    queue,
    queueCount: queue.length,
  };
}

export const routes = {
  "/api/life/affirmation": affirmation,
};

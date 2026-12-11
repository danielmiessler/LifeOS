/**
 * The algorithm-summary source's sample (Pulse ISA F67): the plain-language overview on the Algorithm page, for an install
 * that has never written one and has no summary workflow to write it. Only the overview part of /api/algorithm-tab is
 * filled; the thinking chain itself is the install's own shipped files and stays real. The overview also carries one short
 * sample card per shipped chain file (`cards`, keyed by the file's id), which the page draws under "What this does" while the
 * overview is a sample; a file with no card here gets a line from its stage instead.
 */

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const OVERVIEW = [
  "## What the Algorithm is",
  "",
  "Every piece of work runs through the same loop: say what done looks like, plan the smallest change that gets there, build it, and check the result against what was said at the start.",
  "",
  "## How a run moves",
  "",
  "- **Observe.** Read the request and the files it touches before deciding anything.",
  "- **Think and plan.** Write the criteria that would prove the work is done, then the steps.",
  "- **Build and execute.** Make the change, one criterion at a time.",
  "- **Verify.** Run the checks each criterion names and record what they printed.",
  "- **Learn.** Note what went wrong or right so the next run starts smarter.",
  "",
  "## What keeps it honest",
  "",
  "Hooks check the rules that can be checked by code, and the eval suites check the ones that need judgment. A rule nothing checks is written down as a known gap rather than assumed to hold.",
].join("\n");

/** The sample "What this does" cards, in the plain three-sentence shape the explanation workflow writes. */
const CARDS: Record<string, string> = {
  "system-prompt": "This is the rulebook every session starts from. It loads before the first word of every turn and wins any conflict with another file. Take it away and each session would start with no shared rules about format, safety or how work gets checked.",
  "operational-preferences": "This holds your own working preferences: which models to use, how releases go, what needs your say-so. It loads every turn beside the rulebook, so the assistant works the way you like without being told again. A fresh install ships it as a template for you to fill in.",
  "load-context-hook": "This hook runs once when a session opens and hands it a short briefing: active work, recent lessons and where things live. Without it each session would start cold and spend its first turns finding its way around.",
  "load-memory-hook": "This hook runs on every prompt and adds the small set of memory notes the assistant keeps current. It is how something learned yesterday is still known today.",
  "doctrine": "This is the loop itself: say what done looks like, build toward it, and check the result against what was said. It is part of the rulebook, so it applies to every run, and each change to it is kept as a new version you can read back. Every other file here either feeds this loop or checks it.",
  "changelog": "This is the history of the loop: what changed in each version and why. It is read on demand, when someone wants to know how a rule came to be, so the rulebook itself can stay short.",
  "isa-format": "This file describes how a piece of work writes down what done means before anything is built: the criteria, the order of sections, how each criterion is checked. Runs that carry criteria follow it.",
  "isa-system": "This explains how those written-down goals live and move: where they are kept, how they reach Pulse, how a run picks one back up. It is read when someone needs the whole picture.",
  "isa-skill": "This is the skill that creates and maintains those goal documents: it drafts them, asks the questions they need, and keeps them in order. It runs when a task calls for one.",
  "isasync-hook": "This hook copies every change to a goal document into the work list Pulse reads, so the dashboard shows progress as it happens.",
  "checkpoint-hook": "This hook saves a checkpoint each time a criterion closes, so every finished step leaves a trail you can go back to.",
  "isa-render-hook": "At the end of a turn this hook redraws any goal document that changed, so its readable page always matches the file.",
  "nudge-hook": "This hook watches the run as it happens and offers small, timely reminders: a skill that fits, a goal not yet written down, a check that failed. It never blocks; it nudges.",
  "verification-gate": "This hook makes sure nothing is marked done without proof. A criterion only closes once a real check has run and shown it holds.",
  "stop-gates": "This runs the end-of-turn checks together in one pass, so each check stays small and the turn ends quickly.",
  "format-gate": "This end-of-turn check keeps answers in the shape the rulebook asks for, so every reply reads the same way.",
  "drift-reminder": "This hook notices when replies start drifting from the agreed voice and nudges the next turn back on course.",
  "philosophy": "This explains why the system works the way it does. It is read when the reasoning behind a rule matters more than the rule itself.",
  "verification-expanded": "This holds the detailed rules for checking work properly, such as looking at a page rather than assuming it loads. It is read when a check needs more than the basics.",
  "self-healing": "This says where a new lesson should live so it sticks: a check in code, a rule in the rulebook, or a note in a skill. It is read whenever something goes wrong and needs fixing for good.",
};

function summary(now: Date): Record<string, unknown> {
  const generated = now.getTime() - 3 * 60 * MIN;
  return { summary: { generated_at: iso(generated), age_ms: now.getTime() - generated, level: "overview", stale: false, markdown: OVERVIEW, cards: CARDS } };
}

export const parts = {
  "/api/algorithm-tab": { summary },
};

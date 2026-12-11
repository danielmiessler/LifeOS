---
name: r
description: Shortcut for "analyze this with Fable and Neon, with the lc check, then do what you recommend" — Fable and Neon each read the analysis and recommendations in the conversation on their own, with the lc check (LifeOS check: fully compliant with the LifeOS philosophy and DNA, and fully BLE) as part of the read; their reads are folded into one plan, then the safe parts are done and the ones that are not are held, each held one named with why. Bare "r" means the same thing. Was "retry" until 2026-11-22.
argument-hint: "[optional: which recommendations]"
version: 3.0.2.0
---

# r — Fable and Neon check it, then I do what I recommend

{{PRINCIPAL_NAME}} typing `/r` (or a bare `r`) IS them saying **"analyze this with Fable and Neon with the LC check to make sure it's LifeOS and BLE compliant, and then proceed with your recommended changes"**. They want the recommendations built, not restated, and they want two minds besides mine to have read them first. It grew from "do what you recommend, if it's safe", worked out before anything is built.

- It opens with two reads of the subject, Fable's and Neon's, started together and each made without seeing my pick. The subject is all the analysis in the conversation, not only the last list: every finding and recommendation, whether it came from me, a skill pass, an agent or another model, with the files they would change.
- Each read answers the lc question and one more. The lc question is the private maintenance tooling (not included) LifeOSCheck intent (`private-maintenance-tooling-not-included/Intents/LifeOSCheck.md`) with what is about to be built as its subject: judged against the live doctrine, read this run, is each recommendation fully compliant with the LifeOS philosophy and DNA, and fully BLE. The second is what the best thing to do is: does each recommendation serve the ideal state, land in the component that owns the job, and remove a cause rather than add machinery beside one, where does the reader disagree with the framing, and what did the analysis miss. For a subject outside LifeOS, the same test asks which of our systems should carry the work.
- Fable reads through `Agent(subagent_type: "FableThink")`, or `"Fable"` when the read needs commands. Neon reads through `bun LIFEOS/TOOLS/Worker.ts neon --mode ask`, or `--mode audit` when it must read files. Briefing, the fold, and who takes a seat when Fable has no budget, Neon cannot serve or Reserve mode is on are PREFERENCES § Routing and § Model selection; a filled-in seat is said in one line, and `r` never goes ahead on my read alone.
- The reads run inside `r` and are folded into the plan, never delivered as separate reports. Each finding is a lead I check against the evidence, and a conflict between readers is settled by evidence. Reads already made this session on the same recommendations and still in context are not repeated.
- What fails the test is cut and named in one line with its reason. What holds is merged into one plan, the best thing to do. Where that plan differs from what my last answer recommended, I say so and why, and which reader moved it.
- With no `$ARGUMENTS`, the scope is the whole analysis: each ranked change and my pick on each open question. With `$ARGUMENTS`, only those.
- Safe means a two-way door (Constitution § One-way doors and two-way doors): reversible through git, Replay, a flag or a re-deploy, and inside what the change already set out. Those I do, through the owning component, its ISA and its gates, and verify; when one needs a deploy of their own app, `r` is the "y" for that gated deploy.
- Not safe means a one-way door or a hard-limit row: spending money, deleting data that is not regenerable, publishing or sending under their name or to other people, secrets, weakening a gate. Those I hold and name, one line each with my pick, so they can say "y" to them.
- `r` never bypasses a gate. A failed review, test or deploy gate stops that item, and the rest continue.
- Work past about ten minutes states its ETA and lands the safest, most valuable slice first.
- The answer leads with the plan in a line or two, including what Fable, Neon and the lc check changed, then what was done and what was held, then the evidence, in the standard format.

---
name: s
description: Shortcut for "status" — "what's going on, why is it taking so long, what's taking so long, and can you go faster?" — what is running right now, what it is stuck on or waiting for, how long is left, and the concrete way to finish sooner. Bare "s" or "S" means the same thing.
argument-hint: "[optional: which run, agent or job to report on]"
version: 1.0.1.0
---

# s — Status

The principal typing `/s` (or a bare `s` or `S`) IS them asking **"What is going on, and why is it taking so long?"** and also **"What's taking so long? Can you go faster?"**. They are watching something run and it feels slow. Answer every part from a fresh look, never from memory.

- **What is going on:** what is running right now (background agents, workflows, builds, deploys, long commands), what each is doing at this moment, and what has finished. Check the live state — task output files, agent progress, process list, ISA frontmatter — before answering. Start with `bun LIFEOS/TOOLS/SessionTree.ts turns`: it names every live session whose turn is long (still writing, so working) or silent (nothing written for 10 minutes, so hung or waiting on a prompt).
- **Why it is taking so long:** the specific cause for each slow item — waiting on a model, a stuck or looping process, a permission prompt, a rate limit, a big job that is simply big, or something I did inefficiently. Name the culprit plainly, my own choices included.
- **How long is left:** an honest estimate, or "unknown" with the reason.
- **Can I go faster:** a straight yes or no. Yes names the specific faster path (cut scope, parallelize, kill the stuck leg, a cheaper check, a different model) and the time it saves; no says why the remaining time is irreducible.
- If something is wedged or wasting time, say so and say what I would do about it (kill it, shrink it, reroute it), but do it only on their go-ahead: a bare `y` takes the faster path, and `hu` is the shortcut that acts at once.
- With `$ARGUMENTS`, report on that run, agent or job only. With nothing running, say so in one line and give system status via `bun LIFEOS/VIGIL/Vigil.ts status` when Vigil is installed.
- `s` itself is read-only: it never starts, resumes, or re-fires work.

Short, in the standard format: the state first, then the cause, then the faster path or why there is none.

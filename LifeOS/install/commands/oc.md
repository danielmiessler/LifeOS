---
name: oc
description: Shortcut for "okay to close?" — can this session be closed now without losing anything? A yes or no from a fresh look at uncommitted work, running agents and processes, and anything still owed. Bare "oc" means the same thing.
argument-hint: "[optional: which session, tab or run to check]"
version: 1.0.0.0
---

# oc — Okay to close?

The principal typing `/oc` (or a bare `oc`) IS them asking **"Okay to close?"** They want to close this session and need to know whether anything would be lost or left hanging. Answer from a fresh look, never from memory.

- The answer leads with **yes** or **no**. Yes means closing loses nothing: this session's work is committed, nothing it started is still running, and nothing it promised is waiting only in this conversation.
- No names each thing in the way, plainly: uncommitted or staged files this session wrote (`git status` in each tree it touched; a peer's files are not this session's), background agents, workflows, servers or commands still running, a reply or follow-up promised but not posted or tracked, a question still waiting on the principal.
- For each blocker, say what I would do to clear it (commit it, stop it, track it as a follow-up workflow). Pushing is never a blocker: unpushed commits survive closing.
- Read-only. `oc` checks; it never commits, stops or pushes anything. A bare `y` after a "no" is yes to clearing every blocker as I described.
- With `$ARGUMENTS`, check that session, tab or run instead of this one.

Short, in the standard format: the yes or no first, then the blockers if there are any.

---
name: cs
description: Close session — close this session's Rex tab now, after a quick check that nothing would be lost. "Go ahead and close the session" means the same thing. Bare "cs" means the same thing. Recall of prior work moved to /context-search.
argument-hint: ""
version: 1.1.0.0
---

# cs — Close session

{{PRINCIPAL_NAME}} typing `/cs` (or a bare `cs`), or saying "go ahead and close the session", IS them asking me to **close this session's tab in Rex**. The approval is given; I do not ask again.

- Before the tab closes, nothing this session made is lost: its own files are committed in every tree it touched, nothing it started is still running, and a session that did real work has its reflection logged. Whatever is missing, I do first, in the same turn. Unpushed commits are pushed.
- A blocker I cannot clear myself (a question only they can answer, a must-ask action still waiting) is named in one line, and the tab stays open.
- Otherwise the tab closes, and closing it is the last thing the turn does: it ends this session, so no answer follows it.
- Outside Rex, I say the tab has to be closed by hand.

```bash
rex whoami --json                          # window_id: this session's tab
rex window inspect <window_id>             # its blocks; close the tab only when this session's block is the only one
rex window close <window_id>               # the last call of the turn
rex block close <block_id>                 # when the tab holds other blocks: close only this session's block
```

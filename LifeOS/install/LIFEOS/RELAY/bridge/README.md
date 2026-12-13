# Relay conversation bridge

The direct iMessage line supplies conversation history independently of the model's resumable session. Proactive notifications and replies share the same private mirror, scoped by sender and provider thread ID. Transport acknowledgement means accepted for delivery, not a read receipt.

## Runtime

- `index.ts` owns the single Spectrum subscription and delegates to `handler.ts`.
- `handler.ts` admits direct messages and group texts whose members are all trusted (answered only as the no-tools chat persona, and only when the DA is named or replied to), serializes requests, deduplicates provider IDs, and persists final replies before delivery.
- `conversation.ts` stores acknowledged inbound/outbound context, claims, and pending replies under the private Relay state directory. Directories are mode 0700; records are 0600.
- `identity.ts` resolves every inbound handle to one People person (name, Ring, notes) through the People store and Ring member lists; an unresolved handle is the unknown sender. `handler.ts` and `chat.ts` use it to name speakers and `conversation.ts` stores the group speaker.
- `provider-context.ts` reuses the existing provider client to recover recent history and explicit reply targets omitted by Spectrum's normalized adapter. It excludes foreign threads, failed sends, authentication phrases, and unsafe content; edits and retractions invalidate stale text.
- `session.ts` supplies that history and the installed tool contract to the guarded agent. Session identity includes both sender and thread and is saved before execution.
- `attachment-frame.ts` holds the two fixed pieces of the prompt an inbound file becomes (`session.ts` builds it, `handler.ts` checks a non-voice attachment prompt carries both), so a file's own text never reaches the agent as the prompt.
- `thread.ts` is the principal's running thread (Tex ISA F18): an append-only log, a binary tree of 512-byte summaries, and the saved view each text reads, with zoom files the DA opens down to the original message. The principal's own-line DM gets this view instead of the delivered-history block; contacts never do.
- `compactor.ts` builds the summaries on Haiku, at most 8 at once, with an outage backoff, and with `--no-session-persistence` so a summary writes no Claude Code transcript. `ThreadCli.ts status|view|backfill` reads counts or imports history while the bridge is stopped; `verify-store` and `compaction-transcripts` only read and run any time.
- `transcriptClass.ts` tells a summarizer transcript from a real conversation (one-turn SDK session, no tools, the summary task header), so Cortex search skips them.
- `send.ts` records proactive notifications after transport acknowledgement.
- `talk-pack.ts` belongs to the app door, the live voice conversation from the phone app (Relay ISA F54).
- `call-record.ts` writes each finished phone call's transcript to a dated file under `MEMORY/CALLS/` and opens a saved Claude Code session on it, so the call is its own conversation (Relay ISA F40); the direct thread keeps only a pointer to the file.
- `textlock.ts` screens each principal text and voice-note transcript (never a turn spoken on a call or in the app) through the Assay caller `relay-screen`; on an injection, gibberish or second-voice hit (or a screen that cannot rule for a reason the text could cause; an outage the text cannot cause runs the text with a once-a-day alert when the bridge config sets `screenOutage: "run"`) `handler.ts` runs nothing and the line stays locked, on disk, until the call passphrase is typed or `bun LIFEOS/RELAY/bridge/textlock.ts clear` clears it (Relay ISA F46).
- `nudge.ts` routes a principal 👍, or a bare "s", on a Vigil session alert to that session's Rex pane (Vigil ISA F28): it types `s` (Escape first when a hung turn is still running) and texts back what the session answered. `handler.ts` calls it after the lock gate, before workflow tapbacks.
- `LIFEOS/TOOLS/JobPrompt.ts` expands scheduled-agent path placeholders and lists the actual installed allowlisted scripts.

## Recovery and limits

The prompt includes at most 120 recent records and 24,000 characters, plus a known explicit target outside that window. Contact and group threads never expire: until the per-person memory holds them they are the only copy of that person's history, so nothing in `conversation.ts` removes them. In the principal's own thread, a record older than 30 days leaves this store only once the running thread log holds it in its current form (Tex ISA F19), so the log is the one long-term record of the own-line DM; the bridge copies every record into it as it is written and catches up on startup. There is no record-count cap. Pending replies and opaque execution claims are always kept. A missing explicit target stays missing rather than silently selecting a newer message.

Pending replies retry on the next inbound event and, on the Linq inbox, when the link connects if the record names its chat. An ambiguous send acknowledgement can cause a clearly labeled recovered duplicate. Interrupted agent work is reported as uncertain and is not blindly re-executed. This is not an exactly-once transaction across model tools and the message provider, nor an autonomous durable job runner.

The existing TextingGuard policy remains binding. The principal is unlocked on every text, so the locked tier holds only other senders: native file reads work while locked, and a shell command runs only when it is an exact read-only CLI call the install lists in `LIFEOS/USER/SECURITY/texting-locked-clis.json` (the release lists none, so mail, contacts and people reads are held by default); other operations retain their existing approval requirements. Discoverability does not imply unrestricted execution of every skill. A group chat is answered only when every member is trusted, only as the no-tools chat persona, and only when the DA is named or replied to; any other group text is ignored.

## Verification

From this directory:

```bash
bunx tsc --noEmit --pretty false
```

Review the compiler diagnostics for files in this directory. The bridge's strict TypeScript configuration also checks imported files elsewhere in LifeOS, and errors there can give the command a nonzero exit status.

`ContextProbe.ts` reads the actual provider contract without sending or subscribing to the stream. `AgentEval.ts` exercises the real guarded agent with synthetic conversation fixtures and no transport sends. It still loads live agent context and may access authorized personal sources; model evaluation requires approved inference access. The named `relay-conversation` suite provides additional isolated context assertions.

---
version: 1.0.7.6
---

# The Notification System

> Voice is the Life OS speaking. Notifications close the loop's feedback edge: when the system advances the hill-climb (`LIFEOS/DOCUMENTATION/LifeOs/LifeOsThesis.md`), the principal hears it without having to look.

**Voice for a finished turn, only when it matters, and the map of every other channel.**

> **Infrastructure:** The voice notification endpoint (`http://localhost:31337/notify`) is served by the unified Pulse daemon (`~/.claude/LIFEOS/PULSE/`). Voice is implemented at `~/.claude/LIFEOS/PULSE/VoiceServer/voice.ts` and routed through Pulse -- there is no separate VoiceServer process. One daemon, one port, one launchd plist (`com.lifeos.pulse`).

> **Pronunciation normalization:** Every LifeOS voice (this voice server, ReadIt, blog and podcast audio, the narrators, Relay voice notes, live talk and the phone line) says text through one pass, `pronounce()` in `LIFEOS/TOOLS/PronounceCore.ts`, loaded with the rules by `LIFEOS/TOOLS/Pronounce.ts`: first `disambiguateHomographs()`, then the term map from `LIFEOS/USER/PRINCIPAL/PRONUNCIATIONS.json`, re-read when the file changes. `ElevenTTS.elevenRequestBody` runs it on every ElevenLabs request; the phone Worker runs it on each call line with the rules `deploy.ts` pushes as its `PRONUNCIATIONS` secret; the narrators run it themselves before hashing and tell ElevenTTS not to repeat it. The homograph stage exists because the voice engine guesses a reading from context and gets some words wrong; the worst offender is "live": every `live` reads /laɪv/ (on air) unless a verb signal sits next to it ("I live", "to live", "where … live", "live a good life"), since the on-air sense is the common one in the DA's speech.

This system provides:
- Voice for a finished turn, only when it changes what the principal does next (live sessions only)
- One voice across every session, with the tab named when it is not the one in front
- A map of the other channels and of Vigil, the one decider of what interrupts the principal when no session is open

---

## When the Voice Speaks

A finished turn is spoken only when it changes what the principal does next. `hooks/lib/voice-policy.ts` decides from the final answer and three facts `hooks/VoiceCompletion.hook.ts` reads:

| The turn | Spoken? |
|---|---|
| Is blocked on the principal: a ⛔ or 🚨 open item, or a closer that says the work waits on them | Yes |
| Reports a failure: a bullet under ✅ VERIFY marked ✗ (a check that failed or did not run, so the claim is unproven), or a lead that opens on ❌ | Yes |
| Ended with its work still running in the background | No: it is not a finished turn |
| Was opened by a peer's message (a teammate, another agent, another session) and does not report the work done | No: it is the lead's housekeeping, not an answer to the principal |
| Ran longer than a minute | Yes |
| Finished in a tab the principal is not looking at | Yes, with the tab's name first |
| Finished quickly in the tab in front | No: it is read on screen |

The rows are read top to bottom and the first that fits decides. On a run a peer's message opened, a blocker or failure is spoken once: the same open items or failed checks stay silent until the principal writes again (ISC-11, 2026-12-05; `wokenByPeer` in `hooks/lib/transcript-evidence.ts` reads who opened the run, and the last spoken items are kept in `MEMORY/STATE/voice-attention/`). The finish of a task the principal started is not a peer, and an opener that cannot be read keeps the ordinary rows. A closer that only asks or offers ("Want me to rename the backup too?") is not a blocker: the tab's light shows it, and it is spoken only by the other rows.

A line from a tab that is not in front names the tab first, conversationally and in one or two words ("On the login redirect, okay, that's done."): `spokenHandle` drops the session name's opening verb, reads its object up to the first preposition, and keeps two words. The desktop banner's title carries the full name, because every session shares one voice and one playback queue. Whether a tab is in front comes from Rex (`rexTabWatched` in `hooks/lib/rex-status.ts`: this pane's tab is the session's active one, and Rex is the app in front). Outside Rex, on a host that cannot say which app is in front (a locked Mac, another OS), or when Rex does not answer, it cannot be told, and then nothing is read as "not watching": quick turns stay silent and no tab is named. It answers for the tab, not a pane inside it, and for the one Rex session that holds every Claude tab on a machine. A session with no name yet is spoken without one, and a voice tag that opens the closer stays ahead of the name so the voice still reads it. Turn length is the plugin's own clock in an armed session, and otherwise the time since the turn's opening prompt in the transcript.

The status line's session row shows when voice mode, a mute or a live call overrides these rules (`../VoiceMode/VoiceMode.md` § What the status line shows).

Nothing else is announced. The spoken working title at the start of a task and the "Running the X intent in the Y skill" line are gone, and no skill or intent announces itself (`../Skills/SkillSystem.md` § Intent anatomy). What the principal asks to hear is still spoken: voice mode (`../VoiceMode/VoiceMode.md`) speaks every reply's 🎙️ SPOKEN field, and a spoken lesson or a read-aloud is the thing the principal asked for.

A closer that was written and not said always leaves a `skipped` row in `MEMORY/VOICE/voice-events.jsonl`: `reason: policy:quiet` or `policy:background` when the policy kept it silent, `invalid-closer` when the handler refused a stock-phrase line. A spoken one records its reason (`blocker`, `failure`, `long-run`, `unwatched`, `voice-mode`) and the tab it named. Like all voice, it stays silent in subagents and on headless channels (§ Voice IDs, § Who Decides What Reaches the Principal).

### The /notify API

Callers that do speak (the completion hook, a tool the principal asked to speak) POST to the endpoint. The trailing `&` and the redirect keep the call from blocking the work:

```bash
curl -s -m 5 -X POST http://localhost:31337/notify \
  -H "Content-Type: application/json" \
  -d '{"message": "<spoken text>", "voice_id": "{DA_IDENTITY.VOICEID}", "title": "{DA_IDENTITY.NAME}"}' \
  > /dev/null 2>&1 &
```

**Parameters:**
- `message` - The spoken text
- `voice_id` - the id of a configured voice (default: {DA_IDENTITY.NAME}'s voice)
- `title` - Display name for the notification
- `voice_enabled` (optional, default true) - `false` shows the desktop notification and skips the speech. Every cadence caller passes `false`.
- `volume` (optional) - per-call playback volume; the server caps it at 1.0 so playback never clips. ElevenLabs voice settings are not a request field: they come from the voice's entry in the `[da.voices.*]` config.
- `interruptible` (optional) - `true` lets a talk microphone opening cut this clip off (voice mode's barge-in).
- `terminal` (optional) - `{ "tty": "/dev/ttys003", "program": "rex" }`, the caller's own terminal device and `TERM_PROGRAM`. The closer hook sends it (`hooks/lib/terminal-target.ts`). See § Desktop banner.

**Desktop banner.** The banner is raised by the caller's own terminal when `/notify` names one that can (`LIFEOS/PULSE/VoiceServer/terminal-banner.ts`). Pulse writes the terminal's notification code to that device: OSC 777 for Ghostty, terminals built on it such as Rex, and WezTerm, and OSC 9 for iTerm2. The terminal then shows the banner as itself, with its own icon. A click brings back the tab that spoke, and no banner appears while that tab is in front. Every other case falls back to `osascript` (`notify-send` on Linux): Apple's Terminal, an unknown `TERM_PROGRAM`, no `terminal` field, or a path that is not one of the user's own terminal devices. macOS credits that fallback banner to Script Editor, so it carries Script Editor's icon and a click opens Script Editor. Before this, every banner took that path. The terminal path obeys the same mute and `notifications.desktop.enabled` switch, and the terminal's own notification permission in System Settings must be on: when it is off, the terminal takes the code and macOS shows nothing.

**Phase tracking:** `/notify` is audio and desktop only. It ignores `phase` and `slug`: the phase-capture path in `VoiceServer/voice.ts` was removed 2026-04-27. Session phase reaches `work.json` only through the ISASync hook (ISA frontmatter edits), and the ascent table in `LIFEOS/TOOLS/ascent.ts` (`LIFEOS/DOCUMENTATION/Algorithm/AscentStates.md`) derives every icon, color, and label from the phase key.

---

## Voice Notifications During Work

**Nothing is spoken while a turn runs.** The intent voice and the spoken working title were retired on 2026-12-01 (§ When the Voice Speaks), and the per-phase announcement table keyed to effort tiers went with the modes/tiers system on 2026-07-11.

**Task completion voice** is handled by `VoiceCompletion.hook.ts` → `handlers/VoiceNotification.ts`: when the policy says the turn is spoken, it takes the `🗣️` line from the final answer the harness hands over and POSTs it to the Pulse `/notify` endpoint at `http://localhost:31337`.

**Scheduled/cadence jobs never voice-notify**. `/notify` defaults voice ON, so every cadence caller (launchd, cron, Workflows, recurring tools) passes `voice_enabled: false` explicitly. A PULSE cron job with `output = "voice"` is suppressed by `dispatchSingle` in `LIFEOS/PULSE/lib.ts` unless `PULSE_CRON_VOICE=1` is set. Cadence channels are the silent banner, logs, or NotifyPrincipal SMS; interactive-session voice (the completion 🗣️) is unaffected.

**Global voice mute — the recording/call kill switch** (2026-08-18). `GET /voice/mute` returns `{muted}`; `POST /voice/mute` with `{}` toggles or `{"muted": bool}` sets. State is file-backed at `LIFEOS/MEMORY/STATE/voice-mute.json` (survives Pulse restarts, live-read per call) and gates TTS and the desktop banner: while muted, `sendNotification` in `LIFEOS/PULSE/VoiceServer/voice.ts` skips the banner too (Pulse ISA ISC-6.2), except while a remote voice sink is attached, when the machine counts as unmuted, yet `/notify` still returns success. A cadence caller whose channel is the silent banner (`voice_enabled: false`) shows nothing while the mute is on, so a banner the principal must not miss goes by another channel (public issue #2784, @drpaulobernardy). The route sits ABOVE the shared rate limiter so a notification burst can never 429 the mute switch. Two front-ends: the Pulse menu bar app's "Voice: On/Muted" row (`LIFEOS/PULSE/MenuBar/PulseMenuBar.swift`, hidden when the voice server is unreachable) and a keyboard-layer `Shift+Cmd+M` hotkey (Hammerspoon's `~/.hammerspoon/init.lua` in the reference setup, or the principal's own layer; the shift matters — bare `Cmd+M` is system minimize, and the menu row's `keyEquivalent` shows the same ⇧⌘M). `/voice/health` reports `muted`. Every state CHANGE speaks its own confirmation — "Voice muted." / "Voice back on." — via an internal mute-bypass in `sendNotification` that HTTP callers cannot reach; a POST that doesn't change state stays silent. While a live phone call holds the voice (Relay F44), even the confirmation is not spoken.

---

## Voice IDs

| Agent | Voice ID | Notes |
|-------|----------|-------|
| **{DA_IDENTITY.NAME}** (default) | `{DA_IDENTITY.VOICEID}` | Use for most intents |

**The DA is the only speaker.** Subagents never emit voice — the DA narrates every completion, so there is no per-subagent voice routing to configure. The `voiceId:`/`voice:` frontmatter in `agents/*.md` has **no consumer in code** (verified 2026-07-27: nothing under `hooks/`, `LIFEOS/TOOLS/`, or `LIFEOS/PULSE/` parses agent frontmatter for voice); it is persona flavor, not configuration, and two agents currently share one ID without consequence.

**Voice config:** canonical in `LIFEOS/USER/CONFIG/LIFEOS_CONFIG.toml` `[da.voices.main]`; hooks read the runtime mirror at `~/.claude/settings.json` → `daidentity.voices.main.voiceId`. The former "Priya (Artist)" row was removed 2026-07-27 — that agent does not exist.

---

## Who Decides What Reaches the Principal

**Vigil is the one decider of what interrupts the principal away from the terminal** . Subsystems and scheduled jobs log events to Vigil in one format; Vigil's five-minute tick routes them by severity floor, a daily budget (`interruptions_per_day` in `LIFEOS/USER/CONFIG/notifications.json`) and the shared quiet-hours window (`LIFEOS/TOOLS/QuietHours.ts`). Security criticals and meeting prep go out at once; everything held or deferred lands in one queue that the morning brief reads (`Vigil.ts queue`, three items at most). A non-critical text that matters (life, money, customer, security, health or ai) held by quiet hours or the budget skips the digest: it waits in Vigil's release queue and is routed again on every tick outside quiet hours, for up to a day (Vigil ISA F30).

Set `decider_mode` in `LIFEOS/USER/VIGIL/policy.json` to choose the mode. `LIFEOS/VIGIL/Policy.ts` defaults to `shadow`. Vigil's own texts follow the daily budget and quiet hours. AgentJob, CloudPager, SchedulerWatch and the Workflows engine still text through `send.ts` on their own. Until Vigil ISA ISC-144 (those senders stop calling `send.ts`) and ISC-146 (an `/ic` check that only Vigil, the Relay skill's Send and Relay `session.ts` spawn `send.ts`) land, those senders still text on their own. Docs and new code describe that as the legacy path being migrated, never as a place to add new senders.

**Relay is the texting bridge.** The text itself goes out through Relay, the iMessage bridge behind Tex (`../Tex/TexSystem.md`). Tex is the other direction: the principal texting the DA. A caller never composes its own channel logic; it emits a Vigil event and Vigil decides whether a text is warranted.

**Voice is for live sessions only.** The 🗣️ closer speaks, when the policy above says so, because a terminal session is open. Scheduled and headless work never voices in a session (a Vigil phone call to the principal is a separate channel): a session with no terminal identity resolves to channel `headless` and every voice-firing hook goes silent. New headless spawners set `LIFEOS_NOTIFICATION_CHANNEL=headless`.

Terminal output and Pulse cards are not interruptions; they have no cap.

---

## Other Channels (Push, Discord, Email)

These channels, except Discord (configuration only, no sender), are implemented, but they do not decide on their own when to interrupt. Pulse cron jobs pick one per job through their `output` target (`voice | ntfy | email | log`, `LIFEOS/PULSE/lib.ts`), and the legacy hook path can call `sendPush`.

| Channel | Service | Purpose | Configuration |
|---------|---------|---------|---------------|
| **ntfy** | ntfy.sh | Mobile push | `LIFEOS/PULSE/PULSE.toml → [notifications.ntfy]` for `sendPush`; the `NTFY_TOPIC` environment variable for Pulse cron jobs with `output = "ntfy"` |
| **Discord** | Webhook | Reserved: no sender reads the block yet | `LIFEOS/PULSE/PULSE.toml → [notifications.discord]` |
| **Desktop** | The caller's terminal (OSC 777 / OSC 9), else macOS native | Local desktop alerts | Always available; § Desktop banner |
| **Email** | Gmail CLI | System emails (alerts, digests, pings) | Brand config: `LIFEOS/USER/CONFIG/email-brand.json`. A Pulse cron job with `output = "email"` instead uses the Google Workspace CLI (`gws`) and `GMAIL_USER`, and skips with a warning when either is missing |

**Every email LifeOS sends renders through `LIFEOS/TOOLS/EmailTemplate.ts`** — the one branded shell (brand banner + logo, severity band in red/amber/green for alert systems, white content card, brand footer). Enforced deterministically by the `email-branding` /ic check: a tracked `.ts` file that sends via the Gmail CLI without importing the template is a blocking finding. Brand identity (name, logo URL, company lines) lives in the USER-zone config, never in the public template file.

**Not built: event-type routing.** An earlier version of this doc described a `taskComplete / longTask / backgroundAgent / error / security` routing table read from `settings.json → notifications`. `settings.json` has no `notifications` key, and nothing read the routing block in `PULSE.toml`, so the template no longer ships the `[notifications.routing]`, `[notifications.thresholds]` or `[notifications.twilio]` tables (public issue #2386). `NotifyPrincipal` reads `TWILIO_TO_NUMBER` from the environment. Interruption decisions belong to Vigil.

### ntfy.sh Setup

1. **Generate topic**: `echo "lifeos-$(openssl rand -hex 8)"` _(topic is effectively a shared secret — anyone who knows it can read your notifications, so keep it unpredictable)_
2. **Install app**: iOS App Store or Android Play Store → "ntfy"
3. **Subscribe**: Add your topic in the app
4. **Test**: `curl -d "Test" ntfy.sh/your-topic`
5. **Enable**: set the topic under `[notifications.ntfy]` in `PULSE.toml` (read by `sendPush`), and export `NTFY_TOPIC` for Pulse cron jobs that use `output = "ntfy"`.

Topic name acts as password - use random string for security.

### Discord Setup (configuration only: nothing in LifeOS posts to the webhook yet)

1. Create webhook in your Discord server
2. Add the webhook URL under `[notifications.discord]` in `PULSE.toml`
3. Set `enabled = true`

### SMS (Not Recommended for the carrier route)

**Carrier SMS is impractical for personal notifications.** US carriers require A2P 10DLC campaign registration since Dec 2024, which involves:
- Brand registration + verification (weeks)
- Campaign approval + monthly fees
- Carrier bureaucracy for each number

The principal's phone is reached by text through Relay (above), which sends over iMessage and avoids the carrier registration. Researched alternatives (Jan 2025), kept for reference:

| Option | Status | Notes |
|--------|--------|-------|
| **ntfy.sh** | ✅ Works | Phone alert with zero registration |
| **Textbelt** | ❌ Blocked | Free tier disabled for US due to abuse |
| **AppleScript + Messages.app** | ⚠️ Requires permissions | What Relay builds on |
| **Twilio Toll-Free** | ⚠️ Simpler | 5-14 day verification (vs 3-5 weeks for 10DLC) |
| **Email-to-SMS** | ⚠️ Carrier-dependent | `number@vtext.com` (Verizon), `@txt.att.net` (AT&T) |

### Implementation

`~/.claude/hooks/lib/notifications.ts` holds session timing (`recordSessionStart`, `getSessionDurationMinutes`) and one push helper:

```typescript
import { sendPush } from './lib/notifications';

// ntfy push, fire-and-forget; returns false when ntfy is disabled or the call fails
await sendPush("Message", { title: "Title", priority: "high" });
```

There is no `notifyTaskComplete`, `notifyError` or `sendDiscord` helper. New code that needs to reach the principal emits a Vigil event (`bun LIFEOS/VIGIL/Vigil.ts emit`, or the `Emit.ts` library) instead of calling a channel directly. Vigil's engine ships in the public release (`LIFEOS/VIGIL/`, `skills/Vigil/`); shared tools that must also run where Vigil is not installed reach it through `LIFEOS/TOOLS/lib/VigilOptional.ts`, which does nothing when Vigil is absent.

---

## Event Log Channel (OBSERVABILITY/*.jsonl)


Events are emitted directly from each hook via `fs.appendFileSync` to `~/.claude/LIFEOS/MEMORY/OBSERVABILITY/*.jsonl` — synchronous, fire-and-forget, no shared transport library. This channel is additive — it does not replace any of the notification channels above, and hooks emit events alongside their existing state writes and notifications.

---

### Design Principles

1. **Fire and forget** - Notifications never block hook execution
2. **Fail gracefully** - Missing services don't cause errors
3. **Conservative defaults** - Avoid notification fatigue; one decider (Vigil) and one daily budget
4. **Voice only when a session is live** - Headless work stays silent

---

## Examples

### One task finishing, two very different outcomes

A run wraps up. What the principal experiences depends on whether a session is open:

- **A quick question** — "what's this env var for?" The assistant answers in a sentence in the tab the principal is looking at. Nothing is spoken: the answer is on screen, and its `🗣️` line is logged as kept quiet. The phone stays quiet. The same answer landing in a tab that is not in front is spoken, with the tab's name first.
- **A scheduled job that finds a security problem while the principal is away** — nothing speaks, because no terminal is open. The job emits a typed event to Vigil. A high-severity security event is routed at once and texted through Relay; a routine one waits in the held queue and shows up in the morning brief.

### When to speak, when to stay silent

The system is tuned against notification fatigue, so most events resolve to nothing:

- **Speak (live session only):** a turn blocked on the principal, a failure, a run over a minute, a turn that finished in a tab that is not in front.
- **Stay silent:** a quick turn in the tab in front, the start of a task, a skill or intent starting, and every headless job.

### How an event reaches the principal

```mermaid
flowchart TD
    A[Event] --> B{Is a terminal session live?}
    B -->|yes| C[Voice, when the turn matters: the 🗣️ closer]
    B -->|no: scheduled or headless job| D[Emit a Vigil event]
    D --> E{Vigil tick: severity, daily budget, quiet hours}
    E -->|critical, prep, decision, high security| F[Text via Relay at once]
    E -->|held or deferred| G[One queue: morning brief reads it]
    E -->|repeat, test, injection notice| H[Ledger only]
```

Every notification is fire-and-forget — a channel being offline never blocks the run. Until Vigil ISA ISC-144 lands, the legacy senders named above still text directly beside this path.

---

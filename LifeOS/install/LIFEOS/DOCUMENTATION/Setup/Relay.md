---
version: 1.0.2.3
---

# Relay (texting your DA over iMessage)

Status: `bun LIFEOS/RELAY/bridge/Install.ts --status` · optional

## What it does

Tex is how you talk to your DA by text. You send an iMessage to your DA's line from your own phone and the real DA answers, with the same identity, skills and memory it has in the terminal. It shows it saw your message, reports progress on long jobs, takes a thumbs-up or thumbs-down as yes or no, and understands voice notes and photos. It also texts you when something needs you right away. The full feature list is in `LIFEOS/DOCUMENTATION/Tex/TexSystem.md`.

Relay is the small background program on your Mac that carries it. It starts a guarded DA session for each text and sends the reply. Only the numbers you list in its config can drive it. A text from you runs under the same permission rules as the terminal, and a guard hook asks in the thread before deleting, deploying, spending or messaging other people.

You need this only if you want to text your DA. Nothing else in LifeOS depends on it, except that other systems (Location pairing, urgent alerts) use it to reach your phone when it is set up.

## How the pieces fit

Three parts carry a text, and each one is something you set up below:

1. **Linq** gives your DA an iMessage number. You text that number from your iPhone.
2. **The Tex Worker** (`LIFEOS/RELAY/worker/`) runs on your own Cloudflare account. Linq delivers each text to it, it checks Linq's signature, and it holds the text until your Mac picks it up. While your Mac is off, nothing is lost: the Worker keeps the text and sends you one "Mac offline, queued" reply.
3. **The bridge** (`LIFEOS/RELAY/bridge/`) runs on your Mac as the launchd service `com.lifeos.relay`. It holds one connection to the Worker, decides who may drive the DA, runs the DA, and sends the reply back through Linq.

## Choosing a Linq plan

Linq (linqapp.com) is a hosted iMessage API. LifeOS ships only the code that talks to it, not the service. These terms are Linq's own, from its CLI page and its support team:

| Plan | Cost | Number | Fits |
|---|---|---|---|
| **Hobby** | Free, permanently | A **shared** iMessage number: several Linq customers send from the same number, and Linq routes each incoming reply to the account it belongs to | Personal use, up to **20 contacts** |
| **Pro** | Paid, arranged with Linq | A **dedicated** number that is only yours | Anyone who wants their own number, or more than 20 contacts |
| Sandbox | Free for 7 days | A dedicated test number that stops working after 7 days and does not move to Hobby | Trying Linq out; not for a line you rely on |

Hobby is the place to start. Your contacts count toward the 20: you, plus anyone in Ring 1 you let chat with the DA. Because the number is shared, other businesses may text people from it too, so save it in your phone under your DA's name and don't treat the number itself as private. Moving to a dedicated number later means a new number and running `LinqSetup.ts` again; nothing else in LifeOS changes.

Linq's API runs on its own servers, so Linq itself needs no Mac. The bridge does: its installer uses launchd, so Relay is macOS only.

## Accounts and secrets

- A Mac that stays on, to run the bridge.
- An iPhone with iMessage, to text from.
- A Linq account (Hobby is free).
- A Cloudflare account and the `cf` CLI with a `CLOUDFLARE_API_TOKEN` in `.env` (see `skills/LifeOS/GETTING-STARTED.md` § Cloudflare).
- Optional: `ELEVENLABS_API_KEY` for voice notes back in the DA's voice; a Twilio number and `TWILIO_AUTH_TOKEN` for phone calls (§ Phone calls).

Every secret goes into `~/.claude/.env` with `bun LIFEOS/TOOLS/Secrets.ts set <NAME>`, which reads the value with echo off. Never paste a value anywhere else. Check that a name is set without printing it: `bun LIFEOS/TOOLS/Secrets.ts has LINQ_API_KEY`.

## Fill in and set up

### 1. Get a Linq line and its API key

```bash
bun add -g @linqapp/cli
linq signup        # creates your account and its free shared Hobby line
linq tokens        # list or create an API token
bun LIFEOS/TOOLS/Secrets.ts set LINQ_API_KEY
```

`linq phonenumbers` shows your line's number.

### 2. Write the bridge config

`LIFEOS/USER/RELAY/state/bridge-config.json` is the one file you create by hand. The folder `state/` must be mode 0700 and the file mode 0600. `state/bridge-config.example.json` is a placeholder copy with every optional key. The smallest working file:

```json
{
  "transport": "linq",
  "allowFrom": ["+15555550100"],
  "ownChannels": { "numbers": ["+15555550100"], "emails": [], "discordUserIds": [] },
  "chatFrom": []
}
```

| Field | Meaning |
|---|---|
| `transport` | `"linq"`. The bridge also still speaks Photon, the provider it used before Linq; any other value or none means Photon, which needs `PHOTON_PROJECT_ID` and `PHOTON_PROJECT_SECRET`. `LinqSetup.ts` sets `linq` for you when the field is missing and no Photon project is in `.env`. |
| `allowFrom` | Your own phone number in international format. Required, at least one. Only these numbers reach the DA. |
| `ownChannels.numbers` | Your own line, exactly one number. Texts to you go here. |
| `chatFrom` | Numbers that may chat with the DA but never reach tools or your data. Leave it `[]` at first. Each one counts toward Hobby's 20 contacts. |
| `linq` | Written by `LinqSetup.ts` (`inboxUrl`, `line`). Never edit it by hand. |
| `replyTimeoutMs` | How long one reply may take. Default 900000; the bridge refuses anything under 600000. |
| `interimAfterMs` | How long before the "still working" line. Default 120000. |
| `unlockIdleMs`, `challengeTtlMs`, `confirmTtlMs` | Texting lock timings. Defaults are 2 hours, 15 minutes and 24 hours (how long a held action waits for a yes; the yes itself must be used within 10 minutes). |

`LIFEOS/USER/RELAY/tool-map.json` is already in place from the template as `[]`. It is optional. Each row is a shortcut line you want your text sessions to know about, for example a private calendar tool. A row only counts if the file named in `path` exists:

```json
[{ "path": "skills/SkillName/Tools/ToolName.ts", "text": "label = bun ~/.claude/skills/SkillName/Tools/ToolName.ts <arguments>" }]
```

### 3. Deploy the Tex Worker

```bash
cd LIFEOS/RELAY/worker && bun install
bun deploy.ts first
```

`first` is the one-time deploy for a Worker that does not exist yet. Every Worker secret starts as a random value nobody holds, so the new Worker answers nothing until step 4 pushes the real ones; no real secret is ever written to a file. It refuses to run once `tex-worker.json` names a Worker, so it can never overwrite a live one. Later deploys use `bun deploy.ts deploy`; a texting-only Worker (no Twilio token in `.env`) adds `--calls-off`, so a missing token can never switch a live phone line off by accident.

The deploy prints the Worker's `workers.dev` address. Put it in `LIFEOS/USER/RELAY/tex-worker.json`:

```json
{ "url": "https://lifeos-tex.<your-subdomain>.workers.dev" }
```

Without `TWILIO_AUTH_TOKEN` in `.env` the phone line is off: each call-only secret is set to `off` and the Worker answers no `/voice/` address at all. Texting needs none of them.

### 4. Connect Linq to the Worker

```bash
bun LIFEOS/RELAY/worker/LinqSetup.ts
```

It finds your Linq line, subscribes the Worker to its webhooks, stores the signing secret as `LINQ_WEBHOOK_SECRET`, pushes the Worker's real secrets (the bridge token, your number, the Linq keys, the names it speaks), and writes `linq.inboxUrl` and `linq.line` into the bridge config. On a shared Hobby line it subscribes without a line filter, because Linq refuses one there. With several lines on the account it keeps the line the bridge config already names, or asks for one with `--line=<number>`; it never guesses. It creates the new subscription before removing the old one, and it replaces every subscription to the Worker's URL; if one carries lines other than Tex's, it changes nothing and tells you to split or remove it in Linq first. Run it again any time you change lines.

### 5. Pin the allowlist and set the countersign

Once `allowFrom` is right, pin it. `bun LIFEOS/RELAY/bridge/PinAllowlist.ts` applies nothing itself: it prints one `sudo` command that copies your `allowFrom` into a root-owned file. Run that printed line yourself (it asks for your password), then restart the bridge. Its startup log line should then read `allowFromPin: "pinned"`. From then on the pin is the whole principal allowlist for texts and calls, and no text session can change it. To change the list later, edit `allowFrom` and run both steps again.

Then set the countersign, a phrase you text to unlock sensitive actions. It is read from standard input, and only a salted hash is stored. Type it at the prompt rather than on the command line, so it never lands in shell history or a chat:

```bash
stty -echo; bun LIFEOS/RELAY/bridge/Countersign.ts set; stty echo
```

Type the phrase (nothing shows on screen), press Return, then Ctrl-D. If you interrupt it and the terminal stops showing what you type, run `stty echo`. Never pass the phrase inline, as in `printf '%s' 'phrase' | …`: the whole command line, phrase included, goes into shell history.

### 6. Install the bridge service

The guard hook `hooks/TextingGuard.hook.ts` is registered by the bridge itself on every text session it starts; the bridge checks it before it answers and logs `guard_not_ready` and refuses to reply if it cannot.

```bash
cd LIFEOS/RELAY/bridge && bun install
bun ./Install.ts     # writes the launchd job com.lifeos.relay and starts it
```

`Install.ts --uninstall` removes the service.

## Prove it works

```bash
bun LIFEOS/RELAY/bridge/Install.ts --status
bun -e 'import { readRelayStatus } from "./LIFEOS/TOOLS/RelayStatus.ts"; const s = await readRelayStatus(); console.log(s.service, "config ok:", s.configOk, "senders:", s.senders); process.exit(s.service === "up" && s.configOk ? 0 : 1)'
```

The first prints the launchd state and exits 1 with `not loaded` when the service is not running. The second prints `up config ok: true senders: 1` and exits 0 when the service is running and the config parses; it prints counts only, never a number or hash. Run the second from the LifeOS root.

Then the real test: text your DA's Linq number from your phone. You should see a 👀 reaction within seconds and a reply. For a one-way test from the Mac, `bun LIFEOS/RELAY/bridge/send.ts "<your number>" "test"` sends a real text to that number.

If nothing comes back, read the end of `state/bridge.log` through a filter that masks email addresses and numbers of 10 or more digits, never raw:

```bash
tail -20 state/bridge.log | sed -E 's/[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}/[EMAIL]/g; s/\+?[0-9]{10,}/[NUM]/g' | cut -c1-160
```

`inbox_connected` means the bridge reached the Worker; a Linq `401` means the API key was refused (create a new one with `linq tokens` and run step 4 again).

`LIFEOS/TOOLS/RelayStatus.ts` is a library, not a command, so running it directly prints nothing. The maintainer's private Relay skill, which wraps status, probes and unlocking, is not part of this release. Without it you operate Relay with the commands above, `bun LIFEOS/RELAY/bridge/Probe.ts <scenario>` for guard scenarios, and `bun LIFEOS/RELAY/bridge/Restart.ts` to restart it. `Restart.ts` sends the bridge SIGUSR1: the bridge stops taking texts, lets any turn it is running finish, then exits, and launchd starts the new one, so a restart never cuts a reply off. Texts that arrive meanwhile wait in the Worker for the new bridge. `--wait-min <n>` waits longer for a long turn (30 minutes by default). Exit code 2 means the turn is still running, and the script never forces it. The one exception is the first restart after you update from a bridge older than `Restart.ts`, because that bridge has no SIGUSR1 handler. Restart it once with `launchctl kickstart -k gui/$(id -u)/com.lifeos.relay`, which cuts off any turn still running, so do it while the line is idle.

## Text lock (optional)

The bridge can screen every text from you, and every voice note it transcribes, for an injection attempt, gibberish, or a second voice mixed into your message. When the screen flags one, nothing in it runs. The line locks, and only the call passphrase, typed as a text, reopens it. Each lock texts you and emails you, and the lock, the alert and every attempt land on Replay (without the attempt's words). Five wrong attempts make the line silent until you clear it at the terminal with `bun LIFEOS/RELAY/bridge/textlock.ts clear` (`status` shows the lock).

The lock only arms when it can be answered. It needs two things:

- A call passphrase, set with `bun LIFEOS/RELAY/worker/deploy.ts passphrase` (see Phone calls below; texting alone does not need Twilio for this).
- A `relay-screen` caller in `LIFEOS/USER/CONFIG/assay-callers.json`, with its three questions (`takeover`, `nonsense`, `twovoices`) in enforce mode. Assay acts on a caller only once your right/wrong labels have earned it or under a dated waiver from you.

Without either, the bridge starts with `textLock: false` and logs the reason. The screen fails closed, so once it is armed, a screen failure that the text could have caused always asks for the passphrase. An outage, meaning a fault the text cannot cause, also asks for it, except within 30 minutes of your last confirm. If the bridge config sets `screenOutage` to `"run"`, texts run during an outage instead, and you get an alert once a day.

## Phone calls (optional)

The same Worker can carry voice calls to your DA. Skip this unless you want calls; texting never needs it. Calls need a Twilio number whose incoming-call webhook points at `https://<your worker>/voice/incoming`, and these in `.env`: `TWILIO_AUTH_TOKEN`, `ANTHROPIC_API_KEY_LIFEOS` (a metered key for the voice talker) and `ELEVENLABS_API_KEY`. Set the spoken call passphrase with `bun LIFEOS/RELAY/worker/deploy.ts passphrase`, which asks at a hidden prompt and writes only a salted hash to `LIFEOS/USER/RELAY/call-passphrase.json`. Then `bun LIFEOS/RELAY/worker/deploy.ts secrets` pushes the call secrets, and calls speak in the DA's ElevenLabs voice (`[da.voices.main]` in `LIFEOS_CONFIG.toml`). Once `TWILIO_AUTH_TOKEN` is in `.env`, every later deploy requires the call secrets again.

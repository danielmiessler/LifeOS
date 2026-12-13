---
provenance: template
version: 1.0.3.0
---

# RELAY — the text bridge to your own phone

Relay answers your iMessages with the real DA and texts you when something needs you now. The feature is called Tex. It is optional. If you do not want to text your DA, skip this whole page: nothing else in LifeOS needs Relay, and the bridge stays off until you install its service.

Two things live here:

- `ISA.md`: the design of record for the bridge, in ideal-state form. Read it to understand what the bridge does and refuses to do.
- `state/`: the bridge's runtime files. `state/README.md` lists each file. The directory is 0700 and every file in it is 0600.

The bridge code is in `LIFEOS/RELAY/bridge/` and the Worker it receives texts through is in `LIFEOS/RELAY/worker/`. Every command below uses only files that ship with LifeOS. The full guide, with the reasons behind each step, is `LIFEOS/DOCUMENTATION/Setup/Relay.md`.

## What you need

- A Mac that stays on, to run the bridge (its installer uses launchd).
- An iPhone with iMessage, to text from.
- A Linq account (linqapp.com). Its **Hobby** plan is free, permanently, for personal use: it gives your DA a **shared** iMessage number that several Linq customers send from, Linq routes each incoming reply to the right account, and it allows up to **20 contacts** (you, plus anyone you let chat with the DA). Linq's paid **Pro** plan gives a dedicated number. Linq's 7-day sandbox number stops working after a week, so don't build on it.
- A Cloudflare account and the `cf` CLI with `CLOUDFLARE_API_TOKEN` in `~/.claude/.env`, for the small Worker that receives your texts.

## Set it up

### 1. Get a Linq line and its API key

```bash
bun add -g @linqapp/cli
linq signup        # your account and its free shared Hobby line
linq tokens        # list or create an API token
bun ~/.claude/LIFEOS/TOOLS/Secrets.ts set LINQ_API_KEY
```

### 2. Write the bridge config

Create `state/` at mode 0700 and `state/bridge-config.json` at mode 0600. `state/bridge-config.example.json` is a placeholder copy with every optional key; copy it to `bridge-config.json` and replace the made-up values. Nothing reads the example. The smallest working config:

```json
{
  "transport": "linq",
  "allowFrom": ["+15555550100"],
  "ownChannels": { "numbers": ["+15555550100"], "emails": [], "discordUserIds": [] }
}
```

| Field | Required | Meaning |
|-------|----------|---------|
| `transport` | yes | `"linq"`. Missing or any other value means Photon, the provider the bridge used before Linq, which needs `PHOTON_PROJECT_ID` and `PHOTON_PROJECT_SECRET` in `.env`. `LinqSetup.ts` sets `linq` when the field is missing and no Photon project is configured. |
| `allowFrom` | yes | Senders the bridge admits, E.164 phone numbers. At least one. Everyone else is dropped before any model runs. |
| `ownChannels.numbers` | yes | Your own line, exactly one number. Sends to you go here. It never falls back to `allowFrom`, which lists who may text in, not whose line this is. |
| `ownChannels.emails` | no | iMessage email handles that are also you. |
| `ownChannels.discordUserIds` | no | Discord user ids that are also you. |
| `linq` | no | Written by `LinqSetup.ts` in step 4 (`inboxUrl`, `line`). Never edit it by hand. |
| `countersignSalt`, `countersignSha256` | yes | Written by `Countersign.ts set` in step 5. Never edit them by hand. |
| `chatFrom` | no | Senders, E.164, who may hold a text conversation with the DA but never unlock the line or authorize any action. Default `[]`. Each counts toward Linq Hobby's 20 contacts. These are other people, so answering them must be billed to a metered API key (for example `ANTHROPIC_API_KEY`), never to your personal subscription. The contact chat calls `LIFEOS/TOOLS/Inference.ts`; check which vendor and billing that resolves to before you list anyone here. |
| `prodProjectId` | no | Photon only: the provider project id your production bridge runs on. When `PHOTON_PROJECT_ID` equals it and the Hermes sidecar's iMessage plugin is enabled, the bridge refuses to start, so two bridges never share one line. Ignored on Linq. |
| `approve` | no | Tap approval through an ntfy server, off by default: `enabled` (default `false`), `server` (default `ntfy.sh`), `approveTopic`, `waitMs` (default 240000), `pollMs` (default 3000). A topic name is not authentication. Point `server` at an ntfy instance you host or one with access control, and protect the topic, before you turn it on. |
| `contactChannels` | no | Written by the bridge at each start from your People contacts, so the texting guard can tell contacts from strangers. Never edit it by hand. |
| `unlockIdleMs` | no | How long an unlocked line stays open without activity. Default 7200000 (two hours). |
| `challengeTtlMs` | no | How long a held action waits for the countersign. Default 900000 (15 minutes). |
| `confirmTtlMs` | no | How long a held action waits for your yes. Default 86400000 (24 hours); once you say yes it must run within 10 minutes. |
| `replyTimeoutMs` | no | How long one texted task may run before it is stopped. Default 900000 (15 minutes); the bridge refuses less than 600000. |
| `interimAfterMs` | no | How long a task runs before you get a progress line. Default 120000 (two minutes). |

### 3. Deploy the Tex Worker

```bash
cd ~/.claude/LIFEOS/RELAY/worker && bun install
bun deploy.ts first
```

`first` runs once, for a Worker that does not exist yet: every Worker secret starts as a random value nobody holds, so the Worker answers nothing until step 4 pushes the real ones. It refuses to run once `tex-worker.json` names a Worker. Later deploys are `bun deploy.ts deploy`. Without `TWILIO_AUTH_TOKEN` in `.env` the phone line is off and the Worker answers no call address; texting needs no call secret. A texting-only Worker deploys with `bun deploy.ts deploy --calls-off`, so a missing token can never switch a live phone line off by accident.

Put the `workers.dev` address the deploy prints into `tex-worker.json` in this folder:

```json
{ "url": "https://lifeos-tex.<your-subdomain>.workers.dev" }
```

### 4. Connect Linq to the Worker

```bash
bun ~/.claude/LIFEOS/RELAY/worker/LinqSetup.ts
```

It finds your Linq line, subscribes the Worker to its webhooks, stores `LINQ_WEBHOOK_SECRET`, pushes the Worker's real secrets, and writes `linq.inboxUrl` and `linq.line` into `bridge-config.json`. With several lines on the account it keeps the line the bridge config already names, or asks for one with `--line=<number>`; it never guesses. It creates the new subscription before removing the old one, and only that line's.

### 5. Set the countersign

The countersign is the phrase you text to unlock writes. Write it into a file only you can read, and feed that file on stdin so it never lands in shell history or a command line. This adds `countersignSalt` and `countersignSha256` to `bridge-config.json`:

```bash
bun ~/.claude/LIFEOS/RELAY/bridge/Countersign.ts set < ~/countersign.txt
```

Delete the phrase file afterwards. `Countersign.ts check` with the same stdin form exits 0 when a phrase matches.

### 6. Install the service

This installs the bridge as the launchd service `com.lifeos.relay`. It is safe to repeat:

```bash
cd ~/.claude/LIFEOS/RELAY/bridge && bun install
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts
```

`Install.ts --uninstall` removes the service. The bridge creates every other file under `state/` itself.

## Prove it works

```bash
bun ~/.claude/LIFEOS/RELAY/bridge/Install.ts --status
```

Success prints the launchd record for `com.lifeos.relay` with `state = running` and exits 0. `com.lifeos.relay not loaded` with exit 1 means step 6 has not run. Then text your DA's Linq number from the number in `ownChannels.numbers`; a 👀 reaction and a reply mean the line works. If nothing comes back, read the end of `state/bridge.log` with the command in `state/README.md`: `inbox_connected` means the bridge reached the Worker, and a Linq `401` means the API key was refused.

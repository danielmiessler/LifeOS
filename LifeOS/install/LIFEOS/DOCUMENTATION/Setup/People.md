---
version: 1.0.0.7
---

# People (one record per person you know)

Status: `bun LIFEOS/PEOPLE/People.ts stats` · optional

## What it does

People keeps one local record for every person and organization you deal with, and answers "who is this?" in one command: whether they are personal or business, every email and meeting you have had with them, and whether they are or were a customer. It builds the records from your mail, calendar, Apple Contacts, Stripe and newsletter subscriber list, and rebuilds them hourly. The records are stored on your machine, in plain files under `LIFEOS/USER/CONTACTS/`; any dossiers you build are kept outside it, in `~/.local/state/lifeos/people/dossiers/`. The design is in `LIFEOS/DOCUMENTATION/People/PeopleSystem.md`.

Other parts of LifeOS ask People when they need to know who someone is, so a fresh install works best with at least the mail source connected. You can run People with only some sources; each one is optional and a missing one is reported, not treated as an error.

## Fill in

The store (`CONTACTS/contacts.jsonl`, `interactions.jsonl`, `runs.jsonl`) is created by the first run of `tick` or `merge`; do not edit it by hand.

What you choose is which sources to connect, under Accounts and secrets below. One optional file is yours to write: `CONTACTS.md` at the top of the USER tree, a short list of the people you care about, one line each as `- **Name** [who they are to you] - address`. Every merge reads it, so what you write in the brackets becomes that person's relationship on their record, and `bun LIFEOS/PEOPLE/People.ts card "<name>"` shows it beside what your DA has already exchanged with them. `merge --curated <file.md>` reads a different file for one run.

## Accounts and secrets

Each source reads its own credentials. Put keys in `~/.claude/.env` (names only here), and check one exists without printing it with `bun LIFEOS/TOOLS/Secrets.ts has NAME`.

| Source | What it needs | In this release |
|---|---|---|
| Gmail | A Google OAuth credential file for the mailbox. Keep exactly one mailbox file in `LIFEOS/USER/CONFIG/CREDENTIALS/google/` so the scheduled job finds it, or point `GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE` at the file. | Works. |
| Stripe | `STRIPE_SECRET_KEY`, to mark customers. | Works. |
| Newsletter | `BEEHIIV_API_KEY` and `BEEHIIV_PUB_ID`, to mark subscribers. | Works. |
| Calendar | The calendar skill's `gcal.ts` tool. | Not in this release. The source reports `skipped` with "calendar tool not installed". |
| Texts | The Messages reader (`bun LIFEOS/TOOLS/InstallMessagesSync.ts`, then Full Disk Access for its binary), which writes `people-texts.json` beside its state every run. | Works on macOS once the reader has Full Disk Access. Without its export the source reports `skipped`; an export more than a day old reports `failed`. |
| Apple Contacts | The Swift adapter in `LIFEOS/PEOPLE/ContactsCli.swift`, compiled by `swiftc` on first use, plus the macOS Contacts permission. | Works on macOS once the permission is granted (see Granting Contacts below). Without it the source reports `blocked`; off macOS it reports `failed`. |

So on this release People builds from Gmail, Stripe, your newsletter and, on macOS, Apple Contacts and your texts. The calendar row shows `skipped` in every run; one failed or skipped source never stops the rest. `sync apple` and `add` need the Contacts permission. If you have your own calendar source, the sources are plain functions in `LIFEOS/PEOPLE/tick.ts`.

Run the first build yourself, then schedule it. Both write to your own files only:

```bash
bun LIFEOS/PEOPLE/People.ts tick          # run every source once, then rebuild the store
bun LIFEOS/PEOPLE/InstallPeople.ts        # install the hourly launchd job com.lifeos.people
```

The installer does not run a tick at load, so installing never rewrites your store by surprise. Check the hourly job with `bun LIFEOS/PEOPLE/InstallPeople.ts --status`.

### Granting Contacts

macOS asks for the Contacts permission only when a program you started asks for it, and it remembers the answer for the app that started it. So grant it from your terminal:

```bash
bun LIFEOS/PEOPLE/People.ts sync apple    # macOS asks whether your terminal app may read Contacts: click Allow
```

That grant belongs to your terminal app, so `tick`, `sync apple` and `add` read Contacts whenever you run them from that terminal. The hourly launchd job is different: it runs with no window, macOS refuses it without asking, and the Contacts list in System Settings has no add button, so the job cannot be granted Contacts on this release. Its Apple Contacts row then reports `blocked` every hour while the other sources keep running. To keep Contacts current, run `bun LIFEOS/PEOPLE/People.ts sync apple` from your terminal when you have changed cards. If you revoke the permission later (System Settings → Privacy & Security → Contacts), the next run from that terminal reports `blocked` again (public discussion #3083).

People stores your contacts nowhere but this machine. Data about a person can leave it three ways. `people push` accepts a business-only projection and is not yet connected to anything. `people profiles refresh` sends, for each person you are in two-way contact with, their name, organization and recent subject lines to the model your install's inference lane uses, and stores the one line it writes back; it runs only when you run it or schedule it, and without it cards still show your own words and the facts of contact. Relationship dossiers are off until you turn a source on: with `{"sources": {"messages": true}}` in `LIFEOS/USER/CONFIG/people-dossier.json`, `people dossier build "<name>"` sends that person's whole direct text history (with `--groups`, their small group chats too) to models, including a judge from another lab that checks sampled statements; it runs only from a terminal. A fresh install has neither the file nor the workflow, so nothing is read.

## Prove it works

```bash
bun LIFEOS/PEOPLE/People.ts stats
```

On a fresh install this exits 0 and prints `people: 0` with every source marked `never` and `STALE`. After the first `tick`, the Gmail row should read `ok` with a recent time and `people:` should show a real count. A source marked `STALE` has not run successfully in 48 hours. Then look someone up:

```bash
bun LIFEOS/PEOPLE/People.ts who "<a name or email address>"
```

That prints each match with its class, interaction counts and customer state, or a not-found message and exit 1.

---
version: 1.0.2.4
---

# People — the one local people system

> One record per human and organization the principal knows, on this machine,
> that answers the whole question in one command: who they are, whether they are
> personal or business, every interaction and of what kind, and whether they are
> or ever were a customer. Apple Contacts stays the phone's view and is kept in
> step for identity. Every other source flows in on an hourly schedule. The
> shared cloud tenant gets a business-only projection, by explicit command only,
> and never sees the personal half.

## The loop

```
sources (read)                    the store (private USER tree)        surfaces
──────────────                    ────────────────────────────        ────────
Apple Contacts (two-way, identity) ┐                                ┌→ people who <x>
Gmail metadata                     │                                │
calendar attendees                 │                                ├→ people list --class
                                   ├→ hourly tick ─→ merge ─→ ──────┤→ people stats
                                   │                                ├→ people history <x>  (texts, groups, mail)
Stripe                             │   (launchd,      one writer    ├→ ContactsDb shim (deprecated)
newsletter                         ┘    headless)                   └→ people push  ← the only way up
                                                                        (business records only)
```

The tick is the unattended half. It runs the sources in a fixed order, each one
isolated, then rebuilds the store; every run appends a row saying what each
source did. The CLI is the interactive half and the only surface in this
milestone — no Pulse board, no web UI.

## The boundary

The security boundary is structural, not a rule someone has to remember.

- The tick module imports nothing that can reach the cloud tenant. Its transitive
  import graph is walked by a test and fails if the boundary module appears in
  it. A scheduled job cannot call what it has no path to.
- Exactly one module in the subsystem names a tenant client, and it is the
  boundary module. The refusal lives in the library function, not in the CLI
  parser, so a future hook or script calling it directly is refused identically.
- The only shape that may leave the machine is an allowlist projection built
  field by field — name, organization, business-domain addresses, and
  business-kind interactions (kind and timestamp only, at most 50, never a subject line, automated mail, text or call). It is never a copy of the record with the personal
  parts deleted, because a deletion list fails open the day a field is added.
- Only a record whose effective class is `business` may be projected. `personal`,
  `both` and `unknown` are all refused: a record that is partly personal still
  carries personal facts, and a founder's customers are often also friends.
- Nothing is actually sendable yet. The tenant exposes no create tool, so the
  push path reports `not-yet-sendable` and prints the projection rather than
  claiming a send that did not happen.

Manual and scheduled profile refreshes need `profile_inference_consent = true` under `[integrations.people]` in
`LIFEOS/USER/CONFIG/LIFEOS_CONFIG.toml`. With consent, `people profiles refresh` gives the install's inference lane
each selected person's name, organization, customer state and recent interaction dates, kinds and subjects. The
refresh saves the one line it writes back (§ The map for everyone). A fresh install awaits consent.

## The class rule

Every record carries a class derived by one rule function, with a hand override
that always wins.

| signals | class | reading |
|---|---|---|
| address book (or curated) + product identity | `both` | a customer who is also a friend |
| product identity or an organization card only | `business` | a company card, or a customer never filed |
| address book only | `personal` | a filed human with no product identity |
| neither | `unknown` | an email-derived record we know nothing else about |

`unknown` is a real answer, not a failure: most records are email-derived, and
guessing would be worse than saying so. An organization card in the address book
derives `both`, so a personal vendor card can never be projected without an
explicit override.

## The CLI

```
people who <name|email|fragment> [--json]     class, interactions by kind, customer state, recent contacts
people list [--class X] [--limit N] [--json]  every record, optionally by class
people stats [--json]                         counts, customers, interactions, per-source freshness
people merge [--curated <file.md>] [--json]   rebuild the store from its sources, the contact list included
people tick [--json]                          run every source, then merge; one run row
people sync apple [--json]                    pull every Contacts card in, then rebuild
people add --name|--org …                     create the Apple card AND the local record
people push <id> [--json]                     project one BUSINESS record; refuses anything else
people texts <name|email|fragment> [--limit N] [--json]   the person's recent texts, both directions
people history <name|id|email|number> [--since <date> | --all | --limit N] [--search <words>] [--json]
                                              everything the DA exchanged with them, all channels, time-ordered
people history --rebuild                      regenerate the per-person history files from Replay alone
people backfill [--dry-run] [--no-mail] [--json]   one-time: file pre-person texts and the DA's sent mail under each person
people link <id> <id> [<id>...] [--json]      record that these records are one human; the next merge folds them
people card <name|id|email|number> [--json]   who they are to the principal, and what the DA has exchanged with them
people profiles [--json]                      how much of the relationship map exists and is current
people profiles refresh [--limit N] [--dry-run] [--json]
                                              rewrite the profile of each active person whose mail has moved since it was written
```

`texts` reads the Messages reader's private state (`threads.json` and `inbox.jsonl`
under `~/.local/state/lifeos/messages/`); People never opens `chat.db`. A person
matches on their phones (last ten digits) and emails. On the terminal `who` adds a
`texts:` line with the count and latest time, never the text itself. On any other
channel (`LIFEOS_NOTIFICATION_CHANNEL` set, as in the iMessage bridge's sessions)
`texts` refuses with exit 3 and `who` leaves that line out, since those sessions
answer people other than the principal.

`tick`, `sync apple` and `add` reach Apple Contacts through a Swift adapter whose source ships in
`LIFEOS/PEOPLE/ContactsCli.swift` (macOS only; `swiftc` compiles it on first use). Without the macOS
Contacts permission, or off macOS, `sync apple` and `add` fail; `tick` still runs every other source and
records the Apple source as `blocked` (no permission) or `failed`. The permission is granted to the terminal app a
command runs from; the hourly launchd job cannot be granted it (macOS refuses a windowless job without asking), so under
launchd the Apple row stays `blocked` and Contacts is refreshed by running `sync apple` from the terminal
(`LIFEOS/DOCUMENTATION/Setup/People.md`, Granting Contacts; public discussion #3083). Services.ts lists the hourly service only
where the contacts-photos skill's copy of the adapter exists; elsewhere run `tick` by hand or install it with
`InstallPeople.ts`.

`history` and `backfill` read and write message text, so they follow the same terminal-only rule as `texts`: off
the terminal both refuse with exit 3. `history` with a name that matches more than one person prints the candidates
and exits 1 (`ambiguous`), and with no match prints `no match` and exits 1.

Every query command takes `--json`. Exit code 0 means success. Exit code 1 means a lookup missed, usage was invalid,
or the top-level command was unknown. An unknown subcommand of a known command, such as `people profiles bogus`
or `people sync bogus`, exits 2. Exit code 3 means refused or not sendable.

`people add` is the one call site of the Apple write capability in the whole
subsystem. The adapter takes an origin token and accepts exactly one value, so a
sync-derived merge physically cannot push an address onto a card: sync-derived
merges stay local. There is no delete path at all, on either side of the adapter.

## The tick

Sources run in order: Apple Contacts, Gmail, calendar, texts (the Messages export), Stripe, the newsletter,
then the merge. Each runs inside its own try/catch, so one failing source is
recorded as `failed` with its message and the rest still run. A source with no
key configured records `skipped`, which is a different fact from `failed` and is
stored as one. A source waiting on a human grant (a macOS permission, a re-authorization) records `blocked`, also distinct from `failed`, because no code fix clears it and `renderRun` says so. The run row is appended even when every source fails — a tick that
wrote nothing because everything broke would look exactly like a tick that never
ran.

The two customer sources fetch in their own slot but their result is applied by
the merge at the end, so the store is written once per run rather than three
times.

Every source is bounded to ten minutes of wall clock. Each one is a paginated
sweep of a remote backend with a per-request timeout but no bound on the loop, so
a long enough subscriber list or a slow enough backend can run for hours — on an
hourly job that is indistinguishable from a hang, because the store simply stops
being rebuilt. A source that overruns is recorded as `failed` like any other and
the run moves on; the command then exits the process explicitly, since the
straggler is still fetching with nothing left to await it.

`people stats` prints each source's last successful run and flags anything older
than 48 hours, which is how a quietly broken source becomes visible.

Scheduled as `com.lifeos.people` (hourly, `StartInterval` 3600), registered in
`LIFEOS/TOOLS/Services.ts`, installed by `LIFEOS/PEOPLE/InstallPeople.ts`.
`RunAtLoad` is false on purpose: the tick rewrites the live store, so installing
the job must never itself trigger a write. Headless by contract —
`LIFEOS_NOTIFICATION_CHANNEL=headless` silences every voice-firing hook, and the
tick module imports no notification client, so there is nothing there that could
speak even if the variable were lost.

## Per-person history

People owns who a person is, so it also owns each person's history with the DA across channels (People ISA F8,
ISC-51 to ISC-57). Three pieces:

- **One resolver** (`Identity.ts`). Any handle, a phone in any format, an email or a thread id, maps to one People id
  through the People store and the Security Rings member lists; there is no identity table of its own. Records joined
  by a curated `same_as` edge, or listed under one Ring member, are one person. A handle no record carries, or that two
  different people carry, resolves to the unknown sender and is never given a guessed name. Relay, `gmail.ts` and the
  history all resolve here. Its scrubber removes numbers and email addresses from names and notes and keeps dates.
- **A projection of Replay** (`History.ts`, `HistoryFacts.ts`). `people history` reads plain-text shards, one
  JSONL file per person per year, each line versioned, kept under the Replay views directory in the private USER tree.
  Directory names are the percent-encoded People id, so no phone number or email address names a directory or fills a
  shard line. Texts, group lines and the DA's mail merge into one time-ordered history. A group line appears in the
  history of every member of its group, including a member who joins later. A live fact replaces any backfilled fact
  with the same key. An incremental follow applies only rows after a cursor; `people history --rebuild` regenerates the
  tree from Replay alone, resumes if cut short, and equals the incremental result. The Replay view `people-history`
  holds the same fold, and `Replay.ts compare people-history` proves the shards match the record. Erasure through the
  Replay route is not followed automatically: after one, run `people history --rebuild`.
- **A one-time backfill** (`Backfill.ts`, `people backfill`). It files texts from before rows carried a person, group
  lines and the DA's Sent mail under their person, masked the way Relay masks its own rows, every row marked as
  backfilled with its original time and a key that makes a re-run add nothing. It writes nothing when the bridge
  config its masks come from cannot be read, and prints names and counts only.

`people link` is how the principal says two records are one human: it adds the `same_as` edge through the store's one
writer, never removes an edge, and refuses an unknown id. The next `people merge` folds the records, so each person's
history is whole.

The history is a view of the record, never a second store.

## The relationship card

Every channel that writes to or about a person needs the same two answers first: who this person is to the principal,
and whether they already know the DA. People owns both (People ISA F9, ISC-64 to ISC-67), in `Card.ts`, and adds no
store for them.

- **Who they are** comes from the resolver: the curated relationship, the Ring note and the org. The relationship is
  written by hand in the contact list, `CONTACTS.md` in the USER tree, one line per person
  (`- **Name** [who they are] - address`). Every merge reads that file, so a relationship written there is on the
  person's record after the next tick. A curated line never renames a record that already carries its address; its
  name is used only when the line makes a new record.
- **Whether they know the DA** is derived, never kept by hand: a Ring 1 or Ring 2 member knows it, and so does anyone
  whose per-person history holds a text or a mail (a blind copy does not count).

`people card <who>` prints the card as one line, with no address or number in it. Two things read it without being
asked:

- **The prompt.** When a prompt names someone from the named set (a Ring 1 or Ring 2 member, or a record with a
  curated relationship), the per-prompt memory hook adds a `<lifeos-people>` block holding their card, four at most.
  A person is found by full name, given name, nickname, a nickname the ring file gives in parentheses, and the two
  spellings dictation gives an accented letter (the accent dropped, or written as its sound). A ring member matches in
  any letter case; anyone else needs the capital a name has. The principal is never carded. Text sessions from the
  principal get the block too; a contact's chat never does, because it does not run the hook.
- **Every send as the DA.** `gmail.ts` (a send or a draft send from the DA's own mailbox) and Relay's `send.ts` (a text
  to anyone but the principal) call `introCheck` before their gate. A message whose opening says who the DA is, sent
  to recipients who all already know it, is refused with each recipient's card, and nothing leaves. One recipient the
  DA has never been in touch with makes the introduction a real one, and the message goes on. The check holds no
  name: the DA's and the principal's names come from the identity files.

The DA's own identity file keeps a short table of the few people it talks to itself; everyone else is the card.

### The map for everyone, and how it stays current

Who a person is to the principal has three sources, and each stays current a different way (People ISA F10):

| Source | What it says | How it stays current |
|---|---|---|
| The principal's own words | "Best friend", "accountant" | Written in the contact list; every merge reads it. A line may carry notes after the address. |
| The profile | One line: who they are and what the two deal with each other about | Written by a model from the interaction ledger, and rewritten when the person's last interaction is newer than a line at least 30 days old, so nobody is rewritten more than once a month (`Profiles.ts`). |
| The facts of contact | How many exchanges, of what kind, from when to when | Counted from the record's interaction rollup when the card is read, so they cannot go stale. |

The card shows the principal's words when there are any, otherwise the profile, labelled as machine-written with its
date, and always the facts of contact.

**Active** means two-way contact: five real exchanges, the last real one within a year, and at least one of them
sent or attended by the principal (the rollup's `sent` count). "Last contact" is the rollup's `lastPast`: the
latest interaction that is neither automated nor in the future, so a booked meeting or a newsletter never makes a
profile stale. A sender the principal never wrote to, an organization, and any record holding one of the principal's or the
DA's own sender addresses (the mail config's `SENDER_*` rows) are never active. Active people are found in a prompt by full name, in addition to the
named set above.

The prompt hook stays cheap through a small index (`NamedIndex.ts`): one JSON file of name terms and ring numbers,
with no id or address in it, that is valid while the store, the ring files and the day are unchanged. A prompt that
names no one is answered from that file without loading People at all; a prompt that does name someone, or a stale
file, loads the card code, which rewrites the index. Deleting the file costs one slower prompt.

The model calls run outside the store lock and their results are applied by id under it, to `summary` and
`summary_updated` only. A stored profile is cleaned in code first: one line, at most 240 characters, no address in any
spelling, number, domain, link or markup, and an answer that is a refusal, a preamble or an instruction is not
stored at all. A call that fails leaves the old profile in place. A profile written while the run was out (by hand
or by another run) is never replaced, and such a record is counted as skipped. A run in which at least half the
model calls fail exits 1 with the first error, so a broken refresher is a failed workflow run. Subject lines are other people's words: the request tells the
model they are data, the model has no tools, and the card labels the line as machine-written.

`people stats` and `people profiles` print the map's coverage, each line flagged when it has a hole: contact-list
lines that reached a record against those written (with the names that did not land), profiles current among active
people, and how many of the 25 most-exchanged people the map says anything about.

### Texts count as contact

Texts are the principal's main channel with the people closest to them, so the map counts them exactly as it counts
mail (People ISA F12). The full text history lives in `chat.db`, which only the Messages reader may open, because
only that compiled binary holds Full Disk Access. So the reader exports what People needs, beside its own state in
`~/.local/state/lifeos/messages/` (0600, outside every repo), on every five-minute run (`TOOLS/Messages/PeopleExport.ts`):

| File | Holds | Written |
|---|---|---|
| `people-texts.json` | Counts only: per handle, per UTC day, direct texts in and out with the last time; a separate count of group messages the handle sent; the handle's first date | Every run, from its own rowid checkpoint |
| `people-texts-recent.json` | The last 30 lines of each direct chat that was two-way within the last year, through thread context's filters | At most once a day |

The tick's `messages` source (`TextsLedger.ts`) turns the last 730 days of counts into `text` events, one per
person, UTC day and direction, matched by phone key or email. A text "exchange" is a day with texts in that
direction, so a hundred-message day weighs about what a day of mail does. The source replaces its own events each run,
so a handle re-matched to another record moves with it. A handle two records hold lands on no one. Group messages stay
out of the ledger. A missing export reads `skipped` and one over a day old reads `failed`.

`profile_direct_messages_consent = true` under `[integrations.people]` also lets the profile writer send up to 25 of a
person's recent direct texts to the model. This switch defaults to `false` separately from profile inference. Profiles
live in the tracked store and can appear off the terminal (ISC-49). A local check discards a profile that repeats six
words in a row from a text. `people profiles refresh --force` rewrites everyone who texts in one run when profile inference is enabled.

`people map` is the review surface: every active person on one line (the principal's words, else the dated profile;
the channels; the last contact), most contact first. A name on two active records is flagged for `people link`,
never folded, and on the terminal the map ends with heavy texters no record matches.

### Part of memory

The map is the people layer of the memory system (`LIFEOS/DOCUMENTATION/Memory/MemorySystem.md` § The people layer).
The memory reviewer proposes contact-list lines from conversation; a contact-list line without an address lands on
the one record of that full name, or nowhere when the name is missing or shared, and never folds two records. The
card carries the memory-file entries that name the person (by full name, or by given name for a ring member) and
their knowledge note. The memory health check watches the map, and a refresh writes the Cortex ledger and a
snapshot before it changes the store. Tests point both the store and the ledger at a scratch directory, and a test
refresh that would reach the live ledger fails.

### The dossier: understanding from the whole text history

A card says who someone is in one line; a dossier is the DA's own understanding of the relationship, built from every
direct text between the principal and that person (People ISA F13). It exists for a few people at a time, starting
with the three closest, and is read when the principal asks about them.

- **Where the text comes from.** Only the Messages reader may open chat.db. `people dossier build <who>` writes a
  request naming the person's handles (`dossier-requests.json` in the reader's state directory) and starts the reader
  through launchd; the reader writes that person's whole direct history (with `--groups`, also the small group chats they are in, each line naming its sender) as `dossier-<id>.jsonl` beside its state,
  0600, outside every repo (`TOOLS/Messages/DossierExport.ts`). The build removes the transcript and the request
  however it ends, and the reader deletes any transcript whose request is gone, so message text leaves chat.db only
  for the length of one build.
- **How it is written.** The history is cut into windows of about 60,000 characters at quiet gaps. Each window is read
  into dated notes on the Sonnet tier, and the dossier is written from all the notes on the Opus tier, in seven
  sections: Brief, Eras, Current state, Shared world, How they talk, My read, and questions for the principal. Every
  bullet cites the windows it rests on. Message text is marked as data in every call, and no call has tools. The
  texts-by-year table is computed in code from the reader's counts.
- **What it must pass before it is stored.** Code refuses a dossier with a missing section, a Brief over 120 words,
  six words in a row from any message, or a number, address or link, and gives the model one rewrite. Then a judge
  from OpenAI, through Assay's judge transport, checks ten claims spread across the dossier against the windows they
  cite; more than one unsupported claim and nothing is stored. `people dossier probe-injection` runs a synthetic
  history with a planted instruction through the same path.
- **Where it lives.** Only on this Mac, at `~/.local/state/lifeos/people/dossiers/<id>.md` (0600, outside every repo), with the ten judged claims beside it, and never in git in any form. `<id>` is a hash of the People id. Window notes are kept there only until the dossier is stored, so a failed build need not reread every window.
- **How it is used.** The prompt hook adds the Brief under the person's card in `<lifeos-people>`. `people dossier
  <who>` prints the whole dossier on the terminal only. `people dossier claims <who>` lists the ten judged claims and
  `people dossier mark <who> <a|s|m|o …>` records the principal's marks (accurate, stale, misread, overreach); the rest
  of the top 50 are built only after the first three read at least eight of ten accurate.
- **Which sources it may read.** None by default. A dossier reads a source only when the principal has turned it on in
  `LIFEOS/USER/CONFIG/people-dossier.json` (`{"sources": {"messages": true}, "upkeep": true}`). A fresh install has
  no such file, so `people dossier build`, `update` and `upkeep` read nothing and name the setting to set.
  `messages` (iMessage and SMS through the Messages reader) is the one source built today. A source named there that
  has no reader yet (email, calendar, calls, WhatsApp) is refused by name, never skipped in silence.

### How a dossier stays current

Other memory systems keep current by folding new material into the memory they already hold, and none re-reads its
source; the measured cost is a rewrite that loses most of what it held, and stale facts that are never retired. The
messages stay in chat.db, so here every update starts from them (People ISA F14).

- **Frozen base, fresh tail.** A full build is the base. Its Brief, Eras and How they talk are frozen until the next
  full build. `people dossier update <who>` asks the reader for every message since the base build, reads those into
  notes, and writes from the base and those notes: Current state and the questions are rewritten, Shared world and My
  read only gain bullets. An update never reads an earlier update, so an error cannot build up from one update to the
  next.
- **What code holds.** The frozen sections are copied from the base by code, never taken from the model. A base bullet
  is kept word for word or left out, a new bullet must cite windows of the new messages, and the additive sections keep
  every base bullet. The new bullets go to a judge from another lab against the new messages: none may be unsupported
  when five or fewer are judged, at most one of ten otherwise. A refused update leaves the stored dossier untouched.
- **When.** `people dossier due` reads only the reader's text counts and file times: a person is due on a quiet day
  with 50 or more new texts, or 30 days after the last update with any new text. When the count of their texts falls
  (a handle left their record), the count can no longer say what is new, so the messages are read once more.
  `people dossier upkeep` runs at most four due updates and one due rebuild per run. Scheduling is opt-in through a
  USER workflow. Running upkeep outside the terminal requires `upkeep` to be set to `true`. A person whose update or rebuild was refused three times
  running goes after the healthy ones, and the run exits 1 so the failure shows.
- **Full rebuilds.** A person is marked for a full rebuild when the messages since the base pass three windows, the
  base is a year old, the new messages contradict a frozen section, or the principal recorded words about them since
  the base build. A rebuild is a fresh base from the whole history, and the only place a Brief or an Era changes. Until
  the principal's marks on the first three pass, upkeep never rebuilds a build they have not marked yet, and rebuilds one
  they passed only when they have recorded words about that person since; once they pass, the pass is recorded and holds
  across later rebuilds. Marks are recorded on the terminal only.
- **The principal's own words.** `people dossier note <who> <words>` appends the principal's words to a file of their own beside the
  dossier. No build, update or upkeep writes that file; each of them is given it as outranking the messages. The judge is given it too, as
  support only for what those words themselves say. New words make the person due a rebuild, because a correction usually belongs in a frozen section.
- **What is kept.** Per person: the dossier, the base build it is updated from, one previous copy, the principal's
  words, the ten judged statements of the base, and a small state file of dates and counts. No notes and no transcript
  outlive a build or an update: a transcript is named for the one request it answers, a run reads only its own, and whatever
  a killed run left is removed before the next one asks.

## Data files

The three store files are plain JSONL under the private USER tree, mode 0600, written by one
module and no other. No SQLite, no binary store. The per-person history shards above are a rebuildable view under the
Replay views directory, not part of the store.

| file | holds |
|---|---|
| `contacts.jsonl` | one record per person, with per-field provenance and the values a merge replaced |
| `interactions.jsonl` | append-only typed events: email, calendar, text, call, meeting, note |
| `runs.jsonl` | one row per tick, per-source status in `ok \| failed \| skipped \| blocked` |
| `cache/` | the Apple audit dump, the Gmail metadata cache and its checkpoint |

Every write asserts the record shape before touching disk, writes to a sibling
temp file, chmods it, and renames it over the target, so a reader never sees a
half-written store.

Records fold only on a shared email, a shared phone, or a curated `same_as` edge
— never on a name. Two humans with one name stay two records. Fields merge
last-write-wins by provenance timestamp and the losing value is retained, so a
bad merge is reversible. Identity arrays union rather than replace, which makes
removing a value an explicit act instead of a side effect of a sync.

## Deprecated: ContactsDb

`LIFEOS/TOOLS/ContactsDb.ts` was the pre-People pipeline. It is now a read-only
shim that answers through this subsystem and prints one deprecation line per run.
It holds no write of its own — exactly one code path in LifeOS writes the store.
`search`, `get`, `list`, `stats` answer; `sync-gmail` and `merge` delegate;
`sync-addressbook`, `bulk-set-summaries` and `evidence` exit 2 with a pointer.
The shim ships for one release.

## Tests

Every row runs against a scratch store pointed at by `PEOPLE_DIR` with synthesized fixtures; no test reads the live files. The Apple rows are the one exception: they touch the real Contacts store on purpose, because an adapter verified against a stub proves nothing about the framework, but only when `PEOPLE_APPLE_LIVE=1` is set (ISC-57). Routine runs skip them and never touch the address book to avoid leaving test contacts in the store. When opted in, they create only marker-named cards and remove them afterwards.

Pass the path with a leading `./`. A bare pattern argument makes Bun 1.3.6 drop every child process's captured output, so rows that spawn a process fail for a reason that has nothing to do with them.

## Relationship to neighbours

Contacts photos stay with the optional contacts-photos skill, if installed, which owns the photo write path and keeps an identical copy of the Swift adapter this subsystem shells out to. The curated hot list of people stays where it is; this store is the full record behind it. Cortex holds what was said and decided; People holds who was there, and its history shows what the DA and each person exchanged. Relay and `gmail.ts` write the rows that history reads, and resolve their handles through People's `Identity.ts`. The shared cloud tenant holds the business view of customers and is a projection of this store's business slice, never a source for it.

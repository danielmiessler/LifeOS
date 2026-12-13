# UpdateSite

Every page on the principal's site that describes the present says what is true now, proven on the live pages, with facts shipped and new words in the principal's voice held for the principal's yes.

## Ideal State

- Every page the site builds that is not a dated post has a row in `Surfaces.md` § Site pages with a class (living, generated or static). A page `SiteDrift.ts` reports as unregistered was classed and given its row during the run, so no page sits outside the sweep, including one added after this intent was written.
- Every living page in scope, read as rendered live at the end of the run, makes no present-tense claim its truth sources contradict: no retired name used as a current one, no project called current that the projects registry does not list as live, no count or date stamp older than its source's newest figure, no dead link, and nothing the principal shipped, published or said in public since the page last changed that the page's own stated purpose says it should carry.
- Each finding was settled one of three ways, and the drift table says which: shipped (a fact), held (the principal's words) or left (with the reason).
- A fact is an in-place update to something the page already carries, checkable against a named source without judging tone: a count, a date, a renamed project, a moved or dead link, a status, plus the smallest grammatical change the update forces (a plural, a tense). Facts ship in the run's one deploy. Typing `us` is the principal's ask for them and for that deploy.
- Selection is the principal's: adding or removing a list item, a project, an engagement or a quote, or carrying a sentence of theirs from one surface to another, is held even when every word is true and published, because what a personal page includes is part of what it says. Mirroring a list a page of theirs already curated (the homepage's flagships into the agent-facing text file) is an update, not a selection.
- A fact whose update would leave nearby prose contradicting it is held together with that prose, so no live page argues with itself.
- Everything else (selection, new or reworded first-person prose, a new idea row, a restated focus, anything from a private source that is not already public in their corpus) was drafted from their own published words where they exist, passed the voice check, and waits on one review page that shows each held change before and after with its source. One yes ships them all, and they can strike any of them.
- A page that another intent, tool or job owns (the Updated by column) was updated through that owner and judged by that owner's criteria, never by a second path written here.
- After the deploy each changed page was opened in the Interceptor test profile and every shipped change was found in the rendered page, at desktop and phone widths, with the page judged as a whole and not only the changed line.
- The owning project's ISA was read before the first edit and carries this run's change record.
- A run that finds nothing stale on a page says so and changes nothing there.

## Anti-criteria

- No first-person sentence the principal did not write or approve goes live, however small, and no reworded sentence of theirs ships as a fact.
- Nothing from a private source (goals, finances, people, unpublished drafts, work in progress) reaches a page unless the same fact is already public in their corpus or they approved it on the review page.
- No lock the site's own ISA sets is broken: a published prediction keeps its wording and its Made date, and a card or row whose text is pinned by a test changes only through that test's approved-change list.
- No deploy from a checkout that holds another session's uncommitted work, and no file a peer is editing is swept into the run's commit.
- No hand edit to a generated page or to the data file a job writes.
- No number typed from memory: every count carries its source and the date it was read.
- No page is called current on an HTTP 200 or a clean build.
- No link is removed or replaced as dead unless it answered 404 or 410, or its host has no DNS record, on two probes; a 403, 429, 503 or 999 is a site refusing bots.
- A page registered during the run gets nothing shipped to it in that run: its findings are held, so registering a page never grants a run the right to change it.
- No change is invented to make a run look productive.

## Inputs

`$ARGUMENTS` may name pages (`us ideas`, `us projects media`); a bare run covers every living page. The window for each page is everything since that page last changed. `Check.ts` must pass and print `site pages configured`; otherwise stop and say what is missing.

## Safety gates

- **The principal's words wait.** A held change ships only on their yes to the review page. The run never asks about a fact and never ships a held change.
- **Shared tree.** Read `git status` in the site repo first. With foreign uncommitted files present, the run edits and ships from a clean worktree at the remote main, and names any finding that sits in a peer's file as left for that session.
- **One deploy.** All fact changes go out in one release through the deploy command on the site's project row, with that project's review and probes. A failed gate stops the run with its output; it is never bypassed.

## Tool contract

Run from `~/.claude`.

```bash
bun skills/Brand/Tools/Check.ts                      # config is valid; prints "site pages configured"
bun skills/Brand/Tools/SiteDrift.ts --json           # per-page evidence, every registered and unregistered page, read from the published copy (the remote's main branch), exit 4 when the fetch failed
bun skills/Brand/Tools/SiteDrift.ts --worktree --repo <dir> --json   # the same evidence for a tree the run is editing
bun skills/Brand/Tools/SiteDrift.ts --page /ideas    # one page
bun skills/Brand/Tools/SiteDrift.ts --links          # also probes every link on each living page
bun skills/Writing/Tools/VoiceJudge.ts <file> --blind   # every held draft, before the principal sees it
bun LIFEOS/TOOLS/DocRender.ts --share <review.md>    # the one review page for held changes
```

### Intent-to-Flag Mapping

| The run needs | Command |
|---|---|
| Is every page registered, and which sources moved | `SiteDrift.ts --json` |
| One named page | `SiteDrift.ts --page <path> --json` |
| Dead links on living pages (`deadLinks`: 404, 410 or no DNS on two probes; refusals and timeouts are `otherLinks`) | `SiteDrift.ts --links --json` |
| A tree the run is editing, before its release commit | `SiteDrift.ts --worktree --repo <dir> --json` |

What the principal published, shipped and said in public since a date comes from the corpus skill and the blog feed (`$BLOG_FEED`). Each row's truth sources, real source file and owner are in `Surfaces.md` § Site pages; the deploy command and the site's ISA are on the project row that table's page names.

## Gotchas

- `SiteDrift.ts` reports leads, never verdicts: a truth source newer than a page says only that the source moved, and a retired name inside a quoted talk or episode title keeps the name it had (2026-12-09 first run).
- The file that looks like a page's source may not be the one that renders it. `Surfaces.md` § Site pages names the real source for each page and lists the known look-alikes; a filename match or a 200 on the URL proves nothing about which file produced the page.
- A count usually lives in more than one place (body, meta description, a sibling page, a card in a data file); an update is done when no old copy of the figure is left in the content tree, or each one left is named (2026-12-09 first run: one count sat on two pages and a card in a data file).

## Output format

The answer names each page that changed and what changed on it in one line each, gives the review link when anything is held, and lists what was left with the reason. The run ISA holds the drift table: page → finding → source → class (shipped, held, left) → change → live evidence.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

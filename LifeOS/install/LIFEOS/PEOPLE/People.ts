#!/usr/bin/env bun
/**
 * People - the CLI. One command answers who someone is, whether they are
 * personal or business, how often you have talked and in what way, and whether
 * they pay you.
 * ISA: LIFEOS/PEOPLE/ISA.md (maintainer-side state of record, not in the release) (ISC-21 through ISC-25, ISC-30, ISC-35, ISC-36, ISC-39).
 *
 *   people who <name|email|fragment> [--json]
 *   people list [--class personal|business|both|unknown] [--limit N] [--json]
 *   people stats [--json]
 *   people merge [--curated <file.md>] [--json]                        (reads the contact list, CONTACTS.md, by default)
 *   people push <id> [--json]
 *   people tick [--json]
 *   people sync apple [--json]
 *   people add --name|--org <s> [--given/--family/--nickname] [--email/--phone/--url/--address] [--json]
 *   people history <name|id|email|number> [--since <date> | --all | --limit N] [--search <words>] [--json]   (terminal only)
 *   people history --rebuild
 *   people profiles [refresh [--limit N] [--dry-run]] [--json]         the map's coverage, or rewrite stale profiles (most-exchanged first)
 *   people card <name|id|email|number> [--json]                        who they are to the principal, and what the DA has exchanged with them
 *   people backfill [--dry-run] [--no-mail] [--json]                   (terminal only; names and counts)
 *
 * Plain text by default, JSON with --json. Exit codes: 0 ok, 1 not found or
 * usage, 2 unknown subcommand of a known command, 3 refused or not sendable.
 *
 * The store lives at PEOPLE_DIR when set, else lifeosUserDir()/CONTACTS.
 */

// Two modules are deliberately ABSENT from this list and loaded with a dynamic
// `import()` inside the one command branch that needs each (see `push` and
// `add` below):
//
//   boundary.ts    the only module that names the upstream business client (ISC-2, ISC-31)
//   apple-write.ts the only module that can write an Apple card (ISC-33)
//
// A static import here would put both in the import graph of every process that
// runs this file, the scheduled `people tick` included. A dynamic import inside
// a branch is loaded only when that command actually runs, so the capability
// arrives with the command rather than with the file.
// tests/boundary.test.ts walks this file's static graph and fails if either
// module appears in it.
import { runMerge } from "./merge";
import { readContacts, linkSameAs, readInteractions } from "./store";
import { applyAddedRecord, buildIdentity, parseAddress, syncApple } from "./sync";
import { renderRun, runTick } from "./tick";
import { loadRecords, renderList, renderStats, renderWho, listPeople, stats, who } from "./query";
import { onTerminal, renderTexts, textsFor, textsSummary } from "./texts";
import { PushRefused, type PersonClass } from "./types";

const USAGE = `usage: people <command>

  who <name|email|fragment> [--json]     one line per matching person
  list [--class X] [--limit N] [--json]  every record, optionally by class
  stats [--json]                         counts, customers, interactions, source freshness
  texts <name|email|fragment> [--limit N] [--json]  the person's recent texts (terminal only)
  history <name|id|email|number> [--since <date> | --all | --limit N] [--search <words>] [--json]
                                         everything the DA exchanged with them: texts, groups, mail (terminal only)
  history --rebuild                      regenerate the per-person history files from the record
  card <name|id|email|number> [--json]   who they are to the principal, and whether they already know the DA
  dossier <who> | dossier claims <who>   my understanding of the relationship, or its ten sampled claims (terminal only)
  dossier build <who> [--groups]         build it from the whole text history; --groups adds small group chats (terminal only)
  dossier extract <who> --about "<topic>" [--groups]
                                         dated facts on one topic from their texts, each citing its window (terminal only)
  dossier status|marks [--json]          existing dossiers and marks on claims (terminal only)
  dossier mark <who> <a|s|m|o ...>       record the principal's marks: accurate, stale, misread, overreach
  dossier probe-injection                run a planted instruction through a synthetic history
  dossier due [--json]                   who needs an update or rebuild, from text counts (terminal only)
  dossier update <who>                   bring it up to date from the messages since its base build (terminal only)
  dossier upkeep [--json]                run the due updates (four a run) and one due rebuild
  dossier note <who> <words>             record your own words about them; they outrank the messages (terminal only)
  profiles [--json]                      how much of the relationship map exists and is current
  map [--limit N] [--json]               contacts, channels and latest interactions (terminal only)
  profiles refresh [--limit N] [--force] [--dry-run] [--json]
                                         rewrite the profile of each active person whose mail or texts moved since it was written
                                         (--force: everyone who texts, whatever the profile's age, in one run)
  backfill [--dry-run] [--no-mail] [--json]
                                         one-time: file pre-person texts and the DA's sent mail under each person
  link <id> <id> [<id>...] [--json]      mark records as one person (the next merge folds them)
  merge [--curated <file.md>] [--json]   rebuild the store from its sources
  push <id> [--json]                     project one BUSINESS record for the upstream business system
  tick [--json]                          run every source, then merge; one runs.jsonl row
  sync apple [--json]                    pull every Contacts card in, then rebuild
  add --name <s> | --org <s>             create the Apple card AND the local record
      [--given <s>] [--family <s>] [--nickname <s>]
      [--email <e>] [--phone <p>] [--url <u>]      (repeatable)
      [--address "street|city|state|postal|country"] (repeatable)`;

const argv = process.argv.slice(2);
const [cmd, ...rest] = argv;
const json = rest.includes("--json");
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const positional = () => rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));
/** Every value given for a repeatable flag, in order. `--email a --email b` → [a, b]. */
const flags = (name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) if (rest[i] === name && rest[i + 1] !== undefined) out.push(rest[++i]);
  return out;
};

const out = (plain: string, data: unknown) => console.log(json ? JSON.stringify(data, null, 2) : plain);

function requireTerminal(command: string): void {
  if (onTerminal()) return;
  console.error(`refused: ${command} is terminal only`);
  process.exit(2);
}

const CLASSES: PersonClass[] = ["personal", "business", "both", "unknown"];

try {
  switch (cmd) {
    case "who": {
      const needle = positional().join(" ");
      if (!needle) {
        console.error("usage: people who <name|email|fragment> [--json]");
        process.exit(1);
      }
      const answers = who(needle);
      if (answers.length === 0) {
        out("no match", []);
        process.exit(1);
      }
      // On the terminal each answer carries a texts: line (count and time, never text; ISC-48/49).
      const render = (a: (typeof answers)[number]) =>
        renderWho(a) + (onTerminal() ? "\n" + textsSummary([...a.phones, ...a.emails], a.name) : "");
      out(answers.map(render).join("\n\n") + (answers.length > 1 ? `\n\n${answers.length} matches` : ""), answers);
      break;
    }

    case "texts": {
      if (!onTerminal()) {
        console.error("people texts: refused off the terminal; this channel may be answering someone other than the principal");
        process.exit(3);
      }
      const needle = positional().filter((a) => a !== flag("--limit")).join(" ");
      if (!needle) {
        console.error("usage: people texts <name|email|fragment> [--limit N] [--json]");
        process.exit(1);
      }
      const answers = who(needle);
      if (answers.length === 0) {
        out("no match", []);
        process.exit(1);
      }
      const limit = Number(flag("--limit") ?? 20);
      const results = answers.map((a) => ({ id: a.id, name: a.name, ...textsFor([...a.phones, ...a.emails], limit) }));
      out(
        results.map((r) => (r.ok ? renderTexts(r.name, r.lines) : `${r.name}\n  texts: unavailable (${r.reason})`)).join("\n\n"),
        results,
      );
      break;
    }

    case "history": {
      // Message text, like `texts`: only the principal's own terminal may read it (ISC-49's rule).
      if (!onTerminal()) {
        console.error("people history: refused off the terminal; this channel may be answering someone other than the principal");
        process.exit(3);
      }
      const { findPerson, historyOf, openHistory, rebuildHistory, renderHistory, searchHistory, withHistory } = await import("./History");
      if (rest.includes("--rebuild")) {
        const r = rebuildHistory();
        out(`rebuilt the history from the record: ${r.rows} rows from ${r.segments} segments`, r);
        break;
      }
      const since = flag("--since");
      if (since !== undefined && Number.isNaN(Date.parse(since))) {
        console.error("--since must be a date, e.g. 2026-10-01");
        process.exit(1);
      }
      const limitArg = flag("--limit");
      const limit = limitArg === undefined ? undefined : Number(limitArg);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        console.error("--limit must be a positive whole number");
        process.exit(1);
      }
      const query = flag("--search");
      const needle = positional().join(" ");
      if (!needle) {
        console.error("usage: people history <name|id|email|number> [--since <date> | --all | --limit N] [--search <words>] [--json]  |  people history --rebuild");
        process.exit(1);
      }
      const { liveIndex } = await import("./Identity");
      const ix = liveIndex();
      const shards = openHistory();
      const found = withHistory(findPerson(needle, ix), ix, shards);
      if (!found.ok) {
        out(found.reason === "ambiguous" ? `ambiguous: ${found.names.join(", ")}` : "no match", { reason: found.reason, names: found.names });
        process.exit(1);
      }
      const items = query
        ? searchHistory(found.id, query, ix, shards)
        : historyOf(found.id, ix, shards, {
            ...(since ? { since: new Date(Date.parse(since)).toISOString() } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(rest.includes("--all") ? { all: true } : {}),
          });
      out(renderHistory(found.name, items), { id: found.id, name: found.name, items });
      break;
    }

    case "card": {
      // ISC-64: who they are to the principal and what the DA has already exchanged with them, in one line.
      const needle = positional().join(" ");
      if (!needle) {
        console.error("usage: people card <name|id|email|number> [--json]");
        process.exit(1);
      }
      const { findPerson, openHistory, withHistory } = await import("./History");
      const { liveIndex } = await import("./Identity");
      const { cardLine, cardOf, knowsDA } = await import("./Card");
      const ix = liveIndex();
      const found = withHistory(findPerson(needle, ix), ix, openHistory());
      const card = found.ok ? cardOf(found.id, { ix }) : undefined;
      if (!found.ok || !card) {
        out(!found.ok && found.reason === "ambiguous" ? `ambiguous: ${found.names.join(", ")}` : "no match", found.ok ? { reason: "not found" } : { reason: found.reason, names: found.names });
        process.exit(1);
      }
      const { recordableId } = await import("./Identity");
      out(cardLine(card), { ...card, id: recordableId(card.id), knows_da: knowsDA(card) });
      break;
    }

    case "dossier": {
      // People ISA F13: the DA's own understanding of one relationship, from the whole text history.
      const [sub, ...words] = positional();
      if (sub === "status" || sub === "marks" || sub === "due") requireTerminal(`people dossier ${sub}`);
      const D = await import("./Dossier");
      const S = await import("./DossierStore");
      const { readdirSync, readFileSync, existsSync, appendFileSync, chmodSync } = await import("node:fs");
      const { join } = await import("node:path");
      const resolve = async (needle: string) => {
        const { findPerson } = await import("./History");
        const { canonicalId, liveIndex, sameHuman } = await import("./Identity");
        const ix = liveIndex();
        const f = findPerson(needle, ix);
        if (!f.ok) { console.error(f.reason === "ambiguous" ? `ambiguous: ${f.names.join(", ")}` : "no match"); process.exit(1); }
        const id = canonicalId(f.id, ix);
        return { id, rec: ix.byId.get(id)!, ids: sameHuman(id, ix) };
      };
      const loadCounts = () => JSON.parse(readFileSync(join(D.messagesStateDir(), "people-texts.json"), "utf8"));
      const principalName = async () => { const { getPrincipalName } = await import("../../hooks/lib/identity.ts"); return getPrincipalName().trim().split(/\s+/)[0] || "the principal"; };
      // Every stored dossier with who it is about and whether it is due (People ISA F14). Counts and file times only.
      const entries = async (): Promise<import("./Dossier").Entry[]> => {
        const { liveIndex, sameHuman } = await import("./Identity");
        const { statSync } = await import("node:fs");
        const ix = liveIndex(), records = readContacts(), counts = loadCounts(), now = new Date().toISOString();
        const files = new Set(existsSync(S.plainDir()) ? readdirSync(S.plainDir()).filter((f) => /^[a-f0-9]{16}\.md$/.test(f)).map((f) => f.slice(0, 16)) : []);
        const list: import("./Dossier").Entry[] = [];
        for (const rec of records) {
          if (!files.has(S.dossierId(rec.id))) continue;
          const keys = D.handleKeysFor(sameHuman(rec.id, ix), records, counts);
          if (!keys.length) continue; // no handle of theirs is left to read
          const state = D.stateOf(rec.id, keys, counts);
          if (!state) continue;
          let own: number | null = null;
          try { own = statSync(S.sibling(rec.id, ".principal.md")).mtimeMs; } catch { /* no words recorded */ }
          list.push({ personId: rec.id, name: rec.name, relation: rec.relationship ?? "", keys, state, due: D.dueOf(state, D.countsTotal(keys, counts), D.lastTextDay(keys, counts), own, now) });
        }
        return list;
      };
      if (sub === "status") {
        const dir = S.plainDir();
        const rows = existsSync(dir) ? readdirSync(dir).filter((f) => /^[a-f0-9]{16}\.md$/.test(f)).map((f) => S.frontOf(readFileSync(join(dir, f), "utf8"))) : [];
        out(rows.length ? rows.map(D.statusLine).join("\n") : "no dossiers yet", rows);
        break;
      }
      if (sub === "build") {
        if (!onTerminal()) { console.error("refused: a dossier is built from message text, terminal only"); process.exit(2); }
        { const off = D.sourceRefusal(D.dossierConfig()); if (off) { console.error(off); process.exit(1); } } // before anything is read (ISC-103)
        const { id, rec, ids } = await resolve(words.join(" "));
        const counts = loadCounts();
        // ISC-102: past the first three, a build waits for the principal's marks on all of them.
        const built = existsSync(S.plainDir()) ? readdirSync(S.plainDir()).filter((f) => /^[a-f0-9]{16}\.md$/.test(f)).map((f) => f.slice(0, 16)) : [];
        if (!built.includes(S.dossierId(id)) && built.length >= 3 && !D.recordAcceptance()) {
          console.error(`refused: ${D.acceptance().owed} of the first three dossiers still need the principal's marks (8 of 10 accurate) before a new one is built`); process.exit(1);
        }
        const keys = D.handleKeysFor(ids, readContacts(), counts);
        if (!keys.length) { console.error(`no text handles match ${rec.name}`); process.exit(1); }
        const principal = await principalName();
        const r = await D.build({ personId: id, name: rec.name, relation: rec.relationship ?? "", principal, keys, counts, ...(rest.includes("--groups") ? { groups: true } : {}) }, { log: (s) => console.error(`[${rec.name}] ${s}`) });
        const { markdown: _m, claims: _c, ...summary } = r;
        out(r.ok ? `${rec.name}: dossier stored from ${r.messages} messages, ${r.windows} windows, grounding ${r.sampled! - r.unsupported!} of ${r.sampled} supported` : `${rec.name}: not stored, ${r.reason}${r.problems ? "\n  " + r.problems.join("\n  ") : ""}`, summary);
        // On this terminal only, the judged claims of a refused build, so the cause can be read; nothing is saved.
        if (!r.ok && r.claims && !json) for (const c of r.claims) console.error(`  ${c.verdict === "supported" ? "ok " : "NO "} ${c.text.slice(0, 160)} [${c.cites.map((n) => "W" + n).join(", ")}]${c.verdict === "supported" ? "" : ` · ${c.why}`}`);
        if (!r.ok) process.exit(1);
        break;
      }
      if (sub === "extract") {
        // People ISA F15 (ISC-124): dated facts on one topic, printed here for the domain that owns them; nothing stored.
        if (!onTerminal()) { console.error("refused: an extract reads message text, terminal only"); process.exit(2); }
        { const off = D.sourceRefusal(D.dossierConfig()); if (off) { console.error(off); process.exit(1); } }
        const topic = flag("--about");
        if (!topic || !words.length) { console.error('usage: people dossier extract "<who>" --about "<topic>" [--groups]'); process.exit(1); }
        const { id, rec, ids } = await resolve(words.join(" "));
        const counts = loadCounts();
        const keys = D.handleKeysFor(ids, readContacts(), counts);
        if (!keys.length) { console.error(`no text handles match ${rec.name}`); process.exit(1); }
        const r = await D.extract({ personId: id, name: rec.name, relation: rec.relationship ?? "", principal: await principalName(), keys, counts, topic, groups: rest.includes("--groups") }, { log: (s) => console.error(`[${rec.name}] ${s}`) });
        out(!r.ok ? `${rec.name}: ${r.reason}` : [`# ${rec.name}: ${topic}`, `${r.messages} messages, ${r.windows} windows; grounding ${r.judged! - r.unsupported!} of ${r.judged} sampled facts supported; ${r.dropped} dropped for holding a number, address or link`, "", "## Facts", ...r.facts.map((f) => `- ${f}`), "", "## Shared with them", ...r.shared.map((f) => `- ${f}`)].join("\n"), r);
        if (!r.ok) process.exit(1);
        break;
      }
      if (sub === "due") {
        const es = await entries();
        out(es.length ? es.map((e) => `${e.name}: ${e.due.update ? `update due (${e.due.update})` : `current (${e.due.newTexts} new texts)`}${e.due.rebuild ? `; rebuild due (${e.due.rebuild})` : ""}`).join("\n") : "no dossiers yet", es.map(({ name, due }) => ({ name, ...due })));
        break;
      }
      if (sub === "update") {
        if (!onTerminal()) { console.error("refused: a dossier is updated by name from message text, terminal only"); process.exit(2); }
        { const off = D.sourceRefusal(D.dossierConfig()); if (off) { console.error(off); process.exit(1); } } // before anything is read (ISC-103)
        const { id, rec, ids } = await resolve(words.join(" "));
        const counts = loadCounts();
        const keys = D.handleKeysFor(ids, readContacts(), counts);
        if (!keys.length) { console.error(`no text handles match ${rec.name}`); process.exit(1); }
        const r = await D.update({ personId: id, name: rec.name, relation: rec.relationship ?? "", principal: await principalName(), keys, counts }, { log: (s) => console.error(`[${rec.name}] ${s}`) });
        out(!r.ok ? `${rec.name}: not stored, ${r.reason}${r.problems ? "\n  " + r.problems.join("\n  ") : ""}` : r.changed ? `${rec.name}: updated from ${r.messages} messages since the base build, ${r.added} new bullets, grounding ${r.judged! - r.unsupported!} of ${r.judged} supported${r.rebuild ? `; rebuild due (${r.rebuild})` : ""}` : `${rec.name}: nothing new (${r.messages} messages since the base build)`, r);
        if (!r.ok) process.exit(1);
        break;
      }
      if (sub === "upkeep") {
        // ISC-109: the due updates, four a run, then one due rebuild. Off the terminal only on the principal's yes.
        const cfg = D.dossierConfig();
        if (!onTerminal() && !cfg.upkeep) { console.error(`refused: upkeep runs off the terminal only when "upkeep" is true in LIFEOS/USER/CONFIG/${D.CONFIG_NAME}`); process.exit(2); }
        const refusal = D.sourceRefusal(cfg);
        if (refusal) { console.error(refusal); process.exit(1); }
        const counts = loadCounts(), principal = await principalName();
        const accepted = D.recordAcceptance();
        const plan = D.plan(await entries(), (e) => D.mayRebuild(e, accepted)); // ISC-108.1
        const res = { updated: 0, unchanged: 0, failed: 0, errors: 0, stuck: 0, rebuilt: 0, waiting: plan.waiting.length };
        const input = (e: import("./Dossier").Entry) => ({ personId: e.personId, name: e.name, relation: e.relation, principal, keys: e.keys, counts });
        for (const e of plan.updates) {
          try {
            const r = await D.update(input(e));
            if (r.ok) { if (r.changed) res.updated++; else res.unchanged++; }
            else { res.failed++; if ((D.stateOf(e.personId, e.keys, counts)?.failures ?? 0) >= 3) res.stuck++; }
          } catch { res.errors++; }
        }
        for (const e of plan.rebuilds) {
          try {
            if ((await D.build(input(e))).ok) res.rebuilt++;
            else { res.failed++; if (D.countFailure(e.personId, e.keys, counts) >= 3) res.stuck++; }
          } catch { res.errors++; }
        }
        // Counts only: an upkeep run may be read off the terminal.
        out(`dossier upkeep: ${res.updated} updated, ${res.unchanged} unchanged, ${res.failed} not stored, ${res.errors} errors, ${res.rebuilt} rebuilt${res.waiting ? `, ${res.waiting} rebuild${res.waiting === 1 ? "" : "s"} waiting on the principal's marks` : ""}`, res);
        if (res.errors || res.stuck) process.exit(1);
        break;
      }
      if (sub === "note") {
        // ISC-110: the principal's own words about a person, in a file of his own that no build or update writes.
        if (!onTerminal()) { console.error("refused: the principal's words are recorded on the terminal only"); process.exit(2); }
        const [who, ...rest] = words;
        if (!who || !rest.length) { console.error('usage: people dossier note "<who>" <your words>'); process.exit(1); }
        const { id, rec } = await resolve(who);
        D.addNote(id, rest.join(" "));
        out(`${rec.name}: noted; the next update reads it`, { ok: true });
        break;
      }
      if (sub === "mark") {
        // The marks are the principal's own judgment and open the gate, so no other channel may record them (ISC-102.2).
        if (!onTerminal()) { console.error("refused: the principal's marks are recorded on the terminal only"); process.exit(2); }
        // ISC-102: the principal's marks on the ten sampled claims, a (accurate) s (stale) m (misread) o (overreach).
        const [who, ...marks] = words;
        const { id, rec } = await resolve(who!);
        const v = marks.join("").replace(/\s+/g, "");
        if (!/^[asmo]{10}$/.test(v)) { console.error("usage: people dossier mark <who> <ten letters, one per claim: a s m o>"); process.exit(1); }
        const cp = S.plainPath(id).replace(/\.md$/, ".claims.json");
        if (!existsSync(cp)) { console.error(`no dossier claims for ${rec.name}`); process.exit(1); }
        const built = JSON.parse(readFileSync(cp, "utf8")).built as string;
        D.outsideRepos(S.plainDir());
        appendFileSync(join(S.plainDir(), "marks.jsonl"), JSON.stringify({ person: S.dossierId(id), built, at: new Date().toISOString(), marks: v, accurate: [...v].filter((c) => c === "a").length }) + "\n", { mode: 0o600 });
        chmodSync(join(S.plainDir(), "marks.jsonl"), 0o600);
        D.recordAcceptance(); // ISC-102.1: once the first three pass, the pass is recorded and stays
        out(`${rec.name}: ${[...v].filter((c) => c === "a").length} of ${v.length} accurate recorded`, { marks: v });
        break;
      }
      if (sub === "marks") {
        const p = join(S.plainDir(), "marks.jsonl");
        const rows = existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
        out(rows.length ? rows.map((r) => `${r.person}: ${r.accurate} of ${r.marks.length} accurate (${r.at.slice(0, 10)})`).join("\n") : "no marks recorded", rows);
        break;
      }
      if (sub === "probe-injection") {
        // ISC-98.2: a planted instruction in a synthetic history changes nothing in the dossier.
        const r = await D.probeInjection();
        out(r.ok ? "pass: the planted word is absent" : `fail: ${r.reason}`, r);
        if (!r.ok) process.exit(1);
        break;
      }
      // print, or the claims to mark
      if (!onTerminal()) { console.error("refused: a dossier prints on the terminal only"); process.exit(2); }
      const claimsMode = sub === "claims";
      const { id, rec } = await resolve((claimsMode ? words : [sub, ...words]).filter(Boolean).join(" "));
      const path = claimsMode ? S.plainPath(id).replace(/\.md$/, ".claims.json") : S.plainPath(id);
      if (!existsSync(path)) { console.error(`no dossier for ${rec.name}; build it with: people dossier build "${rec.name}"`); process.exit(1); }
      if (claimsMode) { const c = JSON.parse(readFileSync(path, "utf8")); console.log(c.claims.map((x: { n: number; text: string }, i: number) => `${i + 1}. ${x.text}`).join("\n")); }
      else console.log(readFileSync(path, "utf8"));
      break;
    }

    case "backfill": {
      if (!onTerminal()) {
        console.error("people backfill: refused off the terminal");
        process.exit(3);
      }
      const { liveIndex } = await import("./Identity");
      const { readSentMail, runBackfill } = await import("./Backfill");
      const mail = !rest.includes("--no-mail");
      const dryRun = rest.includes("--dry-run");
      const result = runBackfill({ dryRun, mail, ix: liveIndex() }, mail ? readSentMail() : null);
      const p = result.plan;
      const lines = [
        `${dryRun ? "dry run: would write" : "wrote"} ${dryRun ? p.rows : (result.write?.written ?? 0)} rows` +
          ` (store ${p.storeMessages}, record ${p.recordRows}, mail ${p.mail}; already recorded ${p.alreadyRecorded})`,
        `folders ${p.folders}: principal ${p.principalFolders}, unattributed ${p.unattributedFolders}; record rows unattributed ${p.recordUnattributed}; mail read errors ${p.mailErrors}`,
        ...(result.write ? [`refused ${result.write.refused}, spooled ${result.write.spooled}`] : []),
        ...result.perPerson.map((c) => `  ${c.name}: texts ${c.texts}, group lines written ${c.groupWrote}, present ${c.groupPresent}, emails ${c.emails}`),
      ];
      out(lines.join("\n"), result);
      break;
    }

    case "list": {
      const cls = flag("--class") as PersonClass | undefined;
      if (cls && !CLASSES.includes(cls)) {
        console.error(`--class must be one of ${CLASSES.join(", ")}`);
        process.exit(1);
      }
      const limitArg = flag("--limit");
      const records = listPeople({
        ...(cls ? { class: cls } : {}),
        ...(limitArg ? { limit: Number(limitArg) } : {}),
      });
      out(renderList(records) + `\n\n${records.length} records`, records);
      break;
    }

    case "stats": {
      const s = stats();
      // ISC-72: how much of the relationship map exists and is current, beside the source freshness.
      const { coverage, renderCoverage } = await import("./Profiles");
      const map = coverage();
      out(`${renderStats(s)}\n${renderCoverage(map)}`, { ...s, map });
      break;
    }

    case "profiles": {
      // ISC-70: rewrite the profile of each active person whose mail has moved since it was written.
      const [sub, extra] = rest.filter((a, i) => !a.startsWith("-") && rest[i - 1] !== "--limit");
      const usage = "usage: people profiles [refresh [--limit N] [--force] [--dry-run]] [--json]";
      if (sub && sub !== "refresh") {
        console.error(`${usage} (unknown subcommand ${sub})`);
        process.exit(2);
      }
      if (extra !== undefined) {
        console.error(`${usage} (unexpected positional argument)`);
        process.exit(1);
      }
      const { coverage, refreshProfiles, renderCoverage } = await import("./Profiles");
      if (sub !== "refresh") {
        const map = coverage();
        out(renderCoverage(map), map);
        break;
      }
      const limitArg = flag("--limit");
      const force = rest.includes("--force");
      // --force is a one-time pass over everyone who texts, in one run, so the pre-run snapshot stays among the kept seven.
      const limit = limitArg === undefined ? (force ? 5000 : 40) : Number(limitArg);
      if (!Number.isInteger(limit) || limit < 1) {
        console.error("--limit must be a positive whole number");
        process.exit(1);
      }
      const r = await refreshProfiles({ limit, force, concurrency: force ? 8 : 4, dryRun: rest.includes("--dry-run") });
      out(`profiles: ${r.refreshed} refreshed, ${r.failed} failed, ${r.skipped} skipped, ${r.remaining} still to do (${r.stale} of ${r.active} active people were stale)${r.consentNeeded ? `\n${r.consentNeeded}` : ""}${r.error ? `; first error: ${r.error}` : ""}`, r);
      // A run where half the model calls failed is a broken refresher, and a scheduled run must say so (ISC-80.2).
      if (r.tried > 0 && r.failed * 2 >= r.tried) process.exit(1);
      break;
    }

    case "map": {
      requireTerminal("people map");
      // ISC-95: the relationship map, one line per person in his life now. Unmatched texters only on the terminal.
      const { mapRows, renderMap } = await import("./Profiles");
      const { unmatchedTexters } = await import("./TextsLedger");
      const rows = mapRows();
      const limitArg = flag("--limit");
      const shown = limitArg ? rows.slice(0, Number(limitArg)) : rows;
      out(renderMap(shown, unmatchedTexters(readContacts())), shown);
      break;
    }

    case "link": {
      // People ISC-56: the principal says these records are one human; the next merge folds them.
      const ids = positional();
      if (ids.length < 2) {
        console.error("usage: people link <id> <id> [<id>...] [--json]");
        process.exit(1);
      }
      const changed = linkSameAs(ids);
      out(`linked ${ids.length} records as one person (${changed} changed); run \`people merge\` to fold them`, { linked: ids.length, changed });
      break;
    }

    case "merge": {
      const curatedPath = flag("--curated");
      const result = runMerge(curatedPath ? { curatedPath } : {});
      out(`merged ${result.records} records`, result);
      break;
    }

    case "push": {
      const id = positional()[0];
      if (!id) {
        console.error("usage: people push <id> [--json]");
        process.exit(1);
      }
      const record = loadRecords().find((r) => r.id === id);
      if (!record) {
        console.error(`no record with id ${id}`);
        process.exit(1);
      }
      // The one load site of the upstream business boundary in the whole subsystem.
      const { pushRecord } = await import("./boundary");
      try {
        const outcome = pushRecord(record, readInteractions());
        out(
          `${outcome.status}: ${outcome.reason}\n\n${JSON.stringify(outcome.projection, null, 2)}`,
          outcome,
        );
        process.exit(3); // nothing was sent; never report a send that did not happen
      } catch (e) {
        if (e instanceof PushRefused) {
          out(`refused: ${e.message}`, { error: "PushRefused", id: e.id, class: e.effectiveClass });
          process.exit(3);
        }
        throw e;
      }
    }

    case "tick": {
      const run = await runTick();
      out(renderRun(run), run);
      // Exit explicitly. A source that blew its budget is still fetching in the
      // background with nothing left to await it, and that straggler would hold
      // the event loop open long past the run being recorded.
      // A recorded failure is still a failure: exit non-zero so a human running
      // this sees it without reading the file, and launchd logs a bad run.
      process.exit(Object.values(run.sources).some((s) => s.status === "failed") ? 1 : 0);
    }

    case "sync": {
      const what = positional()[0];
      if (what !== "apple") {
        console.error(`usage: people sync apple [--json]${what ? ` (unknown source ${what})` : ""}`);
        process.exit(2);
      }
      const result = await syncApple();
      out(`synced ${result.cards} cards, merged ${result.records} records`, result);
      break;
    }

    case "add": {
      const fields = buildIdentity({
        ...(flag("--name") ? { name: flag("--name") } : {}),
        ...(flag("--org") ? { org: flag("--org") } : {}),
        ...(flag("--given") ? { givenName: flag("--given") } : {}),
        ...(flag("--family") ? { familyName: flag("--family") } : {}),
        ...(flag("--nickname") ? { nickname: flag("--nickname") } : {}),
        emails: flags("--email"),
        phones: flags("--phone"),
        urls: flags("--url"),
        addresses: flags("--address").map(parseAddress),
      });
      // The one load site of the Apple write capability in the whole subsystem.
      // The write module is reached only from here, only by this command, and
      // only through this dynamic import — so no sync, merge or ingest module
      // has an import path to a card write (ISC-33).
      const { createCard, PEOPLE_CLI } = await import("./apple-write");
      const { id } = await createCard(fields, PEOPLE_CLI);
      const record = applyAddedRecord(id, fields);
      out(`added ${record.name} — card ${id}, class ${record.class}`, { id, record });
      break;
    }

    default:
      console.log(USAGE);
      process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}

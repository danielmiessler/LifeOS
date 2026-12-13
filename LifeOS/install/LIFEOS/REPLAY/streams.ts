/**
 * Replay stream registry. An append to a stream not named here is refused (ISC-63),
 * and every stream names its owner, privacy class and retention (ISC-80).
 *
 * Tests register streams two ways:
 *  - in-process: `registerStreamForTest(name, def?)`;
 *  - in spawned processes: `STATVS_EXTRA_STREAMS="name:class,other:class"`. The env
 *    form is honoured ONLY when STATVS_DIR is set, so it can never open a stream on
 *    the live record.
 *
 * A stream that declares `forward: true` sends its severity rows to the cloud tier (ISC-191);
 * the flag is set only here, in a reviewed commit. A stream that declares `ship: false` never
 * leaves the machine: the core shipper skips its rows (Census ISA F3, F10). A stream that declares
 * `inputs` carries what arrives from outside (a text, a mail): each source names the reader that
 * writes it, and `Replay.ts coverage` holds every one to Vigil reading the stream (ISC-415).
 *
 * @version 1.0.8.0
 */
import type { PrivacyClass, StreamDef } from "./lib/types";

export const STREAMS: Record<string, StreamDef> = {
  work: { owner: "hooks/lib/work-events.ts", class: "personal", retention: "forever" },
  statvs: { owner: "LIFEOS/REPLAY", class: "system", retention: "forever" },
  turn: { owner: "hooks/TurnRecord.hook.ts", class: "system", retention: "forever" },
  messages: { owner: "LIFEOS/TOOLS/Messages/MessagesSync.ts", class: "system", retention: "forever" },
  // Every non-allow gate verdict and every gate failure (Replay ISA F14). Personal: a reason can name the principal's work.
  move: { owner: "hooks/lib/gate-run.ts", class: "personal", retention: "forever" },
  // The Vigil collection split (migration design §2.5). Kept forever like every stream, because the record
  // is permanent, so prune refuses them. Only `event` forwards its severity rows.
  event: { owner: "LIFEOS/REPLAY/lib/event.ts", class: "personal", retention: "forever", forward: true },
  cloud: { owner: "LIFEOS/REPLAY/lib/cloud.ts", class: "personal", retention: "forever" },
  collect: { owner: "LIFEOS/REPLAY/lib/collect.ts", class: "system", retention: "forever" },
  vigil: { owner: "LIFEOS/VIGIL", class: "personal", retention: "forever" },
  // Relay ISA F21: every text in and out with its words, every bridge event and guard decision, one outcome per text.
  // Personal: it carries the principal's own words; own-channel values are replaced by a role label before append.
  relay: { owner: "LIFEOS/RELAY", class: "personal", retention: "forever" },
  "vigil-log": { owner: "LIFEOS/VIGIL", class: "personal", retention: "forever" },
  // Explain skill: each fundamentals set explained and each quiz answer with its verdict, so the next quiz targets the
  // misses. Personal: it records what the principal does and does not yet understand.
  learning: { owner: "skills/Explain", class: "personal", retention: "forever" },
  // Every pre-deploy code review, one row per record, so a later miss joins the review that passed it and that review
  // can be replayed (review-miss-evals ISA F1). Personal: findings can quote code that names people or amounts.
  review: { owner: "LIFEOS/TOOLS/Review.ts", class: "personal", retention: "forever" },
  // Each replay of a past review on a reviewer miss: both arms, k samples, catch rates and models (review-miss-evals ISA F5).
  "review-replay": { owner: "LIFEOS/TOOLS/ReviewSuite.ts", class: "personal", retention: "forever" },
  // Each paired replay of a recorded turn: fixture name, pinned model, k, each arm's passes, the verdict; never transcript text (Replay ISA ISC-335).
  "turn-replay": { owner: "LIFEOS/ASSAY/TurnReplay.ts", class: "personal", retention: "forever" },
  // What happens to each app (Replay ISA F8, ISC-109): every state change, piece of work, problem, failure,
  // push and upgrade is reported. Rows name the app by its worker. The Mac writes deploy, release and
  // app-health at the one tool each fact passes through; the apps write app-event and app-error themselves, holding
  // only ids, counts and redacted error text, never a user's email, name or content. `push` joins once its writer exists.
  deploy: { owner: "LIFEOS/TOOLS/Airlock.ts", class: "system", retention: "forever" },
  release: { owner: "LIFEOS/TOOLS/ReleaseRecord.ts", class: "system", retention: "forever" },
  "app-health": { owner: "LIFEOS/TOOLS/ReplayAppRows.ts", class: "system", retention: "forever" },
  "app-event": { owner: "LIFEOS/TOOLS/ReplayAppRows.ts", class: "personal", retention: "forever" },
  "app-error": { owner: "LIFEOS/TOOLS/ReplayAppRows.ts", class: "personal", retention: "forever" },
  // Census (ISA F3): the RES writer's create, set, move, link, unlink and retire rows, each naming its RES in `subject`.
  // Personal: a RES title or field can name the principal's work.
  res: { owner: "LIFEOS/CENSUS/res.ts", class: "personal", retention: "forever" },
  // Atlas's observe rows for appeared, changed and expired estate assets, plus one row per sync run (Census ISA F10).
  // Held on the machine until sealing exists: estate rows (credential, ingest, capability, control) never ship unsealed.
  observe: { owner: "LIFEOS/CENSUS/estate", class: "system", retention: "forever", ship: false },
  // The quality loop's records (Replay ISA F16), written through LIFEOS/REPLAY/lib/quality.ts at the one choke point
  // each record already passes through. Step 1, dual-write: every old store keeps writing. Personal: ids, hashes, counts
  // and classes about the principal's work; no finding text and no complaint words.
  output: { owner: "LIFEOS/TOOLS/lib/OutputLedger.ts", class: "personal", retention: "forever" },
  receipt: { owner: "LIFEOS/TOOLS/lib/ProofReceipt.ts", class: "personal", retention: "forever" },
  label: { owner: "LIFEOS/TOOLS/lib/LabelStore.ts", class: "personal", retention: "forever" },
  errata: { owner: "LIFEOS/ERRATA/Capture.ts", class: "personal", retention: "forever" },
  "skill-run": { owner: "hooks/EventLogger.hook.ts", class: "personal", retention: "forever" },
  "tool-run": { owner: "hooks/EventLogger.hook.ts", class: "personal", retention: "forever" },
  // The session timeline (Replay ISA F22, lib/timeline.ts): one tool-call row per tool call with its duration and
  // background flag (personal: a description can name the principal's work), one turn-end row per Stop and one task-done
  // row per background completion (ids and numbers only), so ask-to-usable and ask-to-done rebuild from the record.
  "tool-call": { owner: "hooks/EventLogger.hook.ts", class: "personal", retention: "forever" },
  "turn-end": { owner: "hooks/TurnOutcome.hook.ts", class: "system", retention: "forever" },
  "task-done": { owner: "hooks/TurnOutcome.hook.ts", class: "system", retention: "forever" },
  // Which pipeline rendered which bytes; renderFor() reads it back by sha256.
  render: { owner: "LIFEOS/REPLAY/lib/quality.ts", class: "personal", retention: "forever" },
  // Every commit CommitOwn makes, with the session that made it and the sha as ref (Replay ISA F17). Turn rows cannot
  // say who committed: sessions share a tree, so a commit appears in every session's next turn. Personal: subjects and
  // paths can name the principal's work.
  commit: { owner: "LIFEOS/TOOLS/CommitOwn.ts", class: "personal", retention: "forever" },
  // Router R320: one row per delegate run (model, machine, folder, verdict, duration, tokens). Personal: a folder can name the principal's work.
  "worker-run": { owner: "LIFEOS/TOOLS/lib/WorkerRun.ts", class: "personal", retention: "forever" },
  // VerificationGate's verdict on every turn end, pass or block, with the session (Replay ISA F23), so the turn that made
  // a commit says how it was checked: `Replay.ts commits` joins the two. The move stream keeps only refusals. Personal:
  // the claim excerpt can name the principal's work.
  verification: { owner: "hooks/VerificationGate.hook.ts", class: "personal", retention: "forever" },
  // Every email the DA's own mailbox sends through gmail.ts: each recipient by People id (never an address), the
  // subject, and the Gmail message and thread ids (conversation-memory ISA ISC-1, ISC-11). Personal: subjects are the
  // principal's correspondence.
  mail: { owner: "LIFEOS/TOOLS/gmail.ts", class: "personal", retention: "forever" },
  // Every conversation as a pointer (Replay ISA F21, ISC-413): one row per inbound and outbound iMessage and per inbound
  // mail to the principal's inboxes, written by the reader that already holds the message, through lib/conversations.ts.
  // Channel, direction, People id or null, hashed thread pointer, source message id, time; never text, subject, address
  // or number (ISC-414). Personal: who the principal talks to and when. Vigil reads it (Census link vigil reads).
  conversations: {
    owner: "LIFEOS/REPLAY/lib/conversations.ts", class: "personal", retention: "forever",
    inputs: { imessage: "LIFEOS/TOOLS/Messages/MessagesSync.ts", mail: "LIFEOS/TOOLS/JobGate.ts" },
  },
  // Memento (ISA F1, ISC-3; Replay ISC-302): one row per episode written, carrying the whole episode, so the episode
  // files under MEMORY/MEMENTO are a view the record rebuilds. Personal: they summarize the principal's conversations.
  memento: { owner: "LIFEOS/MEMENTO", class: "personal", retention: "forever" },
  // The Synapse amber ledger (Synapse ISC-40; Replay ISC-318.1): one row per capture and per enrichment, written by
  // the ledger Worker through its outbox straight to the core. Personal: captures are what the principal reads. Synapse
  // owns the stream; the Worker that writes it is the principal's own customization, so its directory is not named here.
  amber: { owner: "LIFEOS/SYNAPSE", class: "personal", retention: "forever" },
  // Campaigns (Campaigns ISA ISC-1; Replay ISC-80): one row per sensor reading, wake, pitch and verdict, so a
  // campaign's curve, pitch queue and memory of what was tried are views the record rebuilds. Personal: they carry
  // the principal's goals.
  campaign: { owner: "LIFEOS/CAMPAIGNS", class: "personal", retention: "forever" },
  // Work board (LIFEOS/WORK ISA F0, ISC-4): one row per Work tool write (create, move, block, comment, link, complete, label,
  // edit-body) carrying card number, move, actor, session id and origin (worker|human); a card's run history is computed from
  // these rows. Personal: ids and moves about the principal's own tasks, never card text. The `work` stream above belongs to
  // the session registry and is not reused.
  "work-board": { owner: "LIFEOS/WORK", class: "personal", retention: "forever" },
  // Router ISA F39 (R376): one row per interactive turn, written by the nightly roll-up: its time, session, index, the main
  // model, every other model that worked in it with its origin, the hash of § Routing the session started under, and the
  // reaction label. Ids, counts and family names only, never prompt or answer text, so the class is system.
  "route-turn": { owner: "LIFEOS/ROUTER/RouteLedger.ts", class: "system", retention: "forever" },
  // Router F40 (R391): one row per router-mode flip, on or off: the mode's name and label, the reason given with the flip
  // and who flipped it. A reason is an operating note about plan usage, never prompt or answer text, so the class is system.
  "router-mode": { owner: "LIFEOS/ROUTER/Mode.ts", class: "system", retention: "forever" },
  // Companion (an app outside this release, ISA ISC-8): one row per talk-key turn: target block and handle, the terminal
  // state (submitted, queued, failed, uncertain), the route and a word count. Never audio, never the words. Personal: handles
  // name the principal's work. Not shipped off the machine.
  companion: { owner: "Companion (not shipped)", class: "personal", retention: "forever", ship: false },
};

const TEST_STREAMS: Record<string, StreamDef> = {};
const VALID: readonly string[] = ["public", "system", "personal", "customer"];

/** Register a stream for the current process only. Test use; never call from production code. */
export function registerStreamForTest(name: string, def: Partial<StreamDef> = {}): void {
  TEST_STREAMS[name] = { owner: def.owner ?? "test", class: def.class ?? "system", retention: def.retention ?? "test" };
  if (def.ship !== undefined) TEST_STREAMS[name]!.ship = def.ship;
}

function envStreams(): Record<string, StreamDef> {
  const raw = process.env.STATVS_EXTRA_STREAMS;
  if (!raw || !process.env.STATVS_DIR) return {};
  const out: Record<string, StreamDef> = {};
  for (const part of raw.split(",")) {
    const [name, cls] = part.trim().split(":");
    if (!name) continue;
    const klass = (VALID.includes(cls ?? "") ? cls : "system") as PrivacyClass;
    out[name] = { owner: "env:STATVS_EXTRA_STREAMS", class: klass, retention: "test" };
  }
  return out;
}

/** The registered definition of a stream, or null. */
export function streamDef(name: string): StreamDef | null {
  // Own keys only: an inherited name (constructor, toString, __proto__) is never a stream.
  if (typeof name !== "string") return null;
  if (Object.hasOwn(STREAMS, name)) return STREAMS[name]!;
  if (Object.hasOwn(TEST_STREAMS, name)) return TEST_STREAMS[name]!;
  const env = envStreams();
  return Object.hasOwn(env, name) ? env[name]! : null;
}

/** Every stream visible to this process: the seed registry plus any test registrations. */
export function allStreams(): Record<string, StreamDef> {
  return { ...envStreams(), ...TEST_STREAMS, ...STREAMS };
}

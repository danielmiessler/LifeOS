#!/usr/bin/env bun
/**
 * Work — the one writer for the Work board (Work ISA F1).
 *
 *   bun LIFEOS/WORK/Work.ts create --title T [--body B] [--label L]... [--test] [--json]
 *   bun LIFEOS/WORK/Work.ts move <n> <status>
 *   bun LIFEOS/WORK/Work.ts block <n> --kind needs-human|dependency|capability|transient --reason R
 *   bun LIFEOS/WORK/Work.ts comment <n> --body B
 *   bun LIFEOS/WORK/Work.ts link <parent> <child>
 *   bun LIFEOS/WORK/Work.ts complete <n> --summary S [--evidence E]
 *   bun LIFEOS/WORK/Work.ts label <n> [--add L]... [--remove L]...
 *   bun LIFEOS/WORK/Work.ts edit <n> --body B
 *   bun LIFEOS/WORK/Work.ts show <n> [--json]
 *   bun LIFEOS/WORK/Work.ts list [--all] [--json]
 *   bun LIFEOS/WORK/Work.ts doctor
 *   bun LIFEOS/WORK/Work.ts close-test-cards
 *
 * Library API (for the dispatcher, decomposer and Pulse): LIFEOS/WORK/lib/work.ts.
 *
 * @version 1.0.0.0
 */
import { InvariantViolation } from "../TOOLS/Invariant";
import {
  BLOCK_KINDS, STATUSES, WorkRefusal, blockCard, closeTestCards, commentCard, completeCard, createCard, editBody,
  labelCard, linkCards, listBoard, moveCard, openContext, showCard, type BlockKind, type Status, type WorkCtx,
} from "./lib/work";
import { loadDispatchConfig, loadRepoBinding, dispatchLabel, DISPATCH_JSON_PATH } from "./lib/config";
import { notifyAfter, noNotify, type Notifier } from "./Notify";

export interface Io { out: (s: string) => void; err: (s: string) => void }
const realIo: Io = { out: (s) => console.log(s), err: (s) => console.error(s) };

interface Parsed { pos: string[]; flags: Map<string, string[]> }

const BOOLEAN_FLAGS = new Set(["json", "test", "all"]);
function parse(argv: string[]): Parsed {
  const pos: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (BOOLEAN_FLAGS.has(k)) { flags.set(k, ["true"]); continue; }
      const v = argv[++i];
      if (v === undefined) throw new WorkRefusal(`--${k} needs a value`);
      flags.set(k, [...(flags.get(k) ?? []), v]);
    } else pos.push(a);
  }
  return { pos, flags };
}
const one = (p: Parsed, k: string): string | undefined => p.flags.get(k)?.[0];
const all = (p: Parsed, k: string): string[] => p.flags.get(k) ?? [];
const has = (p: Parsed, k: string): boolean => p.flags.has(k);
function num(s: string | undefined, what: string): number {
  const n = Number(s);
  if (!s || !Number.isInteger(n) || n <= 0) throw new WorkRefusal(`${what} must be a card number`);
  return n;
}

/** Run the CLI against a context; returns the exit code. Exported so tests drive it with a fake gh runner. */
const defaultFactory = () => openContext();

/** notify defaults to the live notifier only on the live context, so a test that injects a context never writes the live record. */
export async function runCli(argv: string[], ctxFactory: () => WorkCtx = defaultFactory, io: Io = realIo, notify: Notifier = ctxFactory === defaultFactory ? notifyAfter : noNotify): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "doctor") return await doctor(io);
    const p = parse(rest);
    const json = has(p, "json");
    const ctx = ctxFactory();
    switch (cmd) {
      case "create": {
        const title = one(p, "title");
        if (!title) throw new WorkRefusal("create needs --title");
        const r = await createCard(ctx, { title, body: one(p, "body"), labels: all(p, "label"), test: has(p, "test") });
        io.out(json ? JSON.stringify(r) : String(r.number));
        return 0;
      }
      case "move": {
        const to = p.pos[1] as Status;
        if (!(STATUSES as readonly string[]).includes(to)) throw new WorkRefusal(`status must be one of ${STATUSES.join(", ")}`);
        const r = await moveCard(ctx, num(p.pos[0], "move"), to);
        if (to === "done") await notify(ctx, num(p.pos[0], "move")); // ISC-33
        io.out(json ? JSON.stringify(r) : `#${p.pos[0]} ${r.from ?? "none"} -> ${r.to}`);
        return 0;
      }
      case "block": {
        const kind = one(p, "kind") as BlockKind;
        if (!(BLOCK_KINDS as readonly string[]).includes(kind)) throw new WorkRefusal(`--kind must be one of ${BLOCK_KINDS.join(", ")}`);
        const r = await blockCard(ctx, num(p.pos[0], "block"), kind, one(p, "reason") ?? "");
        if (kind === "needs-human") await notify(ctx, num(p.pos[0], "block"), one(p, "reason") ?? undefined); // ISC-32
        io.out(json ? JSON.stringify(r) : `#${p.pos[0]} -> ${r.status} (${kind})`);
        return 0;
      }
      case "comment":
        await commentCard(ctx, num(p.pos[0], "comment"), one(p, "body") ?? "");
        io.out(`#${p.pos[0]} commented`);
        return 0;
      case "link":
        await linkCards(ctx, num(p.pos[0], "parent"), num(p.pos[1], "child"));
        io.out(`#${p.pos[1]} is now a sub-issue of #${p.pos[0]}`);
        return 0;
      case "complete":
        await completeCard(ctx, num(p.pos[0], "complete"), one(p, "summary") ?? "", one(p, "evidence"));
        await notify(ctx, num(p.pos[0], "complete")); // ISC-33: speaks only when this card is a finished parent
        io.out(`#${p.pos[0]} done`);
        return 0;
      case "label":
        await labelCard(ctx, num(p.pos[0], "label"), all(p, "add"), all(p, "remove"));
        io.out(`#${p.pos[0]} labels updated`);
        return 0;
      case "edit":
        await editBody(ctx, num(p.pos[0], "edit"), one(p, "body") ?? "");
        io.out(`#${p.pos[0]} body updated`);
        return 0;
      case "show": {
        const c = await showCard(ctx, num(p.pos[0], "show"));
        if (json) io.out(JSON.stringify(c, null, 2));
        else io.out(`#${c.number} [${c.status ?? "no status"}${c.blockedKind ? `:${c.blockedKind}` : ""}] ${c.title}\n${c.url}\nlabels: ${c.labels.join(", ")}${c.children ? `\nchildren: ${c.children.completed}/${c.children.total} done` : ""}\n\n${c.body}`);
        return 0;
      }
      case "list": {
        const cards = await listBoard(ctx, { state: has(p, "all") ? "all" : "open" });
        if (json) io.out(JSON.stringify(cards, null, 2));
        else for (const c of cards) io.out(`#${c.number}\t${c.status ?? "-"}\t${c.dispatchable ? "dispatch" : ""}\t${c.title}`);
        return 0;
      }
      case "close-test-cards": {
        const closed = await closeTestCards(ctx);
        io.out(json ? JSON.stringify(closed) : `closed ${closed.length} test card(s)`);
        return 0;
      }
      default:
        io.err("usage: Work.ts <create|move|block|comment|link|complete|label|edit|show|list|doctor|close-test-cards> ...");
        return 2;
    }
  } catch (e) {
    if (e instanceof InvariantViolation) throw e;
    io.err(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

async function doctor(io: Io): Promise<number> {
  let bad = 0;
  const line = (ok: boolean, msg: string) => { if (!ok) bad++; io.out(`${ok ? "ok  " : "FAIL"} ${msg}`); };
  const b = loadRepoBinding();
  line(b.enabled, b.enabled ? "work repo bound and verified private" : `work repo unavailable: ${b.reason}`);
  try { line(true, `dispatch label: ${dispatchLabel()}`); } catch (e) { line(false, String(e)); }
  const d = loadDispatchConfig();
  io.out(`${d.enabled ? "ok  " : "info"} dispatch ${d.enabled ? `on (${d.approvedLabelers.length} approved labeler(s), maxWorkers ${d.maxWorkers})` : `off: ${d.reason} (${DISPATCH_JSON_PATH})`}`);
  if (b.enabled) {
    try { const ctx = openContext(); line(true, `gh login: ${await ctx.actor()}`); await listBoard(ctx); line(true, "board readable"); }
    catch (e) { line(false, e instanceof Error ? e.message : String(e)); }
  }
  return bad ? 1 : 0;
}

if (import.meta.main) process.exit(await runCli(process.argv.slice(2)));

#!/usr/bin/env bun
// AppleNotes — the one LifeOS writer for Apple Notes: create a note from markdown, HTML or text, then read it back.
//
// Two facts this tool exists to absorb:
//  - AppleEvents to Notes hang inside the Claude Code sandbox, so this one command is listed by name in
//    settings.user.json `sandbox.excludedCommands`; bare osascript stays sandboxed.
//  - A locked screen never answers AppleEvents, so the lock is checked first. Locked: exit 3, or wait with --wait.
//
//   bun LIFEOS/TOOLS/AppleNotes.ts locked [--json]
//   bun LIFEOS/TOOLS/AppleNotes.ts create (--md <file> | --html <file> | --text "<body>") [--title "<t>"] [--folder Notes] [--wait <minutes>] [--json]
//   bun LIFEOS/TOOLS/AppleNotes.ts read --id <note id> [--json]
//   bun LIFEOS/TOOLS/AppleNotes.ts find --title "<t>" [--json]      (ids of notes with that name)
//   bun LIFEOS/TOOLS/AppleNotes.ts trash --id <note id> [--json]     (to Recently Deleted, kept 30 days)
//
// Exit codes: 0 ok · 2 usage · 3 screen locked · 4 Notes did not answer or refused · 5 read-back mismatch.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { invariant } from "./Invariant";

export const LOCK_RE = /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/;

/** True when the ioreg plist says the login session's screen is locked. */
export function parseLocked(ioregXml: string): boolean {
  return LOCK_RE.test(ioregXml);
}

export function screenLocked(): boolean {
  const r = spawnSync("ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8" });
  return parseLocked(r.stdout ?? "");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The note body as Notes HTML. Notes names a note after its first line, so the body always opens on the title:
 * a markdown file that starts with `# Title` supplies it, otherwise `title` is put on top as an h1.
 */
export function buildBody(input: { md?: string; html?: string; text?: string }, title?: string): { title: string; html: string } {
  if (input.md !== undefined) {
    const first = input.md.match(/^\s*#\s+(.+)\s*$/m);
    const lead = input.md.trimStart().startsWith("# ") && first ? first[1].trim() : undefined;
    const t = title ?? lead;
    invariant(t, "a markdown note needs a leading '# Title' or --title");
    const html = Bun.markdown.html(lead === t ? input.md : `# ${t}\n\n${input.md}`);
    return { title: t, html };
  }
  if (input.html !== undefined) {
    const h1 = input.html.match(/^\s*<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const lead = h1 ? h1[1].replace(/<[^>]+>/g, "").trim() : undefined;
    const t = title ?? lead;
    invariant(t, "an HTML note needs a leading <h1> or --title");
    return { title: t, html: lead === t ? input.html : `<h1>${esc(t)}</h1>\n${input.html}` };
  }
  invariant(input.text !== undefined && title, "a text note needs --title");
  const paras = input.text.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("\n");
  return { title, html: `<h1>${esc(title)}</h1>\n${paras}` };
}

/** Headings and first words of each block, as plain text, for checking the read-back. */
export function expectedLines(html: string): string[] {
  return [...html.matchAll(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map((m) => m[2].replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim())
    .filter(Boolean);
}

function osa(lines: string[], args: string[], timeoutMs: number): { ok: boolean; out: string; err: string } {
  const r = spawnSync("osascript", [...lines.flatMap((l) => ["-e", l]), ...args], { encoding: "utf8", timeout: timeoutMs });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() || (r.error ? String(r.error) : "") };
}

/** Launches Notes in the background and waits until it answers an AppleEvent. */
function notesReady(timeoutSec = 60): boolean {
  spawnSync("open", ["-g", "-a", "Notes"]);
  const until = Date.now() + timeoutSec * 1000;
  while (Date.now() < until) {
    if (osa(['with timeout of 15 seconds', 'tell application "Notes" to return name of default account', "end timeout"], [], 20_000).ok) return true;
    Bun.sleepSync(3000);
  }
  return false;
}

function waitUnlocked(minutes: number): boolean {
  const until = Date.now() + minutes * 60_000;
  while (screenLocked()) {
    if (Date.now() >= until) return false;
    Bun.sleepSync(30_000);
  }
  return true;
}

export function readNote(id: string): { ok: boolean; name: string; plaintext: string; err: string } {
  const r = osa(
    ["on run argv", "with timeout of 30 seconds", 'tell application "Notes"', "set n to note id (item 1 of argv)",
     'return (name of n) & (ASCII character 30) & (plaintext of n)', "end tell", "end timeout", "end run"],
    [id], 40_000,
  );
  if (!r.ok) return { ok: false, name: "", plaintext: "", err: r.err };
  const sep = r.out.indexOf(String.fromCharCode(30));
  return { ok: true, name: r.out.slice(0, sep), plaintext: r.out.slice(sep + 1), err: "" };
}

function arg(a: string[], k: string) { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; }

function done(json: boolean, code: number, obj: Record<string, unknown>, line: string): never {
  console.log(json ? JSON.stringify(obj) : line);
  process.exit(code);
}

if (import.meta.main) {
  const [cmd, ...a] = process.argv.slice(2);
  const json = a.includes("--json");

  if (cmd === "locked") {
    const locked = screenLocked();
    done(json, 0, { locked }, locked ? "locked" : "unlocked");
  }

  if (cmd === "read") {
    const id = arg(a, "--id");
    if (!id) done(json, 2, { error: "usage" }, "usage: AppleNotes.ts read --id <note id>");
    if (screenLocked()) done(json, 3, { error: "locked" }, "screen is locked; Notes cannot answer until it is unlocked");
    if (!notesReady()) done(json, 4, { error: "notes_not_answering" }, "Notes did not answer");
    const r = readNote(id!);
    done(json, r.ok ? 0 : 4, r, r.ok ? `${r.name}\n\n${r.plaintext}` : `read failed: ${r.err}`);
  }

  if (cmd === "find" || cmd === "trash") {
    const title = arg(a, "--title"), id = arg(a, "--id");
    if (cmd === "find" ? !title : !id) done(json, 2, { error: "usage" }, "usage: AppleNotes.ts find --title <t> | trash --id <id>");
    if (screenLocked()) done(json, 3, { error: "locked" }, "screen is locked; Notes cannot answer until it is unlocked");
    if (!notesReady()) done(json, 4, { error: "notes_not_answering" }, "Notes did not answer");
    // trash moves a note to Recently Deleted, where Notes keeps it for 30 days.
    const r = cmd === "find"
      ? osa(["on run argv", "with timeout of 30 seconds", 'tell application "Notes"', "set out to {}",
             "repeat with f in (every folder of default account)",
             'if name of f is not "Recently Deleted" then set out to out & (id of every note of f whose name is (item 1 of argv))',
             "end repeat", "return out", "end tell", "end timeout", "end run"], [title!], 40_000)
      : osa(["on run argv", "with timeout of 30 seconds", 'tell application "Notes" to delete note id (item 1 of argv)', "end timeout", "end run"], [id!], 40_000);
    const ids = cmd === "find" && r.out ? r.out.split(/,\s*/) : [];
    done(json, r.ok ? 0 : 4, cmd === "find" ? { ids } : { trashed: r.ok, id }, r.ok ? (cmd === "find" ? ids.join("\n") || "(none)" : `moved ${id} to Recently Deleted`) : `failed: ${r.err}`);
  }

  if (cmd === "create") {
    const md = arg(a, "--md"), htmlFile = arg(a, "--html"), text = arg(a, "--text");
    const folder = arg(a, "--folder") ?? "Notes";
    const wait = Number(arg(a, "--wait") ?? 0);
    if ([md, htmlFile, text].filter((x) => x !== undefined).length !== 1 || Number.isNaN(wait))
      done(json, 2, { error: "usage" }, "usage: AppleNotes.ts create (--md <file> | --html <file> | --text <body>) [--title t] [--folder Notes] [--wait minutes]");
    const body = buildBody(
      { md: md ? readFileSync(md, "utf8") : undefined, html: htmlFile ? readFileSync(htmlFile, "utf8") : undefined, text },
      arg(a, "--title"),
    );
    invariant(body.title.trim() && body.html.trim(), "refusing to write an empty note");

    if (screenLocked() && !(wait > 0 && waitUnlocked(wait)))
      done(json, 3, { error: "locked", waited_min: wait }, `screen is locked${wait ? ` after waiting ${wait} min` : ""}; rerun with --wait <minutes> to create it on unlock`);
    if (!notesReady()) done(json, 4, { error: "notes_not_answering" }, "Notes did not answer within 60 s");

    const made = osa(
      ["on run argv", "with timeout of 60 seconds", 'tell application "Notes"',
       "set n to make new note at folder (item 2 of argv) of default account with properties {body:(item 1 of argv)}",
       "return id of n", "end tell", "end timeout", "end run"],
      [body.html, folder], 75_000,
    );
    if (!made.ok || !made.out) done(json, 4, { error: "create_failed", detail: made.err }, `Notes refused the note: ${made.err}`);

    const back = readNote(made.out);
    const missing = back.ok ? expectedLines(body.html).filter((l) => !back.plaintext.includes(l)) : ["(unreadable)"];
    const ok = back.ok && back.name === body.title && missing.length === 0;
    done(json, ok ? 0 : 5, { id: made.out, name: back.name, folder, verified: ok, missing },
      ok ? `created "${back.name}" in ${folder} and read it back (${expectedLines(body.html).length} headings present)`
         : `created ${made.out} but the read-back did not match: name "${back.name}", missing ${JSON.stringify(missing)}`);
  }

  done(json, 2, { error: "usage" }, "usage: AppleNotes.ts locked | create … | read --id <id>");
}

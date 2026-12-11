#!/usr/bin/env bun
/**
 * @version 1.0.0.2
 */
// Sweep one or more mailboxes for a topic, archive every attachment durably, and
// extract text so the result is searchable. The config supplies the search queries.
//
//   MailArchive.ts sweep   --config <path>   # query -> message metadata -> manifest
//   MailArchive.ts fetch   --config <path>   # download attachments named in the manifest
//   MailArchive.ts extract --config <path>   # pdftotext / unzip -> .txt beside each file
//   MailArchive.ts index   --config <path>   # write INDEX.md from the manifest
//   MailArchive.ts status  --config <path>
//
// Config (JSON):
//   { "store": "<abs dir>", "accounts": ["<name>"|null], "queries": ["<gmail q>"],
//     "maxPerQuery": 500, "skipSenders": ["noreply@ups.com"] }
//
// A null account entry means gmail.ts's default credential.
// Attachments dedupe by sha256; the manifest records every message that carried a copy.

import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { withKernelLock } from "./lib/LedgerCore";

const GMAIL = join(import.meta.dir, "gmail.ts");

type Attachment = { filename: string; path: string; bytes: number; sha256: string; textPath?: string; needsOcr?: boolean };
type Message = { id: string; account: string; date: string; from: string; to?: string; subject: string; queries: string[]; attachments: Attachment[] };
type Manifest = { generated: string; store: string; messages: Record<string, Message>; blobs: Record<string, string> };

type Config = {
  store: string;
  accounts: (string | null)[];
  queries: string[];
  maxPerQuery?: number;
  skipSenders?: string[];
};
type Archive = Config & { root: string; owner: number };

function readConfig(path: string): Config {
  const cfg = JSON.parse(readFileSync(path, "utf8")) as Config;
  if (!cfg.store) throw new Error("config.store is required");
  if (!Array.isArray(cfg.queries) || cfg.queries.length === 0) throw new Error("config.queries must be a non-empty array");
  if (!Array.isArray(cfg.accounts) || cfg.accounts.length === 0) cfg.accounts = [null];
  return cfg;
}

function openArchive(cfg: Config, create: boolean): Archive {
  const owner = process.getuid?.();
  if (owner === undefined) throw new Error("archive requires POSIX filesystem permissions");
  const store = resolve(cfg.store);
  if (create) mkdirSync(store, { recursive: true, mode: 0o700 });
  const st = lstatSync(store, { throwIfNoEntry: false });
  if (!st && !create) return { ...cfg, store, root: store, owner };
  if (!st?.isDirectory() || st.uid !== owner || (st.mode & 0o077) !== 0) {
    throw new Error("archive root must be an owner-only directory");
  }
  return { ...cfg, store, root: realpathSync(store), owner };
}

function within(path: string): boolean {
  return path !== "" && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

// Accept paths stored by older manifests under the configured name of the root.
// Walk the physical path without following links, including the final component.
function archivePath(cfg: Archive, path: string, kind: "file" | "directory" = "file"): string {
  if (path.split(/[\\/]/).includes("..")) throw new Error("archive path contains a parent step");
  let rel = relative(cfg.root, resolve(path));
  if (!within(rel)) rel = relative(cfg.store, resolve(path));
  if (!within(rel)) throw new Error("path is outside the archive root");
  const parts = rel.split(sep);
  let current = cfg.root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (!st) continue;
    const file = i === parts.length - 1 && kind === "file";
    if (st.uid !== cfg.owner || (file ? !st.isFile() || st.nlink !== 1 : !st.isDirectory()) || realpathSync(current) !== current) {
      throw new Error("archive path must be owned and must not contain links");
    }
  }
  return current;
}

function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writePrivate(cfg: Archive, path: string, data: string | Uint8Array) {
  const dest = archivePath(cfg, path);
  const temp = join(dirname(dest), ".write-" + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, dest);
    syncDirectory(dirname(dest));
  } finally {
    rmSync(temp, { force: true });
  }
}

function loadManifest(cfg: Archive): Manifest {
  const p = archivePath(cfg, join(cfg.root, "manifest.json"));
  if (lstatSync(p, { throwIfNoEntry: false })) return JSON.parse(readFileSync(p, "utf8")) as Manifest;
  return { generated: new Date().toISOString(), store: cfg.store, messages: {}, blobs: {} };
}

function saveManifest(cfg: Archive, m: Manifest) {
  m.generated = new Date().toISOString();
  writePrivate(cfg, join(cfg.root, "manifest.json"), JSON.stringify(m, null, 2));
}

// gmail.ts is the one mailbox path in LifeOS; never reimplement the API client here.
function gmail(account: string | null, args: string[], timeoutMs = 120_000) {
  const argv = account ? ["--account", account, ...args] : args;
  const r = spawnSync("bun", [GMAIL, ...argv], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false as const };
  return { ok: true as const, out: r.stdout ?? "" };
}

function sweep(cfg: Archive) {
  const man = loadManifest(cfg);
  const max = cfg.maxPerQuery ?? 500;
  const skip = (cfg.skipSenders ?? []).map(s => s.toLowerCase());
  let added = 0, seen = 0, failedQueries = 0, failedMessages = 0;

  for (const account of cfg.accounts) {
    const label = account ?? "default";
    for (const q of cfg.queries) {
      const r = gmail(account, ["list", q, String(max)], 300_000);
      if (!r.ok) {
        failedQueries++;
        console.error(`  ! ${label} | ${q} -> query failed`);
        continue;
      }
      let n = 0;
      for (const line of r.out.split("\n")) {
        if (!line.trim()) continue;
        let m: any;
        try { m = JSON.parse(line); } catch { failedMessages++; continue; }
        if (!m || typeof m.id !== "string" || !m.id || "error" in m) { failedMessages++; continue; }
        seen++; n++;
        const from = (m.from ?? "").toLowerCase();
        if (skip.some(s => from.includes(s))) continue;
        const key = `${label}:${m.id}`;
        if (!man.messages[key]) {
          man.messages[key] = {
            id: m.id, account: label, date: m.date ?? "", from: m.from ?? "",
            to: m.to ?? "", subject: m.subject ?? "", queries: [], attachments: [],
          };
          added++;
        }
        const rec = man.messages[key];
        if (!rec.queries.includes(q)) rec.queries.push(q);
      }
      console.log(`  ${label} | ${n.toString().padStart(4)} hits | ${q}`);
    }
  }
  saveManifest(cfg, man);
  console.log(`sweep: ${seen} rows, ${added} new messages, ${Object.keys(man.messages).length} total, ${failedQueries} failed queries, ${failedMessages} failed messages`);
  if (failedQueries || failedMessages) process.exitCode = 1;
}

// Attachments are fetched into a private temporary directory and deduped by content
// hash, so the same disclosure PDF forwarded five times costs one copy on disk.
function fetchAttachments(cfg: Archive) {
  const man = loadManifest(cfg);
  const keys = Object.keys(man.messages).filter(k => man.messages[k].attachments.length === 0);
  const blobs = archivePath(cfg, join(cfg.root, "blobs"), "directory");
  mkdirSync(blobs, { recursive: true, mode: 0o700 });
  syncDirectory(cfg.root);
  let done = 0, files = 0, dupes = 0, failed = 0;

  for (const key of keys) {
    const rec = man.messages[key];
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/.test(rec.account) || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(rec.id)) {
      throw new Error("invalid archive account or message ID");
    }
    const outdir = mkdtempSync(join(cfg.root, ".download-"));
    done++;
    let cleanup = true;
    try {
      const r = gmail(rec.account === "default" ? null : rec.account, ["attach", rec.id, outdir], 180_000);
      if (!r.ok) { failed++; continue; }
      const attachments: Attachment[] = [];
      for (const name of readdirSync(outdir)) {
        const buf = readFileSync(archivePath(cfg, join(outdir, name)));
        const sha = createHash("sha256").update(buf).digest("hex");
        const path = archivePath(cfg, man.blobs[sha] ?? join(blobs, sha));
        if (lstatSync(path, { throwIfNoEntry: false })) {
          const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
          if (actual !== sha) throw new Error("stored attachment hash does not match the download");
          dupes++;
        } else {
          writePrivate(cfg, path, buf);
        }
        man.blobs[sha] = path;
        attachments.push({ filename: name, path, bytes: buf.length, sha256: sha });
      }
      rec.attachments = attachments;
      if (attachments.length) {
        cleanup = false;
        saveManifest(cfg, man);
        cleanup = true;
      }
      files += attachments.length;
    } finally {
      if (cleanup) rmSync(outdir, { recursive: true, force: true });
    }
    if (done % 25 === 0) console.log(`  ...${done}/${keys.length} messages, ${files} files`);
  }
  if (files === 0) saveManifest(cfg, man);
  console.log(`fetch: ${done} messages, ${files} files, ${dupes} duplicate blobs, ${failed} failures`);
  if (failed) process.exitCode = 1;
}

// A PDF that yields almost no text is a scan. Flag it rather than guessing at OCR here;
// the OCR pass is a separate, slower job.
const TEXT_MIN = 200;

function extract(cfg: Archive) {
  const man = loadManifest(cfg);
  let converted = 0, scans = 0, skipped = 0;
  for (const key of Object.keys(man.messages)) {
    for (const a of man.messages[key].attachments) {
      const input = archivePath(cfg, a.path);
      if (a.textPath && lstatSync(archivePath(cfg, a.textPath), { throwIfNoEntry: false })) { skipped++; continue; }
      const lower = a.filename.toLowerCase();
      // A shared blob can be named with different extensions by different senders.
      const format = extname(lower);
      const txt = `${input}${extname(input).toLowerCase() === format ? "" : format}.txt`;
      if (lower.endsWith(".pdf")) {
        const r = spawnSync("pdftotext", ["-layout", input, "-"], { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
        if (r.status === 0) {
          writePrivate(cfg, txt, r.stdout);
          const body = r.stdout.replace(/DocuSign Envelope ID:[^\n]*/g, "").trim();
          a.textPath = txt;
          if (body.length < TEXT_MIN) { a.needsOcr = true; scans++; } else converted++;
        }
      } else if (lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
        const inner = lower.endsWith(".docx") ? "word/document.xml"
          : lower.endsWith(".xlsx") ? "xl/sharedStrings.xml" : "ppt/slides/slide1.xml";
        const r = spawnSync("unzip", ["-p", input, inner], { encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
        if (r.status === 0 && r.stdout) {
          const body = r.stdout.replace(/<\/(t|a:t)>/g, "\n").replace(/<[^>]*>/g, "").replace(/\n{2,}/g, "\n");
          writePrivate(cfg, txt, body); a.textPath = txt; converted++;
        }
      } else if (lower.endsWith(".txt") || lower.endsWith(".csv") || lower.endsWith(".ics")) {
        a.textPath = input; converted++;
      }
    }
  }
  saveManifest(cfg, man);
  console.log(`extract: ${converted} converted, ${scans} need OCR, ${skipped} already done`);
}

function index(cfg: Archive) {
  const man = loadManifest(cfg);
  const rows = Object.values(man.messages)
    .filter(m => m.attachments.length > 0)
    .sort((a, b) => (Date.parse(a.date) || 0) - (Date.parse(b.date) || 0));
  const lines: string[] = [
    "# Mail archive index", "",
    `_Generated ${new Date().toISOString().slice(0, 10)} by \`LIFEOS/TOOLS/MailArchive.ts\`. ${rows.length} messages with attachments._`, "",
    "| Date | From | Subject | Files |", "|---|---|---|---|",
  ];
  for (const m of rows) {
    const files = m.attachments.map(a => `\`${a.filename}\`${a.needsOcr ? " ⚠️scan" : ""}`).join("<br>");
    const d = (Date.parse(m.date) ? new Date(m.date).toISOString().slice(0, 10) : m.date).slice(0, 10);
    lines.push(`| ${d} | ${m.from.replace(/\|/g, "/").slice(0, 44)} | ${m.subject.replace(/\|/g, "/").slice(0, 70)} | ${files} |`);
  }
  const p = join(cfg.root, "INDEX.md");
  writePrivate(cfg, p, lines.join("\n") + "\n");
  console.log(`index: ${p} (${rows.length} rows)`);
}

function status(cfg: Archive) {
  const man = loadManifest(cfg);
  const msgs = Object.values(man.messages);
  const atts = msgs.flatMap(m => m.attachments);
  const bytes = atts.reduce((n, a) => n + a.bytes, 0);
  console.log(JSON.stringify({
    store: cfg.store,
    messages: msgs.length,
    withAttachments: msgs.filter(m => m.attachments.length > 0).length,
    attachments: atts.length,
    uniqueBlobs: Object.keys(man.blobs).length,
    megabytes: +(bytes / 1e6).toFixed(1),
    extracted: atts.filter(a => a.textPath).length,
    needOcr: atts.filter(a => a.needsOcr).length,
  }, null, 2));
}

const [cmd] = process.argv.slice(2);
const ci = process.argv.indexOf("--config");
if (ci === -1) { console.error("usage: MailArchive.ts sweep|fetch|extract|index|status --config <path>"); process.exit(2); }
const commands = new Map([["sweep", sweep], ["fetch", fetchAttachments], ["extract", extract], ["index", index], ["status", status]]);
const action = commands.get(cmd);
if (!action) { console.error(`unknown command: ${cmd}`); process.exit(2); }
// Gmail creates its downloads itself. Its new files inherit this mask.
process.umask(process.umask() | 0o077);
const cfg = openArchive(readConfig(process.argv[ci + 1]), cmd !== "status");
if (cmd === "status") action(cfg);
else {
  const result = withKernelLock(archivePath(cfg, join(cfg.root, ".archive.lock")), () => action(cfg));
  if (!result.ok) throw new Error(result.message);
}

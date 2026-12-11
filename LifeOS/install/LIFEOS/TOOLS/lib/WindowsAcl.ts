/**
 * WindowsAcl — the Windows answer to "is this file or directory owner-only?"
 *
 * On Windows `stat` reports 0o666 (0o777 for a directory) whatever `chmod` asked, so a POSIX
 * 0600/0700 check there either throws after a good write or, if skipped, checks nothing. What
 * keeps a file private on Windows is its ACL. This reads the ACL with `icacls <path> /save`,
 * which writes the DACL as SDDL (SIDs, never localized group names), and accepts it only when
 * every entry that can grant access on the object itself goes to this user, SYSTEM or the local
 * Administrators group: the same set a default user-profile ACL holds. Anything it cannot read
 * with certainty (no DACL line, an empty or unparsable DACL, a conditional or unknown ACE type
 * granting someone else) is a refusal, never a pass.
 *
 * POSIX callers keep their own mode checks; nothing here runs off Windows.
 * public PR #2574, @JuckZ
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface AclVerdict {
  ok: boolean;
  /** What was found: the first outside grant, or why the ACL could not be read. */
  reason: string;
}

/** SYSTEM and BUILTIN\Administrators, by SDDL alias and by SID. */
const ALWAYS_ALLOWED = new Set(["SY", "S-1-5-18", "BA", "S-1-5-32-544"]);

/** Deny ACE types (plain, object, callback): they only take access away, so they are never the finding. */
const DENY_TYPES = new Set(["D", "OD", "XD"]);

/** The DACL header: `D:` and its flags (P, AI, AR, or NO_ACCESS_CONTROL for a null DACL). */
const DACL_HEAD = /^D:([A-Z_]*)/;

/** A line of an `icacls /save` file that is a DACL, never a name line such as `D:\Users\x\priv`. */
const DACL_LINE = /^D:[A-Z_]*(\(|$)/;

const unparsable = (why: string): AclVerdict => ({ ok: false, reason: `the DACL cannot be parsed (${why})` });

/**
 * The ACE bodies of a DACL's ACE list, read with a parenthesis depth counter: a conditional ACE
 * (`XA`, `ZA`, `XD`) nests its expression in parentheses, and a quoted string inside it may hold
 * any character. A top-level `S:` ends the list (a SACL grants nothing). Null when the list is
 * unbalanced or anything other than an ACE stands at the top level.
 */
function aceBodies(list: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  while (i < list.length) {
    if (list.startsWith("S:", i)) break;
    if (list[i] !== "(") return null;
    let depth = 0;
    let quoted = false;
    let j = i;
    for (; j < list.length; j++) {
      const ch = list[j];
      if (quoted) { if (ch === '"') quoted = false; continue; }
      if (ch === '"') quoted = true;
      else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) break;
    }
    if (j >= list.length) return null;
    out.push(list.slice(i + 1, j));
    i = j + 1;
  }
  return out;
}

/**
 * Judge a DACL in SDDL form (`D:PAI(A;OICI;FA;;;SY)...`) against one user SID. It is owner-only
 * when every ACE that can grant access on the object itself goes to this user, SYSTEM or the local
 * Administrators group. Deny entries and inherit-only entries (flag IO, which grant nothing on the
 * object itself) are passed over. Every other type counts as a grant: plain and object allows, a
 * conditional or callback allow (`XA`, `ZA`, its condition is not ours to evaluate) and a type this
 * reader does not know. Fails closed on everything else:
 *   - a null DACL (`D:NO_ACCESS_CONTROL`) or no `D:` part grants everyone;
 *   - text that does not parse as a DACL (a name line such as `D:\Users\x`, unbalanced
 *     parentheses, an ACE with fewer than six fields or a malformed SID) is not a verdict;
 *   - an empty DACL (`D:PAI`) grants no one, this user included, so a record cannot be written
 *     through it, and from icacls it is far likelier a truncated read than a real ACL.
 */
export function judgeSddl(sddl: string, userSid: string): AclVerdict {
  const d = sddl.trim();
  const head = DACL_HEAD.exec(d);
  if (!head) return { ok: false, reason: "no DACL (everyone has access)" };
  const flags = head[1];
  if (flags.includes("NO_ACCESS_CONTROL")) return { ok: false, reason: "null DACL (everyone has access)" };
  if (!/^(?:P|AI|AR)*$/.test(flags)) return unparsable(`unknown DACL flags "${flags}"`);
  const aces = aceBodies(d.slice(head[0].length));
  if (aces === null) return unparsable("unbalanced parentheses or text outside an ACE");
  if (aces.length === 0) return { ok: false, reason: "empty DACL: it grants no one access, this user included" };
  for (const ace of aces) {
    const fields = ace.split(";");
    if (fields.length < 6) return unparsable(`an ACE has ${fields.length} fields, not 6: (${ace})`);
    const [type, aceFlags, rights, , , sid] = fields;
    if (!/^[A-Z]{1,2}$/.test(type)) return unparsable(`ACE type "${type}"`);
    if (!/^(?:[A-Z]{2})*$/.test(aceFlags)) return unparsable(`ACE flags "${aceFlags}"`);
    if (!/^(?:[A-Z]{2}|S-1-[0-9]+(?:-[0-9]+)+)$/.test(sid)) return unparsable(`ACE SID "${sid}"`);
    if (DENY_TYPES.has(type)) continue;
    const codes: string[] = aceFlags.match(/../g) ?? []; // two-letter codes: OI, CI, IO, ID, ...
    if (codes.includes("IO") || !rights) continue;
    if (ALWAYS_ALLOWED.has(sid) || sid === userSid) continue;
    const how = type === "A" ? "" : type === "OA" ? " by an object ACE" : type === "XA" || type === "ZA" ? ` by a conditional ${type} ACE` : ` by an ACE of unknown type ${type}`;
    return { ok: false, reason: `${sid} is granted ${rights}${how}` };
  }
  return { ok: true, reason: "only this user, SYSTEM and Administrators are granted access" };
}

/**
 * The SDDL line of an `icacls /save` file (UTF-16LE: a name line, then the `D:` line). Only a line
 * shaped like a DACL counts, so a name line on drive D (`D:\Users\x\priv`) is never read as one,
 * and a file with no such line, or more than one, gives null: there is no single DACL to judge.
 */
export function sddlFromIcaclsSave(buf: Buffer): string | null {
  const utf16 = buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || buf[1] === 0);
  const text = (utf16 ? buf.toString("utf16le") : buf.toString("utf8")).replace(/^﻿/, "");
  const dacls = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => DACL_LINE.test(l));
  return dacls.length === 1 ? dacls[0] : null;
}

/** The SID in `whoami /user /fo csv /nh` output (`"host\\user","S-1-5-21-..."`). */
export function sidFromWhoami(out: string): string | null {
  return out.match(/"(S-1-[0-9-]+)"/)?.[1] ?? null;
}

export interface AclDeps {
  /** Runs a program with an argument array (never a shell) and returns its stdout. */
  exec: (file: string, args: string[]) => string;
  readFile: (path: string) => Buffer;
  removeFile: (path: string) => void;
  tempPath: () => string;
}

const realDeps: AclDeps = {
  exec: (file, args) => execFileSync(file, args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }),
  readFile: (p) => readFileSync(p),
  removeFile: (p) => { try { unlinkSync(p); } catch { /* best-effort */ } },
  tempPath: () => join(tmpdir(), `lifeos-acl-${process.pid}-${randomBytes(6).toString("hex")}.txt`),
};

let cachedUserSid: string | null | undefined;

/** Is `path` (a file or a directory) readable and writable by this user, SYSTEM and Administrators only? Windows only. */
export function windowsOwnerOnly(path: string, deps: AclDeps = realDeps): AclVerdict {
  let userSid = deps === realDeps ? cachedUserSid : undefined;
  if (userSid === undefined) {
    try { userSid = sidFromWhoami(deps.exec("whoami", ["/user", "/fo", "csv", "/nh"])); } catch { userSid = null; }
    if (deps === realDeps) cachedUserSid = userSid;
  }
  if (!userSid) return { ok: false, reason: "cannot read this user's SID (whoami /user failed)" };
  const tmp = deps.tempPath();
  try {
    try { deps.exec("icacls", [path, "/save", tmp]); } catch (e) {
      return { ok: false, reason: `icacls could not read the ACL of ${path} (${(e as Error)?.message ?? String(e)})` };
    }
    let sddl: string | null;
    try { sddl = sddlFromIcaclsSave(deps.readFile(tmp)); } catch { sddl = null; }
    if (!sddl) return { ok: false, reason: `icacls /save wrote no DACL line (or more than one) for ${path}` };
    return judgeSddl(sddl, userSid);
  } finally {
    deps.removeFile(tmp);
  }
}

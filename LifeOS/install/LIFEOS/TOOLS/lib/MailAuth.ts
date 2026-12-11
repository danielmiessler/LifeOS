/**
 * @version 1.0.2.0
 * MailAuth — who a message is really from, and whether the mailbox's own receiving server proved it. Pure: no I/O, so a
 * gate can import it without loading the mail client. gmail.ts re-exports both functions; this file owns them
 * (moved here 2026-11-24 so JobGate reads From the same fail-closed way the send gate reads recipients).
 */

/**
 * An Authentication-Results value read the way RFC 8601 defines it: clauses split at top-level ";", each clause a list
 * of whitespace-separated tokens. Comments (nested to any depth, with quotes inside them as plain text) are dropped;
 * quoted strings stay inside their token (a quoted local part never splits into a fake "header.d=" token). Anything
 * unbalanced is null, and null is read as not authenticated. A character scan handles nested comments and quotes.
 */
export function authClauses(value: string): string[][] | null {
  const clauses: string[][] = [];
  let clause: string[] = [], tok = "", depth = 0, inQuote = false, bad = false;
  const endTok = (): void => { if (tok) { clause.push(tok); tok = ""; } };
  const endClause = (): void => { endTok(); clauses.push(bad ? [] : clause); clause = []; bad = false; };
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (depth > 0) {
      if (c === "\\") i++;
      else if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        // A comment glued to the text after it ("x(c)header.d=…") could shape a token: the clause is not read.
        const next = value[i + 1];
        if (depth === 0 && next !== undefined && !/[\s;(]/.test(next)) bad = true;
      }
      continue;
    }
    if (inQuote) {
      tok += c;
      if (c === "\\") { if (i + 1 >= value.length) return null; tok += value[++i]; }
      else if (c === '"') inQuote = false;
      continue;
    }
    if (c === "(") { if (tok) bad = true; endTok(); depth = 1; continue; } // glued to the token before it: not read
    if (c === ")") return null;
    if (c === '"') { tok += c; inQuote = true; continue; }
    if (c === ";") { endClause(); continue; }
    if (/\s/.test(c)) { endTok(); continue; }
    tok += c;
  }
  if (depth > 0 || inQuote) return null;
  endClause();
  return clauses;
}

/**
 * True when the top Authentication-Results header, the one Gmail's own receiving server (mx.google.com) writes, shows
 * DKIM passing for the From address's domain or DMARC passing for it. Only the top header counts: anything below it
 * came with the message and a sender can forge it. A property is read only as a whole token ("header.d=x"), so text
 * a sender controls inside another value (a MAIL FROM, a header.i local part) is never taken for one.
 * The one sender-authentication check for every reader of this mailbox (JobGate and the matter reader).
 */
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export function senderAuthenticated(authResults: string[] | undefined, fromAddress: string): boolean {
  const from = fromAddress.toLowerCase();
  const domain = from.slice(from.lastIndexOf("@") + 1); // the last "@": a quoted local part may hold one
  if (!from.includes("@") || !DOMAIN.test(domain)) return false;
  const top = authClauses(((authResults ?? [])[0] ?? "").toLowerCase());
  if (!top || top[0]?.length !== 1 || top[0][0] !== "mx.google.com") return false;
  return top.slice(1).some((cl) => {
    const prop = (k: string): string => cl.find((t) => t.startsWith(`${k}=`))?.slice(k.length + 1) ?? "";
    if (cl[0] === "dkim=pass") {
      const d = prop("header.d");
      if (d) return DOMAIN.test(d) && d === domain;
      const i = prop("header.i"); // local@domain or @domain; a value with no "@" is not an identity
      const at = i.lastIndexOf("@");
      return at >= 0 && DOMAIN.test(i.slice(at + 1)) && i.slice(at + 1) === domain;
    }
    if (cl[0] === "dmarc=pass") { const f = prop("header.from"); return DOMAIN.test(f) && f === domain; }
    return false;
  });
}

const ADDR_SPEC = /^(?:[A-Za-z0-9!#$%&'*+\/=?^_`{|}~.-]+|"(?:[^"\\\r\n]|\\.)*")@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;

/**
 * Parse an RFC 5322 address-list header value into its bare lower-case envelope addresses, or null when the value is
 * malformed or ambiguous. Quoted display names, comments, angle addresses and groups are understood the way a mail
 * server reads them, so `"me@own.test" <them@ext.test>` yields them@ext.test (the address the message actually goes
 * to), never the text inside the display name. Anything the parser cannot read with certainty — an unbalanced quote,
 * comment or bracket, two angle addresses in one mailbox, text after the angle address, an addr-spec that is not one —
 * is null, and every caller treats null as the restrictive answer.
 */
export function parseAddressList(v: string | undefined): string[] | null {
  if (v === undefined || v.trim() === "") return [];
  if (/[\r\n]/.test(v)) return null;
  // Pass 1: strip comments (nested parentheses outside quotes) and split at top-level commas, tracking group syntax.
  const segments: string[] = [];
  let cur = "", inQuote = false, depth = 0, inAngle = false, inGroup = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (inQuote) {
      cur += c;
      if (c === "\\") { if (i + 1 >= v.length) return null; cur += v[++i]; continue; }
      if (c === '"') inQuote = false;
      continue;
    }
    if (depth > 0) {
      if (c === "\\") { i++; continue; }
      if (c === "(") depth++;
      else if (c === ")") depth--;
      continue;
    }
    if (c === "(") { depth = 1; cur += " "; continue; }
    if (c === ")") return null;
    if (c === '"') { inQuote = true; cur += c; continue; }
    if (c === "<") { if (inAngle) return null; inAngle = true; cur += c; continue; }
    if (c === ">") { if (!inAngle) return null; inAngle = false; cur += c; continue; }
    if (inAngle) { cur += c; continue; }
    if (c === ":") { if (inGroup) return null; inGroup = true; cur = ""; continue; }  // "Group name:" — the name is not an address
    if (c === ";") { if (!inGroup) return null; inGroup = false; segments.push(cur); cur = ""; continue; }
    if (c === ",") { segments.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (inQuote || depth > 0 || inAngle || inGroup) return null;
  segments.push(cur);
  // Pass 2: each non-empty segment is exactly one mailbox: `display <addr>` or a bare addr-spec.
  const out: string[] = [];
  for (const raw of segments) {
    const seg = raw.trim();
    if (!seg) continue;
    // Find angle brackets outside quoted strings.
    const opens: number[] = [];
    let q = false;
    for (let i = 0; i < seg.length; i++) {
      const c = seg[i]!;
      if (q) { if (c === "\\") i++; else if (c === '"') q = false; continue; }
      if (c === '"') q = true; else if (c === "<") opens.push(i);
    }
    let addr: string;
    if (opens.length > 1) return null;
    if (opens.length === 1) {
      const close = seg.indexOf(">", opens[0]!);
      if (close < 0 || seg.slice(close + 1).trim() !== "") return null;
      addr = seg.slice(opens[0]! + 1, close).trim();
      // Obsolete source routes ("<@relay:a@b>") are refused rather than guessed at.
      if (addr.startsWith("@")) return null;
    } else {
      addr = seg;
    }
    if (!ADDR_SPEC.test(addr)) return null;
    out.push(addr.toLowerCase());
  }
  return out;
}

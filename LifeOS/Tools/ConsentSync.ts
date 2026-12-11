#!/usr/bin/env bun
/**
 * ConsentSync — one source for the install consent (installer ISA ISC-88).
 *
 * The Core consent text lives in Intents/Setup.md (where the release contract and installer-f7 read it). install.sh runs
 * before anything is fetched, so it carries a rendered copy between markers; this tool writes that copy, checks it has
 * not drifted, and tells Setup whether the bootstrap's yes covered the text this payload ships.
 *
 *   bun ConsentSync.ts --check    exit 1 when install.sh's embedded text differs from Setup.md's
 *   bun ConsentSync.ts --write    regenerate install.sh's block
 *   bun ConsentSync.ts ack        {"consented":bool,"match":bool}; exit 0 only when LIFEOS_CONSENT_ACK names this text's sha256
 *   bun ConsentSync.ts --print    the rendered text
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SKILL_ROOT = join(dirname(import.meta.path), "..");
export const SETUP_PATH = join(SKILL_ROOT, "Intents", "Setup.md");
export const INSTALL_SH_PATH = join(SKILL_ROOT, "install", "install.sh");
export const BEGIN = "# >>> LIFEOS CONSENT: generated from Intents/Setup.md by Tools/ConsentSync.ts --write; do not edit by hand >>>";
export const END = "# <<< LIFEOS CONSENT <<<";
const HEREDOC = "LIFEOS_CONSENT_TEXT";

class InvariantViolation extends Error {}
function invariant(cond: unknown, msg: string): asserts cond { if (!cond) throw new InvariantViolation(msg); }

/** The quoted consent block of Setup.md, rendered as plain terminal text. */
export function renderConsent(setup: string = readFileSync(SETUP_PATH, "utf8")): string {
  const start = setup.indexOf("**Core consent text.**");
  const end = setup.indexOf("**The mechanical part", start);
  invariant(start >= 0 && end > start, "Setup.md has no Core consent block");
  const quoted = setup.slice(start, end).split("\n").filter((l) => l.startsWith(">"));
  invariant(quoted.length > 5, "Setup.md's Core consent block has no quoted text");
  const lines = quoted.map((l) => l.replace(/^>\s?/, "").replace(/\*\*/g, "").replace(/`/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trimEnd());
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** The release stamps the real install host over the host token in every shipped copy, so the hash reads that line as the token. */
// The token is built from two halves: the release stamps every literal copy of it, this file included.
const HOST_TOKEN = "<" + "install-host>";
export const normalizeHost = (text: string): string => text.replace(/^- \S+(: the release's published sha256)/m, (_m, tail: string) => `- ${HOST_TOKEN}${tail}`);
export const consentSha = (text: string = renderConsent()): string => createHash("sha256").update(normalizeHost(text)).digest("hex");

export function block(text: string = renderConsent()): string {
  invariant(!text.split("\n").includes(HEREDOC), "consent text contains the heredoc terminator");
  return [BEGIN, `LIFEOS_CONSENT_SHA256="${consentSha(text)}"`, "print_consent() {", `  cat <<'${HEREDOC}'`, text.trimEnd(), HEREDOC, "}", END].join("\n");
}

export function embedded(sh: string = readFileSync(INSTALL_SH_PATH, "utf8")): string | null {
  const a = sh.indexOf(BEGIN), b = sh.indexOf(END);
  return a >= 0 && b > a ? sh.slice(a, b + END.length) : null;
}

export function ackMatches(ack: string | undefined, text: string = renderConsent()): boolean {
  return !!ack && new RegExp(`(^|\\s)sha256:${consentSha(text)}(\\s|$)`).test(ack.trim());
}

if (import.meta.main) {
  const arg = process.argv[2] ?? "--check";
  if (!["--print", "ack", "--write", "--check"].includes(arg)) { console.error(`usage: ConsentSync.ts --check|--write|--print|ack (got ${arg})`); process.exit(2); }
  if (arg === "--print") { process.stdout.write(renderConsent()); process.exit(0); }
  if (arg === "ack") {
    const ack = process.env.LIFEOS_CONSENT_ACK;
    const match = ackMatches(ack);
    console.log(JSON.stringify({ consented: !!ack, match, sha256: consentSha() }));
    process.exit(match ? 0 : 1);
  }
  const sh = readFileSync(INSTALL_SH_PATH, "utf8");
  const current = embedded(sh);
  const want = block();
  if (arg === "--write") {
    invariant(current !== null, "install.sh has no consent markers");
    const next = sh.replace(current, () => want);
    invariant(embedded(next) === want, "install.sh consent block did not land");
    writeFileSync(INSTALL_SH_PATH, next);
    console.log(JSON.stringify({ written: true, sha256: consentSha() }));
    process.exit(0);
  }
  const ok = current === want;
  console.log(JSON.stringify({ inSync: ok, sha256: consentSha() }));
  process.exit(ok ? 0 : 1);
}

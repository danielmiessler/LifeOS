/**
 * @version 1.0.0.0
 * ReaderRebuild.ts - Rebuild the Messages reader binary without ever breaking the working one.
 *
 * Full Disk Access is held by the installed binary's designated requirement (its identifier plus the exact
 * signing certificate). A rebuild compiles beside it, signs with the certificate the installed binary carries,
 * proves the new requirement matches, and only then renames over it. Any failure leaves the installed binary
 * byte-for-byte untouched (People ISA F16): a failed codesign over the live binary would cut text reading until
 * someone noticed.
 */

import { existsSync, renameSync, rmSync } from "node:fs";

export type Sh = (cmd: string[]) => Promise<{ exit: number; out: string }>;
export type Rebuild = { ok: true; identity: string; adhoc: boolean } | { ok: false; error: string };

/** The leaf signing authority and designated requirement of a signed binary; undefined fields when ad hoc. */
export async function signer(sh: Sh, path: string): Promise<{ authority?: string; requirement?: string }> {
  const authority = (await sh(["codesign", "-dvv", path])).out.match(/^Authority=(.+)$/m)?.[1]?.trim();
  const requirement = (await sh(["codesign", "-d", "-r-", path])).out.match(/designated => (.+)$/m)?.[1]?.trim();
  return { authority, requirement };
}

export async function rebuildReader(o: { sh: Sh; bunPath: string; source: string; bin: string; label: string }): Promise<Rebuild> {
  const { sh, bin, label } = o;
  const tmp = `${bin}.new-${process.pid}`;
  const fail = (error: string): Rebuild => { rmSync(tmp, { force: true }); return { ok: false, error: `${error}; the installed reader was left as it was` }; };

  const installed = existsSync(bin) ? await signer(sh, bin) : {};
  const ids = [...(await sh(["security", "find-identity", "-p", "codesigning", "-v"])).out
    .matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"((Developer ID Application|Apple Development):[^"]*)"/gm)]
    .map((m) => ({ hash: m[1]!, name: m[2]!, kind: m[3]! }));
  // A certificate-signed reader is only ever replaced by the same certificate: a different one, or ad hoc, voids its grant.
  let identity: string;
  if (installed.authority) {
    const same = ids.find((i) => i.name === installed.authority);
    if (!same) return fail(`the certificate the installed reader is signed with ("${installed.authority}") is not usable in the keychain (is the screen locked?)`);
    identity = same.hash;
  } else {
    identity = ids.find((i) => i.kind === "Developer ID Application")?.hash ?? ids[0]?.hash ?? "-";
  }

  const build = await sh([o.bunPath, "build", "--compile", o.source, "--outfile", tmp]);
  if (build.exit !== 0 || !existsSync(tmp)) return fail(`build failed: ${build.out.trim()}`);
  // Gotcha: bun's compiled binary carries a broken ad-hoc signature and launchd kills it with OS_REASON_CODESIGNING.
  const sign = await sh(["codesign", "--force", "--sign", identity, "--identifier", label, tmp]);
  if (sign.exit !== 0) return fail(`codesign failed (unlock the screen if it is locked): ${sign.out.trim()}`);
  const verify = await sh(["codesign", "--verify", "--strict", tmp]);
  if (verify.exit !== 0) return fail(`the new binary's signature does not verify: ${verify.out.trim()}`);
  if (installed.requirement) {
    const now = (await signer(sh, tmp)).requirement;
    if (now !== installed.requirement) return fail(`the new binary's designated requirement differs from the installed one, so Full Disk Access would not apply (installed: ${installed.requirement}; new: ${now ?? "none"})`);
  }
  renameSync(tmp, bin); // atomic on one volume: launchd sees the old binary or the new one, never a half-written file
  return { ok: true, identity, adhoc: identity === "-" };
}

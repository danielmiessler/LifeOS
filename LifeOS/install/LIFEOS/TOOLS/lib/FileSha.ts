/**
 * FileSha — sha256 of a file of any size, read in 8 MiB chunks.
 *
 * `createHash().update(readFileSync(p))` loads the whole file into one buffer, which fails with ENOMEM
 * once a file passes the runtime's buffer ceiling: an hour of 1080p video can run to about 5 GB and
 * failed exactly this way. Anything that may hash a video, a master or another media
 * file uses this instead. The digest is identical to the one-buffer form, so existing receipts and
 * cache keys stay valid.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";

export function fileSha256(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
    for (;;) { const n = readSync(fd, buf, 0, buf.length, null); if (n === 0) break; hash.update(buf.subarray(0, n)); }
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

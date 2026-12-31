import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Transport } from "./types";

// Keep the archive in an OS pipe. Bun can silently deliver EOF when a subprocess
// ReadableStream is used as another subprocess's stdin on a confined coordinator.
export async function sendArchive(root: string, list: string, target: ReturnType<Transport>) {
  const script = 'tar --null --no-recursion -cf - -C "$1" -T "$2" | "${@:3}"';
  await promisify(execFile)("/bin/bash", ["-o", "pipefail", "-c", script, "fleet-stage", root, list, ...target.argv], {
    timeout: 600_000, env: { ...process.env, ...target.env, COPYFILE_DISABLE: "1" },
  });
}

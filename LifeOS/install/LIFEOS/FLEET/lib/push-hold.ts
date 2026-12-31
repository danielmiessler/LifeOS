/**
 * A push GitHub does not confirm. Act reads every pushed branch back with `git ls-remote` and refuses to go on when it is
 * not at the head Fleet pushed. The first such push holds the unit, and the next pass reads the branch again once before
 * anything else moves. A second mismatch in the same run escalates the unit.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import { remoteHead, type Runner, type Unverified } from "./act";

export type PushHold = { branch: string; head: string; remote: string | null; reread?: true };

const holdFile = (runDir: string) => join(runDir, "push-hold.json");
const save = (runDir: string, hold: PushHold) => writeFileNoFollow(holdFile(runDir), JSON.stringify(hold) + "\n", { mode: 0o600, durable: true });

export function readPushHold(runDir: string): PushHold | null {
  if (!existsSync(holdFile(runDir))) return null;
  const hold = JSON.parse(readFileSync(holdFile(runDir), "utf8")) as PushHold;
  if (typeof hold?.branch !== "string" || typeof hold.head !== "string") throw new Error(`invalid push hold in ${runDir}`);
  return hold;
}

/** The held push read once more: null when the branch is now at the head or was already read again, else why to escalate. */
export async function rereadPush(runDir: string, runner: Runner, repo: string, cwd: string): Promise<string | null> {
  const hold = readPushHold(runDir);
  if (!hold || hold.reread) return null;
  const remote = await remoteHead(runner, repo, hold.branch, cwd);
  if (remote !== hold.head) {
    return `${hold.branch} on GitHub is at ${remote?.slice(0, 12) ?? "no commit"}, not the pushed ${hold.head.slice(0, 12)}, when read again`;
  }
  save(runDir, { ...hold, reread: true });
  return null;
}

/** A push act could not verify: the first holds the unit, a second escalates it. */
export function unverifiedPush(runDir: string, result: Unverified): { hold: string } | { escalate: string } {
  if (readPushHold(runDir)) return { escalate: `a second push did not verify: ${result.why}` };
  save(runDir, { branch: result.branch, head: result.head, remote: result.remote });
  return { hold: `push not verified: ${result.why}; held, and read again on the next pass` };
}

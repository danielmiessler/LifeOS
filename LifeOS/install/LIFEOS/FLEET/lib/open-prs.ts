/** A repo's open PRs read through gh, for the dispatch gate and for act's recheck before an open-pr pushes. */
import type { Runner } from "./act";
import type { OpenPr } from "./gates";
import type { RepoOrchestration } from "./orchestrate-config";

export type OpenPrsFor = (repo: Pick<RepoOrchestration, "repo">) => Promise<OpenPr[]>;

const LIST_FIELDS = "number,url,headRefName,headRefOid,changedFiles,files";
type OpenPrRow = { number: number; url: string; headRefName: string; headRefOid: string; changedFiles?: number; files?: { path: string; changeType?: string }[] };

export async function openPrFiles(pr: OpenPrRow, repo: Pick<RepoOrchestration, "repo">, runner: Runner) {
  const files = pr.files?.map(f => f.path) ?? [];
  const count = pr.changedFiles ?? files.length;
  if (files.length === count && (pr.changedFiles !== undefined || files.length < 100) && !pr.files?.some(f => f.changeType === "RENAMED")) return files;
  // gh limits nested file lists. Read both names of renames and make sure the pages still describe this head.
  if (!count || count > 3000) return [];
  const output = await runner("gh", ["api", "--paginate", `repos/${repo.repo}/pulls/${pr.number}/files?per_page=100`,
    "--jq", ".[] | [.filename, .previous_filename] | @json"]);
  const pairs = output.split("\n").filter(Boolean).map(line => JSON.parse(line) as [string, string | null]);
  if (pr.changedFiles !== undefined && pairs.length !== count) return [];
  const current = JSON.parse(await runner("gh", ["pr", "view", pr.url, "--json", "headRefOid,state"]));
  if (current.state !== "OPEN" || current.headRefOid !== pr.headRefOid) return [];
  return [...new Set(pairs.flatMap(([path, previous]) => previous ? [path, previous] : [path]))];
}

/** Every open PR of the repo with its files and its head right now, read through gh. */
export function openPrsVia(runner: Runner): OpenPrsFor {
  return async (repo) => {
    let rows: OpenPrRow[] = [];
    // A full page can hide older open PRs; keep widening the read until GitHub returns fewer than the limit.
    for (let limit = 200; ; limit *= 2) {
      rows = JSON.parse(await runner("gh", ["pr", "list", "--repo", repo.repo, "--state", "open", "--limit", String(limit), "--json", LIST_FIELDS]) || "[]");
      if (rows.length < limit) break;
    }
    const prs: OpenPr[] = new Array(rows.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(8, rows.length) }, async () => {
      while (next < rows.length) {
        const index = next++;
        const row = rows[index]!;
        const files = await openPrFiles(row, repo, runner).catch(() => []);
        const unreadable = !files.length && row.changedFiles !== 0;
        if (unreadable) console.warn(`Cannot verify changed files for ${row.url}. Treating it as overlapping every file.`);
        prs[index] = { number: row.number, url: row.url, headRef: row.headRefName, headSha: row.headRefOid, files, ...(unreadable && { unreadable }) };
      }
    }));
    return prs;
  };
}

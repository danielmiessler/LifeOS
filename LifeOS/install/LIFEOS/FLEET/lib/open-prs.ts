/** A repo's open PRs read through gh, for the dispatch gate and for act's recheck before an open-pr pushes. */
import type { Runner } from "./act";
import type { OpenPr } from "./gates";
import type { RepoOrchestration } from "./orchestrate-config";

export type OpenPrsFor = (repo: Pick<RepoOrchestration, "repo">) => Promise<OpenPr[]>;

/** Every open PR of the repo with its files and its head right now, read through gh. */
export function openPrsVia(runner: Runner): OpenPrsFor {
  return async (repo) => {
    const rows: { number: number; url: string; headRefName: string; headRefOid: string; files?: { path: string }[] }[] =
      JSON.parse(await runner("gh", ["pr", "list", "--repo", repo.repo, "--state", "open", "--limit", "200", "--json", "number,url,headRefName,headRefOid,files"]) || "[]");
    return rows.map((r) => ({ number: r.number, url: r.url, headRef: r.headRefName, headSha: r.headRefOid, files: (r.files ?? []).map((f) => f.path) }));
  };
}

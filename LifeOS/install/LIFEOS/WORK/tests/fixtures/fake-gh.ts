/**
 * In-memory fake of the gh commands the Work adapter uses. Tests inject it as the runner, so no test ever reaches a real
 * repo. Records every call in `calls`.
 */
import type { GhResult, GhRunner } from "../../lib/gh";

export interface FakeIssue {
  id: number; number: number; title: string; body: string; state: "open" | "closed"; labels: string[];
  comments: string[]; subs: number[]; parent?: number; author?: string;
}

export function makeFakeGh(repo = "o/r") {
  const issues = new Map<number, FakeIssue>();
  const calls: string[][] = [];
  const stdins: (string | undefined)[] = [];
  let next = 100;
  const ok = (stdout = ""): GhResult => ({ code: 0, stdout, stderr: "" });
  const fail = (stderr: string): GhResult => ({ code: 1, stdout: "", stderr });
  const rest = (i: FakeIssue) => ({
    id: i.id + 5000, number: i.number, title: i.title, body: i.body, state: i.state, html_url: `https://github.com/${repo}/issues/${i.number}`,
    labels: i.labels.map((name) => ({ name })), assignees: [], user: { login: i.author ?? "alice" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
    sub_issues_summary: { total: i.subs.length, completed: i.subs.filter((s) => issues.get(s)?.state === "closed").length, percent_completed: 0 },
  });
  const flag = (a: string[], f: string) => { const i = a.indexOf(f); return i < 0 ? undefined : a[i + 1]; };
  const flagAll = (a: string[], f: string) => a.flatMap((x, i) => (x === f ? [a[i + 1]!] : []));

  const runner: GhRunner = async (a, stdin) => {
    calls.push(a);
    stdins.push(stdin);
    const [c1, c2] = a;
    if (c1 === "api" && a[1] === "user") return ok("fake-login\n");
    if (c1 === "label" && c2 === "create") return ok();
    if (c1 === "issue" && c2 === "create") {
      const n = next++;
      issues.set(n, { id: n, number: n, title: flag(a, "--title")!, body: stdin ?? "", state: "open", labels: flagAll(a, "--label"), comments: [], subs: [] });
      return ok(`https://github.com/${repo}/issues/${n}\n`);
    }
    if (c1 === "issue") {
      const i = issues.get(Number(a[2]));
      if (!i) return fail("not found");
      if (c2 === "edit") {
        const add = flag(a, "--add-label"), rem = flag(a, "--remove-label");
        if (rem) i.labels = i.labels.filter((l) => !rem.split(",").includes(l));
        if (add) for (const l of add.split(",")) if (!i.labels.includes(l)) i.labels.push(l);
        if (a.includes("--body-file")) i.body = stdin ?? "";
        return ok();
      }
      if (c2 === "comment") { i.comments.push(stdin ?? ""); return ok(); }
      if (c2 === "close") { i.state = "closed"; return ok(); }
      if (c2 === "reopen") { i.state = "open"; return ok(); }
    }
    if (c1 === "api" && a.includes("-X") && a.includes("POST")) {
      const m = a.find((x) => x.includes("/sub_issues"))!.match(/issues\/(\d+)\/sub_issues/)!;
      const parent = issues.get(Number(m[1]));
      const id = Number(flag(a, "-F")!.replace("sub_issue_id=", "")) - 5000;
      const child = issues.get(id);
      if (!parent || !child) return fail("not found");
      parent.subs.push(child.number);
      child.parent = parent.number;
      return ok("{}");
    }
    if (c1 === "api" && !a.includes("POST") && /issues\/\d+\/sub_issues/.test(a[1] ?? "")) {
      const p = issues.get(Number(a[1]!.match(/issues\/(\d+)\/sub_issues/)![1]));
      return p ? ok(p.subs.map((n) => `${n}\n`).join("")) : fail("not found");
    }
    if (c1 === "api" && !a.includes("--paginate") && /issues\?state=(open|closed)&labels=/.test(a[1] ?? "")) {
      const label = decodeURIComponent((a[1]!.match(/labels=([^&]+)/) ?? [])[1] ?? "");
      const state = (a[1]!.match(/state=(open|closed)/) ?? [])[1];
      return ok([...issues.values()].filter((i) => i.state === state && i.labels.includes(label)).map((i) => JSON.stringify(rest(i))).join("\n"));
    }
    if (c1 === "api" && a.includes("--paginate")) {
      return ok([...issues.values()].filter((i) => (a.find((x) => x.includes("state="))?.includes("state=all") ? true : i.state === "open")).map((i) => JSON.stringify(rest(i))).join("\n"));
    }
    if (c1 === "api") {
      const m = a[1]!.match(/issues\/(\d+)$/);
      const i = m ? issues.get(Number(m[1])) : undefined;
      return i ? ok(JSON.stringify(rest(i))) : fail("not found");
    }
    return fail(`fake gh: unhandled ${a.join(" ")}`);
  };
  const seed = (i: Partial<FakeIssue> & { number: number }): FakeIssue => {
    const full: FakeIssue = { id: i.number, title: "t", body: "", state: "open", labels: [], comments: [], subs: [], ...i };
    issues.set(full.number, full);
    return full;
  };
  return { runner, issues, calls, stdins, seed, writes: () => calls.filter((c) => c[0] === "issue" || c[0] === "label" || (c[0] === "api" && c.includes("POST"))) };
}

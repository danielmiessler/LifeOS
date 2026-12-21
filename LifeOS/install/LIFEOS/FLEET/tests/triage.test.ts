import "./offline";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confirmed, defaultJudge, overriding, feedbackOf, modelDraft, newRuling, offLimitsQuestion, releasedPaths, takeChange, triageRow, uiPath, uiText, verifyChange, type JudgeInput } from "../lib/triage";
import { modelConfirm } from "../lib/judge-model";
import type { Unit } from "../lib/ledger";

const input: JudgeInput = {
  issue: { repo: "owner/name", number: 1, title: "Test stale responses in `loadCart`", body: "Two requests can overlap.",
    labels: [], createdAt: "2026-01-01T00:00:00Z", url: "https://github.com/owner/name/issues/1" },
  repo: { repo: "owner/name", clone: "shop", priority: [], hold: [], slots: [] },
  gathered: {
    keys: ["loadCart"], prSearch: { command: "gh pr list", output: "none", refs: [] },
    mainRead: { command: "git grep", output: "loadCart", files: ["cart.ts"] },
  },
};
const check = "Add a loadCart test that resolves requests in reverse order and asserts the newer cart stays visible.";

test("a draft is a candidate and the judge can still veto it", async () => {
  const draft = modelDraft(async () => JSON.stringify({ doneCheck: check }), async () => '{"comments":[]}');
  const seen: unknown[] = [];
  const judge = confirmed(defaultJudge, async ({ judged }) => {
    seen.push(judged);
    return { take: false, reason: "Waiting for a decision on cancellation" };
  }, "medium", draft);
  const result = await judge(input);
  expect(seen).toEqual([expect.objectContaining({ verdict: "take", doneCheck: check, doneCheckSource: "drafted" })]);
  expect(result).toMatchObject({ verdict: "blocked", reason: "judge: Waiting for a decision on cancellation" });
});

test("a refusal preserves the model's reason and never asks the judge to take", async () => {
  const reason = "The issue does not say which response should win.";
  const draft = modelDraft(async () => JSON.stringify({ doneCheck: null, reason }), async () => "{}");
  let asked = false;
  const judge = confirmed(defaultJudge, async () => { asked = true; return { take: true, reason: "yes" }; }, "medium", draft);
  expect(await judge(input)).toMatchObject({ verdict: "blocked", reason: expect.stringContaining(reason) });
  expect(asked).toBe(false);
});

test("empty, invalid, multi-sentence or unavailable drafts cannot produce a take", async () => {
  for (const reply of ["{}", "not JSON", '{"doneCheck":"   "}', '{"doneCheck":true}', JSON.stringify({ doneCheck: "A.\nB." }),
    '{"doneCheck":"Update the cart. Run tests."}', null]) {
    const draft = modelDraft(async () => {
      if (reply === null) throw new Error("gateway unavailable");
      return reply;
    }, async () => "{}");
    const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "yes" }), "medium", draft);
    expect(await judge(input)).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("draft") });
  }
});

test("a missing model cannot approve a take without a check", async () => {
  expect(await confirmed(defaultJudge)(input)).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("without a configured judge model") });
});

test("explicit checks and other triage decisions skip drafting and the comment read", async () => {
  const calls: string[] = [];
  const draft = modelDraft(async () => { calls.push("draft"); return JSON.stringify({ doneCheck: check }); },
    async () => { calls.push("comments"); return "{}"; });
  const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "yes" }), "medium", draft);
  const { gathered, repo } = input;
  const explicit = await judge({ ...input, gathered: { ...gathered, doneCheck: check } });
  expect(explicit).toMatchObject({ verdict: "take", doneCheck: check });
  expect(explicit.doneCheckSource).toBeUndefined();
  expect((await judge({ ...input, gathered: { ...gathered, keys: [] } })).reason).toBe("the issue names no code string to locate");
  expect((await judge({ ...input, repo: { ...repo, offLimits: ["cart.ts"] } })).reason).toBe("touches off-limits paths: cart.ts");
  const files = Array.from({ length: 9 }, (_, i) => `cart${i}.ts`);
  expect((await judge({ ...input, gathered: { ...gathered, mainRead: { ...gathered.mainRead, files } } })).reason)
    .toBe("too large for one unit: 9 files match");
  expect(calls).toEqual([]);
});

test("a ruling releases only the files it names, only for its own unit, and only the newest one counts", async () => {
  const key = "owner/name#1";
  const repo = { ...input.repo, offLimits: ["auth"] };
  const files = ["auth/session.ts", "auth/token.ts"];
  const gathered = { ...input.gathered, doneCheck: check, mainRead: { ...input.gathered.mainRead, files } };
  const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "one fix" }));
  expect(await judge({ ...input, repo, gathered })).toMatchObject({ verdict: "blocked", offLimits: files });
  const change = takeChange(files);
  expect(offLimitsQuestion(key, files, change)).toContain(`"allow off-limits auth/session.ts, auth/token.ts for ${key}"`);
  const release = { change, files: [...files, "auth"] };
  const answers = (...quotes: string[]) => Object.fromEntries(quotes.map((quote, at) => [`q${at}`, { quote, source: "issue-comment", at, release }]));
  expect(releasedPaths(key, answers(`allow off-limits auth/session.ts, auth/token.ts for ${key}`), change)).toEqual(files);
  expect(releasedPaths(key, answers(`allow off-limits auth/session.ts for owner/name#2`), change)).toEqual([]);
  expect(releasedPaths(key, answers("allow off-limits auth for owner/name#1", "yes"), change)).toEqual(["auth"]);
  expect(releasedPaths(key, answers(`allow off-limits ${files.join(" ")} for ${key}`, `allow off-limits auth/token.ts for ${key}.`), change)).toEqual(["auth/token.ts"]);
  // A directory name is not a release of the files under it.
  const partial = await judge({ ...input, repo, gathered: { ...gathered, released: ["auth"] } });
  expect(partial).toMatchObject({ verdict: "blocked", offLimits: files });
  const one = await judge({ ...input, repo, gathered: { ...gathered, released: ["auth/session.ts"] } });
  expect(one).toMatchObject({ verdict: "blocked", reason: "touches off-limits paths: auth/token.ts" });
  const released = { ...gathered, released: files };
  const taken = await judge({ ...input, repo, gathered: released });
  expect(taken).toMatchObject({ verdict: "take", files });
  expect(triageRow(input.issue, released, taken, repo)).toMatchObject({ verdict: "take" });
  expect(triageRow(input.issue, gathered, taken, repo)).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("off-limits") });
  const unit = { key, triage: { at: 5 }, answers: answers(`allow off-limits auth/token.ts for ${key}`) } as unknown as Unit;
  expect(newRuling(unit)).toBe(false);
  unit.answers!.late = { quote: `allow off-limits auth/token.ts for ${key}`, source: "transcript", at: 6, release };
  expect(newRuling(unit)).toBe(true);
  expect(newRuling({ ...unit, key: "owner/name#2" })).toBe(false);
});

test("a release binds to the change and files its question asked about", () => {
  const key = "owner/name#1";
  const quote = `allow off-limits auth/key.ts, auth/other.ts for ${key}`;
  const first = verifyChange("https://github.com/owner/name/pull/7", "a".repeat(40));
  const answers = { q: { quote, source: "issue-comment", at: 1, release: { change: first, files: ["auth/key.ts"] } } };
  expect(releasedPaths(key, answers, first)).toEqual(["auth/key.ts"]);
  // Another PR, or the same PR at another merge, is another change.
  expect(releasedPaths(key, answers, verifyChange("https://github.com/owner/name/pull/8", "b".repeat(40)))).toEqual([]);
  expect(releasedPaths(key, answers, verifyChange("https://github.com/owner/name/pull/7", "c".repeat(40)))).toEqual([]);
  expect(releasedPaths(key, answers, takeChange(["auth/key.ts"]))).toEqual([]);
  expect(releasedPaths(key, answers, undefined)).toEqual([]);
  // An answer recorded without a release question releases nothing.
  expect(releasedPaths(key, { q: { quote, source: "issue-comment", at: 1 } }, first)).toEqual([]);
  expect(takeChange(["b.ts", "a.ts"])).toBe(takeChange(["a.ts", "b.ts"]));
  expect(takeChange(["a.ts"])).not.toBe(takeChange(["a.ts", "b.ts"]));
});

const unlocated = "none of the issue's key strings is on origin/main: it may be fixed already or need a person";
const widget: JudgeInput = {
  ...input,
  issue: { ...input.issue, title: "[Web] Coupon label `Save 10%` shows as money", labels: ["feedback"] },
  gathered: {
    ...input.gathered, keys: ["Save 10%"], doneCheck: check, mainRead: { ...input.gathered.mainRead, files: [] },
    feedback: { area: "apps/web", files: ["apps/web/coupon-label.ts", "apps/web/money.ts", "apps/web/cart.ts"] },
  },
};

test("a feedback issue no key string locates goes to the judge model, which takes it on files from its area", async () => {
  const seen: unknown[] = [];
  const judge = confirmed(defaultJudge, async ({ judged }) => {
    seen.push(judged);
    return { take: true, reason: "one label format fix", files: ["apps/web/coupon-label.ts", "apps/api/orders.ts"] };
  }, "medium");
  const taken = await judge(widget);
  expect(seen).toEqual([expect.objectContaining({ verdict: "take", handoff: true, files: widget.gathered.feedback!.files, doneCheck: check })]);
  expect(taken).toMatchObject({ verdict: "take", files: ["apps/web/coupon-label.ts"], confirmedBy: "medium", batchable: true,
    reason: "no key string located it; 3 file(s) in apps/web match its words; judge: one label format fix" });
  expect(triageRow(widget.issue, widget.gathered, taken, widget.repo, { judgeModel: "medium" }))
    .toMatchObject({ verdict: "take", evidence: { files: ["apps/web/coupon-label.ts"], doneCheck: check } });
  const named = { ...widget, gathered: { ...widget.gathered, keys: [] } };
  expect(await judge(named)).toMatchObject({ verdict: "take", files: ["apps/web/coupon-label.ts"] });
});

test("the judge model can block a feedback issue, and a take needs candidate files", async () => {
  const no = confirmed(defaultJudge, async () => ({ take: false, reason: "the label wording waits on design" }), "medium");
  expect(await no(widget)).toEqual({ verdict: "blocked", reason: "judge: the label wording waits on design" });
  for (const files of [undefined, [], ["apps/api/orders.ts"], Array.from({ length: 9 }, (_, i) => `apps/web/f${i}.ts`)]) {
    const candidates = files?.length === 9 ? files : widget.gathered.feedback!.files;
    const loose = confirmed(defaultJudge, async () => ({ take: true, reason: "fine", files }), "medium");
    const gathered = { ...widget.gathered, feedback: { area: "apps/web", files: candidates } };
    expect(await loose({ ...widget, gathered })).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("without naming 1 to 8 of the candidate files") });
  }
});

test("without a judge model, without feedback, or with a merged fix, the rules decide as before", async () => {
  let asked = 0;
  const yes = async () => { asked++; return { take: true, reason: "yes", files: ["apps/web/money.ts"] }; };
  expect(await confirmed(defaultJudge)(widget)).toMatchObject({ verdict: "blocked", reason: unlocated });
  expect(await confirmed(defaultJudge)({ ...widget, gathered: { ...widget.gathered, keys: [] } }))
    .toMatchObject({ verdict: "blocked", reason: "the issue names no code string to locate" });
  const plain = { ...widget, gathered: { ...widget.gathered, feedback: undefined } };
  expect(await confirmed(defaultJudge, yes, "medium")(plain)).toMatchObject({ verdict: "blocked", reason: unlocated });
  const ref = { number: 7, url: "https://github.com/owner/name/pull/7", title: "Fix #1" };
  const fixed = { ...widget, gathered: { ...widget.gathered, prSearch: { ...widget.gathered.prSearch, refs: [ref] } } };
  expect(await confirmed(defaultJudge, yes, "medium")(fixed)).toEqual({ verdict: "verify", reason: `merged ${ref.url} refs this issue` });
  expect(asked).toBe(0);
});

test("the judge model reads the feedback issue's area and candidates and answers with files", async () => {
  const calls: string[][] = [];
  const confirm = modelConfirm(async (system, prompt) => {
    calls.push([system, prompt]);
    return JSON.stringify({ take: true, reason: "one fix", files: ["apps/web/money.ts", 3] });
  });
  const judged = { verdict: "take" as const, handoff: true as const, files: widget.gathered.feedback!.files, doneCheck: check };
  expect(await confirm({ ...widget, judged })).toEqual({ take: true, reason: "one fix", files: ["apps/web/money.ts"] });
  expect(calls[0]![0]).toContain("\"files\"");
  expect(calls[0]![1]).toContain("App area: apps/web");
  expect(calls[0]![1]).toContain("Candidate files in that area on origin/main, best match first: apps/web/coupon-label.ts, apps/web/money.ts, apps/web/cart.ts");
  const plain = await modelConfirm(async () => JSON.stringify({ take: true, reason: "ok", files: ["x.ts"] }))({ ...input, judged: { verdict: "take", files: ["cart.ts"] } });
  expect(plain).toEqual({ take: true, reason: "ok" });
});

test("a feedback issue names its area by title prefix or label, and only the configured label marks one", () => {
  const cfg = { label: "Feedback", titlePrefix: "^\\[([^\\]]+)\\]\\s*" };
  const issue = { title: "[Web] PO number misses its dashes", body: "Seen on https://google.com/orders today. The PO number reads 12345678.", labels: ["feedback", "Admin"] };
  expect(feedbackOf(issue, cfg)).toEqual({ names: ["Web", "Admin"], words: ["number", "misses", "dashes", "seen", "today", "reads"], text: ["PO"], data: true });
  expect(feedbackOf({ ...issue, title: "PO number misses its dashes" }, cfg)!.names).toEqual(["Admin"]);
  expect(feedbackOf({ ...issue, labels: ["bug"] }, cfg)).toBeUndefined();
  expect(feedbackOf(issue, undefined)).toBeUndefined();
});

test("the UI text an issue quotes or names comes from what the tester wrote, not the metadata a widget appends", () => {
  const trailer = "\n\n---\n\n**Reported by** tester@google.com\n**App** `web` at `0a1b2c3d4e5f`\n**Page** https://google.com/\n" +
    "<details><summary>Network (1)</summary>\n\n```json\n[{\"method\":\"GET\",\"path\":\"/api/orders\"}]\n```\n\n</details>";
  expect(uiText(`The Unit Price column overflows on the **Checkout** tab; clicking "Apply  code" does nothing.${trailer}`))
    .toEqual(["Apply code", "Unit Price", "Checkout"]);
  expect(uiText(`The Help   centre icon moves next to the side navigation button.${trailer}`)).toEqual(["Help centre", "side navigation"]);
  expect(uiText(`SKU's were forced to 1230045. THE PDF is blank.${trailer}`)).toEqual(["SKU", "PDF"]);
  expect(uiText(`Everything jumps around while scrolling.${trailer}`)).toEqual([]);
  const cfg = { label: "feedback" };
  expect(feedbackOf({ title: "Totals are off by a cent", body: "", labels: ["feedback"] }, cfg)!.data).toBe(true);
  expect(feedbackOf({ title: "The Save button overlaps the header", body: `Seen twice.${trailer}`, labels: ["feedback"] }, cfg))
    .toMatchObject({ text: ["Save"], data: false });
});

test("components, pages, styles and templates are UI files; tests and server code are not", () => {
  for (const file of ["apps/web/src/components/orders/OrderHeader.tsx", "apps/web/src/pages/reports/Aging.svelte", "apps/web/src/styles/header.css",
    "apps/web/templates/invoice.hbs", "apps/web/src/components/orders/format.ts", "apps/web/server/email/Receipt.tsx"]) expect(uiPath(file)).toBe(true);
  for (const file of ["apps/web/e2e/header.spec.ts", "apps/web/src/components/Header.test.tsx", "apps/web/server/reports/margin.ts",
    "apps/web/src/lib/validate.ts", "apps/web/src/components/api/client.ts"]) expect(uiPath(file)).toBe(false);
});

test("the judge may name a listed UI file of the area, and every file not on main or outside the area is dropped", async () => {
  const ui = ["apps/web/src/components/StickyBar.tsx", "apps/web/src/pages/Cart.tsx"];
  const listed = { ...widget, gathered: { ...widget.gathered, feedback: { ...widget.gathered.feedback!, ui } } };
  const naming = (files: string[]) => confirmed(defaultJudge, async () => ({ take: true, reason: "the bar shifts", files }), "medium");
  expect(await naming(["apps/web/src/components/StickyBar.tsx", "apps/api/orders.ts", "apps/web/src/components/Ghost.tsx"])(listed))
    .toMatchObject({ verdict: "take", files: ["apps/web/src/components/StickyBar.tsx"], confirmedBy: "medium" });
  expect(await naming(["apps/web/src/components/StickyBar.tsx"])(widget))
    .toMatchObject({ verdict: "blocked", reason: expect.stringContaining("without naming 1 to 8 of the candidate files") });
  // A listed path outside the area is still dropped.
  const stray = { ...listed, gathered: { ...listed.gathered, feedback: { ...listed.gathered.feedback, ui: ["apps/api/orders.ts"] } } };
  expect(await naming(["apps/api/orders.ts"])(stray)).toMatchObject({ verdict: "blocked" });
  const found = { ...widget, gathered: { ...widget.gathered, feedback: { ...widget.gathered.feedback!, text: ["Save 10%"] } } };
  expect(await naming(["apps/web/coupon-label.ts"])(found))
    .toMatchObject({ verdict: "take", reason: expect.stringContaining('3 file(s) in apps/web lead with its UI text "Save 10%"') });
});

test("the judge model reads the UI text that led the candidates, or else the area's other UI files", async () => {
  const prompts: string[] = [];
  const confirm = modelConfirm(async (system, prompt) => { prompts.push(`${system}\n${prompt}`); return JSON.stringify({ take: false, reason: "no" }); });
  const judged = { verdict: "take" as const, handoff: true as const, files: widget.gathered.feedback!.files, doneCheck: check };
  const feedback = widget.gathered.feedback!;
  await confirm({ ...widget, gathered: { ...widget.gathered, feedback: { ...feedback, text: ["Save 10%"] } }, judged });
  await confirm({ ...widget, gathered: { ...widget.gathered, feedback: { ...feedback, ui: ["apps/web/src/components/StickyBar.tsx"] } }, judged });
  expect(prompts[0]).toContain('The first candidates hold the UI text the issue names: "Save 10%"');
  expect(prompts[0]).not.toContain("Other UI files");
  expect(prompts[1]).toContain("Other UI files in that area on origin/main: apps/web/src/components/StickyBar.tsx");
  expect(prompts[1]).toContain("chosen only from the candidate files and other UI files listed");
});

test("with no judge model a rule take waits for a person, and a person's override takes it", async () => {
  const gathered = { ...input.gathered, doneCheck: check };
  const unjudged = await confirmed(defaultJudge)({ ...input, gathered });
  expect(unjudged).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("a person approves this take") });
  const approved = await confirmed(overriding(defaultJudge, { verdict: "take", reason: "the principal: build it", files: ["cart.ts"], doneCheck: check }))({ ...input, gathered });
  expect(approved).toMatchObject({ verdict: "take", files: ["cart.ts"], override: { reason: "the principal: build it" } });
});

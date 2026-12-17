import "./offline";
import { expect, test } from "bun:test";
import { confirmed, defaultJudge, modelDraft, type JudgeInput } from "../lib/triage";

const input: JudgeInput = {
  issue: { repo: "acme/shop", number: 1, title: "Test stale responses in `loadCart`", body: "Two requests can overlap.",
    labels: [], createdAt: "2026-01-01T00:00:00Z", url: "https://github.com/acme/shop/issues/1" },
  repo: { repo: "acme/shop", clone: "shop", priority: [], hold: [], slots: [] },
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
  }, "judge", draft);
  const result = await judge(input);
  expect(seen).toEqual([expect.objectContaining({ verdict: "take", doneCheck: check, doneCheckSource: "drafted" })]);
  expect(result).toMatchObject({ verdict: "blocked", reason: "judge: Waiting for a decision on cancellation" });
});

test("a refusal preserves the model's reason and never asks the judge to take", async () => {
  const reason = "The issue does not say which response should win.";
  const draft = modelDraft(async () => JSON.stringify({ doneCheck: null, reason }), async () => "{}");
  let asked = false;
  const judge = confirmed(defaultJudge, async () => { asked = true; return { take: true, reason: "yes" }; }, "judge", draft);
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
    const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "yes" }), "judge", draft);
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
  const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "yes" }), "judge", draft);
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

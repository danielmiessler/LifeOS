/**
 * Unit test for issue 3583: the Work module must redact card text (title,
 * body, comments) with WorkRedact before it reaches GitHub — the Socrates,
 * Achilles and CommitmentLog writers all do; WORK never imported it.
 * Run: bun test LifeOS/install/LIFEOS/WORK/lib/work.test.ts
 */
import { test, expect } from "bun:test";
import { createCard, commentCard, blockCard, completeCard, editBody, type WorkCtx } from "./work.ts";

const SECRET_TITLE = "Call jane.doe@example.com about the invoice";
const SECRET_BODY = "SSN 123-45-6789, phone 415-555-0134";

function makeCtx(): { ctx: WorkCtx; seen: { method: string; args: unknown[] }[] } {
  const seen: { method: string; args: unknown[] }[] = [];
  const ctx = {
    repo: "x/y",
    gh: {
      createIssue: async (title: string, body: string, labels: string[]) => {
        seen.push({ method: "createIssue", args: [title, body, labels] });
        return { number: 1, url: "https://github.com/x/y/issues/1" };
      },
      comment: async (n: number, body: string) => {
        seen.push({ method: "comment", args: [n, body] });
      },
      getIssue: async (n: number) => ({
        number: n,
        state: "open",
        labels: ["Status: In Progress"],
        subIssues: { total: 0, completed: 0 },
      }),
      editLabels: async () => {},
      editBody: async (n: number, body: string) => {
        seen.push({ method: "editBody", args: [n, body] });
      },
      close: async () => {},
      login: async () => "me",
    } as unknown as WorkCtx["gh"],
    replay: () => ({ ok: true }),
    env: {},
    privateCheck: () => ({ ok: true }),
    actor: async () => "me",
    dispatchLabel: "work:dispatch",
    attribute: (b: string) => b,
    onDone: () => {},
  } as WorkCtx;
  return { ctx, seen };
}

const textOf = (v: unknown) => (typeof v === "string" ? v : Array.isArray(v) ? v.map(String).join(" ") : JSON.stringify(v));

test("createCard redacts the title and body before they reach gh", async () => {
  const { ctx, seen } = makeCtx();
  await createCard(ctx, { title: SECRET_TITLE, body: SECRET_BODY });
  const call = seen.find((s) => s.method === "createIssue");
  expect(call).toBeDefined();
  for (const arg of call!.args.slice(0, 2)) {
    expect(textOf(arg)).not.toContain("jane.doe@example.com");
    expect(textOf(arg)).not.toContain("123-45-6789");
    expect(textOf(arg)).not.toContain("415-555-0134");
  }
});

test("commentCard redacts the body", async () => {
  const { ctx, seen } = makeCtx();
  await commentCard(ctx, 1, SECRET_BODY);
  const call = seen.find((s) => s.method === "comment");
  expect(call).toBeDefined();
  expect(textOf(call!.args[1])).not.toContain("123-45-6789");
  expect(textOf(call!.args[1])).not.toContain("415-555-0134");
});

test("blockCard redacts the reason", async () => {
  const { ctx, seen } = makeCtx();
  await blockCard(ctx, 1, "dependency", `${SECRET_TITLE} is waiting`);
  const call = seen.find((s) => s.method === "comment");
  expect(call).toBeDefined();
  expect(textOf(call!.args[1])).not.toContain("jane.doe@example.com");
});

test("completeCard redacts the summary and evidence", async () => {
  const { ctx, seen } = makeCtx();
  await completeCard(ctx, 1, `Done: ${SECRET_TITLE}`, "commit abc1234");
  const call = seen.find((s) => s.method === "comment");
  expect(call).toBeDefined();
  expect(textOf(call!.args[1])).not.toContain("jane.doe@example.com");
});

test("editBody redacts the body", async () => {
  const { ctx, seen } = makeCtx();
  await editBody(ctx, 1, SECRET_BODY);
  const call = seen.find((s) => s.method === "editBody");
  expect(call).toBeDefined();
  expect(textOf(call!.args[1])).not.toContain("123-45-6789");
});

test("plain text without secrets passes through unchanged", async () => {
  const { ctx, seen } = makeCtx();
  await commentCard(ctx, 1, "Plain note: the build is green.");
  const call = seen.find((s) => s.method === "comment");
  expect(textOf(call!.args[1])).toContain("Plain note: the build is green.");
});

import "./offline";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Runner } from "../lib/act";
import type { RepoOrchestration } from "../lib/orchestrate-config";
import { confirmed, defaultJudge, gather, type Issue, locate, phrases, takeChange, titleArea, uiPath } from "../lib/triage";

const SLUG = "acme/app-b";
const WEB = "apps/app-b/web/src";
const CONFIG = "apps/app-b/web/playwright.config.ts";
const TOTALS = "apps/shop/web/src/lib/totals.ts";
const TOTALS_TEST = "apps/shop/web/src/lib/totals.test.ts";
const WEB_MANIFEST = "apps/web/package.json";
const WEB_LOCK = "apps/web/bun.lock";
const WEB_VITE = "apps/web/vite.config.ts";
const WEB_BUILD = "apps/web/src/build.ts";
const WEB_TOTALS = "apps/web/src/totals.ts";
const SHOP_CONFIG = "apps/shop/web/playwright.config.ts";
const SHOP_SETUP = "apps/shop/web/e2e/global-setup.ts";
const WEB_VIEW = "apps/web/src/ui/view.ts";

/** A small app whose tests, scripts and schema echo the tester's words; only the page renders what the tester saw. */
const TREE: Record<string, string> = {
  [`${WEB}/pages/OrderEditor.tsx`]: 'export const OrderEditor = ({ order }) => (\n  <header className="order-header">\n    <span className="gm">Gross Margin</span>\n  </header>\n);\n',
  [`${WEB}/pages/InvoicingTab.tsx`]: 'export const InvoicingTab = () => <Tab title="Invoicing" />;\n',
  [`${WEB}/components/Header.tsx`]: "// header label location differs per tab\nexport const Header = () => <header />;\n",
  [`${WEB}/__tests__/OrderEditor.test.tsx`]: 'test("Gross Margin label in the header", () => {});\n',
  [`${WEB}/schema/margins.ts`]: 'export const grossMargin = { label: "gross margin", location: "header" };\n',
  [`${WEB}/lib/format-order.ts`]: "// purchase order numbers keep their hyphen\nexport const formatPurchaseOrder = (po: string) => po;\n",
  [`${WEB}/lib/format-order.test.ts`]: 'test("purchase order numbers keep their hyphen when saved", () => {});\n// purchase order numbers lose their hyphen\n',
  [`${WEB}/lib/numbers.ts`]: "// lose, numbers, purchase, order, hyphen, saved\nexport const numbers = [];\n",
  "apps/app-b/web/scripts/margin-export.ts": "// gross margin label in the header, a different location for exports\nexport {};\n",
  "apps/billing/src/OrderEditor.tsx": "export const Editor = () => <span>Gross Margin</span>;\n",
};

const supportFiles = [
  "cypress/component/Order.cy.tsx", "cypress/component/Order.tsx", "components/Order.cy.tsx",
  "pages/__snapshots__/Order.test.tsx.snap", "pages/__snapshots__/Order.tsx", "pages/Order.snap",
  "pages/test_order.py", "pages/Editor.test.tsx", "pages/Order.spec.tsx",
];
let clone: string;
let shop: string;
let board: string;
let bump: string;
let stack: string;
let seed: string;
const importers = new Map<number, string>();
let head: string;
let calls: string[];
let repo: RepoOrchestration;

function git(...args: string[]): string {
  const run = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw Object.assign(new Error(run.stderr.toString()), { code: run.exitCode });
  return run.stdout.toString();
}

/** GitHub answers that nothing merged refs the issue; git reads the throwaway clone. */
const runner: Runner = async (file, args) => {
  calls.push(`${file} ${args.join(" ")}`);
  if (file === "gh" && args[0] === "pr" && args[1] === "list") return "[]";
  if (file === "gh" && args[0] === "api" && args[1] === `repos/${SLUG}/git/ref/heads/main`) return `${head}\n`;
  if (file === "git") return git(...args);
  throw new Error(`not a read this fake allows: ${file} ${args.join(" ")}`);
};

function fixture(tree: Record<string, string>) {
  const clone = mkdtempSync(join(tmpdir(), "feedback-phrases-"));
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), text);
  }
  git("-C", clone, "init", "--quiet");
  git("-C", clone, "add", "-A");
  git("-C", clone, "-c", "user.name=fleet", "-c", "user.email=fleet@fleet.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "app");
  git("-C", clone, "update-ref", "refs/remotes/origin/main", "HEAD");
  return clone;
}

beforeAll(async () => {
  clone = fixture(TREE);
  stack = fixture({
    [CONFIG]: await Bun.file(join(import.meta.dir, "fixtures/app-b/playwright.config.ts.txt")).text(),
    "main.ts": "export const port = 3001;",
    "README.md": "Run the shop tests before changing refund calculations.\nBuild the site with `bun run build:web`.",
    "package.json": '{"scripts":{"build:web":"vite build"},"devDependencies":{"vite":"6.0.0"}}',
    "docs/setup.md": "The API listens on port 3000.",
    "apps/shop/web/src/a/index.ts": "export const computeAlpha = (n: number) => n;",
    "apps/shop/web/src/b/index.ts": "export const computeBeta = (n: number) => n / 0;",
    "apps/shop/web/src/b/index.test.ts": 'import { computeBeta } from "./index";\ntest("beta", () => computeBeta(1));',
    "bun.lock": '{"lockfileVersion":1}',
    [TOTALS]: "export const computeOrderTotal = (prices: number[]) => prices.reduce((sum, price) => sum + price, 0);",
    [TOTALS_TEST]: 'import { expect, test } from "bun:test";\nimport { computeOrderTotal } from "./totals";\ntest("refunds", () => expect(computeOrderTotal([10, -2])).toBe(8));',
    "apps/shop/web/src/lib/refunds.ts": 'export * as refundTotals from "./totals";',
    ...Object.fromEntries(Array.from({ length: 15 }, (_, i) =>
      [`apps/app-b/web/server${i}.ts`, "export const port = process.env.VITE_API_PORT;"])),
  });
  shop = fixture({
    "components/Order.tsx": "<span>gross margin</span>",
    "components/Actions.tsx": "<button>Refund</button>",
    "components/Notice.tsx": "<span>when it disappears</span>",
    ...Object.fromEntries(supportFiles.map(file => [file, "Gross Margin label"])),
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`components/Validator${i}.tsx`, "<span>Name is missing</span>"])),
  });
  board = fixture({
    "README.md": "Run the dashboard locally with Bun.",
    "package.json": '{"devDependencies":{"vite":"6.0.0"}}',
    "bun.lock": '{"lockfileVersion":1}',
    "pages/Dashboard.tsx": '<Metric label="gross margin" />',
    "components/Metric.stories.tsx": 'export const Margin = { args: { label: "Gross Margin" } };',
    "components/Metric.test.tsx": 'test("Gross Margin", () => {});',
    "src/__mocks__/handlers.ts": 'export const handlers = [{ label: "Gross Margin" }];',
    "src/mocks/orders.ts": 'export const orders = [{ label: "Gross Margin" }];',
  });
  seed = fixture({
    "scripts/shop-shard-inputs.mjs": 'export const inputs = ["apps/shop/server/data/shop-DB01.db", "/opt/shop-testdata/db01"];\n',
    [SHOP_CONFIG]: 'export default { testDir: "./e2e", globalSetup: "./e2e/global-setup.ts" };\n',
    [SHOP_SETUP]: 'export default async () => { process.env.SHOP_DB ??= "../server/data/shop-DB01.db"; };\n',
    "apps/shop/web/src/App.tsx": "export const App = () => <main />;\n",
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
      [`apps/shop/server/orders-${i}.test.ts`, 'const db = "data/shop-DB01.db"; // seeded from /opt/shop-testdata/db01\n'])),
  });
  bump = fixture({
    "package.json": '{"scripts":{"build:web":"vite build apps/web"}}',
    "Dockerfile": "FROM oven/bun:1\nRUN bun run build:web\n",
    "README.md": "Build the site with `bun run build:web`.",
    "apps/shop/package.json": '{"name":"shop","private":true}',
    "apps/shop/src/totals.ts": "export const computeOrderTotal = (prices: number[]) => prices.reduce((a, b) => a + b, 0);",
    [WEB_TOTALS]: "export const computeWebTotal = (prices: number[]) => prices.reduce((a, b) => a + b, 0);",
    [WEB_BUILD]: 'export const createViteConfig = () => ({ build: { sourcemap: true } });',
    [WEB_MANIFEST]: '{"devDependencies":{"@vitejs/plugin-react":"4.3.0"}}',
    [WEB_LOCK]: '{"lockfileVersion":1,"packages":{"@vitejs/plugin-react":["@vitejs/plugin-react@4.3.0"]}}',
    [WEB_VITE]: 'import react from "@vitejs/plugin-react";\nexport default { plugins: [react()] };\n',
  });
  for (const count of [6, 7]) {
    importers.set(count, fixture({
      [WEB_MANIFEST]: '{"dependencies":{"react-dom":"18.3.1"}}',
      [WEB_LOCK]: '{"lockfileVersion":1,"packages":{"react-dom":["react-dom@18.3.1"]}}',
      [WEB_VIEW]: 'import { createRoot } from "react-dom/client";\nexport const view = createRoot;\n',
      ...Object.fromEntries(Array.from({ length: count - 1 }, (_, i) =>
        [`apps/web/src/pages/page${i}.ts`, 'import { flushSync } from "react-dom";\nexport const page = flushSync;\n'])),
    }));
  }
});

afterAll(() => {
  for (const dir of [clone, shop, board, stack, bump, seed, ...importers.values()]) rmSync(dir, { recursive: true, force: true });
});

const issue = (number: number, title: string, labels = ["tester-feedback"], body = ""): Issue =>
  ({ repo: SLUG, number, title, body, labels, createdAt: "2026-12-01T00:00:00Z", url: `https://github.com/${SLUG}/issues/${number}` });

const fresh = (dir = clone) => {
  calls = [];
  head = git("-C", dir, "rev-parse", "HEAD").trim();
  repo = { repo: SLUG, clone: dir, priority: [], hold: [], slots: [], feedback: { label: "tester-feedback", titlePrefix: "^\\[feedback\\]\\s*([\\w-]+):\\s*" } };
};

test("the named button stays first when twelve validators match the description", async () => {
  for (const label of ["Refund", '"Refund"', "'Refund'", "‘Refund’", "`Refund`"]) {
    fresh(shop);
    const { feedback } = await gather(issue(6, `The ${label} button is missing`), repo, runner);
    expect(feedback!.files).toHaveLength(12);
    expect(feedback!.files[0]).toBe("components/Actions.tsx");
  }
});

test("a common phrase with an ordinary verb ranks below an exact tab name", async () => {
  fresh(shop);
  const { feedback } = await gather(issue(9, "The Refund tab flickers when it disappears"), repo, runner);
  expect(feedback!.files).toEqual(["components/Actions.tsx", "components/Notice.tsx"]);
});

test("a repeated label leaves a slot for another named control", async () => {
  fresh(shop);
  const { feedback } = await gather(issue(10, 'The "Name is missing" label covers the Refund button'), repo, runner);
  expect(feedback!.files).toHaveLength(12);
  expect(feedback!.files.slice(0, 2)).toContain("components/Actions.tsx");
});

test("Cypress, snapshots and Python tests follow the component even with a longer phrase", async () => {
  fresh(shop);
  const { feedback } = await gather(issue(7, "Gross Margin label is misplaced"), repo, runner);
  expect(feedback!.files[0]).toBe("components/Order.tsx");
  expect(feedback!.files.slice(1).sort()).toEqual([...supportFiles].sort());
  expect(supportFiles.filter(uiPath)).toEqual([]);
});

test("stories and mocks follow the page that renders the label", async () => {
  fresh(board);
  const { feedback } = await gather(issue(12, "Gross Margin label is misplaced"), repo, runner);
  expect(feedback!.files[0]).toBe("pages/Dashboard.tsx");
  const keyed = await gather(issue(13, "The `Gross Margin` label is too low"), repo, runner);
  expect(keyed.feedback?.files[0]).toBe("pages/Dashboard.tsx");
  expect(["components/Order.stories.tsx", "src/__mocks__/handlers.ts", "src/mocks/orders.ts"].filter(uiPath)).toEqual([]);
});

test("support-only key hits hand off the case-insensitive label matches to the judge", async () => {
  fresh(shop);
  const report = issue(8, "The `Gross Margin` label is too low", ["tester-feedback"], "Expected: Align with the total.");
  const gathered = await gather(report, repo, runner);
  expect([...gathered.mainRead.files].sort()).toEqual([...supportFiles].sort());
  expect(gathered.feedback?.text).toEqual(["Gross Margin"]);
  expect(gathered.feedback?.files[0]).toBe("components/Order.tsx");
  expect(await defaultJudge({ issue: report, repo, gathered })).toMatchObject({ verdict: "blocked", handoff: true });
});

test("an unrelated file cannot bypass the feedback handoff for nine support hits", async () => {
  fresh(shop);
  const report = issue(21, "The `Gross Margin` label is too low", ["tester-feedback"], "See components/Actions.tsx.");
  const gathered = await gather(report, repo, runner);
  expect(gathered.mainRead.named).toBeUndefined();
  expect(await defaultJudge({ issue: report, repo, gathered })).toMatchObject({ verdict: "blocked", handoff: true });
});

for (const reference of ["README.md", "package.json", "bun.lock", "the `devDependencies` in package.json"]) {
  test(`feedback mentioning ${reference} sends the matching page to confirmation`, async () => {
    fresh(board);
    const report = issue(26, `Gross Margin is misaligned, see ${reference}`, ["tester-feedback"], "Expected: Align the label with the total.");
    const gathered = await gather(report, repo, runner);
    expect(gathered.mainRead.named).toBeUndefined();
    expect(calls.some(call => call.includes(" -e Gross Margin "))).toBe(true);
    const judge = confirmed(defaultJudge, async ({ judged }) => ({
      take: true, reason: "The page renders the metric.", files: judged.files?.slice(0, 1),
    }));
    expect(await judge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", handoff: true, files: ["pages/Dashboard.tsx"] });
  });
}

test("a production key hit keeps the direct search and leads its test", async () => {
  fresh();
  const gathered = await gather(issue(11, "[feedback] app-b: The `Gross Margin` label is too low"), repo, runner);
  expect(gathered.feedback).toBeUndefined();
  expect(gathered.mainRead.files.at(-1)).toBe(`${WEB}/__tests__/OrderEditor.test.tsx`);
  expect(calls.filter(call => call.includes(" grep "))).toHaveLength(1);
});

test("phrases are runs of 2 to 4 of the tester's words, less runs of common words only", () => {
  expect(phrases("is missing. back to the.")).toEqual([]);
  const said = phrases("The Gross Margin label is in the header.\n\n---\n\n**Reported by** tester");
  expect(said).toContain("Gross Margin");
  expect(said).toContain("Gross Margin label");
  expect(said).toContain("in the header");
  expect(said).not.toContain("is in the");
  expect(said).not.toContain("label is in the header");
  expect(said.every(phrase => !/reported/i.test(phrase))).toBe(true);
});

test("the Gross Margin feedback leads with the page component, phrase matches above single words and tests last", async () => {
  fresh();
  const gathered = await gather(issue(1, "[feedback] app-b: Gross Margin label in the header is in a different location on the invoicing tab"), repo, runner);
  const { area, files } = gathered.feedback!;
  expect(area).toBe("apps/app-b");
  expect(files[0]).toBe(`${WEB}/pages/OrderEditor.tsx`);
  const at = (file: string) => files.indexOf(file);
  // The schema holds a phrase; the invoicing tab and the header component match single words only.
  expect(at(`${WEB}/schema/margins.ts`)).toBeGreaterThan(at(`${WEB}/pages/OrderEditor.tsx`));
  expect(at(`${WEB}/pages/InvoicingTab.tsx`)).toBeGreaterThan(at(`${WEB}/schema/margins.ts`));
  expect(at(`${WEB}/components/Header.tsx`)).toBeGreaterThan(at(`${WEB}/schema/margins.ts`));
  // The test and the script hold more phrases, yet come after every source file.
  const support = [`${WEB}/__tests__/OrderEditor.test.tsx`, "apps/app-b/web/scripts/margin-export.ts"];
  for (const file of support) expect(files).toContain(file);
  expect(files.slice(-support.length).sort()).toEqual(support.sort());
  expect(files.some(file => file.startsWith("apps/billing/"))).toBe(false);
});

test("the recorded phrase search reruns as written and finds the page", async () => {
  fresh();
  const gathered = await gather(issue(2, "[feedback] app-b: Gross Margin label in the header is in a different location on the invoicing tab"), repo, runner);
  const output = gathered.mainRead.output;
  const command = /\((git .*)\)$/m.exec(output)![1]!.split("; ").find(ran => ran.includes("'Gross Margin'"));
  expect(command).toContain(`git -C ${clone} grep -n -I -i -F --max-count 20 -e 'Gross Margin' `);
  expect(output).toMatch(/\d+ file\(s\) hold \d+ of the issue's \d+ phrase\(s\)/);
  const rerun = Bun.spawnSync(["sh", "-c", command!], { stdout: "pipe", stderr: "pipe" });
  expect(rerun.exitCode).toBe(0);
  expect(rerun.stdout.toString()).toContain(`origin/main:${WEB}/pages/OrderEditor.tsx:3:`);
});

test("a source file holding the tester's phrases ranks above a single-word match and above its own test", async () => {
  fresh();
  const gathered = await gather(issue(3, "[feedback] app-b: Purchase order numbers lose their hyphen when saved"), repo, runner);
  const { files } = gathered.feedback!;
  expect(files[0]).toBe(`${WEB}/lib/format-order.ts`);
  expect(files.indexOf(`${WEB}/lib/numbers.ts`)).toBeGreaterThan(0);
  expect(files.indexOf(`${WEB}/lib/format-order.test.ts`)).toBeGreaterThan(files.indexOf(`${WEB}/lib/numbers.ts`));
});

for (const body of [
  "`computeOrderTotal` returns NaN for refunds.",
  "`computeOrderTotal` returns NaN for refunds since the vite bump in package.json.",
  "Fix `computeOrderTotal` after moving `devDependencies` in package.json.",
  "Fix `computeOrderTotal` after changing `lockfileVersion` in bun.lock.",
  "Following README.md, `computeOrderTotal` returns NaN for refunds.",
  "`computeOrderTotal` returns NaN for refunds after changing main.ts.",
]) {
  test(`refund triage keeps the implementation and test: ${body}`, async () => {
    fresh(stack);
    const report = issue(18, "Refund totals", ["bug"], body);
    const gathered = await gather(report, repo, runner);
    expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: [TOTALS_TEST, TOTALS] });
    expect(gathered.mainRead.named).toBeUndefined();
    expect(gathered.change).toBe(takeChange([TOTALS, TOTALS_TEST]));
  });
}

test("a root manifest cannot turn a key shared by two apps into a three-area match", () => {
  const code = ["apps/shop/config.ts", "apps/app-b/config.ts"];
  const hits = [...code, "package.json"].map(file => `origin/main:${file}:1:devDependencies`);
  expect(locate(["devDependencies"], hits)).toEqual(code);
});

test("the app an issue title opens with settles which app a shared word belongs to", async () => {
  const use = "splitMembers();\n";
  const apps = fixture({ "apps/shop/worker/upload.ts": use, "apps/mail/worker/archive.ts": `${use}runExport();\n` });
  const shared = fixture({ "apps/shop/worker/upload.ts": use, "packages/zip/src/members.ts": use });
  const root = fixture({ "apps/shop/worker/upload.ts": use, "scripts/scope.mjs": use });
  fresh(apps);
  const judge = async (title: string, body = "`splitMembers` drops a file.") => {
    const report = issue(23, title, ["bug"], body);
    return defaultJudge({ issue: report, repo, gathered: await gather(report, repo, runner) });
  };
  expect(await judge("A dropped file")).not.toMatchObject({ verdict: "take" });
  for (const title of ["shop: a file is dropped", "[feedback] Shop archive: a file is dropped", "fix(shop): a file is dropped"])
    expect(await judge(title)).toMatchObject({ verdict: "take", files: ["apps/shop/worker/upload.ts"] });
  for (const title of ["shop, mail: a file is dropped", "shop to mail: a file is dropped", "shop vs mail: a file is dropped", "[shop] mail: a file is dropped"])
    expect(await judge(title)).toMatchObject({ verdict: "split" });
  expect(await judge("shop: a file is dropped", "`splitMembers` in `apps/mail/worker/` drops a file.")).toMatchObject({ verdict: "split" });
  repo.offLimits = ["apps/mail"];
  expect(await judge("shop: a file is dropped", "`splitMembers` fails. Check `runExport`.")).toMatchObject({ verdict: "split" });
  repo.offLimits = [];
  expect(await judge("shop: a file is dropped", "`splitMembers` in apps/mail/worker/archive.ts drops a file."))
    .toMatchObject({ verdict: "take", files: ["apps/mail/worker/archive.ts"] });
  // A shared package may hold the fix, so it still splits.
  fresh(shared);
  expect(await judge("shop: a file is dropped")).toMatchObject({ verdict: "split" });
  fresh(root);
  expect(await judge("shop: a file is dropped")).toMatchObject({ verdict: "take", files: ["apps/shop/worker/upload.ts"] });
  expect(await judge("shop: a file is dropped", "`splitMembers` drops a file. Fix it in `scripts/`.")).toMatchObject({ verdict: "split" });
  const nested = fixture({ "apps/shop/worker/upload.ts": use, "scripts/archive/export.ts": use });
  fresh(nested);
  expect(await judge("shop: a file is dropped", "`splitMembers` drops a file. Fix it in `scripts/`.")).toMatchObject({ verdict: "split" });
  for (const dir of [apps, shared, root, nested]) rmSync(dir, { recursive: true, force: true });
  expect(titleArea("shop: x", ["apps/shop", "packages/shop"])).toBeUndefined();
  expect(titleArea("Shops: x", ["apps/shop"])).toBeUndefined();
});

test("a named test narrows hits to its implementation and ignores an unrelated path", async () => {
  fresh(stack);
  const report = issue(19, "Refund totals", ["bug"], `Check ${TOTALS_TEST} for \`computeOrderTotal\` after main.ts changed \`baseURL:\`.`);
  const gathered = await gather(report, repo, runner);
  expect(gathered.mainRead.named).toEqual([TOTALS_TEST]);
  expect(gathered.mainRead.files.sort()).toEqual([TOTALS_TEST, TOTALS]);
});

test("a sibling import links a named module to the located file", async () => {
  fresh(stack);
  const report = issue(22, "Refund exports", ["bug"], `Check ${TOTALS} for \`refundTotals\` after changing main.ts.`);
  const gathered = await gather(report, repo, runner);
  expect(gathered.mainRead.files).toEqual([TOTALS, "apps/shop/web/src/lib/refunds.ts"]);
});

test("only named code can rescue an oversized single-area match", async () => {
  fresh(stack);
  repo.contextOnly = ["apps/shop"];
  const body = `See README.md, package.json, bun.lock and ${TOTALS} for \`VITE_API_PORT\` and \`devDependencies\`.`;
  const judge = async (body: string) => {
    const report = issue(20, "Port selection", ["bug"], body);
    return defaultJudge({ issue: report, repo, gathered: await gather(report, repo, runner) });
  };
  expect(await judge(body)).toMatchObject({ verdict: "blocked", reason: "too large for one unit: 15 files match" });
  expect(await judge(`${body} Edit main.ts.`)).toMatchObject({ verdict: "take", files: ["main.ts"] });
  repo.contextOnly = [];
  expect(await judge("Check main.ts for `VITE_API_PORT` and `computeOrderTotal`.")).toMatchObject({ verdict: "split" });
});

for (const body of [`See ${TOTALS}`, "Fix `computeOrderTotal`."]) {
  test(`context-only paths cannot become targets: ${body}`, async () => {
    fresh(stack);
    repo.contextOnly = ["apps/shop"];
    const report = issue(27, "Refund totals", ["bug"], body);
    const gathered = await gather(report, repo, runner);
    expect(gathered.mainRead.files).toEqual([]);
    expect(gathered.mainRead.named).toBeUndefined();
    expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "blocked" });
  });
}

for (const [body, files] of [
  ["Bump vite in package.json to 7.", ["package.json"]],
  ["Bump vite in `package.json` to 7.", ["package.json"]],
  ["Typo in README.md: README.md says Teh quick start.", ["README.md"]],
  ["docs/setup.md says port 3000; it is 3001.", ["docs/setup.md"]],
  ["docs/setup.md says port 3000, though the README asks to check `refund calculations` first.", ["docs/setup.md"]],
  ["See README.md, package.json and bun.lock.", ["README.md", "package.json", "bun.lock"]],
] as const) {
  test(`named docs and dependency files scope an issue nothing else locates: ${body}`, async () => {
    fresh(stack);
    const report = issue(23, "Docs and dependencies", ["bug"], body);
    const gathered = await gather(report, repo, runner);
    expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files });
    expect(gathered.mainRead.named).toEqual([...files]);
  });
}

test("a named README cannot displace a located manifest", async () => {
  fresh(stack);
  const report = issue(28, "Windows build", ["bug"], "The `build:web` script in README.md fails on Windows.");
  const gathered = await gather(report, repo, runner);
  expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: ["package.json"] });
});

test("a script that docs also mention takes package.json without README.md", async () => {
  fresh(stack);
  const report = issue(24, "Windows build", ["bug"], "The `build:web` script fails on Windows.");
  const gathered = await gather(report, repo, runner);
  expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: ["package.json"] });
});

for (const body of [
  "Bump `@vitejs/plugin-react` to 5.",
  `Bump \`@vitejs/plugin-react\` in ${WEB_MANIFEST} to 5.`,
  `Bump \`@vitejs/plugin-react\` to 5 and update ${WEB_VITE}.`,
  `Bump \`@vitejs/plugin-react\` in ${WEB_MANIFEST} to 5 and update ${WEB_VITE}.`,
]) {
  test(`a dependency bump keeps the manifest and lockfile beside the code importing it: ${body}`, async () => {
    fresh(bump);
    const report = issue(29, "Dependency bump", ["bug"], body);
    const gathered = await gather(report, repo, runner);
    const judgment = await defaultJudge({ issue: report, gathered, repo });
    expect(judgment.verdict).toBe("take");
    expect(judgment.files?.toSorted()).toEqual([WEB_LOCK, WEB_MANIFEST, WEB_VITE]);
    expect(gathered.change).toBe(takeChange([WEB_LOCK, WEB_MANIFEST, WEB_VITE]));
  });
}

test("a root script and its manifest cannot split a named app fix", async () => {
  fresh(bump);
  const report = issue(30, "Refund totals", ["bug"], "Fix `computeOrderTotal` in apps/shop/src/totals.ts after changing `build:web` in package.json.");
  const gathered = await gather(report, repo, runner);
  expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: ["apps/shop/src/totals.ts"] });
});

for (const [body, code] of [
  [`Bump \`@vitejs/plugin-react\` in ${WEB_MANIFEST} to 5 and update \`createViteConfig\` in ${WEB_BUILD}.`, WEB_BUILD],
  [`Bump \`@vitejs/plugin-react\` in ${WEB_MANIFEST} to 5 and update \`computeWebTotal\` in ${WEB_TOTALS}.`, WEB_TOTALS],
  [`Fix \`computeWebTotal\` in ${WEB_TOTALS} after bumping \`@vitejs/plugin-react\` in ${WEB_MANIFEST}.`, WEB_TOTALS],
  [`Update ${WEB_MANIFEST} and ${WEB_BUILD}.`, WEB_BUILD],
  [`Update ${WEB_MANIFEST} and \`computeWebTotal\`.`, WEB_TOTALS],
] as const) {
  test(`a named manifest and its lockfile stay with code in the same app: ${body}`, async () => {
    fresh(bump);
    const report = issue(32, "Web build", ["bug"], body);
    const gathered = await gather(report, repo, runner);
    const judgment = await defaultJudge({ issue: report, gathered, repo });
    expect(judgment.verdict).toBe("take");
    expect(judgment.files?.toSorted()).toEqual([WEB_LOCK, WEB_MANIFEST, code]);
    expect(gathered.change).toBe(takeChange([WEB_LOCK, WEB_MANIFEST, code]));
  });
}

test("a named manifest without a lockfile keeps only the matching app's files", async () => {
  fresh(bump);
  const report = issue(34, "Shop totals", ["bug"], "Update apps/shop/package.json and `computeOrderTotal` after changing apps/web/package.json.");
  const gathered = await gather(report, repo, runner);
  const judgment = await defaultJudge({ issue: report, gathered, repo });
  expect(judgment.verdict).toBe("take");
  expect(judgment.files?.toSorted()).toEqual(["apps/shop/package.json", "apps/shop/src/totals.ts"]);
});

test("a discarded importer cannot retain unnamed dependencies in the same app", async () => {
  fresh(bump);
  const report = issue(33, "Web totals", ["bug"], `Fix \`computeWebTotal\` in ${WEB_TOTALS} after bumping \`@vitejs/plugin-react\`.`);
  const gathered = await gather(report, repo, runner);
  expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: [WEB_TOTALS] });
});

for (const count of [6, 7]) {
  test(`a named importer keeps the manifest and lockfile matching its key with ${count} importers`, async () => {
    fresh(importers.get(count));
    const report = issue(36, "React DOM bump", ["bug"], `Bump \`react-dom\` and update ${WEB_VIEW}.`);
    const gathered = await gather(report, repo, runner);
    const judgment = await defaultJudge({ issue: report, gathered, repo });
    expect(judgment.verdict).toBe("take");
    expect(judgment.files?.toSorted()).toEqual([WEB_LOCK, WEB_MANIFEST, WEB_VIEW]);
  });
}

test("a script that a Dockerfile runs takes the package.json defining it and the Dockerfile", async () => {
  fresh(bump);
  const report = issue(31, "Windows build", ["bug"], "The `build:web` script fails on Windows.");
  const gathered = await gather(report, repo, runner);
  expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: ["Dockerfile", "package.json"] });
});

test("a named file does not claim a test of the same name in another directory", async () => {
  fresh(stack);
  const report = issue(25, "Beta is NaN", ["bug"], "`computeBeta` returns NaN; see apps/shop/web/src/a/index.ts for how alpha does it.");
  const gathered = await gather(report, repo, runner);
  expect(gathered.mainRead.named).toBeUndefined();
  expect(gathered.mainRead.files.sort()).toEqual(["apps/shop/web/src/b/index.test.ts", "apps/shop/web/src/b/index.ts"]);
});

test("a named Playwright config scopes the change even when 16 files match the issue", async () => {
  fresh(stack);
  const body = await Bun.file(join(import.meta.dir, "fixtures/app-b/webserver-issue.md")).text();
  const report = issue(14, "Start the stack for Playwright", ["bug"], body);
  const gathered = await gather(report, repo, runner);
  expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: [CONFIG] });
  expect(gathered.change).toBe(takeChange([CONFIG]));
  expect(gathered.mainRead.output).toContain("origin/main:apps/app-b/web/server0.ts:1:");

  const missing = { ...report, body: body.replace(CONFIG, "apps/app-b/missing.ts") };
  expect(await defaultJudge({ issue: missing, gathered: await gather(missing, repo, runner), repo }))
    .toMatchObject({ verdict: "blocked", reason: "too large for one unit: 16 files match" });
});

test("a single-app issue whose keys hit a root script and many app files takes its named config and folder", async () => {
  fresh(seed);
  const body = [
    "On a clean checkout `apps/shop/server/data/` is empty, so the e2e stack has no database to serve.",
    "The seed set (`shop-DB01.db`, `branch-config.json`) is installed read-only at `/opt/shop-testdata/db01/` on the test boxes.",
    "",
    "What done looks like:",
    `- Before the stack starts, the e2e setup in \`${SHOP_CONFIG}\` copies \`shop-DB01.db\` from \`SHOP_E2E_SEED_DIR\` (default \`/opt/shop-testdata/db01\`) into \`apps/shop/server/data/\`.`,
    "- Nothing writes to `/opt`.",
    "",
    "Proof: `bunx playwright test <one spec>` from `apps/shop/web` seeds the database and the spec runs.",
  ].join("\n");
  const report = issue(35, "Seed the e2e database", ["bug"], body);
  const gathered = await gather(report, repo, runner);
  const judgment = await defaultJudge({ issue: report, gathered, repo });
  expect(judgment).toMatchObject({ verdict: "take", reason: "2 file(s) on origin/main match the issue" });
  expect(judgment.files?.toSorted()).toEqual([SHOP_SETUP, SHOP_CONFIG]);
  expect(gathered.keys.filter(key => key.startsWith("/"))).toEqual([]);
});

test("nine named files exceed the limit even across apps and beyond the grep key cap", async () => {
  fresh();
  const paths = Object.keys(TREE).slice(-9);
  const report = issue(15, "Update the order display", ["bug"], paths.map(file => `\`${file}\``).join(", "));
  const gathered = await gather(report, repo, runner);
  expect(gathered.mainRead.files).toEqual(paths);
  expect(await defaultJudge({ issue: report, gathered, repo }))
    .toMatchObject({ verdict: "blocked", reason: "too large for one unit: 9 files match" });
});

test("a named source keeps its test and includes a second named page only when located", async () => {
  fresh();
  const source = `${WEB}/lib/format-order.ts`;
  const page = `${WEB}/pages/OrderEditor.tsx`;
  const report = issue(16, `Edit ${page}.`, ["bug"], `Change ${source} and \`purchase order numbers\`.`);
  const gathered = await gather(report, repo, runner);
  const pair = [source, `${WEB}/lib/format-order.test.ts`];
  expect(gathered.mainRead.files.sort()).toEqual(pair.sort());
  const both = await gather({ ...report, title: `Edit \`order-header\` in ${page}.` }, repo, runner);
  expect(both.mainRead.files.sort()).toEqual([page, ...pair].sort());
});

test("a plain root filename can locate a change without a grep key", async () => {
  fresh(stack);
  const report = issue(17, "Change the default port in main.ts.", ["bug"]);
  const gathered = await gather(report, repo, runner);
  expect(gathered.keys).toEqual([]);
  expect(await defaultJudge({ issue: report, gathered, repo })).toMatchObject({ verdict: "take", files: ["main.ts"] });
});

test("a non-feedback issue is triaged as before, with no phrase search", async () => {
  fresh();
  const plain = await gather(issue(4, "Purchase order numbers lose their hyphen when saved", ["bug"]), repo, runner);
  expect(plain.feedback).toBeUndefined();
  expect(plain.mainRead).toEqual({ command: `git -C ${clone} rev-parse origin/main`, output: `origin/main ${head}\nthe issue names no key string`, files: [] });
  expect(calls.some(call => call.includes(" grep "))).toBe(false);

  fresh();
  const keyed = await gather(issue(5, "Purchase order numbers lose their hyphen", ["bug"], "`formatPurchaseOrder` drops the hyphen when saved."), repo, runner);
  expect(keyed.feedback).toBeUndefined();
  expect(keyed.mainRead).toEqual({
    command: `git -C ${clone} grep -n -I -F --max-count 3 -e formatPurchaseOrder origin/main --`,
    output: [`origin/main ${head}`, "1 line(s) in 1 file(s) match 1 key string(s)",
      `origin/main:${WEB}/lib/format-order.ts:2:export const formatPurchaseOrder = (po: string) => po;`].join("\n"),
    files: [`${WEB}/lib/format-order.ts`],
  });
  expect(calls.filter(call => call.includes(" grep "))).toHaveLength(1);
});

test("the repo's configured areas name the feedback workspace", async () => {
  const services = fixture({
    "services/cart/src/Summary.tsx": "export const Summary = () => <span>Gross Margin</span>;\n",
    "services/billing/src/Editor.tsx": "export const Editor = () => <span>Gross Margin</span>;\n",
  });
  try {
    const asked = issue(14, "[feedback] cart: Gross Margin label is misplaced");
    fresh(services);
    expect((await gather(asked, { ...repo, areas: ["services/*"] }, runner)).feedback)
      .toMatchObject({ area: "services/cart", files: ["services/cart/src/Summary.tsx"] });
    fresh(services);
    expect((await gather(asked, repo, runner)).feedback!.area).toBe("(root)");
  } finally {
    rmSync(services, { recursive: true, force: true });
  }
});

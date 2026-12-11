/**
 * The finances source's sample (Pulse ISA F67): whole /api/life/finances, /api/life/finances/recurring and
 * /api/life/finances/signups answers for
 * an install with no finance data. An invented one-person studio: five income streams, a year of monthly history ending
 * on the reader's current month, the vendors and obligations it pays, the net and tax, a forward plan, the accounts,
 * investments, goals and tax notes, and two years of recurring revenue with a subscriber read. Every amount is a fixed
 * series, so repeated polls draw the same page. No account, institution, vendor or figure is anyone's.
 */

const pad = (n: number) => String(n).padStart(2, "0");
const ym = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
/** The month `back` months before the reader's current one, as YYYY-MM. */
const monthBack = (now: Date, back: number) => ym(new Date(now.getFullYear(), now.getMonth() - back, 1));
/** A fixed wobble in [-1, 1] for month `i`. */
const wave = (i: number, phase: number) => Math.sin(i * 0.9 + phase) * 0.6 + Math.sin(i * 0.31 + phase * 2) * 0.4;

/** [stream, a typical month]. */
const STREAMS: Array<[string, number]> = [
  ["Freelance design", 15_500], // the name keeps the old one's length, which seeds its wave, so every total stays the same
  ["Workshops", 5_400],
  ["Newsletter subscriptions", 3_450],
  ["Consulting", 2_400],
  ["Book royalties", 550],
];

/** [id, name, scope, monthly, cadence, tags, source]. */
const VENDORS: Array<[string, string, "business" | "personal" | "mixed", number, string, string[], "manual" | "collector"]> = [
  ["ai-assistant", "AI assistant plan", "business", 200, "monthly", ["ai"], "collector"],
  ["model-api", "Model API usage", "business", 340, "monthly", ["ai"], "collector"],
  ["cloud-hosting", "Cloud hosting", "business", 120, "monthly", ["infrastructure"], "collector"],
  ["design-suite", "Design suite", "business", 65, "monthly", ["software"], "manual"],
  ["newsletter-platform", "Newsletter platform", "business", 99, "monthly", ["software"], "manual"],
  ["video-host", "Video hosting", "business", 25, "monthly", ["software"], "manual"],
  ["accounting", "Bookkeeping service", "business", 300, "monthly", ["services"], "manual"],
  ["coworking", "Coworking desk", "business", 380, "monthly", ["office"], "manual"],
  ["phone-plan", "Phone plan", "mixed", 70, "monthly", ["utilities"], "manual"],
  ["streaming", "Music and video streaming", "personal", 32, "monthly", ["entertainment"], "manual"],
];
const OBLIGATIONS: Array<[string, string, "business" | "personal", number, string]> = [
  ["rent", "Rent", "personal", 2_900, "Housing"],
  ["health-insurance", "Health insurance", "personal", 640, "Insurance"],
  ["groceries", "Groceries", "personal", 950, "Living"],
  ["utilities", "Utilities", "personal", 210, "Living"],
  ["transport", "Transit and car share", "personal", 260, "Living"],
  ["estimated-tax", "Quarterly estimated tax", "business", 4_100, "Tax"],
];

const line = (id: string, name: string, scope: string, monthly: number, cadence: string, source: "manual" | "collector", tags: string[] = [], notes?: string) =>
  ({ id, name, scope, monthly_usd: monthly, annual_usd: monthly * 12, source, cadence, tags, ...(notes ? { notes } : {}) });

function history(now: Date) {
  // Twelve complete months and the current, partial one, oldest first.
  return Array.from({ length: 13 }, (_, k) => {
    const i = k;
    const month = monthBack(now, 12 - k);
    const partial = k === 12;
    const scale = partial ? Math.min(1, now.getDate() / 30) : 1;
    const by_stream: Record<string, number> = {};
    for (const [s, typical] of STREAMS) by_stream[s] = Math.round(typical * (1 + wave(i, s.length) * 0.18) * scale);
    const income = Object.values(by_stream).reduce((a, b) => a + b, 0);
    const expenses: Record<string, number> = {
      "Software and AI": Math.round((1_100 + wave(i, 1.1) * 120) * scale),
      "Contractors": Math.round((2_600 + wave(i, 2.3) * 700) * scale),
      "Office": Math.round(380 * scale),
      "Professional services": Math.round(300 * scale),
      "Travel": Math.round((420 + wave(i, 3.7) * 380) * scale),
      "Marketing": Math.round((350 + wave(i, 0.5) * 150) * scale),
    };
    const outbound = Object.values(expenses).reduce((a, b) => a + b, 0) + Math.round(5_060 * scale);
    return { month, partial, income, outbound, net: income - outbound, by_stream, expenses };
  });
}

function finances(now: Date): Record<string, unknown> {
  const h = history(now);
  const complete = h.filter((m) => !m.partial);
  const annualIncome = complete.reduce((a, m) => a + m.income, 0);
  const annualOut = complete.reduce((a, m) => a + m.outbound, 0);
  const streams = STREAMS.map(([label]) => ({ label, annual: complete.reduce((a, m) => a + (m.by_stream[label] ?? 0), 0) }));
  const vendors = VENDORS.map(([id, name, scope, monthly, cadence, tags, source]) => line(id, name, scope, monthly, cadence, source, tags));
  const obligations = OBLIGATIONS.map(([id, name, scope, monthly, category]) => line(id, name, scope, monthly, "monthly", "manual", [category.toLowerCase()]));
  const vendorsAnnual = vendors.reduce((a, v) => a + v.annual_usd, 0);
  const obligationsAnnual = obligations.reduce((a, v) => a + v.annual_usd, 0);
  const taxRate = 0.27;
  const netPre = annualIncome - annualOut;
  const mrrMonthly = 15_500 + 3_450;
  const section = (heading: string, body: string) => ({ heading, body });
  return {
    version: 2,
    currency: "USD",
    income: {
      streams,
      annual: annualIncome,
      monthly: Math.round(annualIncome / 12),
      mrr_monthly: mrrMonthly,
      mrr_annual: mrrMonthly * 12,
      history: h.map((m) => ({ month: m.month, source: "books", partial: m.partial, total: m.income, by_stream: m.by_stream })),
    },
    sponsorships: null,
    outbound: {
      vendors,
      obligations,
      other: [],
      annual: vendorsAnnual + obligationsAnnual,
      monthly: Math.round((vendorsAnnual + obligationsAnnual) / 12),
      vendors_annual: vendorsAnnual,
      obligations_annual: obligationsAnnual,
      other_annual: 0,
    },
    overall: {
      net_pre_tax_annual: netPre,
      net_pre_tax_monthly: Math.round(netPre / 12),
      net_post_tax_annual: Math.round(netPre * (1 - taxRate)),
      net_post_tax_monthly: Math.round((netPre * (1 - taxRate)) / 12),
      effective_tax_rate: taxRate,
      trend: complete.map((m) => ({ month: m.month, income: m.income, outbound: m.outbound, net: m.net })),
      outbound_annual: annualOut,
      outbound_basis: "books",
      history: { file: "books.json", months: h.map(({ month, partial, income, outbound, net, expenses }) => ({ month, partial, income, outbound, net, expenses })) },
    },
    collector_status: { configured_vendors: 3, active_collectors: ["ai-assistant", "model-api", "cloud-hosting"], jsonl_path: "MEMORY/OBSERVABILITY/vendor-costs.jsonl" },
    cfo: null,
    accounts: [
      section("Everyday Checking", "Main account for personal spending, about $8,400, last 4 0000"),
      section("Studio Checking", "Where client payments land, about $31,200, last 4 0000"),
      section("High-Yield Savings", "Six-month cushion at 4.1% APY, about $46,000"),
      section("Rewards Card", "Paid in full monthly, about $2,100 this cycle"),
    ],
    investments: [
      section("Retirement account", "Index funds, about $128,000, contributing $1,500 a month"),
      section("Taxable brokerage", "Broad market index, about $54,000"),
      section("Studio cash reserve", "Treasury bills, about $20,000, rolled every 13 weeks"),
    ],
    investments_closed: null,
    goals: [
      section("Six-month cushion", "Reached in spring; keep it topped up as costs grow."),
      section("Max the retirement account", "On track: $18,000 of $23,000 so far this year."),
      section("Studio sabbatical fund", "$9,000 of $24,000 toward three months off next year."),
    ],
    taxes: [
      section("Quarterly estimates", "Paid on time each quarter from the studio account; next one due in the coming quarter."),
      section("Deductions", "Home office, equipment and software tracked monthly with the bookkeeper."),
      section("Filing", "Accountant files; documents shared by the first week of February."),
    ],
    overview: [section("Overview", "A one-person studio with retainers, workshops and a paid newsletter.")],
    expenses: [],
    plan: {
      present: true,
      flywheel: [
        { n: 1, stage: "Publish", text: "A useful essay every week grows the newsletter." },
        { n: 2, stage: "Teach", text: "Readers join small paid workshops." },
        { n: 3, stage: "Partner", text: "Workshop teams become retainer clients." },
        { n: 4, stage: "Reinvest", text: "Retainer margin buys time to publish." },
      ],
      targets: {
        headers: ["Target", "Now", "By year end"],
        rows: [
          ["Monthly recurring revenue", "$18,950", "$22,000"],
          ["Paid newsletter members", "460", "600"],
          ["Workshops a quarter", "4", "6"],
          ["Savings rate", "28%", "30%"],
        ],
      },
      sections: [section("Principles", "Keep fixed costs under a third of income. Say no to work that cannot become a retainer.")],
    },
    incomeStreams: streams,
    expenseCategories: [],
    annualIncome,
    annualExpenses: annualOut,
    monthlyIncome: Math.round(annualIncome / 12),
    monthlyExpenses: Math.round(annualOut / 12),
    net: netPre,
  };
}

/** [product, subscribers now, monthly price, list price]. */
const PRODUCTS: Array<[string, number, number, number]> = [
  ["Studio membership", 312, 8, 10],
  ["Workshop pass", 96, 12.5, 15],
  ["Team plan", 18, 49, 59],
];

function recurring(now: Date): Record<string, unknown> {
  const months = Array.from({ length: 24 }, (_, k) => {
    const month = monthBack(now, 23 - k);
    const grow = 0.55 + (k / 23) * 0.45;
    const products: Record<string, number> = {};
    for (const [name, subs, price] of PRODUCTS) products[name] = Math.round(subs * price * grow * (1 + wave(k, name.length) * 0.04));
    const productsTotal = Object.values(products).reduce((a, b) => a + b, 0);
    return {
      month,
      partial: k === 23,
      mrr: {
        products: productsTotal,
        newsletter: Math.round(3_450 * grow * (1 + wave(k, 2) * 0.05)),
        sponsorships: Math.round(1_800 + wave(k, 4) * 900),
        other: Math.round(400 + wave(k, 6) * 300),
      },
      products,
    };
  });
  const by_product: Record<string, { subscribers: number; mrr: number; list_mrr: number; started_30d: number; ended_30d: number }> = {};
  PRODUCTS.forEach(([name, subs, price, list], i) => {
    by_product[name] = { subscribers: subs, mrr: Math.round(subs * price), list_mrr: Math.round(subs * list), started_30d: [24, 9, 2][i]!, ended_30d: [11, 4, 1][i]! };
  });
  const asOf = new Date(now.getTime() - 50 * 60_000).toISOString();
  const productsNow = Object.values(by_product).reduce((a, p) => a + p.mrr, 0);
  return {
    updated: asOf,
    start: months[0]!.month,
    current_month: months[months.length - 1]!.month,
    books_from: months[0]!.month,
    categories: [
      { id: "products", label: "Products", basis: "Subscriptions billed each month" },
      { id: "newsletter", label: "Newsletter", basis: "Paid newsletter members" },
      { id: "sponsorships", label: "Sponsorships", basis: "Booked sponsorships, spread by month" },
      { id: "other", label: "Other", basis: "Everything else that repeats" },
    ],
    months,
    trials: { products: 186, newsletter: 64, count: 23, by_product: { "Studio membership": 14, "Workshop pass": 7, "Team plan": 2 }, as_of: asOf },
    live_subscription_mrr: { as_of: asOf, list_mrr: Object.values(by_product).reduce((a, p) => a + p.list_mrr, 0), net_mrr: productsNow },
    checks: { stripe_subscriptions_t12: 61_200, books_subscriptions_t12: 60_480 },
    subscribers: { as_of: asOf, basis: "Live subscriptions", by_product },
  };
}

/** [channel, the 30-day signups of the first product, the share of them that subscribed]. */
const SIGNUP_CHANNELS: Array<[string, number, number]> = [
  ["newsletter", 41, 0.34],
  ["search", 27, 0.22],
  ["youtube", 16, 0.25],
  ["unrecorded", 9, 0.11],
];

/**
 * Each product's new accounts over the last 30 days and where they came from, as the hourly signups read writes them
 * (Pulse ISA F72): two products read, the third with no admin key yet. Fixed series, so repeated polls draw the same rows.
 */
function signups(now: Date): Record<string, unknown> {
  const readAt = new Date(now.getTime() - 35 * 60_000);
  const report = (scale: number) => {
    const by_channel = SIGNUP_CHANNELS.map(([channel, n, rate]) => {
      const count = Math.max(1, Math.round(n * scale));
      return { channel, signups: count, subscribed: Math.round(count * rate) };
    });
    const rows = by_channel.flatMap(({ channel, signups: count, subscribed }, c) => Array.from({ length: count }, (_, k) => ({
      created_at: new Date(readAt.getTime() - ((k * 17 + c * 5) % 29 + (k % 3) / 3) * 86_400_000).toISOString(),
      channel,
      subscribed: k < subscribed,
      first_campaign: channel === "newsletter" && k % 4 === 0 ? "spring-issue" : null,
      first_ref: channel === "search" ? "https://search.example.test/" : null,
    })));
    return { as_of: readAt.toISOString(), days: 30, total_signups: rows.length * 9, signups: rows, by_channel };
  };
  return {
    updated: readAt.toISOString(),
    products: [
      { key: "studio", name: PRODUCTS[0]![0], state: "ok", read_at: readAt.toISOString(), report: report(1) },
      { key: "workshop", name: PRODUCTS[1]![0], state: "ok", read_at: readAt.toISOString(), report: report(0.35) },
      { key: "team", name: PRODUCTS[2]![0], state: "unconfigured", read_at: readAt.toISOString(), reason: "Its admin key is not on this machine yet." },
    ],
  };
}

export const routes = {
  "/api/life/finances": finances,
  "/api/life/finances/recurring": recurring,
  "/api/life/finances/signups": signups,
};

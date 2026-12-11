/**
 * The business source's sample (Pulse ISA F67): a whole /api/life/business answer for an install with no company set up.
 * One invented design studio's monthly revenue report, last month by the reader's clock, in the tables /business reads
 * by their columns: the summary, products, accounts, new and returning, deal speed, prices, weeks, industries and the
 * month over month baseline, plus the company profile. Every company, account, product and figure is invented.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
const table = (head: string[], rows: string[][]) =>
  [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

const SUMMARY = table(["Metric", "Value"], [
  ["**Total revenue**", "$48,500"],
  ["**Deals closed**", "14"],
  ["**Unique accounts**", "11"],
  ["**Average deal (by line item)**", "$3,464"],
  ["**Largest single deal**", "$9,800 (studio retainer)"],
  ["**Smallest single deal**", "$1,400 (field guide)"],
]);

const PRODUCTS = table(["Product", "Revenue", "%", "Deals", "Avg", "Range"], [
  ["**Studio Retainer**", "$21,600", "44.5%", "4", "$5,400", "$3,200 – $9,800"],
  ["**Workshop Seats**", "$14,400", "29.7%", "6", "$2,400", "$1,200 – $4,800"],
  ["**Field Guides**", "$8,000", "16.5%", "3", "$2,667", "$1,400 – $3,600"],
  ["**Office Hours**", "$4,500", "9.3%", "1", "$4,500", "$4,500"],
]);

/** The products table with what stood out in the month, as the report's own notes under it. */
const PRODUCT_SECTION = [
  PRODUCTS,
  "",
  "- Studio Retainer: four retainers carried almost half the month, one of them a new account's first.",
  "- Workshop Seats: six sales, the most deals of any product, mostly small teams buying a few seats.",
  "- Field Guides: three guides sold on their own, without a retainer beside them.",
  "- Office Hours: one prepaid block, from a new software account.",
  "- One account bought two products, a retainer beside its workshop seats.",
].join("\n");

const ACCOUNTS = table(["Rank", "Account", "Revenue", "%", "Products", "Type"], [
  ["1", "Quillmoor Labs", "$9,800", "20.2%", "Studio Retainer", "New"],
  ["2", "Bramblefinch Studio", "$7,300", "15.1%", "Studio Retainer (x2), Workshop Seats (x2)", "Returning"],
  ["3", "Ottervale Outfitters", "$6,000", "12.4%", "Studio Retainer", "Returning"],
  ["4", "Lanternhill Clinic", "$4,800", "9.9%", "Workshop Seats", "Returning"],
  ["5", "Saltmarsh Analytics", "$4,500", "9.3%", "Office Hours", "New"],
  ["6", "Copperfern Dental", "$3,600", "7.4%", "Field Guides", "New"],
  ["7", "Tidewell Co-op", "$3,300", "6.8%", "Workshop Seats", "Returning"],
  ["8", "Marrowby Architects", "$3,000", "6.2%", "Field Guides", "Returning"],
  ["9", "Harrowmere Bakery", "$2,700", "5.6%", "Workshop Seats", "New"],
  ["10", "Kestrel Lane School", "$2,100", "4.3%", "Workshop Seats", "Returning"],
  ["11", "Wrenfield Books", "$1,400", "2.9%", "Field Guides", "New"],
]);

const SPLITS = table(["Type", "Accounts", "Revenue", "%", "Avg"], [
  ["**New** (first purchase)", "5", "$22,000", "45.4%", "$4,400"],
  ["**Returning** (bought before)", "6", "$26,500", "54.6%", "$4,417"],
]);

const SPEED = [
  table(["Speed", "Deals", "Revenue", "Accounts"], [
    ["**Fast** (under 14 days)", "5", "$14,000", "Saltmarsh Analytics (6d), Wrenfield Books (8d), Harrowmere Bakery (11d), Kestrel Lane School (12d), Tidewell Co-op (13d)"],
    ["**Typical** (14–45 days)", "7", "$18,700", "Lanternhill Clinic (19d), Copperfern Dental (23d), Marrowby Architects (31d), Bramblefinch Studio (27d x4)"],
    ["**Long** (over 45 days)", "2", "$15,800", "Ottervale Outfitters (52d), Quillmoor Labs (61d)"],
  ]),
  "",
  table(["Metric", "Value"], [["Median cycle", "21 days"], ["Fastest close", "6 days"], ["Longest close", "61 days"]]),
  "",
  "- Returning accounts closed in half the time new ones took.",
  "- Every fast deal was a single product bought at its list price.",
  "- Both long deals were first retainers that began with a scoping call.",
  "- The median deal closed in three weeks, about a week faster than the month before.",
].join("\n");

const PRICING = [
  "### Studio Retainer",
  "",
  table(["Account", "Price", "vs list"], [
    ["Quillmoor Labs", "$9,800", "0%"],
    ["Ottervale Outfitters", "$6,000", "-8% (annual prepay)"],
    ["Bramblefinch Studio", "$3,200", "-12% (second retainer)"],
  ]),
  "",
  "### Workshop Seats",
  "",
  table(["Account", "Price", "vs list"], [
    ["Lanternhill Clinic", "$4,800", "0%"],
    ["Tidewell Co-op", "$3,300", "-5% (co-op rate)"],
    ["Harrowmere Bakery", "$2,700", "0%"],
  ]),
].join("\n");

const SEGMENTS = table(["Industry", "Accounts", "Revenue", "%"], [
  ["**Software**", "Quillmoor Labs, Saltmarsh Analytics", "$14,300", "29.5%"],
  ["**Retail**", "Ottervale Outfitters, Tidewell Co-op, Wrenfield Books", "$10,700", "22.1%"],
  ["**Design**", "Bramblefinch Studio, Marrowby Architects", "$10,300", "21.2%"],
  ["**Health**", "Lanternhill Clinic, Copperfern Dental", "$8,400", "17.3%"],
  ["**Food & education**", "Harrowmere Bakery, Kestrel Lane School", "$4,800", "9.9%"],
]);

const BASELINE = table(["Metric", "Last month", "This month", "Change"], [
  ["Total revenue", "$41,200", "$48,500", "+17.7%"],
  ["Deals closed", "12", "14", "+16.7%"],
  ["Unique accounts", "10", "11", "+10.0%"],
  ["Average deal", "$3,433", "$3,464", "+0.9%"],
]);

function business(now: Date): Record<string, unknown> {
  const month = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const m = MONTHS[month.getMonth()]!;
  const last = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const span = (a: number, b: number) => `${m} ${a}–${b}`;
  const WEEKS = table(["Week", "Dates", "Revenue", "Cumulative"], [
    ["Week 1", span(1, 7), "$9,200", "$9,200"],
    ["Week 2", span(8, 14), "$12,400", "$21,600"],
    ["Week 3", span(15, 21), "$7,800", "$29,400"],
    ["Week 4", span(22, 28), "$13,600", "$43,000"],
    ["Week 5", span(29, last), "$5,500", "$48,500"],
  ]);
  const sections = [
    { heading: "Summary", body: SUMMARY },
    { heading: "Revenue by Product", body: PRODUCT_SECTION },
    { heading: "Top Accounts", body: ACCOUNTS },
    { heading: "New vs Returning", body: SPLITS },
    { heading: "Deal Speed", body: SPEED },
    { heading: "Pricing", body: PRICING },
    { heading: "Weekly Revenue", body: WEEKS },
    { heading: "Revenue by Industry", body: SEGMENTS },
    { heading: "Month over Month", body: BASELINE },
  ];
  return {
    latestRevenueReport: `${month.getFullYear()}-${pad(month.getMonth() + 1)}.md`,
    revenueSummary: SUMMARY,
    revenueByProduct: PRODUCT_SECTION,
    revenueAllSections: sections,
    companyOverview: [
      {
        heading: "Company",
        body: [
          "- Legal name: Fieldnote Studio LLC",
          "- What it does: Design research and product workshops for small teams",
          "- Team: Four people, fully remote",
          "- Primary revenue source: Retainers and workshop seats",
          "- Fiscal year: Calendar year",
        ].join("\n"),
      },
    ],
    businessOverview: [
      { heading: "What this folder holds", body: ["- Monthly revenue reports", "- Client agreements", "- Pricing sheet", "- Formation documents"].join("\n") },
    ],
  };
}

export const routes = {
  "/api/life/business": business,
};

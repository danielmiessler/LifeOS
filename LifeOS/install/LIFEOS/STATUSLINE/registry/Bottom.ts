import type { Section } from "../Registry.ts";
import { renderUsage, renderUsageCollapsed } from "../sections/Usage";
import { renderCodex } from "../sections/Codex";
import { renderMoney } from "../sections/Money";
import { renderAccount } from "../sections/Account";
import { renderCosmos } from "../sections/Cosmos";
import { renderQuote } from "../sections/Quote";

const usageInputs = ["stdin.rate_limits", "usage.json", "codex-usage.json", "local-hosts.json", "fleet-hosts.json", "fleet-load.json", "fleet-activity.json", "wake:MEMORY/STATE/fleet/use/all.wake", "antigravity-quota.json", "payment-env", "accounts-usage.json", "pool-served.json", "claude.json"];

/**
 * Rows from the usage meters through the quote, in frame order. Owned by the bottom lane.
 */
export const bottomSections: readonly Section[] = [
  { id: "usage", priority: 30, inputs: usageInputs, ttl: 21600, render: renderUsage, fallback: renderUsageCollapsed },
  { id: "codex", priority: 30, inputs: ["codex-usage.json", "local-hosts.json", "fleet-hosts.json", "fleet-load.json", "fleet-activity.json", "antigravity-quota.json", "usage.json", "payment-env", "accounts-usage.json"], ttl: 21600, render: renderCodex },
  { id: "money", priority: 30, inputs: ["usage.json", "codex-usage.json", "local-hosts.json", "fleet-hosts.json", "fleet-load.json", "fleet-activity.json", "antigravity-quota.json", "overage-summary.json", "openai-cost.json", "anthropic-cost.jsonl", "vendor-costs.jsonl", "accounts-usage.json", "stdin.cost"], ttl: 0, render: renderMoney },
  { id: "account", priority: 30, inputs: ["claude.json", "usage.json", "codex-usage.json", "local-hosts.json", "fleet-hosts.json", "fleet-load.json", "fleet-activity.json", "antigravity-quota.json", "accounts-usage.json"], ttl: 3600, render: renderAccount },
  { id: "cosmos", priority: 20, inputs: ["cosmos-line.txt"], ttl: "mtime", render: renderCosmos },
  { id: "quote", priority: 10, inputs: ["USER/PRINCIPAL/Quotes.txt", "clock"], ttl: 60, render: renderQuote },
];

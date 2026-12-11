"use client";

// The goals section's pointer to Campaigns (Pulse ISA ISC-882): how many goal campaigns are behind pace, as one line that
// links to /campaigns, where who is behind actually shows. It reads the same /api/campaigns route the Campaigns page reads
// and counts the same way (a campaign whose pace.on_pace is false). No campaign behind: nothing drawn. The feed errors,
// has not answered yet, or answers in a shape it does not know: nothing drawn either, so TELOS never shows a wrong count.
// The feed is read only when the daemon's module map says Campaigns is on; an install without it makes no request.
import Link from "next/link";
import { useApi } from "@/lib/api";

/** Campaigns behind pace in an /api/campaigns answer; null when the answer is an error or not that shape. Pure. */
export function behindCount(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const d = data as { campaigns?: unknown; error?: unknown };
  if (d.error || !Array.isArray(d.campaigns)) return null;
  let behind = 0;
  for (const c of d.campaigns) {
    if (!c || typeof c !== "object") return null;
    const pace = (c as { pace?: unknown }).pace;
    if (pace && typeof pace === "object" && (pace as { on_pace?: unknown }).on_pace === false) behind++;
  }
  return behind;
}

/** The line itself, from a count: nothing for none or an unknown count. Pure. */
export function CampaignsBehindLine({ count }: { count: number | null }) {
  if (!count) return null;
  const words = count + " goal campaign" + (count === 1 ? "" : "s") + " behind pace";
  // One line: 13 px on a phone (about 40 characters fit the goals column at 390), 14 px from sm up.
  return (
    <p data-campaigns-behind className="text-[13px] sm:text-[14px]" style={{ margin: "0 0 12px", lineHeight: "20px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={words + ". Open Campaigns."}>
      <Link href="/campaigns" style={{ color: "var(--ash)", textDecoration: "none" }}>
        <span aria-hidden style={{ display: "inline-block", width: 7, height: 7, borderRadius: 999, background: "var(--warn)", marginRight: 8, verticalAlign: "middle" }} />
        <span style={{ color: "var(--warn)", fontFamily: "var(--mono)", fontWeight: 600 }}>{count}</span>
        {" goal campaign" + (count === 1 ? "" : "s") + " behind pace · "}
        <span style={{ color: "var(--halo)", fontWeight: 600 }}>Campaigns →</span>
      </Link>
    </p>
  );
}

/** Reads /api/campaigns and draws the line; quiet on any failure. An install whose module map does not carry Campaigns never asks. */
export function CampaignsBehind() {
  const present = useApi<{ modules?: Record<string, boolean> } | null>("/api/config/modules").data?.modules?.campaigns === true;
  const { data, isError } = useApi<unknown>(present ? "/api/campaigns" : null, { refetchInterval: 60_000 });
  return <CampaignsBehindLine count={isError ? null : behindCount(data)} />;
}

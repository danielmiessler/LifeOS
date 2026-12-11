"use client";

import { useState } from "react";
import { useApi } from "@/lib/api";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { own } from "@/lib/samples";

// Global Achilles security-work banner. Shows at the top of every Pulse page
// whenever the vulnerability registry holds an OPEN critical or high entry —
// i.e. there is real security work to be done. It clears when the entry is
// closed (remediated / accepted / false_positive) through the Achilles CLI,
// never through a browser-local dismiss: the registry is the state.
// It is the one security strip; /api/synapse/ack stays live.
//
// On an install that has recorded nothing and never run an audit, the dashboard lays the shipped sample over the
// answer (Pulse ISA F67). The strip is an alarm, and an invented alarm on every page reads as a real one (and repeats a
// setup action beside each page's own), so it draws only the reader's own answer: a healthy sample install shows no
// strip, as a healthy real one does. The sampled findings stay on /achilles, under that page's mark.

interface BannerItem { id: string; title: string; severity: string; work_issue: number | null }
export interface BannerData { alert: boolean; open_critical: number; open_high: number; items: BannerItem[] }

export default function AchillesBanner() {
  // On any error the query keeps its last good data (or none), so the banner stays hidden or as it was.
  // With the Achilles module switched off there is no backend to poll, so the banner never asks.
  const isEnabled = useEnabledModules();
  const { data } = useApi<BannerData>(isEnabled({ module: "achilles" }) ? ACHILLES_BANNER : null, { refetchInterval: 60_000 });
  return <BannerStrip data={own(data)} />;
}

/** The banner's route, shared with the header's Security colour so both read one query. */
export const ACHILLES_BANNER = "/api/achilles/banner";

/** The strip for the reader's own banner answer; nothing when nothing open needs work. */
export function BannerStrip({ data: given }: { data: BannerData | null }) {
  const [open, setOpen] = useState(false);
  const data = own(given);
  if (!data?.alert) return null;
  // Halo alarm strip: flare is the alarm colour, so the strip is a flare hairline with a flare notch; the words stay
  // halo so they read.
  const tone = "var(--flare)";
  return (
    <div data-achilles-banner="alert" style={{ background: `linear-gradient(90deg, color-mix(in srgb, ${tone} 16%, transparent), color-mix(in srgb, ${tone} 5%, transparent) 70%)`, color: "var(--halo)", borderBottom: `1px solid color-mix(in srgb, ${tone} 45%, transparent)` }}>
      <div className="max-w-[1920px] mx-auto px-4 sm:px-8" style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 14px" }}>
          <button
            onClick={() => setOpen((v) => !v)}
            className="font-sans"
            style={{ background: "none", border: "none", color: "var(--halo)", cursor: "pointer", flex: "1 1 320px", minWidth: 0, textAlign: "left", padding: 0, display: "flex", alignItems: "center", gap: 10, fontSize: 14, fontWeight: 600, letterSpacing: "0.01em" }}
          >
            <span aria-hidden className="halo-alarm" style={{ flex: "none", width: 14, height: 3, background: tone, borderRadius: 1 }} />
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <span style={{ color: tone }}>Achilles</span>: <span className="font-mono">{data.items.length}</span> open {data.items.length === 1 ? "vulnerability" : "vulnerabilities"} (critical/high)
              {data.items[0] ? ` — ${data.items[0].title}` : ""}
              {data.items.length > 1 ? ` +${data.items.length - 1} more` : ""}
            </span>
            <span className="font-mono" style={{ marginLeft: "auto", fontSize: 12, color: "var(--ash)", flex: "none" }}>{open ? "hide ▲" : "review ▼"}</span>
          </button>
        </div>
        {open && (
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            {data.items.map((it) => (
              <div key={it.id} style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                <span className="font-mono" style={{ fontWeight: 500, flex: "none", color: "var(--halo)" }}>{it.id}</span>
                <span className="font-mono" style={{ fontSize: 12, flex: "none", color: it.severity === "critical" || it.severity === "high" ? "var(--flare)" : "var(--ash)" }}>{it.severity}</span>
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--bone)" }}>{it.title}</span>
                <a href="/achilles" style={{ color: "var(--halo)", textDecoration: "underline", textUnderlineOffset: 3, flex: "none" }}>open Achilles →</a>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

"use client";

// The shell's answer for a page whose module is switched off or whose files this install does not carry: a designed
// page saying what the page is for, how to turn it on, and where to go meanwhile, in place of a page body that would
// draw empty cards or sit on a loader. The nav and the palette already leave such a page out (useEnabledModules); this
// covers the page's direct address.
//
// The map comes from /api/config/modules and the page-to-module link from the nav manifest. Like the nav it fails
// open: until the answer lands, and if it never does, the page draws as usual.
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowRight, ClipboardCopy, PowerOff, Search, type LucideIcon } from "lucide-react";
import { useApi } from "@/lib/api";
import { aliasLabel, currentNavItem, moduleForPath, navGroups, navLabel, type NavItem } from "@/lib/palette/nav-manifest";
import { openPalette } from "@/lib/palette/events";
import { PageHeader, PageShell, Panel } from "@/components/ui/chrome";

/** The page's label when its module is switched off in this modules map, else undefined. */
export function offModuleLabel(pathname: string, modules: Record<string, boolean> | null | undefined): string | undefined {
  const hit = moduleForPath(pathname);
  return hit && modules?.[hit.module] === false ? hit.label : undefined;
}

/** Why a module reads off, as /api/config/modules reports it beside the on/off map (public issue #3303). */
export type ModuleOffReason = "config" | "backend-missing" | "startup-error";

/** The reported reason for this page's module, or undefined when the answer carries none (an older Pulse, an unknown value). */
export function offModuleReason(pathname: string, reasons: Record<string, unknown> | null | undefined): ModuleOffReason | undefined {
  const hit = moduleForPath(pathname);
  const reason = hit ? reasons?.[hit.module] : undefined;
  return reason === "config" || reason === "backend-missing" || reason === "startup-error" ? reason : undefined;
}

/** The heading and the plain sentence the switched-off page states for each reason; no reason keeps the general wording. */
export function offReasonCopy(label: string, reason: ModuleOffReason | undefined): { heading: string; body: string } {
  switch (reason) {
    case "config":
      return {
        heading: `${label} is switched off here`,
        body: "Nothing is wrong. This page is switched off in this install's Pulse settings, so it stays out of the menus. Everything else in Pulse works as usual, and the page fills in from your own data as soon as it is turned on.",
      };
    case "backend-missing":
      return {
        heading: `${label} is not part of this install`,
        body: "This page is switched on, but this install does not have the files or tool it reads from, so Pulse leaves it off and out of the menus. Everything else in Pulse works as usual, and the page fills in once what it needs is installed.",
      };
    case "startup-error":
      return {
        heading: `${label} did not start`,
        body: "This page is switched on, but it failed to start the last time Pulse started, so Pulse left it off and out of the menus. Pulse's log says what went wrong. Everything else in Pulse works as usual.",
      };
    default:
      return {
        heading: `${label} is not part of this install`,
        body: "Nothing is wrong. This page is simply not switched on here, so it stays out of the menus. Everything else in Pulse works as usual, and the page fills in from your own data as soon as it is turned on.",
      };
  }
}

/** The prompt that asks the reader's assistant to turn a page on: the technical steps live here, never in the page's words. */
export function turnOnPrompt(label: string): string {
  return `Turn on the ${label} page in Pulse for me: switch its module on in Pulse's settings (the [modules] table in PULSE.toml), install anything the page needs, restart Pulse, and tell me when ${label} is ready.`;
}

/** Up to six other pages in the same nav group that this install has on, to go to meanwhile. */
export function siblingPages(pathname: string, modules: Record<string, boolean> | null | undefined): NavItem[] {
  const here = currentNavItem(pathname);
  if (!here) return [];
  const group = navGroups.find((g) => g.items.some((i) => i.href === here.href));
  if (!group) return [];
  return group.items.filter((i) => i.href !== here.href && !(i.module && modules?.[i.module] === false)).slice(0, 6);
}

type CopyState = "idle" | "copied" | "manual";

/** A button that copies a prompt for the reader's assistant; where the browser blocks the clipboard, the prompt shows as selectable text. */
export function CopyPrompt({ prompt }: { prompt: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const copy = async () => {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(prompt);
      setState("copied");
    } catch {
      setState("manual");
    }
  };
  return (
    <div className="flex flex-col items-start gap-2 min-w-0">
      <button
        type="button"
        onClick={copy}
        title={prompt}
        data-module-on-prompt=""
        className="inline-flex items-center gap-2 min-h-[40px] rounded-md border border-[color:var(--line-2)] px-3.5 text-[14px] font-semibold text-halo hover:border-[color:var(--line-3)] hover:bg-surface-2 transition-colors"
      >
        <ClipboardCopy className="w-4 h-4 shrink-0" strokeWidth={1.6} aria-hidden />
        {/* One line at every width: the long label wrapped "assistant" alone onto a second line at 390 (Pulse ISA F67, wave 9). */}
        <span className="whitespace-nowrap sm:hidden">Copy assistant prompt</span>
        <span className="whitespace-nowrap max-sm:hidden">Copy the prompt for your assistant</span>
      </button>
      {state === "copied" && <span role="status" className="text-[13px] text-pewter">Copied. Paste it into your assistant.</span>}
      {state === "manual" && (
        <span role="status" className="flex flex-col gap-1 w-full min-w-0 text-[13px] text-pewter">
          Copy this into your assistant:
          <code className="select-all whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[color:var(--line-1)] px-2 py-1 font-mono text-[12px] text-bone">{prompt}</code>
        </span>
      )}
    </div>
  );
}

/** One numbered step of a designed help panel (the switched-off and not-found pages). */
export function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 gap-y-1.5">
      <span aria-hidden className="row-span-2 mt-0.5 inline-flex items-center justify-center w-7 h-7 rounded-full border border-[color:var(--line-2)] font-mono text-[12.5px] text-ash">{n}</span>
      <span className="text-[15px] font-semibold text-halo leading-snug">{title}</span>
      <div className="text-[14px] text-ash leading-relaxed min-w-0">{children}</div>
    </li>
  );
}

/**
 * The page a link was followed from, when an old address hands over to this one with ?from=<segment>: its label from the
 * nav manifest, or undefined for a segment the manifest does not know (nothing the address spells is drawn as given). Pure.
 */
export function followedFrom(search: string, label: string): string | undefined {
  const from = new URLSearchParams(search).get("from");
  if (!from || !/^[a-z0-9-]+$/.test(from)) return undefined;
  const hit = aliasLabel("/" + from) ?? moduleForPath("/" + from)?.label ?? currentNavItem("/" + from)?.label;
  const name = hit ? navLabel(hit) : undefined;
  return name && name !== label ? name : undefined;
}

export function ModuleOff({ label, icon, description, siblings = [], from, reason }: { label: string; icon?: LucideIcon; description?: string; siblings?: NavItem[]; from?: string; reason?: ModuleOffReason }) {
  const copy = offReasonCopy(label, reason);
  return (
    <PageShell>
      <div data-module-off="" className="flex flex-col gap-8 min-w-0">
        <PageHeader icon={icon} title={label} subtitle={description ? `${description}.` : undefined} />
        {from && (
          <p data-followed-from="" className="-mt-4 text-[14px] leading-snug text-ash">
            You followed a link to {from}, which is part of {label}.
          </p>
        )}
        {/* The two cards stand the same height side by side (Pulse ISA F67, wave 9). */}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-6 items-stretch">
          <Panel variant="crystal" className="flex flex-col gap-4 min-w-0 h-full">
            {/* Sentence case, like the not-found page's badge: Halo has no all-caps eyebrows (Pulse ISA F67, wave 9 round 2). */}
            <span className="inline-flex items-center gap-2 self-start rounded-full border border-[color:var(--line-2)] px-2.5 py-0.5 text-[12.5px] font-semibold text-ash">
              <PowerOff className="w-3.5 h-3.5" strokeWidth={1.6} aria-hidden />
              Switched off
            </span>
            <h2 className="text-[22px] leading-snug font-normal text-halo">{copy.heading}</h2>
            <p data-module-off-reason={reason ?? ""} className="text-[15px] leading-relaxed text-ash max-w-[60ch]">
              {copy.body}
            </p>
          </Panel>
          <Panel variant="crystal" className="flex flex-col gap-4 min-w-0 h-full">
            <h2 className="text-[17px] font-bold text-halo">How to turn it on</h2>
            <ol className="flex flex-col gap-4">
              <Step n={1} title="Ask your assistant">
                <p className="mb-2.5">It switches the page on, installs anything the page needs and restarts Pulse.</p>
                <CopyPrompt prompt={turnOnPrompt(label)} />
              </Step>
              <Step n={2} title="Come back here">
                <p>Reload this page once Pulse is back. {label} then shows up in the menus too.</p>
              </Step>
            </ol>
          </Panel>
        </div>
        <section className="flex flex-col gap-3 min-w-0" aria-label="Meanwhile">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
            <h2 className="text-[17px] font-bold text-halo">Meanwhile</h2>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[14px] font-semibold">
              <Link href="/today" className="inline-flex items-center gap-1.5 text-halo underline underline-offset-4">Back to Today <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.8} aria-hidden /></Link>
              <button type="button" onClick={() => openPalette("pages")} className="inline-flex items-center gap-1.5 text-ash hover:text-halo">
                <Search className="w-3.5 h-3.5" strokeWidth={1.8} aria-hidden /> Find another page
              </button>
            </div>
          </div>
          {siblings.length > 0 && (
            <ul className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
              {siblings.map((s) => {
                const Icon = s.icon;
                return (
                  <li key={s.href} className="min-w-0">
                    <Link href={s.href} className="glass glass-hover rounded-lg flex items-start gap-3 p-4 min-w-0 h-full">
                      <Icon className="w-5 h-5 mt-0.5 shrink-0 text-pewter" strokeWidth={1.6} aria-hidden />
                      <span className="flex flex-col min-w-0">
                        <span className="text-[15px] font-semibold text-halo">{navLabel(s.label)}</span>
                        <span className="text-[13.5px] text-ash leading-snug">{s.description}</span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </PageShell>
  );
}

export function ModuleGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  const { data } = useApi<{ modules?: Record<string, boolean>; reasons?: Record<string, unknown> } | null>("/api/config/modules");
  const label = offModuleLabel(pathname, data?.modules);
  // Read after mount: the static export has no query string at build time.
  const [search, setSearch] = useState("");
  useEffect(() => setSearch(window.location.search), [pathname]);
  if (!label) return <>{children}</>;
  const item = currentNavItem(pathname);
  return <ModuleOff label={label} icon={item?.icon} description={item?.description} siblings={siblingPages(pathname, data?.modules)} from={followedFrom(search, label)} reason={offModuleReason(pathname, data?.reasons)} />;
}

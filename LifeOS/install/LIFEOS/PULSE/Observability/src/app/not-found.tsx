"use client";

// The dashboard's not-found page (Pulse ISA F67, ISC-1324, ISC-1334): an address Pulse has no page for draws inside the
// usual chrome, says plainly that nothing is broken, and offers the ways onward: home, a page search, a prompt that has
// the reader's assistant list and turn on pages, and the pages this install does have. It never names the address or a
// page the install does not carry (a withheld page lands here on a payload install), and it marks itself so the header
// titles it as missing too. A page whose module is off never reaches here: the layout's ModuleGate answers that address
// with its own "not part of this install" page.
import Link from "next/link";
import { ArrowRight, Compass, MapPinOff, Search } from "lucide-react";
import { PageHeader, PageShell, Panel } from "@/components/ui/chrome";
import { CopyPrompt, Step } from "@/components/ModuleGate";
import { navGroups, navLabel } from "@/lib/palette/nav-manifest";
import { openPalette } from "@/lib/palette/events";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { useMarkMissingPage } from "@/lib/missing-page";

/** Pages shown per group: enough to find the way, few enough to read at a glance. */
const PER_GROUP = 3;

/** What the reader's assistant is asked to do: show the install's pages and turn one on, with no address named. */
export const FIND_PAGE_PROMPT =
  "In Pulse I opened an address that is not a page in my install. List the pages my Pulse has, say which ones are switched off and what each one is for, and turn on any I ask for.";

export default function NotFound() {
  useMarkMissingPage();
  const isEnabled = useEnabledModules();
  const groups = navGroups
    .map((g) => ({ ...g, items: g.items.filter(isEnabled).slice(0, PER_GROUP) }))
    .filter((g) => g.items.length > 0);
  return (
    <PageShell>
      <div data-not-found="" className="flex flex-col gap-8 min-w-0">
        <PageHeader icon={Compass} title="No page here" subtitle="Nothing is broken. This address is not a page in this install, and everything else in Pulse works as usual." />
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-6 items-stretch">
          <Panel variant="crystal" className="flex flex-col gap-4 min-w-0 h-full">
            <span className="inline-flex items-center gap-2 self-start rounded-full border border-[color:var(--line-2)] px-2.5 py-0.5 text-[12.5px] font-semibold text-ash">
              <MapPinOff className="w-3.5 h-3.5" strokeWidth={1.6} aria-hidden />
              Not in this install
            </span>
            <h2 className="text-[22px] leading-snug font-normal text-halo">This address is not a Pulse page</h2>
            <p className="text-[15px] leading-relaxed text-ash max-w-[60ch]">
              Pages can move between versions, and some pages are part of an install only once they are turned on. The menus
              above list every page this install has, and each one fills in from your own data as you set it up.
            </p>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-3 text-[14px] font-semibold">
              <Link href="/" className="inline-flex items-center gap-1.5 min-h-[40px] rounded-md border border-[color:var(--line-3)] bg-[color:var(--surface-3)] px-3.5 text-halo hover:border-[color:var(--halo)] transition-colors">
                Back to Pulse home <ArrowRight className="w-3.5 h-3.5" strokeWidth={1.8} aria-hidden />
              </Link>
            </div>
          </Panel>
          <Panel variant="crystal" className="flex flex-col gap-4 min-w-0 h-full">
            <h2 className="text-[17px] font-bold text-halo">Looking for something?</h2>
            <ol className="flex flex-col gap-4">
              <Step n={1} title="Search the pages">
                <p className="mb-2.5">Type a word for what you wanted, and Pulse lists the pages that match.</p>
                <button type="button" onClick={() => openPalette("pages")} className="inline-flex items-center gap-2 min-h-[40px] rounded-md border border-[color:var(--line-2)] px-3.5 text-[14px] font-semibold text-halo hover:border-[color:var(--line-3)] hover:bg-surface-2 transition-colors">
                  <Search className="w-4 h-4 shrink-0" strokeWidth={1.6} aria-hidden /> Find a page
                </button>
              </Step>
              <Step n={2} title="Ask your assistant">
                <p className="mb-2.5">It lists the pages your Pulse has, says which are switched off, and turns on any you want.</p>
                <CopyPrompt prompt={FIND_PAGE_PROMPT} />
              </Step>
            </ol>
          </Panel>
        </div>
        {groups.length > 0 && (
          <section className="flex flex-col gap-3 min-w-0" aria-label="Pages in Pulse">
            <h2 className="text-[17px] font-bold text-halo">Where to go instead</h2>
            <ul className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
              {groups.map((g) => {
                const GroupIcon = g.icon;
                return (
                  <li key={g.id} className="min-w-0">
                    <Panel variant="crystal" className="flex flex-col gap-3 min-w-0 h-full">
                      <span className="flex flex-col gap-0.5 min-w-0">
                        <span className="flex items-center gap-2 min-w-0">
                          <GroupIcon className="w-4 h-4 shrink-0" style={{ color: g.accent }} strokeWidth={1.7} aria-hidden />
                          <span className="text-[15px] font-semibold text-halo">{g.label}</span>
                        </span>
                        <span className="text-[13px] text-pewter leading-snug">{g.blurb}</span>
                      </span>
                      <ul className="flex flex-col gap-1.5 min-w-0">
                        {g.items.map((item) => {
                          const Icon = item.icon;
                          return (
                            <li key={item.href} className="min-w-0">
                              <Link href={item.href} className="flex items-start gap-2.5 rounded-md px-2 py-1.5 -mx-2 min-w-0 hover:bg-[color:var(--surface-3)]">
                                <Icon className="w-4 h-4 mt-0.5 shrink-0 text-pewter" strokeWidth={1.6} aria-hidden />
                                <span className="flex flex-col min-w-0">
                                  <span className="text-[14px] font-semibold text-halo">{navLabel(item.label)}</span>
                                  <span className="text-[13px] text-ash leading-snug">{item.description}</span>
                                </span>
                              </Link>
                            </li>
                          );
                        })}
                      </ul>
                    </Panel>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </PageShell>
  );
}

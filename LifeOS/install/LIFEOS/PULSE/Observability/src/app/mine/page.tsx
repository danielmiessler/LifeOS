"use client";
// One of the principal's own pages (LIFEOS/USER/PULSE/pages) shown inside Pulse (Pulse ISA ISC-1342). Pulse draws this
// shell at the page's own address, /<slug>, so the slug comes from the address; /mine?p=<slug> is kept for a slug a
// dashboard page already holds, and /mine alone lists the pages. The page is served at /p/<slug>; one with a .ts
// builder is rebuilt on each view, so a reload shows what is true now.
import { Suspense } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { LayoutGrid } from "lucide-react";
import { PageShell, PageHeader, Panel } from "@/components/ui/chrome";
import { useApi } from "@/lib/api";

type Personal = { pages: { slug: string; title: string; href: string; built: boolean; nav: string | null }[] };
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

function Mine() {
  const pathname = usePathname();
  const query = useSearchParams().get("p");
  const seg = pathname.split("/")[1] ?? "";
  const slug = seg && seg !== "mine" ? seg : (query ?? "");
  const { data } = useApi<Personal>("/api/personal-pages");
  const page = data?.pages.find((p) => p.slug === slug);
  if (!SLUG.test(slug)) {
    return (
      <PageShell>
        <PageHeader title="Your pages" subtitle="Pages you keep in LIFEOS/USER/PULSE/pages." icon={LayoutGrid} />
        <Panel>
          <ul className="space-y-2">
            {(data?.pages ?? []).map((p) => (
              <li key={p.slug}><a className="text-ink-1 hover:text-accent-blue font-semibold" href={p.href}>{p.title}</a></li>
            ))}
            {data && data.pages.length === 0 && <li className="text-ink-3">No pages yet.</li>}
          </ul>
        </Panel>
      </PageShell>
    );
  }
  return (
    <PageShell fullBleed>
      <iframe title={page?.title ?? slug} src={"/p/" + slug} className="w-full flex-1 min-h-[calc(100vh-8rem)] border-0 bg-ground" />
    </PageShell>
  );
}

export default function MinePage() {
  return (
    <Suspense fallback={null}>
      <Mine />
    </Suspense>
  );
}

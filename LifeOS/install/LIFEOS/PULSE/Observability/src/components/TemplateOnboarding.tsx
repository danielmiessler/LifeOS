"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { Sparkles, MessageSquare, FolderOpen, X } from "lucide-react";
import { useApi } from "@/lib/api";
import { offModuleLabel } from "@/components/ModuleGate";
import { usePageMissing } from "@/lib/missing-page";

interface OnboardingState {
  templateMode: boolean;
  daName: string;
  interviewCommand: string;
}

const DISMISSED_KEY = "lifeos:template-onboarding:dismissed";

/**
 * Pages that read this machine or the shipped install, never a template: they show the reader's real data from the first
 * boot (Pulse ISA F67, ISC-1331), so the template banner over them read as a contradiction (wave 9 /watcher).
 */
export const MACHINE_PAGES: readonly string[] = ["/watcher", "/workflows", "/skills", "/hooks"];

/**
 * Whether the template banner stands over this page. It holds no template content on a page that reads this machine, on
 * a switched-off page, or on the not-found page, so there it stays away (Pulse ISA F67, wave 9). Pure.
 */
export function templateBannerFits(pathname: string, modules: Record<string, boolean> | null | undefined, missing: boolean): boolean {
  if (missing) return false;
  if (MACHINE_PAGES.some((p) => pathname === p || pathname.startsWith(p + "/"))) return false;
  return !offModuleLabel(pathname, modules);
}

export default function TemplateOnboarding() {
  const { data } = useApi<OnboardingState | null>("/api/onboarding/state");
  const state = data ?? null;
  const pathname = usePathname() ?? "/";
  const missing = usePageMissing();
  const { data: config } = useApi<{ modules?: Record<string, boolean> } | null>("/api/config/modules");
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined" && window.sessionStorage.getItem(DISMISSED_KEY) === "1") {
      setDismissed(true);
    }
  }, []);

  if (!state || !state.templateMode || dismissed || !templateBannerFits(pathname, config?.modules, missing)) return null;

  const handleDismiss = () => {
    window.sessionStorage.setItem(DISMISSED_KEY, "1");
    setDismissed(true);
  };

  const daName = state.daName || "your DA";
  const cmd = state.interviewCommand || "/interview";

  return (
    <div className="border-b border-[color:var(--line-2)] bg-surface-1 backdrop-blur-md">
      <div className="max-w-[1920px] mx-auto px-4 sm:px-8 py-3">
        <div className="flex items-start gap-3">
          <div className="mt-1 shrink-0">
            <Sparkles className="w-4 h-4 text-halo" strokeWidth={1.6} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[15px] font-bold text-halo">
                You're looking at template content.
              </span>
              <span className="text-[14px] text-ash">
                This is what Pulse looks like before you've made it yours.
              </span>
            </div>
            {/* Each hint is one run of inline text. A flex row here would make
                every bare text node its own flex item, and at narrow widths those
                items shrink and wrap word by word into separate columns. */}
            <div className="mt-1.5 flex flex-wrap gap-x-5 gap-y-1.5 text-[13px] text-ash">
              <p className="min-w-0">
                <MessageSquare className="inline-block w-3.5 h-3.5 mr-1.5 align-[-2px] text-pewter" />
                Talk to <span className="text-halo font-semibold">{daName}</span> — run{" "}
                <code className="px-1.5 py-0.5 rounded-[3px] border border-[color:var(--line-1)] text-halo text-[12.5px] font-mono whitespace-nowrap">
                  {cmd}
                </code>{" "}
                to walk through your TELOS, identity, goals, and projects.
              </p>
              <p className="min-w-0">
                <FolderOpen className="inline-block w-3.5 h-3.5 mr-1.5 align-[-2px] text-pewter" />
                Or edit{" "}
                <code className="px-1.5 py-0.5 rounded-[3px] border border-[color:var(--line-1)] text-halo text-[12.5px] font-mono whitespace-nowrap">
                  ~/.claude/LIFEOS/USER/
                </code>{" "}
                directly.
              </p>
            </div>
          </div>
          <button
            onClick={handleDismiss}
            aria-label="Hide for this session"
            className="shrink-0 rounded-md text-pewter hover:text-halo p-1.5 transition-colors"
            title="Hide for this session — banner returns until you customize your USER/ files"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}

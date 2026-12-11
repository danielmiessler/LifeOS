"use client";

import { useApi } from "@/lib/api";

/**
 * True while Pulse draws the shipped template: the flag the "template content" banner reads (templateMode from
 * /api/onboarding/state). While it is on, sample rows (dimensions, accounts) are placeholders, none of them the reader's own.
 * The flag only quiets sample content, so an unreadable answer reads as "not the template" and changes nothing.
 */
export function useTemplateMode(): boolean {
  const { data } = useApi<{ templateMode?: boolean } | null>("/api/onboarding/state", { retry: false });
  return data?.templateMode === true;
}

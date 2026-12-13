"use client";
import { useCallback } from "react";
import { useApi } from "@/lib/api";
import { PRIVATE_MODULES } from "../../../lib/private-modules";

/**
 * Whether a nav entry shows under this module map. With a map, an entry its module reads false for is hidden. With no map
 * yet (or none ever, when the request fails or the daemon predates it), every entry shows except one backed by a private
 * module, which no public install carries (public issue #3301). Pure, so the desktop shell and the tests share it.
 */
export function moduleEntryVisible(item: { module?: string }, modules: Record<string, boolean> | null | undefined): boolean {
  if (!item.module) return true;
  if (!modules) return !PRIVATE_MODULES.has(item.module);
  return modules[item.module] !== false;
}

/**
 * Reads the resolved PULSE.toml [modules] map from the daemon and returns a
 * predicate for filtering nav entries.
 *
 * Fails open on purpose. Until the fetch lands — and permanently if it errors,
 * or if the daemon predates /api/config/modules — every entry stays visible,
 * except one backed by a private module (moduleEntryVisible, public issue #3301):
 * those wait for the map, because a public install never has them. A dashboard
 * briefly showing a tab it will hide a moment later is a much smaller problem
 * than a nav that empties itself because one request failed.
 *
 * ported from public PR #1749, @elhoim
 */
export function useEnabledModules(): (item: { module?: string }) => boolean {
  const { data } = useApi<{ modules?: Record<string, boolean> } | null>("/api/config/modules");
  const modules = data?.modules ?? null;

  // Stable identity while `modules` is unchanged, so callers can memoise the
  // filtered list on this predicate instead of rebuilding it every render.
  return useCallback(
    (item: { module?: string }) => moduleEntryVisible(item, modules),
    [modules],
  );
}

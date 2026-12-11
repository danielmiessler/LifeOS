"use client";

/**
 * The camera pictures: a live frame per camera and a detection's snapshot or clip. Every route that serves a picture
 * needs the `x-pulse-camera-preview` header, which an <img src> cannot send, so a picture is fetched with the header and
 * drawn from an object URL. Shared by the /house camera wall and Today's House card (Pulse ISA F69), one copy.
 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiFetch, apiKey } from "@/lib/api";

export interface Frame { id: string; capturedAt: string; image: string }

export function useFrame(id: string | null, enabled: boolean) {
  return useQuery<Frame, Error>({
    queryKey: apiKey(`/api/homesecurity/frame?id=${id}`),
    queryFn: ({ signal }) => apiFetch<Frame>(`/api/homesecurity/frame?id=${encodeURIComponent(id ?? "")}`, { headers: { "x-pulse-camera-preview": "1" }, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) }),
    enabled: enabled && !!id,
    refetchInterval: 12000,
    retry: false,
  });
}

export const PREVIEW = { "x-pulse-camera-preview": "1" };
/** A detection's snapshot or clip as an object URL. The routes need the preview header, which an <img> cannot send. */
export function useMedia(path: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true, made: string | null = null;
    fetch(path, { headers: PREVIEW, cache: "no-store" }).then((r) => (r.ok ? r.blob() : null)).then((b) => {
      if (!live || !b) return;
      made = URL.createObjectURL(b); setUrl(made);
    }).catch(() => {});
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [path]);
  return url;
}

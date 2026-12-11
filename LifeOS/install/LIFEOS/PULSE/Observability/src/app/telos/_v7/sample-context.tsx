"use client";

/**
 * The shipped sample's tag while /telos draws a TELOS never set up (Pulse ISA F67, ISC-1325), handed to every band on the
 * page. The page header carries the one SampleMark with its action; each band and card under it carries the compact mark,
 * so a reader scrolling the middle of the page still sees it is a sample. Null on the reader's own TELOS.
 */
import { createContext, useContext } from "react";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { telosIdNumber, telosIdWords } from "./plain";

export const TelosSampleContext = createContext<SampleTag | null>(null);

export function useTelosSample(): SampleTag | null {
  return useContext(TelosSampleContext);
}

/**
 * How an id reads on the page. While /telos draws the shipped sample, a first-time reader sees words, never machine tokens
 * like "P0" or "K2" (Pulse ISA F67): `long` names it ("Problem 1"), `short` gives its number for a disc or a chart label
 * that already sits under its kind's heading ("1"). On the reader's own TELOS both return the id exactly as before.
 */
export function useTelosIds(): { long: (id: string) => string; short: (id: string) => string } {
  const sample = useTelosSample();
  if (!sample) return { long: (id) => id, short: (id) => id };
  return { long: telosIdWords, short: (id) => String(telosIdNumber(id) ?? id) };
}

/** The band's compact Sample mark beside a heading, or nothing at all on the reader's own TELOS. */
export function BandSampleMark() {
  const sample = useTelosSample();
  if (!sample) return null;
  return (
    <span data-band-sample style={{ display: "inline-flex", marginLeft: 10, verticalAlign: "2px" }}>
      <SampleMark sample={sample} compact />
    </span>
  );
}

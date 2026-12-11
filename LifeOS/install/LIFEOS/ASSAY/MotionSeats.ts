/**
 * MotionSeats — who watches a video suite's clips, and how each is shown the clip (Assay ISA F-motion, ISC-467).
 * Pure: no imports, so Calibration.ts can bind the seats into a record without loading any judge transport.
 */

/** A motion judge seat, named by its vendor. */
export type MotionSeat = 'google' | 'openai' | 'anthropic';

/** Every seat the motion lane can run. */
export const MOTION_SEATS: readonly MotionSeat[] = ['google', 'openai', 'anthropic'];

/**
 * The default motion panel uses the calibrated OpenAI and Anthropic seats. A case passes when every seat
 * passes. An explicit seats list can opt into Google.
 */
export const DEFAULT_MOTION_SEATS: readonly MotionSeat[] = ['openai', 'anthropic'];

/**
 * How each seat is shown the moving clip: Google's models take the video file itself; Anthropic and OpenAI vision take
 * images, so they get the clip as ordered, timestamped individual frames (never a contact sheet).
 */
export const SEAT_SHOWN: Readonly<Record<MotionSeat, 'video' | 'frames'>> = { google: 'video', openai: 'frames', anthropic: 'frames' };

/** The seats a suite declares, or the default; null when the declaration is not a non-empty list of distinct known seats. Pure. */
export function resolveMotionSeats(declared: unknown): MotionSeat[] | null {
  if (declared === undefined || declared === null) return [...DEFAULT_MOTION_SEATS];
  if (!Array.isArray(declared) || declared.length === 0) return null;
  if (declared.some((s) => !MOTION_SEATS.includes(s as MotionSeat))) return null;
  if (new Set(declared).size !== declared.length) return null;
  return declared as MotionSeat[];
}

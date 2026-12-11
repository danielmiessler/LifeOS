// The Today title's icon: the sun by day (06:00 to 18:59 in the principal's zone), the moon by night. Pure, so
// tests/today-hydration.test.tsx checks it without a clock.
import { Moon, Sun, type LucideIcon } from "lucide-react";

/**
 * The icon for an hour of the day. Null (the clock not read yet) is the sun, the same on every render before mount:
 * the page is prerendered once at build time, so an icon chosen from the clock during render drew the build's hour and
 * mismatched the browser's after 19:00 (React error #418).
 */
export function dayIcon(hour: number | null): LucideIcon {
  return hour === null || (hour >= 6 && hour < 19) ? Sun : Moon;
}

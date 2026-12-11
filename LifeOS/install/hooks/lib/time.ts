/**
 * @version 1.0.1.4
 * Shared Time Utilities
 *
 * Consistent timestamp generation across the hook system.
 * Reads timezone from settings.json via principal.timezone
 * Used by: All hooks that need timestamps
 */

import { getPrincipal } from './identity';

/**
 * Get configured timezone from settings.json (defaults to UTC)
 */
function getTimezone(): string {
  // A zone Intl rejects (a hand-typed "Pacific", an unfilled token) falls through to the
  // machine's zone instead of throwing in every hook that stamps time (round-7 audit).
  const tz = getPrincipal().timezone;
  if (tz) { try { new Intl.DateTimeFormat(undefined, { timeZone: tz }); return tz; } catch { /* invalid */ } }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/**
 * Get full timestamp string: "YYYY-MM-DD HH:MM:SS TZ"
 */
export function getPSTTimestamp(): string {
  const timezone = getTimezone();
  const date = new Date();
  const localDate = new Date(date.toLocaleString('en-US', { timeZone: timezone }));

  const year = localDate.getFullYear();
  const month = String(localDate.getMonth() + 1).padStart(2, '0');
  const day = String(localDate.getDate()).padStart(2, '0');
  const hours = String(localDate.getHours()).padStart(2, '0');
  const minutes = String(localDate.getMinutes()).padStart(2, '0');
  const seconds = String(localDate.getSeconds()).padStart(2, '0');

  // Get short timezone name
  const tzName = date.toLocaleString('en-US', { timeZone: timezone, timeZoneName: 'short' }).split(' ').pop() || 'UTC';

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} ${tzName}`;
}

/**
 * Get date only: "YYYY-MM-DD"
 */
export function getPSTDate(date: Date = new Date()): string { // public PR #2368, @0ut5ider: optional instant, default now
  const timezone = getTimezone();
  const localDate = new Date(date.toLocaleString('en-US', { timeZone: timezone }));

  const year = localDate.getFullYear();
  const month = String(localDate.getMonth() + 1).padStart(2, '0');
  const day = String(localDate.getDate()).padStart(2, '0');

  return `${year}-${month}-${day}`;
}

/**
 * Get year-month for directory structure: "YYYY-MM"
 */
export function getYearMonth(): string {
  return getPSTDate().substring(0, 7);
}

/**
 * Get ISO8601 timestamp with timezone offset
 */
export function getISOTimestamp(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: getTimezone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).formatToParts(new Date());
  const { year, month, day, hour, minute, second, timeZoneName } =
    Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const offset = timeZoneName.slice(3, 9) || '+00:00';
  return `${year.padStart(4, '0')}-${month}-${day}T${hour}:${minute}:${second}${offset}`;
}

/**
 * Get timestamp formatted for filenames: "YYYY-MM-DD-HHMMSS"
 */
export function getFilenameTimestamp(): string {
  const timezone = getTimezone();
  const date = new Date();
  const localDate = new Date(date.toLocaleString('en-US', { timeZone: timezone }));

  const year = localDate.getFullYear();
  const month = String(localDate.getMonth() + 1).padStart(2, '0');
  const day = String(localDate.getDate()).padStart(2, '0');
  const hours = String(localDate.getHours()).padStart(2, '0');
  const minutes = String(localDate.getMinutes()).padStart(2, '0');
  const seconds = String(localDate.getSeconds()).padStart(2, '0');

  return `${year}-${month}-${day}-${hours}${minutes}${seconds}`;
}

/**
 * Get timestamp components for custom formatting
 */
export function getPSTComponents(): {
  year: number;
  month: string;
  day: string;
  hours: string;
  minutes: string;
  seconds: string;
} {
  const timezone = getTimezone();
  const date = new Date();
  const localDate = new Date(date.toLocaleString('en-US', { timeZone: timezone }));

  return {
    year: localDate.getFullYear(),
    month: String(localDate.getMonth() + 1).padStart(2, '0'),
    day: String(localDate.getDate()).padStart(2, '0'),
    hours: String(localDate.getHours()).padStart(2, '0'),
    minutes: String(localDate.getMinutes()).padStart(2, '0'),
    seconds: String(localDate.getSeconds()).padStart(2, '0'),
  };
}

/**
 * Get timezone string for display
 */
export function getTimezoneDisplay(): string {
  const timezone = getTimezone();
  const date = new Date();
  return date.toLocaleString('en-US', { timeZone: timezone, timeZoneName: 'short' }).split(' ').pop() || timezone;
}

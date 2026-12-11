// The floor's Easter egg (ThemeISA HALO-36): the command palette opens /background, a page that shows the
// room drawn in full with a note on what it is and how it works. On that page "See it alone" fires the
// reveal event, which fades the instrument away until any key or click. components/theme/RoomField.tsx
// listens for both.

export const ROOM_REVEAL_EVENT = "pulse:room:reveal";

/** The page that shows the background. */
export const ROOM_PAGE_PATH = "/background";

/** True on the background page, with or without a trailing slash. */
export function isRoomPage(pathname: string | null | undefined): boolean {
  return (pathname ?? "").replace(/\/+$/, "") === ROOM_PAGE_PATH;
}

export function toggleRoomReveal(): void {
  window.dispatchEvent(new CustomEvent(ROOM_REVEAL_EVENT));
}

// The quick way in (ThemeISA HALO-39): B on any page fades the instrument out where you are. A tap keeps it
// out until any key or click; held past PEEK_HOLD_MS, letting go brings the instrument back (a peek).

/** The key that shows the background, pressed bare. */
export const REVEAL_KEY = "b";

/** Held at least this long, B is a peek: releasing it brings the instrument back. */
export const PEEK_HOLD_MS = 450;

interface KeyLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | null;
}

/** True when a key press is somewhere a person is typing, where B is a letter and not a command. */
export function isTypingTarget(target: EventTarget | null | undefined): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean; closest?: (s: string) => unknown } | null | undefined;
  if (!el || typeof el !== "object") return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return typeof el.closest === "function" && el.closest('[contenteditable=""],[contenteditable="true"],[role="textbox"],[role="combobox"]') != null;
}

/** A bare B (either case, no modifier, not auto-repeat) pressed outside a text field. */
export function isRevealKey(e: KeyLike): boolean {
  if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return false;
  if (e.key.toLowerCase() !== REVEAL_KEY) return false;
  return !isTypingTarget(e.target);
}

// The words beside the Overage panel's ceiling and arm state, for the states a first install is in. A ceiling file that is
// absent is the default, said plainly; "unreadable" is only for a file that exists and cannot be read.

export interface OverageFlags {
  ceilingUnreadable?: boolean;
  ceilingDefault?: boolean;
  ceilingClosed?: boolean;
  armed: { armed: boolean; unreadable?: boolean; reason?: string };
}

export interface Note { text: string; tone: "warn" | "quiet" }

export function ceilingNote(o: OverageFlags): Note | null {
  if (o.ceilingUnreadable) return { text: " (default; overage.json unreadable)", tone: "warn" };
  if (o.ceilingClosed) return { text: " (closed: nothing bills until you set ceilingUsd in overage.json)", tone: "quiet" };
  if (o.ceilingDefault) return { text: " (default; set ceilingUsd in overage.json to change it)", tone: "quiet" };
  return null;
}

/** What "Disarmed" means, said only where nobody has chosen a ceiling yet: the lane is simply off. */
export function armNote(o: OverageFlags): string | null {
  if (o.armed.armed || o.armed.unreadable || o.armed.reason) return null;
  return o.ceilingClosed || o.ceilingDefault ? "The emergency API lane is off. Nothing bills on it until you arm it." : null;
}

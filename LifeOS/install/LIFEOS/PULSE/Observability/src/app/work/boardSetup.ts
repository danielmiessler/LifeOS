// What the Dispatch card says while the board is not usable. With no work repo connected (setup_required) it is one quiet
// line that points at the "Connect your work" card, never the loader's own sentence (a file path and a command). Any
// other board without columns keeps the reason the loader gave.

export interface BoardSetupFacts {
  setup_required?: boolean;
  reason?: string;
  columns?: unknown;
}

export const DISPATCH_SETUP_LINE = "Nothing to dispatch until your work is connected. The Connect your work card shows how.";

/** The line to draw instead of the board, or null when the board has columns to show. */
export function boardSetupLine(data: BoardSetupFacts): { quiet: boolean; text: string } | null {
  if (data.setup_required) return { quiet: true, text: DISPATCH_SETUP_LINE };
  if (!data.columns) return { quiet: false, text: data.reason ?? "The work board is not set up." };
  return null;
}

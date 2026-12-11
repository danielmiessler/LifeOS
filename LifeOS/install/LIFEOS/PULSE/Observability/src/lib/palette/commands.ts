// Commands the palette can run, as opposed to pages it can open. They stay out of the default list
// and appear only when the words typed match one, so the list of pages stays a list of pages.
// A command either runs something here or opens a page that is deliberately left out of the nav.
import { Earth, type LucideIcon } from "lucide-react";
import { ROOM_PAGE_PATH } from "@/lib/room-field/reveal";

export interface PaletteCommand {
  id: string;
  label: string;
  /** A few plain words saying what it does, shown under its name. */
  description: string;
  keywords: string[];
  icon: LucideIcon;
  /** Opens this page (kept out of the nav, so only the command finds it). */
  href?: string;
  run?(): void;
}

export const paletteCommands: PaletteCommand[] = [
  {
    // The Easter egg (ThemeISA HALO-36): /background draws the room in full and says what it is.
    id: "room-reveal",
    label: "Show the background",
    description: "Earth from Tranquility Base, as it stands right now",
    keywords: ["backdrop", "wallpaper", "moon", "earth", "tranquility", "apollo", "space", "room", "easter egg", "hide interface"],
    icon: Earth,
    href: ROOM_PAGE_PATH,
  },
];

/** Commands whose name or keywords hold every word typed, each as the start of a word. Under three letters matches none. */
export function matchCommands(rawQuery: string, commands: PaletteCommand[] = paletteCommands): PaletteCommand[] {
  const terms = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.join("").length < 3) return [];
  return commands.filter((c) => {
    const words = [c.label, ...c.keywords].join(" ").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return terms.every((t) => words.some((w) => w.startsWith(t)));
  });
}

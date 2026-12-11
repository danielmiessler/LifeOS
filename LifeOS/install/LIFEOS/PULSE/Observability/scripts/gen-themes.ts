// Writes src/app/themes.css from the palettes in src/lib/themes.ts (ThemeISA HALO-13).
// Usage: bun scripts/gen-themes.ts
import { join } from "node:path";
import { renderThemesCss } from "../src/lib/themes-css";

const out = join(import.meta.dir, "..", "src", "app", "themes.css");
await Bun.write(out, renderThemesCss());
console.log(out);

// Import first in any LifeOS tool that reads a key from process.env: `import "<rel>/LIFEOS/TOOLS/LoadSecrets.ts";`
// As a side-effect import it runs before the tool's other modules evaluate, so top-level `process.env.X` reads see it.
// Injection Defense For Secrets ISA, ISC-7.
import { loadSecrets } from "./Paths.ts";
loadSecrets();

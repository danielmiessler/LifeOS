import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

// One id per build, given to Next and to the page, so an open page can tell its code is older than the build Pulse
// serves and reload (Pulse ISA ISC-1431).
const BUILD_ID = process.env.LIFEOS_BUILD_ID ?? `build-${Date.now()}`;

const nextConfig = (phase: string): NextConfig => ({
  output: "export",
  // Only the live export writes out/. Keep development artifacts in .next so they cannot replace the served dashboard.
  distDir: phase === PHASE_DEVELOPMENT_SERVER ? ".next" : "out",
  images: { unoptimized: true },
  // The build type-checks the app (src/) through tsconfig.build.json. The whole tree, with the server module and
  // the tests, is checked by tests/typecheck.test.ts: a release build runs where only this package's dependencies
  // are installed, and the server module's imports reach packages that are not.
  typescript: { tsconfigPath: "tsconfig.build.json" },
  // The release cut passes an id derived from its build inputs, so the same inputs export the
  // same bytes; the live dashboard keeps a fresh id per build.
  generateBuildId: () => BUILD_ID,
  env: { NEXT_PUBLIC_PULSE_BUILD: phase === PHASE_DEVELOPMENT_SERVER ? "" : BUILD_ID },
});

export default nextConfig;

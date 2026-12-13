import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import AppHeader from "@/components/AppHeader";
import ObserverScope from "@/components/ObserverScope";
import ObserverBoundary from "@/components/ObserverBoundary";
import AchillesBanner from "@/components/AchillesBanner";
import { observerPrePaintScript } from "@/lib/observer";
import CommandPalette from "@/components/palette/CommandPalette";
import TemplateOnboarding from "@/components/TemplateOnboarding";
import { ModuleGate } from "@/components/ModuleGate";
import RoomField from "@/components/theme/RoomField";
import { Providers } from "./providers";
import "./globals.css";
import "./themes.css";
import { PRE_PAINT_SCRIPT } from "@/lib/themes";
import "./telos/_v7/styles.css";

export const metadata: Metadata = {
  title: "Pulse | Home",
  description: "LifeOS Observability Dashboard",
  icons: {
    icon: "/lifeos-logo.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        {/* Halo type layer: Jura for words, Geist Mono for numbers, both under /fonts. */}
        <link rel="stylesheet" href="/pulse-typography.css?v=20261116-halo" />
        <meta name="theme-color" content="var(--midnight)" />
        {/* Pre-paint: the viewer's theme (ThemeISA HALO-12) is set before first render, so a reload never flashes Halo. */}
        <script dangerouslySetInnerHTML={{ __html: PRE_PAINT_SCRIPT }} />
        {/* Pre-paint: with observer on, the main pane is covered opaque from the first frame until an answer confirms
            the daemon is projecting (Pulse ISA F73, ISC-1452). */}
        <script dangerouslySetInnerHTML={{ __html: observerPrePaintScript() }} />
      </head>
      <body className={`${GeistSans.variable} ${GeistMono.variable} font-sans`}>
        {/* The first stop for a keyboard: it jumps past every header link to the page's content (WCAG 2.4.1, public issue #3212). */}
        <a
          href="#content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[1000] focus:rounded-md focus:px-3 focus:py-2 focus:text-[14px] focus:font-semibold focus:bg-[var(--midnight)] focus:text-[var(--halo)] focus:outline focus:outline-2 focus:outline-[var(--halo)]"
        >
          Skip to content
        </a>
        {/* The room's floor: Tranquility, drawn on one canvas behind every page (ThemeISA HALO-25). */}
        <RoomField />
        {/* One box around the instrument: "Show the background" fades it as a whole (globals.css, data-room-reveal). */}
        <div data-room-instrument>
          <Providers>
            {/* The one security strip. Every finder (scanner, Synapse, Pentest, Socrates,
                ThreatModel) writes into the Achilles registry; this reads it. */}
            <AchillesBanner />
            <AppHeader />
            <ObserverScope />
            <CommandPalette />
            <TemplateOnboarding />
            <main id="content" tabIndex={-1} className="min-h-screen max-w-[1920px] mx-auto w-full overflow-x-hidden relative focus:outline-none">
              {/* Observer mode: a page that throws draws a placeholder, never "Application error" (Pulse ISA ISC-1470). */}
              <ObserverBoundary variant="page"><ModuleGate>{children}</ModuleGate></ObserverBoundary>
            </main>
          </Providers>
        </div>
      </body>
    </html>
  );
}

"use client";

import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { ObserverModeProvider } from "@/contexts/ObserverModeContext";
import { AskProvider } from "@/components/Ask";
import { makeQueryClient } from "@/lib/query-client";
import { PrincipalTzSync } from "@/lib/principal-tz-sync";
import { LiveListener } from "@/lib/live";

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(makeQueryClient);

  return (
    <QueryClientProvider client={queryClient}>
      {/* Every page refetches what changed as soon as Pulse hears of it (Pulse ISA F72). */}
      <LiveListener />
      <ObserverModeProvider><PrincipalTzSync><AskProvider>{children}</AskProvider></PrincipalTzSync></ObserverModeProvider>
    </QueryClientProvider>
  );
}

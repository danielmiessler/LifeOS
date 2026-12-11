"use client";

// /memory lands on the graph (Pulse ISA F17, ISC-541); an old note link with a
// category or slug still opens that note in the wiki.
import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { memoryLanding } from "./memory-nav";

function MemoryIndexRedirect() {
  const router = useRouter();
  const params = useSearchParams();

  useEffect(() => {
    router.replace(memoryLanding(new URLSearchParams(params.toString())));
  }, [router, params]);

  return null;
}

export default function MemoryIndexPage() {
  return (
    <Suspense fallback={null}>
      <MemoryIndexRedirect />
    </Suspense>
  );
}

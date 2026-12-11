"use client";

/**
 * /home-security moved into /house on 2026-11-24 (Pulse ISA ISC-699): the camera wall now lives in the House page's
 * Cameras section. This route stays so old links and bookmarks land there, carrying where they came from so a House page
 * that is switched off can say that home security lives on House.
 */
import { useEffect } from "react";

export default function HomeSecurityRedirect() {
  useEffect(() => { window.location.replace("/house?from=home-security#cameras"); }, []);
  return <p className="p-8 text-[14px] text-ink-3">Home security and the cameras are on the <a className="underline" href="/house?from=home-security#cameras">House page</a> now.</p>;
}

/**
 * The maker's mark beside a model (Pulse ISA F41, ISC-792, ISC-793).
 *
 *   <VendorMark model="claude-opus-5-5" />          // Anthropic's mark; the maker comes from vendorOf() in @/lib/vendor
 *   <VendorMark vendor="google" size={18} />        // or name the maker when it is already known
 *
 * Every mark is inline SVG drawn from path data kept in this file: nothing loads from a URL at runtime and no package
 * supplies it. Each carries an accessible name and `data-vendor="<maker>"`, and is never drawn under 14 px
 * (ISC-792), so the probe and the tests find the mark by that attribute.
 *
 * Sources of the path data (each real mark kept at the 24 x 24 viewBox its source draws it in):
 *   anthropic  simple-icons `anthropic` (CC0-1.0) https://github.com/simple-icons/simple-icons/blob/develop/icons/anthropic.svg
 *   openai     simple-icons `openai` at tag 13.0.0 (CC0-1.0), the OpenAI blossom; later releases dropped the icon
 *              https://github.com/simple-icons/simple-icons/blob/13.0.0/icons/openai.svg
 *   google     simple-icons `googlegemini` (CC0-1.0), the Gemini spark https://github.com/simple-icons/simple-icons/blob/develop/icons/googlegemini.svg
 *   xai        lobehub/lobe-icons `xai` (MIT) https://github.com/lobehub/lobe-icons/blob/master/packages/static-svg/icons/xai.svg
 *              (simple-icons carries no xAI mark)
 *   local, unknown  drawn for Pulse: a neutral chip and a dashed ring, deliberately no one's brand.
 * The marks are their owners' trademarks, drawn here only to say whose model an agent runs.
 *
 * Colour: every mark is one colour, `currentColor`, so it inherits the ink of the row it sits in and follows the theme
 * (Pulse ThemeISA HALO-5, HALO-13; no literal colour is held here). The default ink is `text-bone`; a caller passes a
 * `text-*` class or a `style={{ color }}` (a theme ink, or the agent's series colour) where another reads better.
 * The component holds no hook, so the Activity tests can call it as a plain function.
 */

import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";
import { VENDOR_NAME, vendorOf, type Vendor } from "@/lib/vendor";

/** The smallest a mark is ever drawn (ISC-792). */
export const MIN_MARK_PX = 14;

const ANTHROPIC = "M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z";
const OPENAI = "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z";
const GEMINI = "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81";
const XAI = "M6.469 8.776L16.512 23h-4.464L2.005 8.776H6.47zm-.004 7.9l2.233 3.164L6.467 23H2l4.465-6.324zM22 2.582V23h-3.659V7.764L22 2.582zM22 1l-9.952 14.095-2.233-3.163L17.533 1H22z";

export interface VendorMarkProps {
  /** A model id, alias or label; the maker is resolved from it. Ignored when `vendor` is given. */
  model?: string | null;
  /** The maker, when the caller already has it. */
  vendor?: Vendor;
  /** Drawn size in px, at least 14. Default 16. */
  size?: number;
  className?: string;
  style?: CSSProperties;
}

export function VendorMark({ model, vendor, size = 16, className, style }: VendorMarkProps) {
  const maker = vendor ?? vendorOf(model);
  const px = Math.max(MIN_MARK_PX, Math.round(size));
  const name = VENDOR_NAME[maker];
  const common = {
    role: "img" as const,
    "aria-label": name,
    "data-vendor": maker,
    width: px,
    height: px,
    viewBox: "0 0 24 24",
    xmlns: "http://www.w3.org/2000/svg",
    className: cn("inline-block shrink-0 align-middle text-bone", className),
    style: { width: px, height: px, minWidth: px, minHeight: px, ...style },
  };
  switch (maker) {
    case "anthropic":
      return (
        <svg {...common}>
          <title>{name}</title>
          <path d={ANTHROPIC} fill="currentColor" />
        </svg>
      );
    case "openai":
      return (
        <svg {...common}>
          <title>{name}</title>
          <path d={OPENAI} fill="currentColor" />
        </svg>
      );
    case "google":
      return (
        <svg {...common}>
          <title>{name}</title>
          <path d={GEMINI} fill="currentColor" />
        </svg>
      );
    case "xai":
      return (
        <svg {...common}>
          <title>{name}</title>
          <path d={XAI} fill="currentColor" fillRule="evenodd" />
        </svg>
      );
    case "local":
      return (
        <svg {...common}>
          <title>{name}</title>
          <g fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="6" y="6" width="12" height="12" rx="2.2" />
            <path d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3" />
          </g>
          <rect x="9.6" y="9.6" width="4.8" height="4.8" rx="1" fill="currentColor" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <title>{name}</title>
          <circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" strokeWidth="2.4" strokeDasharray="3.4 2.8" />
          <circle cx="12" cy="12" r="1.9" fill="currentColor" />
        </svg>
      );
  }
}

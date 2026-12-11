"use client";
// An app's icon on /apps (Pulse ISA F52, ISC-962): drawn in its platform's own shape. Mac and iPhone icons are squircles;
// a Mac icon that already carries its own shape (transparent corners, as macOS icons do) is drawn as it is, and one that
// is a full square is set in on the Mac icon grid and rounded. Apple TV icons are the wide rounded rectangle, and a
// layered one stacks its layers back to front with a gentle pointer parallax (eased per second, so the same at any frame
// rate; still under prefers-reduced-motion). An app with no icon, or one that fails to load, gets a drawn placeholder.
// Every image has rounded corners. Colours are theme variables only (HALO-13).
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { tint } from "@/app/work/workPalette";
import { PLATFORM, type AppCard } from "./appsData";

/** Apple's continuous-corner squircle, close enough at icon sizes: 22.37% of the side. */
export const SQUIRCLE = "22.37%";
/** The tvOS icon's corner: a circle of 6% of the width (10% of the 5:3 height). */
export const TV_RADIUS = "6% / 10%";
/** A full-square Mac icon is set in by this much on each side, the macOS icon grid's margin. */
const MAC_INSET = 0.1;

export function iconWidth(app: Pick<AppCard, "platform">, size: number): number {
  return app.platform === "tvos" ? Math.round((size * 5) / 3) : size;
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const q = window.matchMedia("(prefers-reduced-motion: reduce)");
    const on = () => setReduced(q.matches);
    on();
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return reduced;
}

/**
 * Whether a loaded image fills its square to the corners (true) or carries its own transparent margin (false).
 * Reads one corner pixel; null when the browser will not say (no canvas), and the image is then drawn as it is.
 */
function fillsCorners(img: HTMLImageElement): boolean | null {
  try {
    const c = document.createElement("canvas");
    c.width = 16;
    c.height = 16;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, 16, 16);
    return ctx.getImageData(0, 0, 1, 1).data[3]! > 200;
  } catch {
    return null;
  }
}

export function AppIcon({ app, size, interactive = false, className }: { app: AppCard; size: number; interactive?: boolean; className?: string }) {
  const [failed, setFailed] = useState(false);
  const [bleed, setBleed] = useState<boolean | null>(null);
  const w = iconWidth(app, size);
  const box: CSSProperties = { width: w, height: size };
  const label = `${app.name} icon`;

  if (app.platform === "tvos" && app.iconLayers && !failed) {
    return <LayeredIcon layers={app.iconLayers} width={w} height={size} label={label} interactive={interactive} className={className} onFail={() => setFailed(true)} />;
  }
  if (!app.icon || failed) return <IconPlaceholder app={app} size={size} className={className} />;

  const shape: CSSProperties =
    app.platform === "tvos"
      ? { borderRadius: TV_RADIUS, overflow: "hidden" }
      : app.platform === "ios" || bleed
        ? { borderRadius: SQUIRCLE, overflow: "hidden" }
        : {};
  const inset = app.platform === "macos" && bleed ? Math.round(size * MAC_INSET) : 0;
  return (
    <span data-app-icon={app.platform} className={"apps-icon relative inline-block shrink-0 " + (className ?? "")} style={box}>
      <span className="absolute block" style={{ inset, ...shape }}>
        <img
          src={app.icon}
          alt={label}
          width={w}
          height={size}
          draggable={false}
          decoding="async"
          onLoad={(e) => app.platform === "macos" && setBleed(fillsCorners(e.currentTarget))}
          onError={() => setFailed(true)}
          className="block w-full h-full object-cover select-none"
          style={app.platform === "macos" && !bleed ? { borderRadius: SQUIRCLE } : undefined}
        />
      </span>
    </span>
  );
}

/**
 * The app's own colours as light behind its hero: its icon (a TV app's back layer) blown up and blurred to a soft glow,
 * the way a store page takes on its app's colours. Decorative and behind everything; nothing when the app has no icon.
 */
export function IconAura({ app, className }: { app: AppCard; className?: string }) {
  const src = app.iconLayers?.[0] ?? app.icon;
  if (!src) return null;
  return (
    <span
      aria-hidden
      data-icon-aura
      className={"pointer-events-none absolute -z-10 block overflow-hidden " + (className ?? "")}
      style={{ maskImage: "radial-gradient(75% 85% at 22% 40%, black 20%, transparent 75%)", WebkitMaskImage: "radial-gradient(75% 85% at 22% 40%, black 20%, transparent 75%)" }}
    >
      <img
        src={src}
        alt=""
        decoding="async"
        className="absolute left-[-5%] top-[-30%] w-[55%] h-[160%] object-cover select-none"
        style={{ filter: "blur(90px) saturate(1.3)", opacity: 0.34 }}
      />
    </span>
  );
}

/** The drawn stand-in for an app with no icon: its platform's shape in its accent, and its initial. */
export function IconPlaceholder({ app, size, className }: { app: Pick<AppCard, "name" | "platform">; size: number; className?: string }) {
  const accent = PLATFORM[app.platform].accent;
  const w = iconWidth(app, size);
  const inset = app.platform === "macos" ? Math.round(size * MAC_INSET) : 0;
  // A blank name (the loading shelf) draws the shape alone; a name with no letter or digit draws a question mark.
  const initial = app.name.trim() ? (app.name.trim().match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase() : "";
  return (
    <span data-app-icon-placeholder role={initial ? "img" : undefined} aria-label={initial ? `${app.name}: no icon yet` : undefined} aria-hidden={initial ? undefined : true} className={"apps-icon relative inline-block shrink-0 " + (className ?? "")} style={{ width: w, height: size }}>
      <span
        className="absolute flex items-center justify-center font-sans font-light"
        style={{
          inset,
          borderRadius: app.platform === "tvos" ? TV_RADIUS : SQUIRCLE,
          background: `radial-gradient(120% 90% at 30% 15%, ${tint(accent, 34)}, ${tint(accent, 10)} 60%, ${tint("var(--navy)", 70)})`,
          boxShadow: `inset 0 0 0 1px ${tint(accent, 40)}, inset 0 1px 0 var(--rim)`,
          color: accent,
          fontSize: Math.round((size - inset * 2) * 0.48),
          lineHeight: 1,
        }}
      >
        <svg aria-hidden className="absolute inset-0 w-full h-full" preserveAspectRatio="none" viewBox="0 0 100 100">
          {[25, 50, 75].map((p) => (
            <g key={p} stroke={tint(accent, 16)} strokeWidth={0.6}>
              <line x1={p} x2={p} y1={0} y2={100} />
              <line y1={p} y2={p} x1={0} x2={100} />
            </g>
          ))}
        </svg>
        <span className="relative">{initial}</span>
      </span>
    </span>
  );
}

/**
 * A layered Apple TV icon: the layers stacked back to front, each shifted by its depth toward the pointer, with a soft
 * tilt and a moving sheen, as the TV draws a focused icon. The ease is per second (1 - e^(-rate·dt)), so it settles in the
 * same time at 30 or 120 frames a second; it stops asking for frames once settled, and never moves under reduced motion.
 */
export function LayeredIcon({ layers, width, height, label, interactive, className, onFail }: {
  layers: string[]; width: number; height: number; label: string; interactive: boolean; className?: string; onFail: () => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const reduced = useReducedMotion();
  useEffect(() => {
    const el = ref.current;
    if (!el || reduced || !interactive) return;
    const RATE = 9; // per second
    const target = { x: 0, y: 0 };
    const cur = { x: 0, y: 0 };
    let raf = 0;
    let last = 0;
    const clamp = (v: number) => Math.max(-1, Math.min(1, v));
    const apply = () => {
      el.style.setProperty("--px", cur.x.toFixed(4));
      el.style.setProperty("--py", cur.y.toFixed(4));
    };
    const step = (t: number) => {
      const dt = last ? Math.min(0.1, (t - last) / 1000) : 1 / 60;
      last = t;
      const k = 1 - Math.exp(-RATE * dt);
      cur.x += (target.x - cur.x) * k;
      cur.y += (target.y - cur.y) * k;
      apply();
      if (Math.abs(target.x - cur.x) + Math.abs(target.y - cur.y) > 0.002) raf = requestAnimationFrame(step);
      else {
        cur.x = target.x;
        cur.y = target.y;
        apply();
        raf = 0;
        last = 0;
      }
    };
    const kick = () => {
      if (!raf) raf = requestAnimationFrame(step);
    };
    const onMove = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      target.x = clamp(((e.clientX - r.left) / r.width) * 2 - 1);
      target.y = clamp(((e.clientY - r.top) / r.height) * 2 - 1);
      kick();
    };
    const onLeave = () => {
      target.x = 0;
      target.y = 0;
      kick();
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", onLeave);
    return () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
      cancelAnimationFrame(raf);
    };
  }, [reduced, interactive]);

  const n = layers.length;
  return (
    <span
      ref={ref}
      role="img"
      aria-label={label}
      data-app-icon="tvos"
      data-layers={n}
      className={"apps-icon apps-tv relative inline-block shrink-0 " + (className ?? "")}
      style={{ width, height, perspective: 900 } as CSSProperties}
    >
      <span
        className="absolute inset-0 block overflow-hidden"
        style={{
          borderRadius: TV_RADIUS,
          transform: "rotateY(calc(var(--px, 0) * 7deg)) rotateX(calc(var(--py, 0) * -7deg))",
          boxShadow: "0 18px 30px -18px color-mix(in srgb, var(--shadow-ink) 90%, transparent)",
        }}
      >
        {layers.map((src, i) => {
          const depth = n > 1 ? i / (n - 1) : 0;
          return (
            <img
              key={src}
              src={src}
              alt=""
              aria-hidden
              draggable={false}
              decoding="async"
              onError={i === 0 ? onFail : undefined}
              className="absolute inset-0 w-full h-full object-cover select-none"
              style={{
                transform: `translate3d(calc(var(--px, 0) * ${(depth * 4).toFixed(2)}%), calc(var(--py, 0) * ${(depth * 4).toFixed(2)}%), 0) scale(${(1.04 + depth * 0.04).toFixed(3)})`,
              }}
            />
          );
        })}
        <span
          aria-hidden
          className="absolute inset-0 block pointer-events-none"
          style={{
            background: "radial-gradient(60% 80% at calc(50% + var(--px, 0) * 45%) calc(20% + var(--py, 0) * 40%), color-mix(in srgb, var(--rim) 70%, transparent), transparent 70%)",
            mixBlendMode: "screen",
            opacity: 0.55,
          }}
        />
      </span>
    </span>
  );
}

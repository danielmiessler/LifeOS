"use client";

/** A house action button. Several share a view, so none is chartreuse: the lead action is a brighter outline. */
export function ActBtn({ label, onClick, busy, primary, disabled, title }: { label: string; onClick: () => void; busy?: boolean; primary?: boolean; disabled?: boolean; title?: string }) {
  return (
    <button
      onClick={onClick}
      disabled={busy || disabled}
      title={title}
      className={`h-8 px-3 shrink-0 whitespace-nowrap rounded-md border text-[13px] font-semibold transition-colors disabled:opacity-40 ${
        primary
          ? "border-[color:var(--line-3)] text-halo hover:border-[color:var(--halo)]"
          : "border-[color:var(--line-1)] text-ash hover:text-halo hover:border-[color:var(--line-3)]"
      }`}
    >
      {busy ? "…" : label}
    </button>
  );
}

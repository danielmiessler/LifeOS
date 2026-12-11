// The Atlas map's focus card (Pulse ISA ISC-488): what the asset is, who saw it and when,
// and the links to jump along. Drawn beside its dot by the shared cloud, in the same frame
// as the Cortex card. It shows no asset attrs, so a credential shows only its name (A3).
import { kindColor, kindLabel } from "../../components/cloud/cloud-core";
import { fmtDateTime } from "@/lib/time";
import { ATLAS_PALETTE, type AtlasLink, type AtlasNode } from "./atlas-cloud";

const mono = { fontFamily: "var(--font-mono)" } as const;

export interface AtlasFocusCardProps {
  node: AtlasNode;
  code: string;
  links: AtlasLink[];
  nodeById: Map<string, AtlasNode>;
  /** The previous focus's title, when there is one to go back to. */
  backTitle: string | null;
  onJump: (id: string) => void;
  onBack: () => void;
  onClose: () => void;
  /** Opens the asset in the Browse tab, the way a Cortex card opens its note. */
  onOpen?: () => void;
  /** How many links the card lists to jump to. */
  jumpN?: number;
}

export function AtlasFocusCard({ node, code, links, nodeById, backTitle, onJump, onBack, onClose, onOpen, jumpN = 5 }: AtlasFocusCardProps) {
  const tc = kindColor(ATLAS_PALETTE, node.type);
  const active = node.status === "active";
  return (
    <div data-atlas-card className="relative w-[288px] text-[12px] glass-raised border border-[color:var(--line-2)]" style={mono}>
      <div className="h-[2px]" style={{ background: `linear-gradient(90deg, ${tc}, ${tc}55 60%, transparent)` }} />
      {["left-[-1px] top-[-1px] border-l border-t", "right-[-1px] top-[-1px] border-r border-t", "left-[-1px] bottom-[-1px] border-l border-b", "right-[-1px] bottom-[-1px] border-r border-b"].map((c) => (
        <span key={c} className={"absolute w-2.5 h-2.5 border-[color:var(--halo)] " + c} />
      ))}
      <div className="px-3 pt-2 pb-2.5">
        <div className="flex items-center gap-2 text-[12px]">
          <span className="w-2 h-2 rounded-full" style={{ background: tc, boxShadow: `0 0 8px ${tc}` }} />
          <span data-kind style={{ color: tc }}>{kindLabel(ATLAS_PALETTE, node.type).toUpperCase()}</span>
          <span className="text-pewter">{code}</span>
          <span data-status className={"ml-1 px-1 border text-[12px] " + (active ? "border-[color:var(--line-2)] text-ash" : "border-[color:var(--warn)] text-warn")}>{node.status.toUpperCase()}</span>
          <button onClick={onClose} aria-label="Close" className="ml-auto text-pewter hover:text-halo text-[13px] leading-none">×</button>
        </div>
        <div className="mt-1.5 text-[14px] font-semibold text-halo leading-snug break-words line-clamp-2" title={node.title}>{node.title}</div>
        <div data-key className="mt-0.5 text-[12px] text-pewter truncate" title={node.key}>{node.key}</div>

        <div className="mt-2 grid grid-cols-2 border border-[color:var(--line-1)] divide-x divide-[color:var(--line-1)]">
          {([["FIRST SEEN", node.firstSeen], ["LAST SEEN", node.lastSeen]] as const).map(([k, v]) => (
            <div key={k} className="px-2 py-1">
              <div className="text-[12px] text-pewter">{k}</div>
              <div data-seen={k === "FIRST SEEN" ? "first" : "last"} className="text-[11.5px] tabular-nums text-halo">{fmtDateTime(v)}</div>
            </div>
          ))}
        </div>

        <div className="mt-2">
          <div className="text-[12px] text-pewter mb-1">SOURCES · {node.sources.length}</div>
          {node.sources.length === 0 ? (
            <div className="text-pewter">No collector has seen it.</div>
          ) : (
            <div className="flex flex-wrap gap-1">
              {node.sources.map((s) => (
                <span key={s.collector} data-source={s.collector} title={`last seen ${fmtDateTime(s.lastSeen)}`}
                  className={"px-1.5 py-[1px] text-[12px] border " + (s.fresh ? "border-[color:var(--line-2)] text-ash" : "border-[color:var(--line-1)] text-pewter line-through")}>
                  {s.collector}{s.fresh ? "" : " · gone"}
                </span>
              ))}
            </div>
          )}
        </div>

        {links.length > 0 && (
          <div className="mt-2">
            <div className="text-[12px] text-pewter mb-1">JUMP TO A LINK · {links.length}</div>
            {links.slice(0, jumpN).map((l) => {
              const nd = nodeById.get(l.id);
              if (!nd) return null;
              return (
                <button key={l.id} data-jump={l.id} onClick={() => onJump(l.id)} className="group flex items-center gap-2 w-full text-left py-[3px] px-1 -mx-1 hover:bg-[color:var(--surface-3)]">
                  <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: kindColor(ATLAS_PALETTE, nd.type) }} />
                  <span className={"truncate flex-1 group-hover:text-halo " + (l.stale ? "text-ash" : "text-halo")}>{nd.title}</span>
                  <span className="text-[12px] text-pewter whitespace-nowrap">{l.dir === "out" ? "→" : "←"} {l.kind}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="mt-2 pt-1.5 border-t border-[color:var(--line-1)] flex items-center justify-between text-[12px]">
          {backTitle !== null ? <button data-back onClick={onBack} className="text-ash hover:text-halo truncate max-w-[52%]">← {backTitle.slice(0, 24)}</button> : <span className="text-pewter">ESC CLOSES</span>}
          {onOpen ? <button data-open onClick={onOpen} className="text-ash hover:text-halo whitespace-nowrap">OPEN IN BROWSE ↗</button> : <span className="text-pewter">{node.backlinkCount} EDGES</span>}
        </div>
      </div>
    </div>
  );
}

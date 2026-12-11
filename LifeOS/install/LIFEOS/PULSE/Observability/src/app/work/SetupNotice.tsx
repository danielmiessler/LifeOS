// What /work shows while no work repo is connected. It leads with a short invitation; the reason and the exact steps
// (commands, the file to write) sit behind a disclosure for the reader who wants them.

export interface SetupData {
  reason?: string;
  instructions?: string[];
}

export default function SetupNotice({ data }: { data: SetupData }) {
  const steps = data.instructions ?? [];
  return (
    <section data-work-setup className="rounded-lg border border-[color:var(--line-1)] bg-surface-1 p-5 flex flex-col gap-2">
      <h2 className="text-[16px] font-bold text-halo">Connect your work</h2>
      <p className="text-[14px] text-ash leading-relaxed">
        Point Pulse at a private GitHub repo and your tasks appear here as a board you and your DA can work through. Until then there is nothing to show.
      </p>
      {(data.reason || steps.length > 0) && (
        <details className="mt-1 text-[14px]">
          <summary className="cursor-pointer text-ash hover:text-halo font-semibold">Show the setup steps</summary>
          {data.reason && <p className="mt-2 text-pewter">{data.reason}</p>}
          <ol className="mt-3 ml-5 space-y-2 text-bone marker:font-mono marker:text-pewter whitespace-pre-wrap" style={{ listStyle: "decimal" }}>
            {steps.map((s, i) => <li key={i}>{s}</li>)}
          </ol>
        </details>
      )}
    </section>
  );
}

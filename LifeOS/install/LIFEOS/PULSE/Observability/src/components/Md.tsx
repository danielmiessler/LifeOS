"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Components } from "react-markdown";

// Halo markdown: Jura words in bone, headings in halo, hairline tables with
// pewter column labels, mono code on sunken glass. No boxes, no caps.
const components: Components = {
  table: ({ children }) => (
    <div className="overflow-x-auto my-3">
      <table className="w-full text-[14px] border-collapse">{children}</table>
    </div>
  ),
  thead: ({ children }) => (
    <thead className="border-b border-line-2">{children}</thead>
  ),
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => (
    <tr className="border-b border-line-1 hover:bg-surface-3 transition-colors">{children}</tr>
  ),
  th: ({ children }) => (
    <th className="px-3 py-1.5 text-left text-[12.5px] font-semibold text-pewter">{children}</th>
  ),
  td: ({ children }) => (
    <td className="px-3 py-1.5 text-[14px] font-medium text-ash">{children}</td>
  ),
  h1: ({ children }) => <h1 className="text-[22px] font-light text-halo mt-5 mb-2">{children}</h1>,
  h2: ({ children }) => <h2 className="text-[17px] font-bold text-halo mt-5 mb-2 pb-1.5 border-b border-line-1">{children}</h2>,
  h3: ({ children }) => <h3 className="text-[15.5px] font-bold text-halo mt-4 mb-1">{children}</h3>,
  h4: ({ children }) => <h4 className="text-[14px] font-bold text-bone mt-3 mb-1">{children}</h4>,
  p: ({ children }) => <p className="text-[14.5px] font-medium text-bone leading-relaxed my-1.5">{children}</p>,
  ul: ({ children }) => <ul className="list-disc list-inside space-y-0.5 my-2 text-[14.5px] font-medium text-bone marker:text-pewter">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal list-inside space-y-0.5 my-2 text-[14.5px] font-medium text-bone marker:text-pewter">{children}</ol>,
  li: ({ children }) => <li className="text-[14.5px] text-bone">{children}</li>,
  strong: ({ children }) => <strong className="text-halo font-bold">{children}</strong>,
  em: ({ children }) => <em className="text-ash italic">{children}</em>,
  a: ({ href, children }) => (
    <a href={href} className="text-halo underline decoration-[color:var(--slate)] underline-offset-2 hover:decoration-[color:var(--halo)]" target="_blank" rel="noopener noreferrer">{children}</a>
  ),
  hr: () => <hr className="border-line-1 my-4" />,
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-line-2 pl-4 my-3 text-ash italic">{children}</blockquote>
  ),
  code: ({ children, className }) => {
    const isBlock = className?.includes("language-");
    if (isBlock) {
      return <code className={`block glass-sunken rounded-md p-3 text-[12.5px] font-mono text-bone overflow-x-auto my-2 ${className || ""}`}>{children}</code>;
    }
    return <code className="bg-surface-1 rounded-sm px-1.5 py-0.5 text-[12.5px] font-mono text-bone">{children}</code>;
  },
  pre: ({ children }) => <pre className="my-2">{children}</pre>,
};

export default function Md({ content, className = "" }: { content: string; className?: string }) {
  if (!content) return null;
  const clean = content.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
  if (!clean) return null;

  return (
    <div className={`max-w-none ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{clean}</ReactMarkdown>
    </div>
  );
}

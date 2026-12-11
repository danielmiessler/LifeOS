"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeHighlight from "rehype-highlight";
import Link from "next/link";
import type { Components } from "react-markdown";

interface MarkdownRendererProps {
  content: string;
  onWikiLinkClick?: (slug: string) => void;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

// GHSA-f3j2-2rq6-34g4: sanitize raw HTML before rendering harvested notes.
const wikiSchema: typeof defaultSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    a: [
      ...(defaultSchema.attributes?.a ?? []),
      ["className", "wikilink"],
      "dataSlug",
    ],
  },
};

// Transform [[wikilinks]] into <a> tags before rendering
function preprocessWikilinks(content: string): string {
  return content.replace(
    /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g,
    (_, slug, label) => {
      const displayText = label || slug;
      const href = slug.trim().toLowerCase().replace(/\s+/g, "-");
      return `<a href="/system?doc=${escapeHtml(href)}" class="wikilink" data-slug="${escapeHtml(href)}">${escapeHtml(displayText)}</a>`;
    }
  );
}

// Strip YAML frontmatter from content
function stripFrontmatter(content: string): string {
  const match = content.match(/^---\n[\s\S]*?\n---\n?/);
  return match ? content.slice(match[0].length) : content;
}

const components: Components = {
  h1: ({ children }) => (
    <h1
      className="text-[30px] font-light text-halo leading-tight mb-6 pb-3 border-b border-line-2"
    >
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2
      className="text-[20px] font-bold text-halo mt-9 mb-4 pb-1.5 border-b border-line-1"
    >
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3
      className="text-[17px] font-bold text-halo mt-6 mb-3"
    >
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4
      className="text-[15.5px] font-bold text-bone mt-5 mb-2"
    >
      {children}
    </h4>
  ),
  p: ({ children }) => (
    <p
      className="text-[15px] font-medium text-bone leading-relaxed mb-4"
    >
      {children}
    </p>
  ),
  a: ({ href, children, className, ...props }) => {
    // Wikilink (preprocessed)
    if (className === "wikilink" || href?.startsWith("/system?doc=")) {
      const slug = (props as Record<string, string>)["data-slug"] || href?.replace("/system?doc=", "") || "";
      return (
        <Link
          href={`/system?doc=${slug}`}
          className="text-halo font-semibold underline decoration-[color:var(--slate)] decoration-dotted underline-offset-[3px] hover:decoration-[color:var(--halo)] transition-colors"
        >
          {children}
        </Link>
      );
    }
    // External link
    if (href?.startsWith("http")) {
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-halo underline decoration-[color:var(--slate)] underline-offset-2 hover:decoration-[color:var(--halo)] transition-colors"
        >
          {children}
        </a>
      );
    }
    // Internal link
    return (
      <Link href={href || "#"} className="text-halo underline decoration-[color:var(--slate)] underline-offset-2 hover:decoration-[color:var(--halo)] transition-colors">
        {children}
      </Link>
    );
  },
  code: ({ className, children, ...props }) => {
    const isBlock = className?.startsWith("language-");
    if (isBlock) {
      return (
        <code className={`${className} text-[12.5px] font-mono`} {...props}>
          {children}
        </code>
      );
    }
    return (
      <code className="px-1.5 py-0.5 font-mono text-[12.5px] rounded-sm bg-surface-1 text-bone">
        {children}
      </code>
    );
  },
  pre: ({ children }) => (
    <pre className="rounded-md glass-sunken p-4 mb-4 overflow-x-auto text-[12.5px] font-mono leading-relaxed">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto mb-4">
      <table className="w-full text-[14px] border-collapse">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => (
    <thead>
      {children}
    </thead>
  ),
  th: ({ children }) => (
    <th
      className="px-3 py-1.5 text-left text-[12.5px] font-semibold text-pewter border-b border-line-2"
    >
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td
      className="px-3 py-1.5 font-medium text-ash border-b border-line-1"
    >
      {children}
    </td>
  ),
  tr: ({ children }) => (
    <tr className="hover:bg-surface-3 transition-colors">
      {children}
    </tr>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-line-3 pl-4 py-1 my-4 italic text-ash">
      {children}
    </blockquote>
  ),
  ul: ({ children }) => (
    <ul className="list-none space-y-1 mb-4 pl-4">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="list-decimal space-y-1 mb-4 pl-6 text-[15px] font-medium text-bone marker:text-pewter marker:font-mono">
      {children}
    </ol>
  ),
  li: ({ children }) => (
    <li className="text-[15px] font-medium text-bone leading-relaxed relative pl-3 before:content-[''] before:absolute before:left-0 before:top-[11px] before:w-[5px] before:h-[1.5px] before:bg-[color:var(--ash)]"
    >
      {children}
    </li>
  ),
  hr: () => (
    <hr className="border-line-2 my-6" />
  ),
  img: ({ src, alt }) => {
    const path = typeof src === "string" ? src.trim() : undefined;
    // Render local images only. A remote image would contact a third party when the note opens.
    if (!path || /[\u0000-\u001f\u007f]/.test(path) || /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(path)) return alt || null;
    return <img src={path} alt={alt || ""} className="rounded-md border border-line-1 max-w-full my-4" />;
  },
  strong: ({ children }) => (
    <strong className="text-halo font-bold">{children}</strong>
  ),
  em: ({ children }) => (
    <em className="text-ash italic">{children}</em>
  ),
};

export default function MarkdownRenderer({ content }: MarkdownRendererProps) {
  const processed = preprocessWikilinks(stripFrontmatter(content));

  return (
    <div className="wiki-content max-w-none">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, wikiSchema], rehypeHighlight]}
        components={components}
      >
        {processed}
      </ReactMarkdown>
    </div>
  );
}

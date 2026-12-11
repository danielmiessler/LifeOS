"use client";

import { Sparkles, MessageSquare, FolderOpen, BookOpen } from "lucide-react";

interface EmptyStateGuideProps {
  /** What this section is — used in the headline. e.g. "Telos", "Knowledge Archive". */
  section: string;
  /** Short sentence describing what kind of content lives here. */
  description: string;
  /** Subdir under LIFEOS/USER/ that holds this section's data, if any. e.g. "TELOS". */
  userDir?: string;
  /** Concrete interview command to surface. Defaults to "/interview". */
  interviewCommand?: string;
  /** Optional CTA-style example prompt the user can paste to the DA. */
  daPromptExample?: string;
  /** Hide a path if it doesn't apply (e.g. some sections aren't interview-driven). */
  hideInterview?: boolean;
}

// Halo: a hairline section on the room (no card), Jura words, mono paths.
const CODE = "px-1.5 py-0.5 rounded-sm bg-surface-1 text-halo text-[12.5px] font-mono";

export default function EmptyStateGuide({
  section,
  description,
  userDir,
  interviewCommand = "/interview",
  daPromptExample,
  hideInterview = false,
}: EmptyStateGuideProps) {
  const userPath = userDir ? `~/.claude/LIFEOS/USER/${userDir}/` : "~/.claude/LIFEOS/USER/";
  const readmePath = userDir ? `~/.claude/LIFEOS/USER/${userDir}/README.md` : "~/.claude/LIFEOS/USER/README.md";
  const defaultDaPrompt = daPromptExample ?? `help me set up my ${section.toLowerCase()}`;

  return (
    <div className="halo-section pb-2">
      <div className="flex items-start gap-3 mb-4 min-w-0">
        <Sparkles className="w-5 h-5 text-pewter mt-0.5 shrink-0" strokeWidth={1.5} />
        <div className="flex-1 min-w-0">
          <h3 className="text-[17px] font-bold text-halo">
            {section} is empty — let's fill it in
          </h3>
          <p className="text-[14.5px] font-medium text-ash mt-1">{description}</p>
        </div>
      </div>

      <div className="space-y-2.5 ml-1 min-w-0">
        {!hideInterview && (
          <div className="flex items-start gap-2.5 text-[14.5px] font-medium">
            <MessageSquare className="w-4 h-4 text-pewter mt-0.5 shrink-0" strokeWidth={1.6} />
            <div className="min-w-0 break-words">
              <span className="text-bone">Run </span>
              <code className={CODE}>
                {interviewCommand}
              </code>
              <span className="text-ash">
                {" "}— your DA walks you through the questions and writes the answers to disk.
              </span>
            </div>
          </div>
        )}

        <div className="flex items-start gap-2.5 text-[14.5px] font-medium">
          <FolderOpen className="w-4 h-4 text-pewter mt-0.5 shrink-0" strokeWidth={1.6} />
          <div className="min-w-0 break-words">
            <span className="text-bone">Edit files at </span>
            <code className={`${CODE} break-all`}>
              {userPath}
            </code>
            <span className="text-ash">
              {" "}— or import existing data (Obsidian, Notion, journals) with the{" "}
            </span>
            <code className={CODE}>
              Migrate
            </code>
            <span className="text-ash"> skill.</span>
          </div>
        </div>

        <div className="flex items-start gap-2.5 text-[14.5px] font-medium">
          <BookOpen className="w-4 h-4 text-pewter mt-0.5 shrink-0" strokeWidth={1.6} />
          <div className="min-w-0 break-words">
            <span className="text-bone">Read </span>
            <code className={`${CODE} break-all`}>
              {readmePath}
            </code>
            <span className="text-ash"> for the full layout and customization guide.</span>
          </div>
        </div>

        <div className="flex items-start gap-2.5 text-[14.5px] font-medium pt-1">
          <Sparkles className="w-4 h-4 text-pewter mt-0.5 shrink-0" strokeWidth={1.6} />
          <div className="min-w-0 break-words">
            <span className="text-bone">Or just ask your DA: </span>
            <span className="text-halo italic">"{defaultDaPrompt}"</span>
          </div>
        </div>
      </div>
    </div>
  );
}

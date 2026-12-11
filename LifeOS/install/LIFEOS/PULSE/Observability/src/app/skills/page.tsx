"use client";

import { Suspense, useMemo, useState } from "react";
import { apiSend, useApi, useApiMutation } from "@/lib/api";
import { useSearchParams } from "next/navigation";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { Zap, ArrowLeft, Pencil, Check, X, Loader2 } from "lucide-react";
import Link from "next/link";
import { fmtDateParts } from "@/lib/time";
import { PageShell, PageHeader, Panel, TabBar } from "@/components/ui/chrome";
import { EditsRegion, SkillCard, SkillsGlance, TriggersRegion } from "./SkillsViews";
import { isPrivateSkill, triggerCount, type SkillMeta } from "./skillsData";
import { Button } from "@/components/ui/button";
import { useTemplateMode } from "@/lib/use-template-mode";
import ShippedMark from "./ShippedMark";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { rowsWithheld } from "../../../../samples/overlay";
import { OBSERVER_ROWS_NOTE } from "@/components/SampleMark";

/** The one step that makes the skills page the reader's own on a first install (Pulse ISA F67). */
const FIRST_SKILL = {
  label: "Make your first skill",
  prompt: "Use the CreateSkill skill to make my first skill: ask me what I do often enough to want a skill for it, then scaffold it and show me how to trigger it.",
} as const;

interface SkillDetail {
  name: string;
  description: string;
  effort: string;
  content: string;
  filePath: string;
  lastModified: string;
  wordCount: number;
}

function SkillsLanding({ skills, answer }: { skills: SkillMeta[]; answer?: unknown }) {
  const [tab, setTab] = useState<"public" | "private">("public");
  const now = useMemo(() => new Date(), [skills]);
  const privateSkills = skills.filter(isPrivateSkill);
  const publicSkills = skills.filter((s) => !isPrivateSkill(s));
  const active = tab === "public" ? publicSkills : privateSkills;
  const maxPhrases = Math.max(1, ...skills.map((s) => triggerCount(s.description)));
  // On a first install every skill listed is one LifeOS ships: the header says so and offers the step that adds the
  // reader's own, so the list never reads as someone else's records. A set-up install's header is unchanged.
  const template = useTemplateMode();
  // Observer mode answers only the skills that ship (lib/observer-public.ts, Pulse ISA F73): the answer's "rows:skills"
  // entry says private ones were left out. They are hidden, not absent, and how many is private too, so no count of them
  // is drawn; while observer mode is on the page says so even when the answer names no such entry.
  const { observerMode, confirmed } = useObserverMode();
  const privateHidden = rowsWithheld(answer, "skills") !== null || (observerMode && confirmed);

  return (
    <PageShell>
      <PageHeader
        title="Skills"
        icon={Zap}
        subtitle="Domain-specific capabilities that activate on trigger phrases. Each skill bundles prompts, intents, tools, and templates into a self-contained unit."
        actions={template && skills.length > 0 ? <ShippedMark what="skills" label={FIRST_SKILL.label} prompt={FIRST_SKILL.prompt} /> : undefined}
      />

      {skills.length === 0 ? (
        <EmptyStateGuide
          section="Skills"
          description="Skills are capabilities your DA picks up on trigger phrases. They are listed here, public and private, as soon as the skills folder has any."
          hideInterview
          daPromptExample="show me how to add my first skill"
        />
      ) : (
        <>
          {/* The answer first, drawn: every skill by when it was last edited, public against private, and how many
              phrases route to each (SkillsViews.tsx). */}
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-5 min-w-0">
            <SkillsGlance skills={skills} now={now} privateHidden={privateHidden} />
            <EditsRegion skills={skills} now={now} />
          </div>
          <TriggersRegion skills={skills} limit={5} />

          <TabBar
            tabs={[
              { id: "public", label: "Public", hint: publicSkills.length },
              { id: "private", label: "Private", hint: privateHidden ? "hidden" : privateSkills.length },
            ]}
            active={tab}
            onChange={setTab}
          />

          {tab === "private" && privateHidden && (
            <p className="-mt-2 text-[13px] text-pewter" data-observer-hidden="">{OBSERVER_ROWS_NOTE}</p>
          )}
          {tab === "private" && !privateHidden && (
            <p className="-mt-2 text-[13px] text-pewter">
              Prefixed with _ and all-caps — personal integrations and platform-specific
              automations, read live from your skills directory.
            </p>
          )}

          {/* Private skills describe personal domains; observer mode withholds them at the daemon (Pulse ISA F73). */}
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 300px), 1fr))" }}
            data-sensitive={tab === "private" ? "" : undefined}
          >
            {active.map((skill) => (
              <SkillCard key={skill.name} skill={skill} now={now} maxPhrases={maxPhrases} />
            ))}
          </div>
        </>
      )}
    </PageShell>
  );
}

function SkillDetailView({ skill }: { skill: SkillDetail }) {
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState(skill.content);
  const skillPath = `/api/wiki/skills/${encodeURIComponent(skill.name)}`;

  const mutation = useApiMutation((content: string) => apiSend(skillPath, "PUT", { content }), {
    invalidates: [skillPath],
    onSuccess: () => setEditing(false),
  });

  const isPrivate = skill.name.startsWith("_") && skill.name === skill.name.toUpperCase();

  return (
    <div
      className="max-w-4xl mx-auto w-full px-4 sm:px-8 pt-6 pb-14 flex flex-col gap-6 page-enter"
      data-sensitive={isPrivate ? "" : undefined}
    >
      <PageHeader
        title={
          <span className="flex items-center gap-3 min-w-0">
            <Link href="/skills" className="text-ash hover:text-halo transition-colors shrink-0" aria-label="Back to skills">
              <ArrowLeft className="w-5 h-5" strokeWidth={1.6} />
            </Link>
            <span className="truncate">{skill.name}</span>
          </span>
        }
        subtitle={
          <span className="font-mono text-[13px] text-pewter">
            {skill.wordCount} words ·{" "}
            {fmtDateParts(skill.lastModified, { month: "short", day: "numeric", year: "numeric" })}
          </span>
        }
        actions={
        <div className="flex items-center gap-2">
          {editing ? (
            <>
              <Button
                size="sm"
                onClick={() => mutation.mutate(editContent)}
                disabled={mutation.isPending}
              >
                {mutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Check className="w-4 h-4" />
                )}
                Save
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setEditing(false);
                  setEditContent(skill.content);
                }}
              >
                <X className="w-4 h-4" />
                Cancel
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setEditing(true);
                setEditContent(skill.content);
              }}
            >
              <Pencil className="w-4 h-4" />
              Edit
            </Button>
          )}
        </div>
        }
      />

      {mutation.isError && (
        <div className="font-mono text-[13px] text-flare" role="alert">
          Failed to save changes.
        </div>
      )}

      {editing ? (
        <textarea
          value={editContent}
          onChange={(e) => setEditContent(e.target.value)}
          className="glass-sunken w-full h-[600px] rounded-md p-4 font-mono text-[13px] leading-relaxed resize-y text-bone outline-none focus:border-line-3"
          spellCheck={false}
        />
      ) : (
        <Panel>
          <div className="prose prose-invert max-w-none">
            <MarkdownRenderer content={skill.content} />
          </div>
        </Panel>
      )}
    </div>
  );
}

function SkillsPageInner() {
  const searchParams = useSearchParams();
  const skillName = searchParams.get("name");
  const isViewing = !!skillName;

  const { data: listData, isError: listError } = useApi<{ skills: SkillMeta[]; total: number }>(isViewing ? null : "/api/wiki/skills", { staleTime: 30_000 });

  const { data: detailData, isError: detailError } = useApi<SkillDetail>(isViewing ? `/api/wiki/skills/${encodeURIComponent(skillName!)}` : null);

  if (isViewing && detailData) {
    return <SkillDetailView skill={detailData} />;
  }

  if (!isViewing && listData) {
    return <SkillsLanding skills={listData.skills} answer={listData} />;
  }

  if (isViewing ? detailError : listError) {
    return (
      <div className="flex items-center justify-center h-full p-6 text-center">
        <div className="text-[14px] font-semibold text-ash">
          {isViewing ? "That skill could not be opened." : "The skill list could not be read right now."}{" "}
          {isViewing && <a href="/skills" className="underline underline-offset-4 hover:text-halo">Back to skills</a>}
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-[14px] font-semibold text-pewter">Loading...</div>
    </div>
  );
}

export default function SkillsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <div className="text-[14px] font-semibold text-pewter">Loading...</div>
        </div>
      }
    >
      <SkillsPageInner />
    </Suspense>
  );
}

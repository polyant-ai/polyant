// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  User,
  Heart,
  Wrench,
  Shield,
  Sparkles,
  Brain,
  UserCircle,
} from "lucide-react";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { api, getUserErrorMessage, type PromptSection } from "@/lib/api";
import { useI18n } from "@/lib/i18n/context";
import type { TranslationKey } from "@/lib/i18n/types";
import { usePageSaveAction } from "./page-actions-context";
import { OutlineLayout } from "@/components/layout/page-outline";

const PROMPT_ICONS: Record<string, React.ElementType> = {
  "01-identity": User,
  "02-soul": Heart,
  "03-tooling": Wrench,
  "04-safety": Shield,
  "05-skills": Sparkles,
  "06-memory": Brain,
  "07-user-identity": UserCircle,
};

/**
 * The seven sections every agent is created with are DB rows titled in English
 * (the engine seeds `Identity`, `Soul`, ...). The panel shows a translated label
 * and a one-line description for those keys; a section the author added shows
 * its own title.
 */
const DEFAULT_SECTION_COPY: Record<string, { label: TranslationKey; description: TranslationKey }> = {
  "01-identity": { label: "prompts.section.identity", description: "prompts.section.identity.description" },
  "02-soul": { label: "prompts.section.soul", description: "prompts.section.soul.description" },
  "03-tooling": { label: "prompts.section.tooling", description: "prompts.section.tooling.description" },
  "04-safety": { label: "prompts.section.safety", description: "prompts.section.safety.description" },
  "05-skills": { label: "prompts.section.skills", description: "prompts.section.skills.description" },
  "06-memory": { label: "prompts.section.memory", description: "prompts.section.memory.description" },
  "07-user-identity": { label: "prompts.section.userIdentity", description: "prompts.section.userIdentity.description" },
};

interface Props {
  slug: string;
  prompts: PromptSection[];
  onUpdate: (prompts: PromptSection[]) => void;
}

export function PromptsTab({ slug, prompts, onUpdate }: Props) {
  const { t } = useI18n();
  const headingIdPrefix = useId();
  const [edited, setEdited] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const sectionLabel = (prompt: PromptSection) => {
    const copy = DEFAULT_SECTION_COPY[prompt.key];
    return copy ? t(copy.label) : prompt.title;
  };

  const handleChange = (key: string, content: string) => {
    setEdited((prev) => ({ ...prev, [key]: content }));
  };

  const dirtyKeys = useMemo(() => {
    const set = new Set<string>();
    for (const key of Object.keys(edited)) {
      const original = prompts.find((p) => p.key === key);
      if (original && edited[key] !== original.content) set.add(key);
    }
    return set;
  }, [edited, prompts]);

  const isDirty = dirtyKeys.size > 0;

  const handleSave = async () => {
    const sections = Object.entries(edited)
      .filter(([key, content]) => {
        const original = prompts.find((p) => p.key === key);
        return original && content !== original.content;
      })
      .map(([key, content]) => ({ key, content }));

    if (sections.length === 0) return;

    setSaving(true);
    try {
      const { prompts: updated } = await api.prompts.update(slug, sections);
      onUpdate(updated);
      setEdited({});
      toast.success(t("prompts.saved"));
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("prompts.saveFailed")));
    } finally {
      setSaving(false);
    }
  };

  usePageSaveAction({ isDirty, saving, onSave: handleSave });

  return (
    <div>
      {/* Stacked sections — always expanded; the index on the right jumps between them and marks the edited ones. */}
      <OutlineLayout>
        <div className="space-y-10">
          {prompts.map((prompt, index) => {
            const headingId = `${headingIdPrefix}-${index}`;
            const Icon = PROMPT_ICONS[prompt.key] ?? Sparkles;
            const dirty = dirtyKeys.has(prompt.key);
            const value = edited[prompt.key] ?? prompt.content;
            return (
              <section
                key={prompt.key}
                data-section-key={prompt.key}
                data-outline={sectionLabel(prompt)}
                data-outline-dirty={dirty ? "" : undefined}
              >
                <header className="mb-3 flex items-center gap-2">
                  <Icon className="h-4 w-4 text-muted-foreground" />
                  <h3 id={headingId} className="text-base font-semibold">{sectionLabel(prompt)}</h3>
                  {dirty && (
                    <Badge variant="secondary" className="ml-auto text-xs">
                      {t("prompts.modified")}
                    </Badge>
                  )}
                </header>
                {DEFAULT_SECTION_COPY[prompt.key] && (
                  <p className="mb-3 text-sm text-muted-foreground">
                    {t(DEFAULT_SECTION_COPY[prompt.key].description)}
                  </p>
                )}
                <Textarea
                  aria-labelledby={headingId}
                  className="min-h-[240px] font-mono text-sm"
                  value={value}
                  onChange={(e) => handleChange(prompt.key, e.target.value)}
                />
              </section>
            );
          })}
        </div>
      </OutlineLayout>
    </div>
  );
}

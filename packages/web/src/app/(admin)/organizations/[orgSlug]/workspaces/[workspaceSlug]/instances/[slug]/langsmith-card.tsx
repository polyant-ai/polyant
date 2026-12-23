// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SecretField } from "@/components/instance-secret/secret-field";
import { useInstanceSecret } from "@/components/instance-secret/use-instance-secret";
import { SECRET_KEYS } from "@/lib/provider-secrets";
import { api, getUserErrorMessage, type Instance, type LangSmithKeyLookup } from "@/lib/api";
import { useI18n } from "@/lib/i18n/context";
import { usePageSaveAction } from "./page-actions-context";
import { useDraft } from "./use-draft";
import { useLangsmithKeyLookup, type KeyQuestion } from "./use-langsmith-key-lookup";
import { Field, FieldControl, FieldDescription, FieldLabel } from "@/components/ui/field";

/** Names as LangSmith writes them, the same in every locale. */
const REGIONS: Record<Instance["langsmithRegion"], string> = {
  us: "US",
  eu: "EU",
  apac: "APAC",
  "aws-us": "US (AWS)",
  "azure-us": "US (Azure)",
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** How a key that can only send traces starts: it may not list its workspaces, so the ID is typed. */
const TRACING_KEY_PREFIX = "lsv2_tr_";

/**
 * LangSmith tracing, with its project, its key and its workspace.
 *
 * The region is not a choice: a key works in one region only, so LangSmith is
 * asked which one as soon as the key is typed. The same answer lists the
 * workspaces; one alone is selected by itself.
 *
 * Extracted from Generale, where it sat under the agent's name and description: it
 * traces what the agent DOES at runtime, which is the subject of the Parametri
 * page, not of the agent's identity.
 *
 * The key travels with the switch deliberately, like every key now: it is set
 * beside the thing that uses it, and its only use is the toggle three
 * centimetres above it.
 */
export function LangsmithCard({
  instance,
  onUpdate,
}: {
  instance: Instance;
  onUpdate: (instance: Instance) => void;
}) {
  const { t } = useI18n();
  const [saving, setSaving] = useState(false);
  const { draft, set, isDirty: fieldsDirty } = useDraft({
    enabled: instance.langsmithEnabled,
    project: instance.langsmithProject ?? "",
    region: instance.langsmithRegion,
    workspaceId: instance.langsmithWorkspaceId,
  });
  const { enabled, project, region, workspaceId } = draft;
  const key = useInstanceSecret(instance.slug, SECRET_KEYS.LANGSMITH);
  const typedKey = key.value || null;
  // The workspace the question names: the saved one for the stored key, and for
  // a typed key only an ID the person wrote, since a listed one needs no check.
  const [writtenId, setWrittenId] = useState(instance.langsmithWorkspaceId ?? "");
  const writtenIdValid = writtenId === "" || UUID.test(writtenId);

  const applyAnswer = (asked: KeyQuestion, found: LangSmithKeyLookup) => {
    if (found.status !== "found") return;
    set("region", found.region);
    const only = found.workspaces.length === 1 ? found.workspaces[0].id : null;
    // The stored key keeps its saved workspace unless its traces are being refused.
    if (asked.apiKey) set("workspaceId", asked.workspaceId ?? only);
    else if (!found.canTrace && only) set("workspaceId", only);
  };
  const question: KeyQuestion | null =
    enabled && writtenIdValid && (typedKey || key.configured)
      ? { apiKey: typedKey, workspaceId: writtenId || null }
      : null;
  const { result, checking, retry } = useLangsmithKeyLookup(instance.slug, question, applyAnswer);

  const workspaces = result?.status === "found" ? result.workspaces : [];
  const tracingKey = typedKey?.startsWith(TRACING_KEY_PREFIX) ?? false;
  const asksForId =
    !writtenIdValid ||
    (result?.status === "found" && workspaces.length === 0 && (!result.canTrace || writtenId !== "")) ||
    (result?.status === "rejected" && (tracingKey || (!typedKey && writtenId !== ""))) ||
    (checking && writtenId !== "" && tracingKey);
  const listed = workspaces.some((w) => w.id === workspaceId);
  // A saved workspace the key no longer reaches counts as none: it is not in the list.
  const workspaceMissing =
    result?.status === "found" && !result.canTrace && (workspaces.length > 0 ? !listed : !workspaceId);
  const selectedWorkspace = listed && workspaceId ? workspaceId : workspaces.length === 1 ? workspaces[0].id : "";
  const rejection = t(tracingKey ? "settings.tab.langsmithTracingKeyRejected" : "settings.tab.langsmithKeyRejected");

  // The region and the workspace describe the key: without it the workspace goes too.
  const removeKey = async () => {
    if (!(await key.remove())) return;
    setWrittenId("");
    try {
      onUpdate((await api.instances.update(instance.slug, { langsmithWorkspaceId: null })).instance);
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("general.saveFailed")));
    }
  };

  const changeKey = (value: string) => {
    key.setValue(value.trim());
    // Another key, another organization: nothing known of the previous one holds.
    setWrittenId(value.trim() ? "" : (instance.langsmithWorkspaceId ?? ""));
    set("region", instance.langsmithRegion);
    set("workspaceId", value.trim() ? null : instance.langsmithWorkspaceId);
  };

  // A pending key is a reason to enable Save too: without this the field would
  // accept a paste and offer no way to commit it.
  const isDirty = fieldsDirty || key.dirty;

  // Saving a key LangSmith refuses, or without the workspace it needs, leaves an
  // agent whose traces are all lost with nothing to see. A key that could not be
  // checked is saved: LangSmith being down is no reason to refuse it. A stored key
  // is waited for too: its answer may correct the region this save would write.
  const blockedReason = !enabled
    ? null
    : !writtenIdValid || workspaceMissing
      ? t("settings.tab.langsmithWorkspaceRequired")
      : isDirty && (checking || key.loading)
        ? t("settings.tab.langsmithKeyChecking")
        : key.dirty && result?.status === "rejected"
          ? rejection
          : null;

  const handleSave = async () => {
    setSaving(true);
    try {
      // The secret first: if it fails, the flag that depends on it is not yet
      // saved, so the agent is never left tracing with no credential.
      await key.save();
      const { instance: updated } = await api.instances.update(instance.slug, {
        langsmithEnabled: enabled,
        langsmithProject: project || null,
        langsmithRegion: region,
        langsmithWorkspaceId: workspaceId,
      });
      onUpdate(updated);
      toast.success(t("general.saved"));
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("general.saveFailed")));
    } finally {
      setSaving(false);
    }
  };

  usePageSaveAction({ isDirty, saving, onSave: handleSave, blockedReason });

  return (
    <section className="space-y-4 rounded-lg border p-4">
      <Field id="agent-langsmith" className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <FieldLabel className="text-base font-medium">
            {t("settings.tab.langsmith")}
          </FieldLabel>
          <FieldDescription className="text-sm text-muted-foreground">{t("settings.tab.langsmithHelp")}</FieldDescription>
        </div>
        <FieldControl>
          <Switch checked={enabled} onCheckedChange={(v) => set("enabled", v)} />
        </FieldControl>
      </Field>

      {/* The project, the key and the workspace appear only once tracing is on: they are its
          configuration, and showing them off reads as "fill these in first". */}
      {enabled && (
        <>
          <div className="space-y-2">
            <Label htmlFor="agent-langsmith-project">{t("settings.tab.langsmithProject")}</Label>
            <Input
              id="agent-langsmith-project"
              value={project}
              onChange={(e) => set("project", e.target.value)}
              placeholder={t("settings.tab.langsmithProjectPlaceholder")}
            />
          </div>

          <SecretField
            label={t("settings.tab.langsmithApiKey")}
            value={key.value}
            onChange={changeKey}
            configured={key.configured}
            visible={key.visible}
            onToggleVisibility={key.toggleVisibility}
            placeholder={
              key.configured
                ? t("settings.tab.keyPlaceholderSet")
                : t("settings.tab.keyPlaceholder")
            }
            onRemove={key.configured ? removeKey : undefined}
          />

          {question && (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              {checking && <span>{t("settings.tab.langsmithKeyChecking")}</span>}
              {result?.status === "found" && (
                <span>{t("settings.tab.langsmithRegionValue", { region: REGIONS[result.region] })}</span>
              )}
              {result?.status === "rejected" && <span className="text-destructive">{rejection}</span>}
              {result?.status === "unreachable" && (
                <>
                  <span>{t("settings.tab.langsmithKeyUnverified")}</span>
                  <Button type="button" variant="outline" size="sm" onClick={retry}>
                    {t("common.retry")}
                  </Button>
                </>
              )}
            </div>
          )}

          {workspaces.length > 0 && (
            <div className="space-y-2">
              <Label htmlFor="agent-langsmith-workspace">{t("settings.tab.langsmithWorkspace")}</Label>
              <Select value={selectedWorkspace} onValueChange={(value) => set("workspaceId", value)}>
                <SelectTrigger
                  id="agent-langsmith-workspace"
                  aria-describedby={workspaceMissing ? "agent-langsmith-workspace-error" : undefined}
                  aria-invalid={workspaceMissing}
                  className="w-full max-w-sm"
                >
                  <SelectValue placeholder={t("settings.tab.langsmithWorkspacePlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {workspaces.map((w) => (
                    <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {workspaceMissing && (
                <p id="agent-langsmith-workspace-error" role="alert" className="text-xs text-destructive">
                  {t("settings.tab.langsmithWorkspaceRequired")}
                </p>
              )}
            </div>
          )}

          {asksForId && (
            <div className="space-y-2">
              <Label htmlFor="agent-langsmith-workspace-id">{t("settings.tab.langsmithWorkspaceId")}</Label>
              <Input
                id="agent-langsmith-workspace-id"
                aria-describedby="agent-langsmith-workspace-id-help"
                aria-invalid={!writtenIdValid}
                className="max-w-sm"
                value={writtenId}
                onChange={(e) => {
                  const id = e.target.value.trim();
                  setWrittenId(id);
                  set("workspaceId", id || null);
                }}
              />
              <p id="agent-langsmith-workspace-id-help" className="text-xs text-muted-foreground">
                {t("settings.tab.langsmithWorkspaceIdHelp")}
              </p>
            </div>
          )}
        </>
      )}
    </section>
  );
}

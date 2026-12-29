// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import Image from "next/image";
import { Trash2, Download, MoreHorizontal, Bot } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { FavoriteAgentButton } from "@/components/favorite-agent-button";
import { useFavoriteAgents } from "@/lib/nav/favorite-agents";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { LoadFailed } from "@/components/ui/load-failed";
import { Skeleton } from "@/components/ui/skeleton";
import { downloadBlob } from "@/lib/download";
import { isSafeImageSrc } from "@/lib/utils";
import { api, getUserErrorMessage, isForbidden, type Instance, type ToolState, type ToolPluginInfo, type SkillState, type PromptSection } from "@/lib/api";
import { useResource } from "@/hooks/use-resource";
import { GeneralTab } from "./general-tab";
import { PromptsTab } from "./prompts-tab";
import { ToolsTab } from "./tools-tab";
import { McpServersTab } from "./mcp-servers-tab";
import { SkillsTab } from "./skills-tab";
import { ModelTab } from "./model-tab";
import { KnowledgeTab } from "./knowledge-tab";
import { ChannelsSection } from "./channels-section";
import { StatusTab } from "./status-tab";
import { TriggersWebhooksTab } from "./triggers-webhooks-tab";
import { TriggersScheduledTab } from "./triggers-scheduled-tab";
import { LogsTab } from "./logs-tab";
import { ParamsTab } from "./params-tab";
import { AgentConversationsTab } from "./agent-conversations-tab";
import { AgentMemoriesTab } from "./agent-memories-tab";
import { HooksTab } from "./hooks-tab";
import { PrivacyTab } from "./privacy-tab";
import { PageActionsProvider, usePageActions } from "./page-actions-context";
import { useI18n } from "@/lib/i18n/context";
import { instanceStatusLabel } from "@/lib/instance-status";
import { STICKY_PAGE_TOP_CLASS } from "@/components/layout/page-header";
import { agentSection, resolveAgentTab } from "@/lib/nav/agent-sections";
import { SectionActionsSlot } from "./section-actions";
import { useTenantPaths } from "@/lib/tenant/use-tenant-paths";
import { useStatusChecks } from "./use-status-checks";
import { AnalyticsTab, RoomTab, SectionLoading } from "./lazy-sections";

// Stable empties, so the status checks do not see a new list on every render.
const NO_TOOLS: ToolState[] = [];
const NO_PLUGINS: ToolPluginInfo[] = [];
const NO_SKILLS: SkillState[] = [];
const NO_PROMPTS: PromptSection[] = [];

/** A refused read leaves its part empty instead of failing the page; any other failure is one. */
const unlessRefused = <T,>(read: Promise<T>) =>
  read.catch((err: unknown) => {
    if (isForbidden(err)) return null;
    throw err;
  });

function HeaderSaveButton() {
  const { saveAction } = usePageActions();
  const { t } = useI18n();
  if (!saveAction) return null;
  const blocked = saveAction.blockedReason ?? null;
  return (
    <div className="flex items-center gap-3">
      {blocked && <span className="text-xs text-warning">{blocked}</span>}
      <Button
        size="sm"
        // `void`: the registered handler reports its own failures with a toast,
        // and an unhandled rejection here would be the only sign of one.
        onClick={() => void saveAction.onSave()}
        disabled={!saveAction.isDirty || saveAction.saving || blocked !== null}
      >
        {saveAction.saving ? t("common.saving") : t("common.save")}
      </Button>
    </div>
  );
}

function InstanceDetailContent() {
  const params = useParams<{ slug: string }>();
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { t } = useI18n();
  const paths = useTenantPaths();
  const favorites = useFavoriteAgents();

  // ONE resolver for the address, shared with the sidebar (`lib/nav/agent-sections.ts`):
  // it falls back to the landing section, so the two can never disagree about which
  // section is open. This file used to carry its own literal list of accepted values
  // and the test a second one.
  const activeTab = resolveAgentTab(searchParams.get("tab"));
  const section = agentSection(activeTab);
  const [instance, setInstance] = useState<Instance | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);

  // The sections opened for this agent so far. The agent's tools and skills
  // serve the overview, Tools and Skills; its prompts only Prompts. Each is read
  // when one of its sections first opens and kept while the person moves on, so
  // a link to any other section reads the agent alone.
  const [opened, setOpened] = useState({ slug: params.slug, tabs: [activeTab] });
  if (opened.slug !== params.slug) setOpened({ slug: params.slug, tabs: [activeTab] });
  else if (!opened.tabs.includes(activeTab)) setOpened({ slug: params.slug, tabs: [...opened.tabs, activeTab] });
  const wasOpened = (...tabs: string[]) =>
    tabs.some((tab) => tab === activeTab || (opened.slug === params.slug && opened.tabs.includes(tab)));

  // Tools, skills and prompts are each read with their own permission, so one
  // the caller's role lacks leaves that part empty.
  const needsLists = wasOpened("overview", "tools", "skills");
  const toolList = useResource(needsLists ? ["agent-tools", params.slug] : null, () => unlessRefused(api.tools.list(params.slug)));
  const skillList = useResource(needsLists ? ["agent-skills", params.slug] : null, () => unlessRefused(api.skills.list(params.slug)));
  const toolsRes = toolList.data;
  const skillsRes = skillList.data;
  // Two reads, so one that fails leaves what does not need it usable. The Tools section
  // needs both: switching a tool off also switches off the skills that rely on it.
  const failedLists = [toolList, skillList].filter((list) => list.error !== undefined && list.data === undefined);
  const listsSettled = [toolList, skillList].every((list) => list.data !== undefined || list.error !== undefined);
  const tools = toolsRes?.tools ?? NO_TOOLS;
  // False when the role cannot read the tool list, or the read failed: the status page
  // must not report a missing tool it has not seen.
  const toolsReadable = Boolean(toolsRes);
  // How the Tools section names each plugin; fixed for the engine's lifetime.
  const toolPlugins = toolsRes?.plugins ?? NO_PLUGINS;
  const skills = skillsRes?.skills ?? NO_SKILLS;
  const { mutate: mutateTools } = toolList;
  const { mutate: mutateSkills } = skillList;
  const setTools = useCallback(
    (next: ToolState[]) => mutateTools((list) => list && { ...list, tools: next }),
    [mutateTools],
  );
  const setSkills = useCallback(
    (next: SkillState[]) => mutateSkills((list) => list && { ...list, skills: next }),
    [mutateSkills],
  );

  const promptList = useResource(wasOpened("prompts") ? ["agent-prompts", params.slug] : null, () =>
    unlessRefused(api.prompts.list(params.slug)),
  );
  const prompts = promptList.data?.prompts ?? NO_PROMPTS;
  const { mutate: mutatePrompts } = promptList;
  const setPrompts = useCallback(
    (next: PromptSection[]) => mutatePrompts((list) => list && { ...list, prompts: next }),
    [mutatePrompts],
  );

  // The checks only show on the overview, and they need the tools and skills.
  const status = useStatusChecks({
    instance: wasOpened("overview") && listsSettled ? instance : null,
    tools,
    toolsReadable,
    skills,
  });

  useEffect(() => {
    // Only the agent decides whether the page exists.
    api.instances
      .get(params.slug)
      .then((res) => setInstance(res.instance))
      .catch(() => {
        toast.error(t("instances.detail.notFound"));
        router.push(paths.workspace("/instances"));
      })
      .finally(() => setLoading(false));
    // `paths` belongs here: it is read in the catch branch. It is safe as a
    // dependency because `useTenantPaths` memoizes on the two URL slugs, so the
    // identity is stable across renders and cannot re-trigger the fetch.
  }, [params.slug, router, t, paths]);

  const handleDelete = async () => {
    try {
      await api.instances.delete(params.slug);
      toast.success(t("instances.detail.deleted"));
      router.push(paths.workspace("/instances"));
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("instances.detail.deleteFailed")));
    }
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const blob = await api.exportImport.exportInstance(params.slug);
      const date = new Date().toISOString().slice(0, 10);
      downloadBlob(blob, `${params.slug}-export-${date}.json`);
      toast.success(t("exportImport.export.started"));
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("exportImport.export.failed")));
    } finally {
      setExporting(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-10 w-72" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  if (!instance) return null;

  const listPending = (list: { error: unknown; reload: () => void }) =>
    list.error !== undefined ? <LoadFailed onRetry={list.reload} /> : <SectionLoading />;
  const listsFailed = failedLists.length > 0 && (
    <LoadFailed className="py-4" onRetry={() => failedLists.forEach((list) => list.reload())} />
  );

  return (
    <PageActionsProvider>
    <div>
      {/* No breadcrumb here any more: "Agenti › this agent" is exactly what the
          sidebar now says while you are inside this destination — its back link
          and the subject beneath it — and the organization/workspace above them
          is in the header's trail. Two breadcrumbs for one position is the same
          "both surfaces try to say where you are" problem the takeover fixed. */}
      {/* The agent's name, Save and the open section's heading stay in view while the section scrolls. */}
      <div className={STICKY_PAGE_TOP_CLASS} data-page-header="sticky">
      <div className="flex items-center justify-between gap-4">
        {/* One line: icon, name, slug, status, all centred on it. On a narrow
            screen the slug and status wrap beneath, and the icon stays with the name. */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex min-w-0 items-center gap-3">
            {/* The same icon the agents list shows, with the same fallback. */}
            {instance.icon && isSafeImageSrc(instance.icon) ? (
              <Image
                src={instance.icon}
                alt=""
                width={40}
                height={40}
                className="size-10 shrink-0 rounded object-cover"
                data-testid="agent-icon"
                unoptimized
              />
            ) : (
              <Bot className="size-9 shrink-0 text-muted-foreground" data-testid="agent-icon" aria-hidden />
            )}
            <h1 className="min-w-0 truncate text-3xl font-semibold tracking-tight">
              {instance.name}
            </h1>
            <FavoriteAgentButton
              active={favorites.isFavorite(instance.id)}
              onToggle={() => favorites.toggle(instance.id)}
            />
          </div>
          <div className="flex items-center gap-2" data-testid="agent-header-meta">
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
              {instance.slug}
            </code>
            <Badge variant={instance.status === "active" ? "default" : "secondary"}>
              {instanceStatusLabel(instance.status, t)}
            </Badge>
          </div>
        </div>
        {/*
          Save is the only action at full weight here. Export and Delete moved
          into a menu: they are agent-level and rare, they were being read as
          part of the section you happened to be in, and Delete — irreversible —
          sat in the most prominent corner of the page at the same weight as a
          download.
        */}
        <div className="flex items-center gap-2">
          <HeaderSaveButton />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={t("common.moreActions")}>
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={handleExport} disabled={exporting}>
                <Download className="h-4 w-4" />
                {exporting
                  ? t("exportImport.export.downloading")
                  : t("exportImport.export.agentButton")}
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                onSelect={(event) => {
                  // The menu closes on select; opening the dialog from inside a
                  // closing menu loses the focus trap, so it is deferred to the
                  // page's own dialog state.
                  event.preventDefault();
                  setDeleteOpen(true);
                }}
              >
                <Trash2 className="h-4 w-4" />
                {t("instances.detail.deleteButton")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("instances.detail.deleteTitle")}</AlertDialogTitle>
                <AlertDialogDescription>
                  {t("instances.detail.deleteDescription", { name: instance.name })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                <AlertDialogAction onClick={handleDelete} variant="destructive">
                  {t("common.delete")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      {/*
        The section NAMES itself. With the tab row gone, the only thing saying
        which section was open was the lit row in the sidebar 500px to the left —
        and half the sections opened with an unheaded paragraph, so the page
        began mid-sentence. One heading, from the same registry the sidebar reads,
        so the two cannot drift.
      */}
      <div className="mt-8 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h2 className="text-2xl font-semibold tracking-tight">{t(section.titleKey)}</h2>
        </div>
        {/* The section's own buttons land here (`SectionActions`), beside its title. */}
        <div ref={setActionsSlot} className="flex max-w-full flex-wrap items-center gap-2" />
      </div>
      </div>

      <SectionActionsSlot value={actionsSlot}>
      <Tabs value={activeTab} onValueChange={(tab) => router.push(`${pathname}?tab=${tab}`)} className="mt-6">
        {/* Panoramica */}
        <TabsContent value="overview" data-tour="agent-overview">
          {listsSettled ? (
            <>
              {listsFailed}
              <StatusTab instance={instance} tools={toolsRes ? tools : null} skills={skillsRes ? skills : null} status={status} />
            </>
          ) : (
            <SectionLoading />
          )}
        </TabsContent>
        <TabsContent value="analytics" data-tour="agent-analytics">
          <AnalyticsTab slug={instance.slug} />
        </TabsContent>

        {/* Configurazione */}
        <TabsContent value="general" data-tour="agent-general">
          <GeneralTab instance={instance} onUpdate={setInstance} />
        </TabsContent>
        <TabsContent value="settings" data-tour="agent-settings">
          <ModelTab instance={instance} onUpdate={setInstance} onConfigurationChanged={status.refresh} />
        </TabsContent>
        <TabsContent value="channels" data-tour="agent-channels">
          <ChannelsSection instance={instance} onUpdate={setInstance} />
        </TabsContent>

        {/* Prompts, resources, knowledge, hooks and advanced parameters */}
        <TabsContent value="prompts" data-tour="agent-prompts">
          {promptList.data !== undefined ? (
            <PromptsTab slug={instance.slug} prompts={prompts} onUpdate={setPrompts} />
          ) : promptList.error !== undefined ? (
            <LoadFailed onRetry={promptList.reload} />
          ) : (
            <SectionLoading />
          )}
        </TabsContent>
        <TabsContent value="tools" data-tour="agent-tools">
          {toolsRes !== undefined && skillsRes !== undefined ? (
            <ToolsTab
              slug={instance.slug}
              tools={tools}
              skills={skills}
              memoryEnabled={instance.memoryEnabled}
              knowledgeEnabled={instance.knowledgeEnabled}
              plugins={toolPlugins}
              onToolsUpdate={setTools}
              onSkillsUpdate={setSkills}
              onConfigurationChanged={status.refresh}
            />
          ) : (
            listPending(toolList.error !== undefined ? toolList : skillList)
          )}
        </TabsContent>
        {/* MCP servers: their own section, no longer the tail of the Tools page.
            `mcp-servers.controller.ts` gates it on the CHANNEL permission — an MCP
            server is a connection this agent holds credentials for — so it fails on
            its own terms rather than borrowing another page's. */}
        <TabsContent value="mcp" data-tour="agent-mcp">
          <McpServersTab slug={instance.slug} />
        </TabsContent>
        <TabsContent value="skills" data-tour="agent-skills">
          {skillsRes !== undefined && listsSettled ? (
            <SkillsTab
              slug={instance.slug}
              skills={skills}
              onSkillsUpdate={setSkills}
              onToolsUpdate={setTools}
            />
          ) : (
            listPending(skillList)
          )}
        </TabsContent>
        <TabsContent value="knowledge" data-tour="agent-knowledge">
          <KnowledgeTab slug={instance.slug} instance={instance} onUpdate={setInstance} />
        </TabsContent>
        <TabsContent value="hooks" data-tour="agent-hooks">
          <HooksTab slug={instance.slug} />
        </TabsContent>
        <TabsContent value="params" data-tour="agent-params">
          <ParamsTab instance={instance} onUpdate={setInstance} />
        </TabsContent>

        {/* Automazioni */}
        <TabsContent value="webhooks" data-tour="agent-webhooks">
          <TriggersWebhooksTab slug={instance.slug} />
        </TabsContent>
        <TabsContent value="scheduled" data-tour="agent-scheduled">
          <TriggersScheduledTab slug={instance.slug} />
        </TabsContent>
        <TabsContent value="room" data-tour="agent-room">
          <RoomTab slug={instance.slug} />
        </TabsContent>

        {/* Governance — the gates, the compliance artifacts and the retention
            policy are not part of this build; what ships here is the opt-out. */}
        <TabsContent value="privacy" data-tour="agent-privacy">
          <PrivacyTab instance={instance} onUpdate={setInstance} />
        </TabsContent>

        {/* Conversations, memories and the Monitor: what this agent has done */}
        <TabsContent value="conversations" data-tour="agent-conversations">
          <AgentConversationsTab slug={instance.slug} />
        </TabsContent>
        <TabsContent value="memories" data-tour="agent-memories">
          <AgentMemoriesTab slug={instance.slug} />
        </TabsContent>
        <TabsContent value="logs" data-tour="agent-logs">
          <LogsTab slug={instance.slug} />
        </TabsContent>
      </Tabs>
      </SectionActionsSlot>
    </div>
    </PageActionsProvider>
  );
}

export default function InstanceDetailPage() {
  return (
    <Suspense fallback={null}>
      <InstanceDetailContent />
    </Suspense>
  );
}

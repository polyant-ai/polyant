// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useState } from "react";
import { toast } from "sonner";
import { LoadFailed } from "@/components/ui/load-failed";
import { Skeleton } from "@/components/ui/skeleton";
import { api, getUserErrorMessage } from "@/lib/api";
import type { RoomConfigResponse } from "@/lib/api-types";
import { useI18n } from "@/lib/i18n/context";
import { RoomConfigSection, type RoomFormState } from "./room-config-section";
import { BacklogSection, type BacklogEvent } from "./room-backlog-section";
import { ActivityLogSection, type ActivityLog } from "./room-activity-section";
import { useResource } from "@/hooks/use-resource";
import { useReloadFailureToast } from "@/hooks/use-reload-failure-toast";
import { usePageSaveAction } from "./page-actions-context";
import { useDraft } from "./use-draft";

interface Props {
  slug: string;
}

interface RoomConfig {
  id: string;
  enabled: boolean;
  prompt: string;
  outboundChannel: string | null;
  outboundTarget: string | null;
}

const EMPTY_ROOM_FORM: RoomFormState = {
  enabled: false,
  prompt: "",
  outboundChannel: "",
  outboundTarget: "",
};

const NO_ACTIVITY: ActivityLog[] = [];
const NO_BACKLOG: BacklogEvent[] = [];

function isConfiguredRoom(
  room: RoomConfigResponse | null,
): room is RoomConfigResponse & Required<Pick<RoomConfig, "id" | "enabled" | "prompt" | "outboundChannel" | "outboundTarget">> & { configured: true } {
  return room?.configured === true && typeof room.id === "string";
}

export function RoomTab({ slug }: Props) {
  const { t } = useI18n();
  const [saving, setSaving] = useState(false);
  const [backlogStatus, setBacklogStatus] = useState("pending");

  const { data, error, loading, reload } = useResource(["room", slug], async () => {
    const roomRes = await api.room.get(slug);
    if (!isConfiguredRoom(roomRes)) return { room: null, activity: [] as ActivityLog[] | null };
    // The log alone must not take the configuration and the backlog with it.
    const activity = await api.room.activity(slug, { limit: 50 }).then((logs) => logs ?? [], () => null);
    return { room: roomRes as RoomConfig, activity };
  });
  useReloadFailureToast(error, data !== undefined, t("common.loadFailed"));
  const room = data?.room ?? null;
  const activity = data?.activity ?? NO_ACTIVITY;
  const activityFailed = data?.activity === null;

  // The backlog follows the status filter, and only exists once the room does.
  const {
    data: backlogData,
    error: backlogError,
    reload: reloadBacklog,
  } = useResource(room ? ["room-backlog", slug, backlogStatus] : null, () =>
    api.room.backlog(slug, { status: backlogStatus }),
  );
  const backlog = backlogData?.events ?? NO_BACKLOG;

  const baseline: RoomFormState = room
    ? {
        enabled: room.enabled,
        prompt: room.prompt ?? "",
        outboundChannel: room.outboundChannel ?? "",
        outboundTarget: room.outboundTarget ?? "",
      }
    : EMPTY_ROOM_FORM;
  const { draft: roomForm, set, isDirty } = useDraft(baseline);
  const setRoomForm = (next: RoomFormState) => {
    for (const field of Object.keys(next) as (keyof RoomFormState)[]) set(field, next[field]);
  };

  async function handleSaveRoom() {
    setSaving(true);
    try {
      await api.room.upsert(slug, {
        enabled: roomForm.enabled,
        prompt: roomForm.prompt,
        outboundChannel: roomForm.outboundChannel || null,
        outboundTarget: roomForm.outboundTarget || null,
      });
      toast.success(t("room.saved"));
      reload();
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("room.saveFailed")));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteRoom() {
    try {
      await api.room.delete(slug);
      toast.success(t("room.deleted"));
      reload();
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("room.deleteFailed")));
    }
  }

  usePageSaveAction({ isDirty, saving, onSave: handleSaveRoom });

  if (loading && data === undefined) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-48 rounded-lg" />
        <Skeleton className="h-32 rounded-lg" />
      </div>
    );
  }

  // "Could not read the room" must not look like "no room yet": saving that form would overwrite it.
  if (error !== undefined && data === undefined) return <LoadFailed onRetry={reload} />;

  if (!room) {
    return (
      <div className="space-y-8">
        <RoomConfigSection form={roomForm} onChange={setRoomForm} isNew />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <RoomConfigSection
        form={roomForm}
        onChange={setRoomForm}
        onDelete={handleDeleteRoom}
        isNew={false}
      />

      <BacklogSection
        backlog={backlog}
        status={backlogStatus}
        onStatusChange={setBacklogStatus}
        onRetry={backlogError === undefined ? undefined : reloadBacklog}
      />
      <ActivityLogSection activity={activity} onRetry={activityFailed ? reload : undefined} />
    </div>
  );
}

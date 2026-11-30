// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useState } from "react";
import { CheckCircle2, Webhook, XCircle } from "lucide-react";
import { ActivityRow } from "./activity-row";
import { HookActions } from "./hook-actions";
import { useI18n } from "@/lib/i18n/context";
import type { HookEvent } from "@/lib/api";

export interface HookExecutionView {
  /** The stored run's id; absent on a summary streamed live, before the row is read. */
  id?: string;
  event: HookEvent;
  toolName: string;
  success: boolean;
  error?: string | null;
  durationMs: number;
  args?: Record<string, unknown> | null;
  result?: string | null;
}

/**
 * When a stored hook run started. Its row is written after the hook ends and
 * without waiting, so the write time does not follow the order the hooks ran in;
 * rows from before the start was recorded fall back to it.
 */
export function hookStartedAt(execution: { startedAt?: string | null; createdAt: string }): string {
  return execution.startedAt ?? execution.createdAt;
}

/** A stored result is JSON cut at a length limit: indent it when it still parses. */
function formatResult(result: string): string {
  try {
    return JSON.stringify(JSON.parse(result), null, 2);
  } catch {
    return result;
  }
}

function Block({ label, text, tone }: { label: string; text: string; tone?: "error" }) {
  return (
    <div>
      <p className="mb-1 font-medium">{label}</p>
      <pre className={`max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs ${tone === "error" ? "text-destructive" : "text-foreground"}`} data-private>{text}</pre>
    </div>
  );
}

export function HookExecutionPill({ execution, timestamp }: {
  execution: HookExecutionView;
  timestamp?: string;
}) {
  const { t } = useI18n();
  // The run's audit entries load the first time the row opens, not with the timeline.
  const [opened, setOpened] = useState(false);
  const { id, args, result, error } = execution;
  const detail = id || args != null || result != null || error ? (
    <div className="space-y-2">
      {error && <Block label={t("message.debug.outcomeError")} text={error} tone="error" />}
      {args != null && <Block label={t("message.debug.path.input")} text={JSON.stringify(args, null, 2)} />}
      {result != null && <Block label={t("message.debug.path.output")} text={formatResult(result)} />}
      {id && opened && <HookActions runId={id} />}
    </div>
  ) : undefined;
  return (
    <ActivityRow
      icon={<Webhook className="size-3.5" />}
      iconLabel={t("message.activity.hook")}
      tone="hook"
      timestamp={timestamp}
      detail={detail}
      onOpenChange={(open) => { if (open) setOpened(true); }}
      status={execution.success ? (
        <CheckCircle2 className="size-4 shrink-0 text-success" aria-label={t("message.activity.succeeded")} />
      ) : (
        <XCircle className="size-4 shrink-0 text-destructive" aria-label={t("message.activity.failed")} />
      )}
    >
      {t("message.activity.executed")} <code className="rounded bg-muted px-1 py-0.5 font-semibold">{execution.toolName}</code>{" "}
      {t("message.activity.onEvent")} <code className="rounded bg-muted px-1 py-0.5 font-semibold">{execution.event}</code>
    </ActivityRow>
  );
}

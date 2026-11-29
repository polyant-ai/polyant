// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { CheckCircle2, XCircle } from "lucide-react";
import { api, isForbidden } from "@/lib/api";
import { useResource } from "@/hooks/use-resource";
import { useI18n } from "@/lib/i18n/context";
import { formatActivityTimestamp } from "@/lib/format";

/**
 * What one hook run recorded in the tool audit log: the actions it took outside
 * the turn (a call hung up, a request queued). Loaded when shown. A reader
 * without `audit_log:read` sees nothing: the run's input and output stay.
 */
export function HookActions({ runId }: { runId: string }) {
  const { t, locale } = useI18n();
  const { data, error, loading } = useResource(["hook-actions", runId], () => api.auditLogs.forHookRun(runId));
  if (isForbidden(error)) return null;
  const items = data ? [...data.items].reverse() : [];
  return (
    <div>
      <p className="mb-1 font-medium">{t("message.hookActions.title")}</p>
      {loading && !data ? (
        <p className="text-xs text-muted-foreground">{t("message.hookActions.loading")}</p>
      ) : error ? (
        <p className="text-xs text-destructive">{t("message.hookActions.error")}</p>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("message.hookActions.none")}</p>
      ) : (
        <ul className="space-y-1.5">
          {items.map((entry) => (
            <li key={entry.id} className="rounded-md bg-muted p-2 text-xs text-foreground">
              <div className="flex items-center gap-2">
                {entry.success ? (
                  <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-label={t("message.activity.succeeded")} />
                ) : (
                  <XCircle className="size-3.5 shrink-0 text-destructive" aria-label={t("message.activity.failed")} />
                )}
                <code className="min-w-0 flex-1 break-all font-semibold">{entry.action}</code>
                <time className="shrink-0 tabular-nums text-muted-foreground">{formatActivityTimestamp(entry.createdAt, locale)}</time>
              </div>
              {entry.error && <p className="mt-1 whitespace-pre-wrap break-words text-destructive">{entry.error}</p>}
              {Object.keys(entry.details).length > 0 && (
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(entry.details, null, 2)}</pre>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

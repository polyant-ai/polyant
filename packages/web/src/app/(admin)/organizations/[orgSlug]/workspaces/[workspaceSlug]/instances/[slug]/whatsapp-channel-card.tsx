// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Copy, Eye, EyeOff, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { api, getUserErrorMessage, needsChannelCredentialsAgain, type ChannelConfig } from "@/lib/api";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useI18n } from "@/lib/i18n/context";
import type { TranslationKey } from "@/lib/i18n/types";
import { Field, FieldControl, FieldDescription, FieldLabel } from "@/components/ui/field";

type AuthMode = "authToken" | "apiKey";

interface Props {
  slug: string;
  channel: ChannelConfig | null;
  onChanged: () => void;
}

interface ChannelField {
  key: string;
  labelKey: TranslationKey;
  sensitive: boolean;
}

/** Field sets per credential mode. `accountSid` and `whatsappNumber` are common. */
const MODE_FIELDS: Record<AuthMode, ChannelField[]> = {
  authToken: [{ key: "authToken", labelKey: "channels.tab.whatsappAuthToken", sensitive: true }],
  apiKey: [
    { key: "apiKeySid", labelKey: "channels.tab.whatsappApiKeySid", sensitive: true },
    { key: "apiKeySecret", labelKey: "channels.tab.whatsappApiKeySecret", sensitive: true },
  ],
};

/**
 * WhatsApp is the only channel with two mutually exclusive credential shapes
 * plus a webhook URL to hand back to the operator, so it gets a dedicated card
 * instead of bending the generic field-list renderer in channels-tab.
 */
export function WhatsAppChannelCard({ slug, channel, onChanged }: Props) {
  const { t } = useI18n();
  const { copy } = useCopyToClipboard(2000, t("channels.tab.whatsappUrlCopyFailed"));
  const storedMode: AuthMode = channel?.config?.authMode === "apiKey" ? "apiKey" : "authToken";

  const [mode, setMode] = useState<AuthMode>(storedMode);
  const [enabled, setEnabled] = useState(channel?.enabled ?? false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const [webhookUrl, setWebhookUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [credentialsAgain, setCredentialsAgain] = useState(false);

  // Derived as primitives (not the `channel` object itself) so the effect
  // below depends only on values that actually change what it does. The
  // parent rebuilds `channel` as a fresh object after every list re-fetch
  // (e.g. after any save/delete elsewhere), which would otherwise re-trigger
  // this fetch of a secret-bearing URL on every unrelated re-render.
  const hasChannel = channel !== null;
  const isStoredApiKeyMode = storedMode === "apiKey";

  const loadWebhookUrl = useCallback(async () => {
    // Only an apiKey channel has a secret-bearing URL, and only after its
    // first save (the secret is minted server-side at that point).
    if (!isStoredApiKeyMode || !hasChannel) {
      setWebhookUrl(null);
      return;
    }
    try {
      const res = await api.channels.webhookUrl(slug);
      setWebhookUrl(res.webhookUrl);
    } catch {
      setWebhookUrl(null);
    }
  }, [slug, isStoredApiKeyMode, hasChannel]);

  useEffect(() => {
    void loadWebhookUrl();
  }, [loadWebhookUrl]);

  function updateValue(key: string, value: string) {
    setValues((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
  }

  function changeMode(next: AuthMode) {
    setMode(next);
    setDirty(true);
  }

  async function save() {
    setSaving(true);
    setCredentialsAgain(false);
    try {
      // Send only fields the operator actually filled in; the server merges
      // with the stored config and drops masked placeholders.
      const config: Record<string, string> = { authMode: mode };
      for (const [k, v] of Object.entries(values)) {
        if (v !== "") config[k] = v;
      }
      const result = await api.channels.set(slug, "whatsapp", config, enabled);
      toast.success(t("channels.tab.saved"));
      setValues({});
      setDirty(false);
      if (result.webhookUrl) {
        // The PUT response already carries the URL when the saved channel
        // ended up in apiKey mode — avoids a redundant GET round trip.
        setWebhookUrl(result.webhookUrl);
      } else if (mode === "apiKey") {
        await loadWebhookUrl();
      } else {
        setWebhookUrl(null);
      }
      onChanged();
    } catch (err) {
      if (needsChannelCredentialsAgain(err)) setCredentialsAgain(true);
      else toast.error(getUserErrorMessage(err, t("channels.tab.saveFailed")));
    } finally {
      setSaving(false);
    }
  }

  async function rotate() {
    try {
      const res = await api.channels.rotateWebhookSecret(slug);
      setWebhookUrl(res.webhookUrl);
      toast.success(t("channels.tab.saved"));
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("channels.tab.saveFailed")));
    }
  }

  async function copyWebhookUrl(url: string) {
    // A refused or missing clipboard raises a toast: the operator needs to know
    // whether the secret-bearing URL actually made it to the clipboard.
    if (await copy(url)) toast.success(t("channels.tab.whatsappUrlCopied"));
  }

  async function remove() {
    try {
      await api.channels.delete(slug, "whatsapp");
      toast.success(t("channels.tab.removed"));
      onChanged();
    } catch (err) {
      toast.error(getUserErrorMessage(err, t("channels.tab.removeFailed")));
    }
  }

  const fields: ChannelField[] = [
    { key: "accountSid", labelKey: "channels.tab.whatsappAccountSid", sensitive: true },
    ...MODE_FIELDS[mode],
    { key: "whatsappNumber", labelKey: "channels.tab.whatsappNumber", sensitive: false },
  ];

  return (
    <section className="space-y-4 rounded-lg border p-4">
      <Field id="whatsapp-enabled" className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <FieldLabel className="text-base font-medium">{t("channels.tab.whatsapp")}</FieldLabel>
            {channel && (
              <Badge variant={channel.enabled ? "default" : "secondary"} className="text-xs">
                {channel.enabled ? t("channels.tab.enabled") : t("channels.tab.disabled")}
              </Badge>
            )}
          </div>
          <FieldDescription className="text-sm text-muted-foreground">{t("channels.tab.whatsappHelp")}</FieldDescription>
        </div>
        <div className="flex items-center gap-2">
          {channel && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="icon" className="text-destructive">
                  <Trash2 className="h-4 w-4" />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t("channels.tab.removeTitle")}</AlertDialogTitle>
                  <AlertDialogDescription>{t("channels.tab.removeDescription")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={remove}
                    variant="destructive"
                  >
                    {t("common.delete")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
          <FieldControl>
            <Switch
              checked={enabled}
              onCheckedChange={(checked) => {
                setEnabled(checked);
                setDirty(true);
              }}
              disabled={saving}
            />
          </FieldControl>
        </div>
      </Field>

      <div className="space-y-1">
        <Label>{t("channels.tab.whatsappAuthMode")}</Label>
        <p className="text-xs text-muted-foreground">{t("channels.tab.whatsappAuthModeHelp")}</p>
        <Select value={mode} onValueChange={(v) => changeMode(v as AuthMode)}>
          <SelectTrigger aria-label={t("channels.tab.whatsappAuthMode")} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="authToken">{t("channels.tab.whatsappAuthModeToken")}</SelectItem>
            <SelectItem value="apiKey">{t("channels.tab.whatsappAuthModeApiKey")}</SelectItem>
          </SelectContent>
        </Select>
        {mode !== storedMode && (
          <p className="text-xs text-destructive">{t("channels.tab.whatsappModeSwitchWarning")}</p>
        )}
      </div>

      {fields.map((field) => {
        const stored = channel?.config?.[field.key];
        const placeholder = typeof stored === "string" ? stored : "";
        const isVisible = visible[field.key] ?? false;

        return (
          <div key={field.key} className="space-y-1">
            <Label htmlFor={`whatsapp-${field.key}`}>{t(field.labelKey)}</Label>
            <div className="relative">
              <Input
                id={`whatsapp-${field.key}`}
                type={field.sensitive && !isVisible ? "password" : "text"}
                value={values[field.key] ?? ""}
                onChange={(e) => updateValue(field.key, e.target.value)}
                placeholder={placeholder}
              />
              {field.sensitive && (
                <button
                  type="button"
                  onClick={() => setVisible((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}
                  aria-label={t(isVisible ? "common.hide" : "common.show")}
                  className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center text-muted-foreground hover:text-foreground"
                >
                  {isVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              )}
            </div>
          </div>
        );
      })}

      {credentialsAgain && (
        <p role="alert" className="text-sm text-destructive">
          {t("channels.tab.credentialsAgain")}
        </p>
      )}

      {webhookUrl && (
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">{t("channels.tab.whatsappWebhookUrl")}</Label>
          <p className="text-xs text-muted-foreground">{t("channels.tab.whatsappWebhookUrlHelp")}</p>
          <div className="flex items-center gap-2">
            <code className="block flex-1 break-all rounded bg-muted px-2 py-1 text-xs">{webhookUrl}</code>
            <Button
              size="icon"
              variant="ghost"
              onClick={() => {
                void copyWebhookUrl(webhookUrl);
              }}
            >
              <Copy className="h-4 w-4" />
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="icon" variant="ghost">
                  <RefreshCw className="h-4 w-4" />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t("channels.tab.whatsappRotateTitle")}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {t("channels.tab.whatsappRotateDescription")}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                  <AlertDialogAction onClick={rotate}>
                    {t("channels.tab.whatsappRotateSecret")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </div>
      )}

      {dirty && (
        <div className="flex justify-end">
          <Button size="sm" onClick={save} disabled={saving}>
            {saving ? t("common.saving") : t("common.saveSingle")}
          </Button>
        </div>
      )}
    </section>
  );
}

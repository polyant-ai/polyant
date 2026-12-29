// SPDX-License-Identifier: AGPL-3.0-or-later

import { config } from "../../../config.js";
import { splitMessage } from "../../split-message.js";
import { CHANNEL_MAX_LENGTH } from "../../types.js";
import { isNotTakenStatus, parseRetryAfterMs, retryThrownRefusal } from "../../send-retry.js";
import type { TemplateDefinition } from "./render-template.js";
import { isTwilioSignature } from "./webhook-signature.js";

const ACCOUNTS_ENDPOINT = "https://api.twilio.com/2010-04-01/Accounts";
const TYPING_INDICATOR_ENDPOINT = "https://messaging.twilio.com/v2/Indicators/Typing.json";
const CONTENT_API_ENDPOINT = "https://content.twilio.com/v1/Content";
const SEND_TIMEOUT_MS = 30_000;

/**
 * Where a Twilio request goes: the Twilio URL itself, or the same path on
 * `TWILIO_API_BASE_URL` when the process sets one (a local stand-in for Twilio,
 * see `config.channels`).
 */
export function twilioEndpoint(url: string, base: string | undefined = config.channels.twilioApiBaseUrl): string {
  if (!base) return url;
  const target = new URL(url);
  const origin = new URL(base);
  target.protocol = origin.protocol;
  target.host = origin.host;
  return target.href;
}

/** A message Twilio did not accept, with the reason it gave. */
class TwilioRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | undefined,
  ) {
    super(message);
  }
}

function withSendRetry<T>(send: () => Promise<T>): Promise<T> {
  return retryThrownRefusal(send, (err) =>
    err instanceof TwilioRefusal && isNotTakenStatus(err.status) ? { retryAfterMs: err.retryAfterMs } : undefined,
  );
}

/**
 * The two credential shapes Twilio accepts for one account. `apiKey` is a
 * revocable key pair; it can drive every REST call but CANNOT validate an
 * inbound webhook signature, which Twilio keys on the account Auth Token.
 */
export type TwilioCredentials =
  | { mode: "authToken"; accountSid: string; authToken: string }
  | { mode: "apiKey"; accountSid: string; apiKeySid: string; apiKeySecret: string };

export class TwilioWhatsAppClient {
  private readonly credentials: TwilioCredentials;
  private readonly fromNumber: string;
  /**
   * In-memory cache of resolved template definitions, keyed by contentSid.
   * Approved WhatsApp templates are immutable post-approval, so a process-
   * lifetime cache is safe. Errors are NOT cached (transient failures must
   * not pin a missing template).
   */
  private readonly templateCache = new Map<string, TemplateDefinition>();

  private constructor(credentials: TwilioCredentials, whatsappNumber: string) {
    this.credentials = credentials;
    this.fromNumber = whatsappNumber;
  }

  static create(credentials: TwilioCredentials, whatsappNumber: string): TwilioWhatsAppClient {
    if (!credentials.accountSid) throw new Error("accountSid is required");
    if (!credentials.accountSid.startsWith("AC")) throw new Error("accountSid must start with AC");
    if (credentials.mode === "apiKey") {
      if (!credentials.apiKeySid) throw new Error("apiKeySid is required");
      if (!credentials.apiKeySecret) throw new Error("apiKeySecret is required");
    } else if (!credentials.authToken) {
      throw new Error("authToken is required");
    }
    if (!/^\+\d+$/.test(whatsappNumber)) throw new Error("whatsappNumber must start with + followed by digits");
    return new TwilioWhatsAppClient(credentials, whatsappNumber);
  }

  /**
   * Base64 `user:pass` of every request to Twilio, so the credential mode is
   * resolved in a single place.
   *
   * Two accessors because the consumers differ: `media-fetch.ts` prefixes
   * `Basic ` itself and needs the bare value.
   */
  basicAuthValue(): string {
    const [user, pass] =
      this.credentials.mode === "apiKey"
        ? [this.credentials.apiKeySid, this.credentials.apiKeySecret]
        : [this.credentials.accountSid, this.credentials.authToken];
    return Buffer.from(`${user}:${pass}`).toString("base64");
  }

  basicAuthHeader(): string {
    return `Basic ${this.basicAuthValue()}`;
  }

  /**
   * Ask Twilio to send one message. A redirect is not followed: it would post
   * the message a second time.
   */
  private async createMessage(fields: Record<string, string>, mediaUrls: string[] = []): Promise<{ sid: string }> {
    const form = new URLSearchParams(fields);
    for (const url of mediaUrls) form.append("MediaUrl", url);

    const account = encodeURIComponent(this.credentials.accountSid);
    const res = await fetch(twilioEndpoint(`${ACCOUNTS_ENDPOINT}/${account}/Messages.json`), {
      method: "POST",
      headers: {
        Authorization: this.basicAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      throw new TwilioRefusal(
        body?.message ?? `Twilio refused the message (HTTP ${res.status})`,
        res.status,
        parseRetryAfterMs(res.headers.get("retry-after")),
      );
    }
    return (await res.json()) as { sid: string };
  }

  async sendMessage(to: string, body: string, opts?: { mediaUrl?: string[] }): Promise<void> {
    const cleanTo = to.replace(/^whatsapp:/, "");
    const chunks = body.length > 0 ? splitMessage(body, CHANNEL_MAX_LENGTH.whatsapp) : [""];

    // Each chunk is retried on its own, so a transient failure in the middle
    // neither loses the rest nor resends the chunks already delivered.
    for (let i = 0; i < chunks.length; i++) {
      await withSendRetry(() =>
        this.createMessage(
          { From: `whatsapp:${this.fromNumber}`, To: `whatsapp:${cleanTo}`, Body: chunks[i]! },
          // Media goes with the first chunk only to avoid duplicate deliveries.
          i === 0 ? opts?.mediaUrl : undefined,
        ),
      );
    }
  }

  async sendTemplate(
    to: string,
    contentSid: string,
    variables: Record<string, string>,
  ): Promise<string> {
    const cleanTo = to.replace(/^whatsapp:/, "");
    const res = await withSendRetry(() =>
      this.createMessage({
        From: `whatsapp:${this.fromNumber}`,
        To: `whatsapp:${cleanTo}`,
        ContentSid: contentSid,
        ContentVariables: JSON.stringify(variables),
      }),
    );
    return res.sid;
  }

  /**
   * Send a WhatsApp typing indicator in response to an inbound message.
   *
   * The indicator auto-expires after 25s or when the outbound reply is
   * delivered (whichever comes first). As a documented side-effect, this
   * call also marks the referenced message as "read" on the user's client
   * (double blue check).
   *
   * @param messageSid Twilio SID of the inbound message (SM... or MM...).
   * @see https://www.twilio.com/docs/whatsapp/api/typing-indicators-resource
   */
  async sendTypingIndicator(messageSid: string): Promise<void> {
    if (!messageSid) throw new Error("messageSid is required");

    const body = new URLSearchParams({ messageId: messageSid, channel: "whatsapp" });

    const res = await fetch(twilioEndpoint(TYPING_INDICATOR_ENDPOINT), {
      method: "POST",
      headers: {
        Authorization: this.basicAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) {
      throw new Error(`Twilio typing indicator failed (${res.status})`);
    }
  }

  /**
   * Validate an inbound webhook signature. Twilio computes it as HMAC-SHA1
   * keyed with the account Auth Token and publishes no API-Key-keyed variant,
   * so this is structurally unavailable in `apiKey` mode — that mode
   * authenticates inbound with a path secret instead (see the Twilio webhook
   * controller). Throwing here rather than returning false keeps a
   * misconfiguration loud instead of silently rejecting every message.
   */
  validateWebhook(signature: string, url: string, params: Record<string, string>): boolean {
    if (this.credentials.mode !== "authToken") {
      throw new Error("Signature validation requires an auth token; this channel uses an API key");
    }
    return isTwilioSignature(this.credentials.authToken, signature, url, params);
  }

  /**
   * Fetch the approved template definition from the Twilio Content API and
   * normalize it for conversation-history rendering. Cached per process for
   * the lifetime of this client.
   *
   * Endpoint: `GET https://content.twilio.com/v1/Content/{ContentSid}`.
   * Response shape contains a `types` map keyed by content type
   * (`twilio/text`, `twilio/quick-reply`, `twilio/call-to-action`,
   * `twilio/card`). Each variant carries a `body` (with `{{N}}` placeholders)
   * and optional `actions` for buttons/CTAs/list items.
   *
   * @see https://www.twilio.com/docs/content/api/content-resource
   */
  async getTemplateContent(contentSid: string): Promise<TemplateDefinition> {
    if (!contentSid) throw new Error("contentSid is required");

    const cached = this.templateCache.get(contentSid);
    if (cached) return cached;

    const res = await fetch(twilioEndpoint(`${CONTENT_API_ENDPOINT}/${encodeURIComponent(contentSid)}`), {
      method: "GET",
      headers: {
        Authorization: this.basicAuthHeader(),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(5_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`Twilio Content API ${res.status}${errBody ? `: ${errBody}` : ""}`);
    }

    const json = (await res.json()) as TwilioContentResponse;
    const definition = parseContentDefinition(json);
    if (!definition) {
      throw new Error(`Twilio Content ${contentSid} has no renderable body`);
    }

    this.templateCache.set(contentSid, definition);
    return definition;
  }
}

/**
 * Subset of the Twilio Content API response schema we care about. The full
 * response also carries metadata (sid, friendlyName, language, …) and other
 * channel-specific types — we only extract what we need to render a body
 * for conversation history.
 */
type TwilioContentResponse = {
  sid?: string;
  types?: Record<string, TwilioContentType | undefined>;
};

type TwilioContentType = {
  body?: string;
  // Quick-reply / call-to-action / list-picker actions all carry a `title`
  // (display label) plus type-specific fields. We only persist the label.
  actions?: { title?: string }[];
  items?: { item?: string }[];
};

/**
 * Pick the most representative content type and normalize it. Order of
 * preference: text → quick-reply → call-to-action → card → list-picker.
 * Returns `null` if no variant has a usable body.
 */
function parseContentDefinition(res: TwilioContentResponse): TemplateDefinition | null {
  const types = res.types ?? {};
  const order = [
    "twilio/text",
    "twilio/quick-reply",
    "twilio/call-to-action",
    "twilio/card",
    "twilio/list-picker",
  ];

  for (const key of order) {
    const candidate = types[key];
    if (!candidate || !candidate.body) continue;

    const labels = collectActionLabels(candidate);
    return {
      body: candidate.body,
      ...(labels.length > 0 ? { actions: labels.map((label) => ({ label })) } : {}),
    };
  }

  return null;
}

function collectActionLabels(t: TwilioContentType): string[] {
  const labels: string[] = [];
  for (const a of t.actions ?? []) {
    if (a.title) labels.push(a.title);
  }
  for (const i of t.items ?? []) {
    if (i.item) labels.push(i.item);
  }
  return labels;
}


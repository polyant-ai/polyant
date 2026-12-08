// SPDX-License-Identifier: AGPL-3.0-or-later

import { NotFoundException, UnauthorizedException } from "@nestjs/common";
import { timingSafeEqual } from "crypto";
import { findInstanceBySlug } from "../../instances/store.js";
import { resolveAgentActive, resolveInstanceUuid } from "../../instances/instance-meta.js";
import { resolveInstanceConfig } from "../../instances/config-resolver.js";
import { asInstanceSlug } from "../../instances/identifiers.js";
import { agentConfigSource, servingConfigRef, type ConfigRef } from "../../instances/config-source/config-source.js";

/**
 * A turn on a web route (`/v1/chat/completions`, chat/stream).
 *
 * Call context is projected onto the conversation state keyed by the
 * caller-chosen `chat_id`, and every later turn of that conversation loads it:
 * tools then act on whoever the context named. So a request carrying context
 * needs the key, and so does EVERY web turn on an agent that maps context
 * fields — otherwise anyone who learnt a `chat_id` could continue the
 * conversation without the key and act as the identity a keyed request put
 * there. Checked here, per request, rather than when the mapping is saved:
 * that holds whatever order the switch, the mapping and an import are changed in.
 */
export interface WebTurn {
  /** The request carries call `context`, which writes conversation state. */
  carriesContext: boolean;
}

/**
 * Per-instance API key authentication for chat endpoints.
 *
 * Used by both `POST /v1/chat/completions` (OpenAI-compatible) and
 * `POST /api/instances/:slug/chat/stream` (admin playground typed SSE).
 * Both endpoints are marked `@Public()` so the global JWT `AuthGuard` is
 * skipped — they identify the caller via the instance slug + a Bearer token
 * matched against the secret stored in `instance_secrets.auth_api_key`.
 *
 * A web turn also needs the agent to be active and its Web channel to be on.
 * When either is not the case, or the slug is unknown, the answer is a 404 that
 * says nothing about which it is — the same answer a switched-off Telegram or
 * Slack webhook gives.
 * The panel's playground does not come through here (see the playground route).
 *
 * Throws `UnauthorizedException`:
 *  - "Unknown model"                          slug not found (not a web turn)
 *  - "Auth enabled but no API key configured" `authEnabled` true, secret missing
 *  - "Missing Bearer token"                   header absent / wrong scheme
 *  - "Invalid API key"                        timing-safe comparison failed
 *
 * When `authEnabled` is false the function returns silently — open access —
 * unless the request is a web turn on an agent that maps web context (see
 * `WebTurn`), which needs the agent's key even on an open agent.
 *
 * The route serves the agent's external traffic, so the Web switch and the
 * settings are read under the ref that serves it: `ref` when the caller already
 * resolved it, else resolved here. Returns that ref, for the turn the route starts.
 */
export async function validateInstanceApiKey(
  instanceSlug: string,
  authHeader?: string,
  webTurn?: WebTurn,
  ref?: ConfigRef,
): Promise<ConfigRef> {
  const slug = asInstanceSlug(instanceSlug);
  // The cached id; an agent the cache does not know (it may be minutes old) is
  // read from its row, so "unknown" is always the database's answer.
  const instanceId = (await resolveInstanceUuid(slug)) ?? (await findInstanceBySlug(slug))?.id;
  if (!webTurn && !instanceId) throw new UnauthorizedException("Unknown model");
  const configRef = ref ?? (await servingConfigRef(slug));
  if (webTurn) {
    const serves = instanceId !== undefined && (await resolveAgentActive(slug)) &&
      (await agentConfigSource().webChannelEnabled(instanceId, configRef));
    if (!serves) throw new NotFoundException("Unknown model");
  }

  const instanceConfig = await resolveInstanceConfig(slug, configRef);
  const mapsWebContext = Object.keys(instanceConfig.webContextFieldMapping ?? {}).length > 0;
  const requireKey = webTurn !== undefined && (webTurn.carriesContext || mapsWebContext);
  // Ordinary chat may be open; a turn that can read or write mapped context may not.
  if (!instanceConfig.authEnabled && !requireKey) return configRef;

  if (!instanceConfig.authApiKey) {
    throw new UnauthorizedException(requireKey && !instanceConfig.authEnabled
      ? "Call context requires the agent's API key" : "Auth enabled but no API key configured");
  }

  if (!authHeader?.startsWith("Bearer ")) {
    throw new UnauthorizedException("Missing Bearer token");
  }

  const token = authHeader.slice(7);
  const expected = instanceConfig.authApiKey;
  const tokBuf = Buffer.from(token, "utf-8");
  const expBuf = Buffer.from(expected, "utf-8");
  if (tokBuf.length !== expBuf.length || !timingSafeEqual(tokBuf, expBuf)) {
    throw new UnauthorizedException("Invalid API key");
  }
  return configRef;
}

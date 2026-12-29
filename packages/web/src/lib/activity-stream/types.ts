// SPDX-License-Identifier: AGPL-3.0-or-later

export type Persona = "agent" | "thinking";

export type HubSpotObjectType = "contact" | "company" | "deal" | "ticket" | "note";

export interface EntityRef {
  label: string;
  objectType: HubSpotObjectType;
  objectId: string;
  portalUrl: string | null;
}

export interface InstanceMeta {
  id: string;
  slug: string;
  name: string;
  icon: string | null;
  /** The agent's own workspace; set by the live endpoint, absent on older payloads. */
  workspaceSlug?: string;
}

export interface ToolMeta {
  name: string;
  summary: string;
}

/** Outcome pill displayed on the spotlight card. */
export type EventStatus = "success" | "error";

export interface ChannelMeta {
  type: string;
  id: string;
  sender?: string;
  taskName?: string;
}

export interface WebhookMeta {
  source: string;
  definition: string;
  action: string;
}

export interface CronMeta {
  name: string;
  schedule: string;
  runId?: string;
  triggerType?: string;
}

export interface MemoryMeta {
  count: number;
  categories: string[];
}

export interface ConversationLifecycleMeta {
  lifecycle: "created" | "archived";
  source?: string;
  channel?: string;
}

/** Agent-to-agent handoff metadata — caller invoking another instance. */
export interface AgentHandoffMeta {
  fromInstance: InstanceMeta;
  toInstance: InstanceMeta;
  toolName: string;
  prompt: string;
  childConversationId?: string;
}

export interface FeedEvent {
  id: string;
  ts: string;
  persona: Persona;
  text: string;
  entities?: Record<string, EntityRef>;
  instance?: InstanceMeta;
  /** Present only for tool-call events. */
  tool?: ToolMeta;

  /** Explicit category for non-supervisor events; wins over the derived kind. */
  category?: EventKind;

  // ── Optional spotlight payload — server-side sanitized, capped at 600 chars
  status?: EventStatus;
  /** Single-emoji icon for the tool; falls back to the generic 🛠 in UI. */
  toolIcon?: string;
  /** Pretty-printed args (whitelist per known tool, ≤ 600 chars). */
  argsPreview?: string;
  /** Tool result preview (whitelist per known tool, ≤ 600 chars). */
  resultPreview?: string;
  /** Reasoning body or final assistant text (≤ 600 chars). */
  responsePreview?: string;
  /** Inbound only: the kinds of the files that came with the message, never the files. */
  attachmentKinds?: string[];
  /** Step duration. */
  durationMs?: number;
  /** Source conversation, exposed so the UI can deep-link to the transcript. */
  conversationId?: string;

  // ── Per-category metadata blocks (only one populated at a time).
  channel?: ChannelMeta;
  webhook?: WebhookMeta;
  cron?: CronMeta;
  memory?: MemoryMeta;
  conversation?: ConversationLifecycleMeta;
  handoff?: AgentHandoffMeta;
}

/**
 * Visual category of an event — drives the kind pill on each row. The first
 * three are derived from the legacy fields (presence of tool, persona); the
 * remaining seven are emitted explicitly via `event.category`.
 */
export type EventKind =
  | "tool"
  | "thinking"
  | "reply"
  | "inbound"
  | "outbound"
  | "webhook"
  | "cron"
  | "memory"
  | "conversation"
  | "agent-handoff";

/** Derive the visual kind from the event payload. Explicit `category` wins. */
export function eventKind(ev: {
  persona: Persona;
  tool?: unknown;
  category?: EventKind;
}): EventKind {
  if (ev.category) return ev.category;
  if (ev.tool) return "tool";
  if (ev.persona === "thinking") return "thinking";
  return "reply";
}

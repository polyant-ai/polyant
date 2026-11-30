// SPDX-License-Identifier: AGPL-3.0-or-later

import { sql } from "drizzle-orm";
import { pgTable, uuid, varchar, text, boolean, integer, timestamp, jsonb, unique, uniqueIndex, index, primaryKey } from "drizzle-orm/pg-core";
import { instances } from "../instances/schema.js";

export const eventSources = pgTable(
  "event_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 255 }).notNull(),
    sourceType: varchar("source_type", { length: 50 }).notNull(),
    config: text("config").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    webhookToken: varchar("webhook_token", { length: 64 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("uq_event_source_webhook_token").on(table.webhookToken),
    index("idx_event_sources_instance").on(table.instanceId),
  ],
);

export const eventDefinitions = pgTable(
  "event_definitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventSourceId: uuid("event_source_id").notNull().references(() => eventSources.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 255 }).notNull(),
    matchingPrompt: text("matching_prompt").notNull(),
    interpretationPrompt: text("interpretation_prompt").notNull(),
    action: varchar("action", { length: 20 }).notNull().default("backlog"),
    contextPrompt: text("context_prompt"),
    outboundChannel: varchar("outbound_channel", { length: 50 }),
    outboundTarget: text("outbound_target"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_event_definitions_source").on(table.eventSourceId),
  ],
);

export const eventBacklog = pgTable(
  "event_backlog",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    /** Null for a message from the Room's contact, queued with its text as the payload. */
    eventDefinitionId: uuid("event_definition_id").references(() => eventDefinitions.id, { onDelete: "cascade" }),
    rawPayload: jsonb("raw_payload").$type<Record<string, unknown>>().notNull(),
    matchedAt: timestamp("matched_at", { withTimezone: true }).notNull().defaultNow(),
    status: varchar("status", { length: 20 }).notNull().default("pending"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    reactNotes: text("react_notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** The Room lease owner that claimed the event while it is processing. */
    claimedBy: text("claimed_by"),
    /**
     * When the event was claimed, or, for one a previous release claimed without
     * naming an owner, when this release first saw it in processing.
     */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    /** How many cycles have claimed the event; bounded by `MAX_ROOM_EVENT_ATTEMPTS`. */
    attempts: integer("attempts").notNull().default(0),
    /**
     * For a message from the Room's contact handed over by a run that answers
     * known deliveries: those deliveries, so a replayed run queues it once.
     */
    dedupeKey: text("dedupe_key"),
  },
  (table) => [
    index("idx_event_backlog_instance_status").on(table.instanceId, table.status),
    uniqueIndex("uq_event_backlog_dedupe_key").on(table.instanceId, table.dedupeKey).where(sql`${table.dedupeKey} IS NOT NULL`),
    index("idx_event_backlog_definition").on(table.eventDefinitionId),
    index("idx_event_backlog_processing").on(table.instanceId).where(sql`${table.status} = 'processing'`),
    // The cleanup deletes completed events by age.
    index("idx_event_backlog_completed_created").on(table.createdAt).where(sql`${table.status} = 'completed'`),
  ],
);

/**
 * One row per `Idempotency-Key` a webhook sender presented, so a redelivered
 * event is acknowledged without being processed again on any process. The key
 * is stored as a digest; rows older than a day are dropped by the daily housekeeping.
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    eventSourceId: uuid("event_source_id").notNull().references(() => eventSources.id, { onDelete: "cascade" }),
    keyDigest: varchar("key_digest", { length: 64 }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.eventSourceId, table.keyDigest] }),
    // The daily housekeeping drops the expired keys of every source by age.
    index("idx_webhook_deliveries_received").on(table.receivedAt),
  ],
);

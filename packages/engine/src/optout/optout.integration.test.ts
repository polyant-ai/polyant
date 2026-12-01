// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "../database/client.js";
import { instances } from "../instances/schema.js";
import { findDefaultWorkspaceId } from "../organizations/organizations.store.js";
import { contactOptouts } from "./optout.schema.js";
import { eq } from "drizzle-orm";
import { asInstanceSlug, asInstanceUuid } from "../instances/identifiers.js";
import { getOptoutStatus, setOptoutStatus, listOptouts } from "./index.js";
import { readOptoutRow, setOptoutStatusIfUnchanged } from "./contact-optouts.store.js";
import { NO_TRANSACTION } from "../database/client.js";

const SLUG = asInstanceSlug("optout-itest");
let instanceId: ReturnType<typeof asInstanceUuid>;
let workspaceId: string;


const DB_AVAILABLE = await resolveDatabaseAvailability();

describe.skipIf(!DB_AVAILABLE)("contact opt-out lifecycle (integration)", () => {
  beforeAll(async () => {
    workspaceId = await findDefaultWorkspaceId(NO_TRANSACTION);
    const [row] = await db
      .insert(instances)
      .values({ slug: SLUG, name: "Optout ITest", workspaceId })
      .returning();
    instanceId = asInstanceUuid(row.id);
  });

  afterAll(async () => {
    await db.delete(instances).where(eq(instances.slug, SLUG)); // cascade drops contact_optouts
  });

  it("defaults to opted_in when no row exists", async () => {
    expect(await getOptoutStatus(SLUG, "whatsapp", "+39999")).toBe("opted_in");
  });

  it("persists opt-out and reflects it (after cache TTL/invalidate) and re-opt-in", async () => {
    await setOptoutStatus({ instanceId, instanceSlug: SLUG, channelType: "whatsapp", channelId: "+39999", status: "opted_out", source: "user" });
    expect(await getOptoutStatus(SLUG, "whatsapp", "+39999")).toBe("opted_out");
    const list = await listOptouts(instanceId, { status: "opted_out" });
    expect(list.some((r) => r.channelId === "+39999")).toBe(true);

    await setOptoutStatus({ instanceId, instanceSlug: SLUG, channelType: "whatsapp", channelId: "+39999", status: "opted_in", source: "admin" });
    expect(await getOptoutStatus(SLUG, "whatsapp", "+39999")).toBe("opted_in");
  });

  describe("a cancelled run's transition against a successor's", () => {
    const contact = (id: string) => ({ channelType: "whatsapp", channelId: id });
    const successorWrites = (id: string, status: "opted_in" | "opted_out") =>
      setOptoutStatus({ instanceId, instanceSlug: SLUG, ...contact(id), status, source: "user" });
    const cancelledWrites = (id: string, version: string | null) =>
      setOptoutStatusIfUnchanged({ instanceId, ...contact(id), status: "opted_out", source: "user" }, version);

    it("the successor's later START wins over the cancelled STOP written first", async () => {
      const seen = await readOptoutRow(instanceId, "whatsapp", "+39111");
      expect(await cancelledWrites("+39111", seen.version)).toBe(true);
      await successorWrites("+39111", "opted_in");

      expect((await readOptoutRow(instanceId, "whatsapp", "+39111")).status).toBe("opted_in");
    });

    it("the cancelled STOP arriving after the successor's START writes nothing", async () => {
      const seen = await readOptoutRow(instanceId, "whatsapp", "+39222");
      await successorWrites("+39222", "opted_in");
      expect(await cancelledWrites("+39222", seen.version)).toBe(false);

      expect((await readOptoutRow(instanceId, "whatsapp", "+39222")).status).toBe("opted_in");
    });

    it("compares the version, not the status: a STOP and START in between still win", async () => {
      await successorWrites("+39333", "opted_in");
      const seen = await readOptoutRow(instanceId, "whatsapp", "+39333");
      await successorWrites("+39333", "opted_out");
      await successorWrites("+39333", "opted_in");
      expect(await cancelledWrites("+39333", seen.version)).toBe(false);

      expect((await readOptoutRow(instanceId, "whatsapp", "+39333")).status).toBe("opted_in");
    });
  });

  it("cascade: deleting the instance removes its opt-out rows", async () => {
    await setOptoutStatus({ instanceId, instanceSlug: SLUG, channelType: "telegram", channelId: "123", status: "opted_out", source: "user" });
    await db.delete(instances).where(eq(instances.slug, SLUG));
    const remaining = await db.select().from(contactOptouts).where(eq(contactOptouts.instanceId, instanceId));
    expect(remaining).toHaveLength(0);
    // Re-create for afterAll idempotency
    const [row] = await db
      .insert(instances)
      .values({ slug: SLUG, name: "Optout ITest", workspaceId })
      .returning();
    instanceId = asInstanceUuid(row.id);
  });
});

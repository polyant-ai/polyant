// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "../database/client.js";
import { instances } from "../instances/schema.js";
import { workspaces } from "../organizations/organization.schema.js";
import { asInstanceSlug, asInstanceUuid, type InstanceUuid } from "../instances/identifiers.js";
import { contactOptouts } from "./optout.schema.js";
import { getOptoutStatus, setOptoutStatus } from "./index.js";
import type { OptoutStatus } from "./optout.types.js";

const SLUG = asInstanceSlug("optout-spelling-itest");
const OTHER_SLUG = asInstanceSlug("optout-spelling-other-itest");
let instanceId: InstanceUuid;
let otherInstanceId: InstanceUuid;

const DB_AVAILABLE = await resolveDatabaseAvailability();

const set = (channelId: string, status: OptoutStatus, channelType = "whatsapp") =>
  setOptoutStatus({ instanceId, instanceSlug: SLUG, channelType, channelId, status, source: "user" });

const get = (channelId: string, channelType = "whatsapp") => getOptoutStatus(SLUG, channelType, channelId);

/** A row written as given, whatever its spelling. */
const insertRow = (channelId: string, status: OptoutStatus, updatedAt = new Date()) =>
  db.insert(contactOptouts).values({ instanceId, channelType: "whatsapp", channelId, status, source: "user", updatedAt });

const storedIds = async (digits: string) => {
  const rows = await db
    .select({ channelId: contactOptouts.channelId, status: contactOptouts.status })
    .from(contactOptouts)
    .where(and(eq(contactOptouts.instanceId, instanceId), eq(contactOptouts.channelType, "whatsapp")));
  return rows.filter((r) => r.channelId.replace(/\D/g, "") === digits);
};

describe.skipIf(!DB_AVAILABLE)("contact opt-out across spellings of an address (integration)", () => {
  beforeAll(async () => {
    await db.delete(instances).where(eq(instances.slug, SLUG));
    await db.delete(instances).where(eq(instances.slug, OTHER_SLUG));
    const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
    const rows = await db
      .insert(instances)
      .values([SLUG, OTHER_SLUG].map((slug) => ({ slug, name: slug, workspaceId: ws.id })))
      .returning();
    instanceId = asInstanceUuid(rows.find((r) => r.slug === SLUG)!.id);
    otherInstanceId = asInstanceUuid(rows.find((r) => r.slug === OTHER_SLUG)!.id);
  });

  afterAll(async () => {
    await db.delete(instances).where(eq(instances.slug, SLUG));
    await db.delete(instances).where(eq(instances.slug, OTHER_SLUG));
  });

  const spellings = [
    "+393470000001",
    "whatsapp:+393470000001",
    "WhatsApp:+393470000001",
    "393470000001",
    " +39 347 000 0001 ",
    "+39-347.000.0001",
    "+39 (347) 0000001",
  ];

  it.each(spellings)("recognises the contact written as '%s'", async (spelling) => {
    await set("+393470000001", "opted_out");
    expect(await get(spelling)).toBe("opted_out");
  });

  it.each(spellings)("holds an opt-out stored from '%s' under one row", async (spelling) => {
    await set("+393470000001", "opted_in");
    await set(spelling, "opted_out");
    expect(await get("+393470000001")).toBe("opted_out");
    expect(await storedIds("393470000001")).toEqual([{ channelId: "+393470000001", status: "opted_out" }]);
  });

  it.each([
    ["whatsapp:+393470000002", "+393470000002"],
    ["+39 (347) 000-0003", "whatsapp:+393470000003"],
    ["393470000004", "+393470000004"],
  ])("keeps holding a row stored earlier as '%s'", async (stored, asked) => {
    await insertRow(stored, "opted_out");
    expect(await get(asked)).toBe("opted_out");
  });

  it("opting in clears every spelling", async () => {
    await insertRow("whatsapp:+393470000005", "opted_out");
    await insertRow("393470000005", "opted_out");
    await insertRow("+393470000005", "opted_out");
    await set("+39 347 000 0005", "opted_in");
    for (const spelling of ["whatsapp:+393470000005", "393470000005", "+393470000005"]) {
      expect(await get(spelling)).toBe("opted_in");
    }
    expect(await storedIds("393470000005")).toEqual([{ channelId: "+393470000005", status: "opted_in" }]);
  });

  it.each([
    ["+393470000006", "opted_out", "opted_in"],
    ["+393470000007", "opted_in", "opted_out"],
  ] as const)("decides by the latest change when rows of %s disagree", async (key, older, newer) => {
    await insertRow(key, older, new Date("2026-01-01T00:00:00Z"));
    await insertRow(`whatsapp:${key}`, newer, new Date("2026-02-01T00:00:00Z"));
    expect(await get(key)).toBe(newer);
  });

  it("leaves another agent and another channel alone", async () => {
    await setOptoutStatus({
      instanceId: otherInstanceId, instanceSlug: OTHER_SLUG, channelType: "whatsapp",
      channelId: "+393470000008", status: "opted_out", source: "user",
    });
    await set("393470000008", "opted_out", "telegram");
    expect(await get("+393470000008")).toBe("opted_in");

    await set("+393470000008", "opted_in");
    expect(await getOptoutStatus(OTHER_SLUG, "whatsapp", "+393470000008")).toBe("opted_out");
    expect(await get("393470000008", "telegram")).toBe("opted_out");
  });

  it("only trims an address of another channel", async () => {
    await set(" 393470000009 ", "opted_out", "telegram");
    expect(await get("393470000009", "telegram")).toBe("opted_out");
    expect(await get("+393470000009", "telegram")).toBe("opted_in");
  });
});

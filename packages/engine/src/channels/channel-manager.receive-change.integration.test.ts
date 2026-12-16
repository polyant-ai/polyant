// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A channel change received through a transport, against a real Postgres: the
 * manager brings its adapters in line with what is stored. Self-skips when no
 * migrated database is reachable.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { workspaces } from "../organizations/organization.schema.js";
import { instances } from "../instances/schema.js";
import { asInstanceSlug, asInstanceUuid, type InstanceUuid } from "../instances/identifiers.js";
import { isWebChannelEnabled, setChannelConfig } from "../instances/channels.store.js";
import { instanceChannels } from "../instances/channels.schema.js";
import { ChannelManager } from "./channel-manager.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = asInstanceSlug(`itest-channel-change-${Date.now()}`);

describe.skipIf(!DB_AVAILABLE)("channel changes received through a transport (integration)", () => {
  let instanceId: InstanceUuid;
  const manager = new ChannelManager();
  manager.setMessageHandler(async () => ({ text: "", outcome: { kind: "answered" } }));

  beforeAll(async () => {
    const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
    const [row] = await db
      .insert(instances)
      .values({ slug: SLUG, name: "itest channel change", workspaceId: ws!.id })
      .returning({ id: instances.id });
    instanceId = asInstanceUuid(row!.id);
  });

  afterAll(async () => {
    await manager.shutdownAll();
    if (instanceId) await db.delete(instances).where(eq(instances.id, instanceId));
  });

  it("starts the channel when the change finds it enabled", async () => {
    await setChannelConfig(instanceId, "agent", {}, true);

    await manager.receiveChange({ instanceSlug: SLUG, channelType: "agent" });

    expect(manager.getAdapter(SLUG, "agent")).toBeDefined();
  });

  it("stops it when the change finds it disabled", async () => {
    await setChannelConfig(instanceId, "agent", {}, false);

    await manager.receiveChange({ instanceSlug: SLUG, channelType: "agent" });

    expect(manager.getAdapter(SLUG, "agent")).toBeUndefined();
  });

  it("closes the agent's public endpoints as soon as a change says Web was switched off", async () => {
    await setChannelConfig(instanceId, "web", {}, true);
    expect(await isWebChannelEnabled(instanceId)).toBe(true);
    // Switched off without going through the store's writes, which would drop the cached answer themselves.
    await db
      .update(instanceChannels)
      .set({ enabled: false })
      .where(and(eq(instanceChannels.instanceId, instanceId), eq(instanceChannels.channelType, "web")));
    expect(await isWebChannelEnabled(instanceId)).toBe(true);

    await manager.receiveChange({ instanceSlug: SLUG, channelType: "web" });

    expect(await isWebChannelEnabled(instanceId)).toBe(false);
  });

  it("stops every channel when the agent is deactivated, and starts them when it is activated", async () => {
    await setChannelConfig(instanceId, "agent", {}, true);
    await manager.startChannel(SLUG, "agent", {});
    expect(manager.getAdapter(SLUG, "agent")).toBeDefined();

    await db.update(instances).set({ status: "inactive" }).where(eq(instances.id, instanceId));
    await manager.receiveChange({ instanceSlug: SLUG });
    expect(manager.getAdapter(SLUG, "agent")).toBeUndefined();

    await db.update(instances).set({ status: "active" }).where(eq(instances.id, instanceId));
    await manager.receiveChange({ instanceSlug: SLUG });
    expect(manager.getAdapter(SLUG, "agent")).toBeDefined();
  });

  it("stops every channel when the agent is deleted", async () => {
    await setChannelConfig(instanceId, "agent", {}, true);
    await manager.startChannel(SLUG, "agent", {});
    await db.delete(instances).where(eq(instances.id, instanceId));

    await manager.receiveChange({ instanceSlug: SLUG });

    expect(manager.getAdapter(SLUG, "agent")).toBeUndefined();
  });
});

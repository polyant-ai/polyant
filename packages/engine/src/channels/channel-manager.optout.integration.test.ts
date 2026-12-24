// SPDX-License-Identifier: AGPL-3.0-or-later

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../database/client.js";
import { instances } from "../instances/schema.js";
import { workspaces } from "../organizations/organization.schema.js";
import { asInstanceSlug, asInstanceUuid, type InstanceUuid } from "../instances/identifiers.js";
import { setOptoutStatus } from "../optout/index.js";
import { ChannelManager } from "./channel-manager.js";

const { sendMessage, sendTemplate } = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => ({})),
  sendTemplate: vi.fn(async () => "sid"),
}));

// The provider is the boundary: nothing leaves the process.
vi.mock("./adapters/whatsapp/index.js", () => ({
  WhatsAppAdapter: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this.name = "whatsapp";
    this.initialize = vi.fn(async () => {});
    this.shutdown = vi.fn(async () => {});
    this.sendMessage = sendMessage;
    this.sendTemplate = sendTemplate;
  }),
}));

const SLUG = asInstanceSlug("optout-send-itest");
let instanceId: InstanceUuid;
const manager = new ChannelManager();

const DB_AVAILABLE = await resolveDatabaseAvailability();

describe.skipIf(!DB_AVAILABLE)("proactive sends to an opted-out contact (integration)", () => {
  beforeAll(async () => {
    await db.delete(instances).where(eq(instances.slug, SLUG));
    const [ws] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.isDefault, true)).limit(1);
    const [row] = await db.insert(instances).values({ slug: SLUG, name: SLUG, workspaceId: ws.id }).returning();
    instanceId = asInstanceUuid(row.id);
    manager.setMessageHandler(vi.fn());
    await manager.startChannel(SLUG, "whatsapp", {});
  });

  afterAll(async () => {
    await manager.shutdownAll();
    await db.delete(instances).where(eq(instances.slug, SLUG));
  });

  beforeEach(() => {
    sendMessage.mockClear();
    sendTemplate.mockClear();
  });

  it.each([
    ["+393470000101", "whatsapp:+393470000101"],
    ["whatsapp:+393470000102", "+393470000102"],
  ])("holds back a send when '%s' opted out and the target is '%s'", async (optedOut, target) => {
    await setOptoutStatus({
      instanceId, instanceSlug: SLUG, channelType: "whatsapp",
      channelId: optedOut, status: "opted_out", source: "user",
    });
    await manager.sendOutbound(SLUG, "whatsapp", target, "hello");
    await expect(manager.sendOutboundTemplate(SLUG, "whatsapp", target, "content-sid", {})).rejects.toThrow("opted out");
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it("sends to a contact who has not opted out, at the target as written", async () => {
    await manager.sendOutbound(SLUG, "whatsapp", "whatsapp:+393470000103", "hello");
    expect(sendMessage).toHaveBeenCalledWith("whatsapp:+393470000103", { text: "hello" });
  });
});

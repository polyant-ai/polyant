// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A Room's contact message queued under a key (the deliveries the run answers)
 * is queued once, however many times a replayed run hands it over, against a
 * real Postgres. Self-skips without a database.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { asInstanceUuid, type InstanceUuid } from "../instances/identifiers.js";
import { queueHumanMessage } from "./webhook-backlog.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-backlog-dedupe";
let instanceId: InstanceUuid;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM event_backlog WHERE instance_id IN (SELECT id FROM instances WHERE slug = ${MARKER})`;
  await queryClient`DELETE FROM instances WHERE slug = ${MARKER}`;
}

const rows = () => queryClient<{ id: string }[]>`SELECT id FROM event_backlog WHERE instance_id = ${instanceId}`;

describe.skipIf(!DB_AVAILABLE)("Room contact message queued once per key (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [{ id }] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${MARKER}, 'dedupe', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1)) RETURNING id`;
    instanceId = asInstanceUuid(id);
  });
  afterAll(teardown);

  it("returns the message already queued under the key instead of queuing it again", async () => {
    const first = await queueHumanMessage(instanceId, "hello", "deliveries:a,b");
    const again = await queueHumanMessage(instanceId, "hello", "deliveries:a,b");
    const both = await Promise.all([
      queueHumanMessage(instanceId, "other", "deliveries:c"),
      queueHumanMessage(instanceId, "other", "deliveries:c"),
    ]);

    expect(first).toBeTruthy();
    expect(again).toBe(first);
    expect(both[0]).toBe(both[1]);
    expect(await rows()).toHaveLength(2);
  });

  it("queues a message without a key every time, as before", async () => {
    const before = (await rows()).length;
    await queueHumanMessage(instanceId, "plain");
    await queueHumanMessage(instanceId, "plain");
    expect((await rows()).length).toBe(before + 2);
  });
});

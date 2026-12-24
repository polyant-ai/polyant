// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A summary is saved only on the conversation it was written from: one that
 * took its address while the model was writing (a reset) keeps none. The model
 * is faked; the turn's reads and writes are real.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const chat = vi.hoisted(() => vi.fn());
vi.mock("./ai-gateway/index.js", async (original) => ({ ...(await original<typeof import("./ai-gateway/index.js")>()), chat }));

import { allTenantsScope } from "./authz/scope-filter.js";
import { drainBackgroundTurns } from "./channels/background-turns.js";
import { conversationStore } from "./conversations/index.js";
import { queryClient } from "./database/client.js";
import { resolveDatabaseAvailability } from "./database/test-db.js";
import { asInstanceSlug } from "./instances/identifiers.js";
import type { InstanceConfig } from "./instances/config-resolver.js";
import { createInstanceWithDefaults } from "./instances/store.js";
import { afterResponseTail, preparePipeline } from "./pipeline.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-summary-reset";
const AGENT = asInstanceSlug(`${MARKER}-agent`);
const scope = allTenantsScope("summary reset test");

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM conversation_messages WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM instances WHERE slug = ${AGENT}`;
}

const summaryOf = async (id: string) =>
  (await queryClient<{ summary: string | null }[]>`SELECT summary FROM conversations WHERE conversation_id = ${id}`)[0]?.summary;

/** Open a turn on a conversation long enough to fold, and run the fold; `whileWriting` runs during the model call. */
async function foldDuring(id: string, whileWriting: () => Promise<unknown>): Promise<void> {
  await queryClient`INSERT INTO conversations (conversation_id, instance_id, channel) VALUES (${id}, ${AGENT}, 'web')`;
  await queryClient`
    INSERT INTO conversation_messages (conversation_id, role, content, created_at)
    SELECT ${id}, CASE WHEN n % 2 = 1 THEN 'user' ELSE 'assistant' END, 'message ' || n, now() - interval '1 day' + n * interval '1 minute'
    FROM generate_series(1, 200) n`;
  const ctx = await preparePipeline({ channelType: "web", channelId: MARKER, conversationId: id, instanceId: AGENT, text: "hello", metadata: {} });
  expect(ctx.summaryFold).toBeDefined();
  chat.mockImplementationOnce(async () => {
    await whileWriting();
    return { text: "About the first conversation." };
  });
  afterResponseTail({
    conversationId: id,
    instanceId: AGENT,
    instanceConfig: { ...ctx.instanceConfig, memoryEnabled: false } as InstanceConfig,
    summaryFold: ctx.summaryFold,
  });
  await drainBackgroundTurns(5_000);
  expect(chat).toHaveBeenCalled();
}

describe.skipIf(!DB_AVAILABLE)("the summary of a conversation reset meanwhile (integration)", () => {
  beforeAll(async () => {
    await teardown();
    await createInstanceWithDefaults({ slug: AGENT, name: "Summary reset agent" });
  });
  afterAll(teardown);

  it("is saved on its own conversation", async () => {
    const id = `${MARKER}-kept`;
    await foldDuring(id, async () => undefined);
    expect(await summaryOf(id)).toBe("About the first conversation.");
  });

  it("is not saved on the conversation that took the address", async () => {
    const id = `${MARKER}-reset`;
    await foldDuring(id, async () => {
      expect(await conversationStore.renameConversation(id, `${id}#archived`, scope)).toBe(true);
      await conversationStore.ensureConversation(id, AGENT);
    });
    expect(await summaryOf(id)).toBeNull();
  });
});

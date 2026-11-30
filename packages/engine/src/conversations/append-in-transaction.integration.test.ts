// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Messages appended inside a caller's transaction are signalled by the caller
 * once that transaction commits: the store signals only the commits it owns, so
 * a reader woken by the signal always finds the rows. Self-skips without a
 * database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { notifyConversationChanged } = vi.hoisted(() => ({ notifyConversationChanged: vi.fn() }));
vi.mock("./live-updates.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./live-updates.js")>()),
  notifyConversationChanged,
}));

import { db, queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { asInstanceSlug } from "../instances/identifiers.js";
import { conversationStore } from "./store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-append-in-tx";
const AGENT = asInstanceSlug(`${MARKER}-agent`);

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("appendMessages inside a caller's transaction (integration)", () => {
  beforeAll(teardown);
  afterAll(teardown);

  it("leaves the signal to the caller when it writes inside the caller's transaction", async () => {
    const conversationId = `${MARKER}-1`;
    await db.transaction(async (tx) => {
      await conversationStore.ensureConversation(conversationId, AGENT, { channel: "web" }, tx);
      await conversationStore.appendMessages(conversationId, [{ role: "user", content: "STOP" }], { executor: tx });
    });
    expect(notifyConversationChanged).not.toHaveBeenCalled();

    await conversationStore.appendMessages(conversationId, [{ role: "assistant", content: "bye" }]);
    expect(notifyConversationChanged).toHaveBeenCalledWith(conversationId);
  });
});

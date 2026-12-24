// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A generated title is written only over no title: the user's rename made
 * while the model writes the title, and a title another job wrote first, are
 * kept. It is written only on the conversation it was generated from. The model is faked; the conversation row is real.
 *
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const chat = vi.fn();
vi.mock("../ai-gateway/index.js", () => ({ chat: (...args: unknown[]) => chat(...args) }));

import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { orgScope, type TenantScope } from "../authz/scope-filter.js";
import { ConversationStore, conversationStore } from "../conversations/store.js";
import { generateConversationTitle } from "./title-generator.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = `itest-titlegen-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
let agent: string;
let scope: TenantScope;
let n = 0;

async function untitledConversation(): Promise<string> {
  const id = `${MARKER}-${++n}`;
  await queryClient`INSERT INTO conversations (conversation_id, instance_id) VALUES (${id}, ${agent})`;
  return id;
}

/** The model's answer, held until the test lets it go. */
function heldTitle(text: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let asked!: () => void;
  const called = new Promise<void>((resolve) => (asked = resolve));
  chat.mockImplementationOnce(async () => {
    asked();
    await gate;
    return { text };
  });
  return { release, called };
}

const titleOf = async (id: string) =>
  (await queryClient<{ title: string | null }[]>`SELECT title FROM conversations WHERE conversation_id = ${id}`)[0]?.title;

describe.skipIf(!DB_AVAILABLE)("generated conversation titles (integration)", () => {
  beforeAll(async () => {
    const [{ id: orgId }] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, ${MARKER}, false) RETURNING id`;
    const [{ id: workspaceId }] = await queryClient<{ id: string }[]>`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${orgId}, ${MARKER}, ${MARKER}, false) RETURNING id`;
    agent = `${MARKER}-agent`;
    await queryClient`INSERT INTO instances (slug, name, workspace_id) VALUES (${agent}, 'Title agent', ${workspaceId})`;
    scope = orgScope(orgId);
  });

  afterAll(async () => {
    await queryClient`DELETE FROM conversations WHERE conversation_id LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
    await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
  });

  const generate = async (conversationId: string) =>
    generateConversationTitle({ conversationId, conversationRowId: (await conversationStore.getRowId(conversationId))!, instanceId: agent, content: "User: Vorrei prenotare\nAssistant: Certo." });

  it("keeps the title the user gave while the model was writing one", async () => {
    const id = await untitledConversation();
    const model = heldTitle("📅 Prenotazione visita");
    const generating = generate(id);
    await model.called;

    expect(await conversationStore.renameConversation(id, id, scope, "Mia conversazione")).toBe(true);
    model.release();
    await generating;

    expect(await titleOf(id)).toBe("Mia conversazione");
    expect(await new ConversationStore().getTitle(id)).toBe("Mia conversazione");
  });

  it("leaves untitled the conversation that took the address while the model was writing", async () => {
    const id = await untitledConversation();
    const model = heldTitle("📅 Prenotazione visita");
    const generating = generate(id);
    await model.called;

    expect(await conversationStore.renameConversation(id, `${id}#archived`, scope)).toBe(true);
    await queryClient`INSERT INTO conversations (conversation_id, instance_id) VALUES (${id}, ${agent})`;
    model.release();
    await generating;

    expect(await titleOf(id)).toBeNull();
    expect(await new ConversationStore().getTitle(id)).toBeNull();
  });

  it("keeps the first of two titles written for one conversation, and titles an untitled one", async () => {
    const id = await untitledConversation();
    const first = heldTitle("📅 Prima");
    const second = heldTitle("📅 Seconda");
    const firstRun = generate(id);
    const secondRun = generate(id);
    await Promise.all([first.called, second.called]);
    first.release();
    await firstRun;
    second.release();
    await secondRun;

    expect(await titleOf(id)).toBe("📅 Prima");
  });
});

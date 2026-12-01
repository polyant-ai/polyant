// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";

const { embed, upsertMemory } = vi.hoisted(() => ({ embed: vi.fn(), upsertMemory: vi.fn() }));
vi.mock("../../embeddings-gateway/index.js", () => ({
  embed,
  resolveEmbeddingContext: vi.fn(async () => ({ dimensions: 3, providerName: "test" })),
}));
vi.mock("../../memory/memory-store.js", () => ({ upsertMemory }));

import def from "./save-memory.tool.js";
import { createMockAudit } from "../../test-utils.js";
import { AuthorityLostError, runWithTurnAuthority, type TurnAuthority } from "../../channels/turn-authority.js";

describe("saveMemory under a turn authority", () => {
  it("writes nothing when the authority is lost during the embedding call", async () => {
    let valid = true;
    embed.mockImplementation(async () => {
      valid = false; // the lease runs out meanwhile
      return [0.1, 0.2, 0.3];
    });
    const authority = { valid: () => valid } as unknown as TurnAuthority;
    const ctx = { instanceId: "shop", secrets: {}, audit: createMockAudit() } as never;

    await expect(runWithTurnAuthority(authority, () => def.execute({ content: "likes tea" }, ctx))).rejects.toBeInstanceOf(
      AuthorityLostError,
    );
    expect(upsertMemory).not.toHaveBeenCalled();
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Adding a document under a filename the agent already has, against a real
 * Postgres: the new one takes the next free name, also when several adds run at
 * the same moment, and none overwrites or fails. Self-skips when no migrated
 * database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { queryClient } from "../database/client.js";
import { asInstanceSlug } from "../instances/identifiers.js";

const AGENT = asInstanceSlug("itest-kname-agent");
const OTHER = asInstanceSlug("itest-kname-other");

vi.mock("./ingestion.js", () => ({ enqueueDocumentIndexing: async () => {} }));
vi.mock("../embeddings-gateway/index.js", () => ({ resolveEmbeddingContext: async () => ({}) }));
vi.mock("../server/instances/instance-helpers.js", () => ({
  findInstanceOrFail: async (slug: string) => ({ slug, knowledgeEnabled: true }),
}));

import { InstanceKnowledgeController } from "../server/instances/instance-knowledge.controller.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();

const teardown = () => queryClient`DELETE FROM knowledge_documents WHERE instance_id IN (${AGENT}, ${OTHER})`;

const stored = async () =>
  (await queryClient<{ filename: string; raw_content: string }[]>`
    SELECT filename, raw_content FROM knowledge_documents WHERE instance_id = ${AGENT} ORDER BY filename`)
    .map((row) => [row.filename, row.raw_content]);

describe.skipIf(!DB_AVAILABLE)("a knowledge filename already in use (integration)", () => {
  const controller = new InstanceKnowledgeController();

  beforeAll(teardown);
  beforeEach(teardown);
  afterAll(teardown);

  it("stores a text document under the next free name and says which name was asked for", async () => {
    // Another agent's document does not hold the name.
    await controller.upload(OTHER, { filename: "hours.md", content: "other" });

    const first = await controller.upload(AGENT, { filename: "hours.md", content: "9-17" });
    const second = await controller.upload(AGENT, { filename: "hours.md", content: "10-18" });

    expect(first.document).toEqual({ id: expect.any(String), filename: "hours.md", status: "processing" });
    expect(second.document).toMatchObject({ filename: "hours (1).md", renamedFrom: "hours.md" });
    expect(await stored()).toEqual([["hours (1).md", "10-18"], ["hours.md", "9-17"]]);
  });

  it("keeps every document of simultaneous adds under its own name", async () => {
    const texts = ["a", "b", "c", "d", "e"];
    await Promise.all(texts.map((content) => controller.upload(AGENT, { filename: "hours.md", content })));

    const rows = await stored();
    expect(rows.map(([name]) => name)).toEqual(["hours (1).md", "hours (2).md", "hours (3).md", "hours (4).md", "hours.md"]);
    expect(rows.map(([, text]) => text).sort()).toEqual(texts);
  });

  it("imports documents next to the ones already stored, and next to each other", async () => {
    await controller.upload(AGENT, { filename: "hours.md", content: "kept" });

    const res = await controller.import(AGENT, {
      documents: [{ filename: "hours.md", content: "one" }, { filename: "hours.md", content: "two" }],
    });

    expect(res.documents).toEqual([
      { filename: "hours (1).md", renamedFrom: "hours.md" },
      { filename: "hours (2).md", renamedFrom: "hours.md" },
    ]);
    expect(await stored()).toEqual([["hours (1).md", "one"], ["hours (2).md", "two"], ["hours.md", "kept"]]);
  });
});

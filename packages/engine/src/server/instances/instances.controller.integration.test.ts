// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterAll, describe, expect, it } from "vitest";
import { registerProviderConfig } from "../../ai-gateway/model-catalog.js";
import { queryClient } from "../../database/client.js";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { InstancesController } from "./instances.controller.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();

describe.skipIf(!DB_AVAILABLE)("instance model selection (integration)", () => {
  const slug = `itest-model-${Date.now()}`;

  afterAll(async () => {
    await queryClient`DELETE FROM instances WHERE slug = ${slug}`;
  });

  it("reads a 200-character provider model id back from GET after PATCH", async () => {
    const controller = new InstancesController();
    const provider = "test-long-model";
    const model = "org/large-model-".padEnd(200, "x");
    registerProviderConfig(provider, {
      wireDialect: "openai-compatible",
      tiers: { fast: model, standard: model, heavy: model },
      models: { [model]: { input: 1, output: 1, reasoning: false, vision: false, temperature: true, cache: false } },
    });
    await queryClient`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${slug}, 'Agent', (SELECT id FROM workspaces WHERE is_default LIMIT 1))`;

    await controller.update(slug, { provider, model });
    expect((await controller.getBySlug(slug)).instance).toMatchObject({ provider, model, effectiveModel: model });
  });
});

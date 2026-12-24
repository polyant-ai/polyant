// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Saving an agent's skills, against a real database: every skill switched in one
 * save recomputes the agent's tools, and the rows and their unique index are
 * what two recomputes running together collide on. Self-skips without a
 * database; CI_REQUIRE_DB makes an absent one a failure there.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryClient } from "../database/client.js";
import { resolveDatabaseAvailability } from "../database/test-db.js";
import { setEnabledAgentSkills } from "./agent-skills.js";
import { asInstanceSlug, asInstanceUuid, type InstanceUuid } from "./identifiers.js";
import { listInstanceToolRows } from "./instance-tools.store.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-agent-skills";
const SKILLS = ["one", "two", "three"].map((n) => `${MARKER}-${n}`);

let agent: InstanceUuid;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM tools WHERE name LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM skills WHERE slug LIKE ${MARKER + "%"}`;
}

/** A published skill that requires one tool of its own, named after it. */
async function plantSkill(slug: string): Promise<void> {
  await queryClient`INSERT INTO tools (name, description) VALUES (${slug}, 'test tool')`;
  const [{ id: skillId }] = await queryClient<{ id: string }[]>`
    INSERT INTO skills (slug, name) VALUES (${slug}, ${slug}) RETURNING id`;
  const [{ id: versionId }] = await queryClient<{ id: string }[]>`
    INSERT INTO skill_versions (skill_id, version, content, metadata)
    VALUES (${skillId}, '1.0.0', 'body', ${JSON.stringify({ requiredTools: [slug] })}::jsonb) RETURNING id`;
  await queryClient`UPDATE skills SET current_version_id = ${versionId} WHERE id = ${skillId}`;
}

const save = async (enabled: string[]) => {
  await setEnabledAgentSkills(asInstanceSlug(MARKER), agent, enabled);
  return (await listInstanceToolRows(agent))
    .filter((r) => r.name.startsWith(MARKER))
    .map((r) => `${r.name}:${r.source}`)
    .sort();
};

describe.skipIf(!DB_AVAILABLE)("saving an agent's skills (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [row] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${MARKER}, ${MARKER}, (SELECT id FROM workspaces WHERE is_default = true LIMIT 1))
      RETURNING id`;
    agent = asInstanceUuid(row.id);
    for (const slug of SKILLS) await plantSkill(slug);
  });

  afterAll(teardown);

  it("gives the agent the tools of exactly the skills it has, when several change at once", async () => {
    const [one, two, three] = SKILLS;

    expect(await save([one, two])).toEqual([`${one}:skill`, `${two}:skill`]);
    expect(await save([three])).toEqual([`${three}:skill`]);
  });
});

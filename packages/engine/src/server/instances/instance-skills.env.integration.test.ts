// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A skill variable stored as sensitive, once a newer version of the skill
 * declares it plain, against a real Postgres: it is not shown, and saving the
 * panel's form as it was read leaves the value and its encryption in place.
 * Self-skips when no migrated database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { queryClient } from "../../database/client.js";
import { asInstanceSlug, asInstanceUuid, type InstanceUuid } from "../../instances/identifiers.js";
import { getSkillEnvEntries, setSkillEnv } from "../../instances/skill-env.store.js";
import { createSkill, updateSkill } from "../../skills/skills.store.js";
import { InstanceSkillsController } from "./instance-skills.controller.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const SLUG = asInstanceSlug("itest-skill-env-mask");

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM instances WHERE slug = ${SLUG}`;
  await queryClient`DELETE FROM skills WHERE slug = ${SLUG}`;
}

describe.skipIf(!DB_AVAILABLE)("a sensitive skill variable a newer version declares plain (integration)", () => {
  const controller = new InstanceSkillsController();
  let agent: InstanceUuid;

  const requires = (sensitive: boolean) => ({ requiredEnv: [{ name: "TOKEN", sensitive }, { name: "UNITS", sensitive: false }] });

  beforeAll(async () => {
    await teardown();
    const [row] = await queryClient<{ id: string }[]>`
      INSERT INTO instances (slug, name, workspace_id)
      VALUES (${SLUG}, 'm', (SELECT id FROM workspaces WHERE is_default = true LIMIT 1)) RETURNING id`;
    agent = asInstanceUuid(row!.id);
    await createSkill({ slug: SLUG, name: "m", description: "", content: "v1", metadata: requires(true) });
    await updateSkill(SLUG, { content: "v2", metadata: requires(false) });
  });

  beforeEach(async () => {
    await queryClient`DELETE FROM instance_skill_env WHERE instance_id = ${agent}`;
    await setSkillEnv({ instanceId: agent, skillSlug: SLUG, key: "TOKEN", value: "stored-marker", sensitive: true });
    await setSkillEnv({ instanceId: agent, skillSlug: SLUG, key: "UNITS", value: "metric", sensitive: false });
  });

  afterAll(teardown);

  const stored = async (key: string) => (await getSkillEnvEntries(SLUG, SLUG)).find((e) => e.key === key);

  it("is reported as set and sensitive, without its value", async () => {
    const { env } = await controller.getSkillEnvVars(SLUG, SLUG);
    expect(env).toEqual([
      { key: "TOKEN", value: "", sensitive: true, configured: true, description: undefined },
      { key: "UNITS", value: "metric", sensitive: false, configured: true, description: undefined },
    ]);
  });

  it("survives a save of the form as it was read, and of one read before the upgrade", async () => {
    const { env } = await controller.getSkillEnvVars(SLUG, SLUG);
    await controller.setSkillEnvVars(SLUG, SLUG, { env: env.map(({ key, value, sensitive }) => ({ key, value, sensitive })) });
    expect(await stored("TOKEN")).toEqual({ key: "TOKEN", value: "stored-marker", sensitive: true });

    await controller.setSkillEnvVars(SLUG, SLUG, { env: [{ key: "TOKEN", value: "", sensitive: false }] });
    expect(await stored("TOKEN")).toEqual({ key: "TOKEN", value: "stored-marker", sensitive: true });
  });

  it("stays encrypted when replaced, and becomes plain once removed and set again", async () => {
    const replaced = await controller.setSkillEnvVars(SLUG, SLUG, { env: [{ key: "TOKEN", value: "new-marker", sensitive: false }] });
    expect(JSON.stringify(replaced)).not.toContain("new-marker");
    expect(await stored("TOKEN")).toEqual({ key: "TOKEN", value: "new-marker", sensitive: true });

    await controller.removeSkillEnvVar(SLUG, SLUG, "TOKEN");
    await controller.setSkillEnvVars(SLUG, SLUG, { env: [{ key: "TOKEN", value: "plain", sensitive: false }] });
    expect(await stored("TOKEN")).toEqual({ key: "TOKEN", value: "plain", sensitive: false });
  });
});

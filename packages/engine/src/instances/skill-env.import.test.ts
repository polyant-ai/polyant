// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { importSkillEnv } from "./skill-env.import.js";
import type { ExportInstanceData } from "./export.schema.js";

function envVar(overrides: Partial<ExportInstanceData["skillEnv"][number]> = {}): ExportInstanceData["skillEnv"][number] {
  return { skillSlug: "researcher", key: "API_KEY", encrypted: false, value: "plain-value", ...overrides };
}

// --- importSkillEnv: insert-only, so a minimal fake capturing insert()
// calls is enough — mirrors import.service.channels.test.ts.
function makeInsertOnlyFakeTx() {
  const inserted: Array<Record<string, unknown>> = [];
  const tx = {
    insert: (_table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v);
        return { onConflictDoUpdate: (_opts: unknown) => Promise.resolve() };
      },
    }),
  };
  return { tx: tx as never, inserted };
}

describe("importSkillEnv", () => {
  it("warns skill_env_required and does NOT insert an encrypted entry", async () => {
    const { tx, inserted } = makeInsertOnlyFakeTx();

    const warnings = await importSkillEnv(tx, "instance-1", [
      envVar({ skillSlug: "researcher", key: "SECRET_TOKEN", encrypted: true, value: undefined }),
    ]);

    expect(warnings).toEqual([
      { type: "skill_env_required", message: 'Skill env "researcher.SECRET_TOKEN" (encrypted) needs to be configured' },
    ]);
    expect(inserted).toEqual([]);
  });

  it("inserts a non-encrypted entry directly with no warning", async () => {
    const { tx, inserted } = makeInsertOnlyFakeTx();

    const warnings = await importSkillEnv(tx, "instance-1", [
      envVar({ skillSlug: "researcher", key: "BASE_URL", encrypted: false, value: "https://api.example.com" }),
    ]);

    expect(warnings).toEqual([]);
    expect(inserted).toEqual([
      { instanceId: "instance-1", skillSlug: "researcher", key: "BASE_URL", value: "https://api.example.com", encrypted: false },
    ]);
  });

  it("defaults a missing non-encrypted value to an empty string", async () => {
    const { tx, inserted } = makeInsertOnlyFakeTx();

    await importSkillEnv(tx, "instance-1", [envVar({ encrypted: false, value: undefined })]);

    expect(inserted[0]).toMatchObject({ value: "" });
  });

  it("processes multiple entries independently, mixing a warning with a successful insert", async () => {
    const { tx, inserted } = makeInsertOnlyFakeTx();

    const warnings = await importSkillEnv(tx, "instance-1", [
      envVar({ skillSlug: "researcher", key: "SECRET_TOKEN", encrypted: true, value: undefined }),
      envVar({ skillSlug: "researcher", key: "BASE_URL", encrypted: false, value: "https://api.example.com" }),
    ]);

    expect(warnings).toHaveLength(1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ key: "BASE_URL" });
  });
});

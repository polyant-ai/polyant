// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * An import that adds, changes or removes hooks asks for the permission the hook
 * routes ask for. Real Postgres; self-skips when none is reachable.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../instances/agent-channels.js", () => ({ applyAgentStatusChange: vi.fn() }));
vi.mock("../../hooks/hooks.validators.js", () => ({ validateHookFunction: () => null }));

import { resolveDatabaseAvailability } from "../../database/test-db.js";
import { queryClient } from "../../database/client.js";
import { createInstanceWithDefaults } from "../../instances/store.js";
import { exportInstance } from "../../instances/export.service.js";
import { Permission } from "../../authz/index.js";
import type { AuthorizationService } from "../../authz/authorization.service.js";
import type { AuthenticatedUser } from "../../auth/auth.types.js";
import { InstanceExportController } from "./instance-export.controller.js";

const DB_AVAILABLE = await resolveDatabaseAvailability();
const MARKER = "itest-import-hooks";
const TARGET = `${MARKER}-target`;

let orgId: string;
let user: AuthenticatedUser;

/** A controller whose caller holds `agent.governance:write` or not. */
function controller(governs: boolean): InstanceExportController {
  return new InstanceExportController({
    isPlatformAdmin: async () => false,
    resolveAgentScope: async () => ({ agentId: "a", workspaceId: "w", organizationId: orgId }),
    can: async (_u: string, _s: unknown, p: string) => governs && p === Permission.GOVERNANCE_WRITE,
  } as unknown as AuthorizationService);
}

const hook = { event: "message_received", actionType: "function", actionConfig: { functionName: "guard" }, enabled: true, position: 0, timeoutMs: 1000 };

async function bundle(hooks: unknown[], slug = TARGET) {
  const exported = await exportInstance(TARGET);
  return { ...exported, instance: { ...exported.instance, slug, hooks } };
}

const hookCount = async (slug: string) =>
  (await queryClient`SELECT h.id FROM instance_hooks h JOIN instances i ON i.id = h.instance_id WHERE i.slug = ${slug}`).length;

async function teardown(): Promise<void> {
  await queryClient`DELETE FROM instances WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM workspaces WHERE slug LIKE ${MARKER + "%"}`;
  await queryClient`DELETE FROM organizations WHERE slug LIKE ${MARKER + "%"}`;
}

describe.skipIf(!DB_AVAILABLE)("hooks in an imported bundle (integration)", () => {
  beforeAll(async () => {
    await teardown();
    const [org] = await queryClient<{ id: string }[]>`
      INSERT INTO organizations (slug, name, is_default) VALUES (${MARKER}, 'org', false) RETURNING id`;
    await queryClient`
      INSERT INTO workspaces (organization_id, slug, name, is_default) VALUES (${org.id}, ${MARKER}, 'ws', false)`;
    orgId = org.id;
    user = { principalType: "user", userId: "u", orgId } as AuthenticatedUser;
    await createInstanceWithDefaults({ slug: TARGET, name: "Target", orgId, workspaceSlug: MARKER } as never);
  });
  afterAll(teardown);

  it("refuses a member who adds hooks, on a new agent and on an overwrite", async () => {
    await expect(controller(false).importNew(await bundle([hook], `${MARKER}-new`), user)).rejects.toMatchObject({ status: 403 });
    await expect(controller(false).importOverwrite(TARGET, await bundle([hook]), user)).rejects.toMatchObject({ status: 403 });
    expect(await hookCount(TARGET)).toBe(0);
  });

  it("lets a member import when the hooks stay as they are", async () => {
    await controller(true).importOverwrite(TARGET, await bundle([hook]), user);
    await controller(false).importOverwrite(TARGET, await bundle([hook]), user);
    expect(await hookCount(TARGET)).toBe(1);
  });

  it.each([
    ["changes", [{ ...hook, enabled: false }]],
    ["removes", []],
  ])("refuses a member whose import %s a hook", async (_n, hooks) => {
    await controller(true).importOverwrite(TARGET, await bundle([hook]), user);
    await expect(controller(false).importOverwrite(TARGET, await bundle(hooks), user)).rejects.toMatchObject({ status: 403 });
    expect(await hookCount(TARGET)).toBe(1);
  });
});

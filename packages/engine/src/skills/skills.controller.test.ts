// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";
import type { SkillsService } from "./skills.service.js";

vi.mock("./skills.store.js", () => ({ getSkill: vi.fn(), listVersions: vi.fn(), getSkillVersion: vi.fn() }));
vi.mock("./skills-export.service.js", () => ({ exportSkillsCatalog: vi.fn(), exportSingleSkill: vi.fn(), importSkillsCatalog: vi.fn() }));

import { SkillsController } from "./skills.controller.js";
import { exportSingleSkill, exportSkillsCatalog, importSkillsCatalog } from "./skills-export.service.js";

function setup() {
  const updateSkill = vi.fn(async (_slug: string, data: { displayName?: string; description?: string }) => ({
    name: "my-skill",
    displayName: data.displayName ?? "kept",
    description: data.description,
    content: "c",
  }));
  const controller = new SkillsController({ updateSkill } as unknown as SkillsService);
  return { controller, updateSkill };
}

const base = { content: "c" };

describe("PUT /api/skills/:name — name and description", () => {
  it("passes a trimmed display name and the description on, addressing the skill by the URL slug", async () => {
    const { controller, updateSkill } = setup();
    await controller.update("my-skill", { ...base, displayName: "  Research the web  ", description: "Finds things" });
    expect(updateSkill).toHaveBeenCalledWith("my-skill", expect.objectContaining({ displayName: "Research the web", description: "Finds things" }));
  });

  it("ignores a slug or name in the body: the slug is not an input", async () => {
    const { controller, updateSkill } = setup();
    await controller.update("my-skill", { ...base, description: "d", slug: "other", name: "other" } as never);
    const [slug, data] = updateSkill.mock.calls[0]!;
    expect(slug).toBe("my-skill");
    expect(data).not.toHaveProperty("displayName");
  });

  it("keeps the name when none is sent, and accepts an empty description", async () => {
    const { controller, updateSkill } = setup();
    await controller.update("my-skill", { ...base, description: "" });
    expect(updateSkill).toHaveBeenCalledOnce();
  });

  it("leaves the description out when none is sent, so the stored one stays", async () => {
    const { controller, updateSkill } = setup();
    await controller.update("my-skill", { ...base, displayName: "New name" } as never);
    const [, data] = updateSkill.mock.calls[0]!;
    expect(data.description).toBeUndefined();
    expect(data.displayName).toBe("New name");
  });

  it.each([
    ["a blank name", { displayName: "   ", description: "d" }],
    ["a name that is not text", { displayName: 5, description: "d" }],
    ["a name over 255 characters", { displayName: "x".repeat(256), description: "d" }],
    ["a description that is not text", { description: 5 }],
    ["a description over 2000 characters", { description: "x".repeat(2001) }],
  ])("refuses %s with 400 and writes nothing", async (_label, body) => {
    const { controller, updateSkill } = setup();
    await expect(controller.update("my-skill", { ...base, ...body } as never)).rejects.toMatchObject({ status: 400 });
    expect(updateSkill).not.toHaveBeenCalled();
  });
});

describe("PUT /api/skills/:name — content", () => {
  it.each([["left out", {}], ["blank", { content: "  " }]])("refuses content %s with 400, as create does", async (_label, body) => {
    const { controller, updateSkill } = setup();
    await expect(controller.update("my-skill", body as never)).rejects.toMatchObject({ status: 400, message: "Content is required" });
    expect(updateSkill).not.toHaveBeenCalled();
  });
});

describe("POST /api/skills/catalog/import", () => {
  const entry = {
    slug: "my-skill", name: "My skill", description: "", category: "general", isDefault: false,
    versions: [{ version: "1.0.0", content: "c", metadata: {}, scripts: [] }],
  };
  const bundle = { version: "1.0", exportedAt: "2026-01-01T00:00:00.000Z", type: "skills", skills: [entry] };

  it("imports a valid bundle", async () => {
    vi.mocked(importSkillsCatalog).mockResolvedValueOnce({ created: ["my-skill"], updated: [], skipped: [] });
    expect(await setup().controller.importCatalog(bundle)).toEqual({ created: ["my-skill"], updated: [], skipped: [] });
  });

  it.each([
    ["a missing list", { ...bundle, skills: undefined }, /^skills: [^{[]+$/],
    ["a slug the column cannot hold", { ...bundle, skills: [{ ...entry, slug: "x".repeat(101) }] }, /^skills\.0\.slug: [^{[]+$/],
  ])("answers %s with a 400 that names the field in plain text", async (_label, body, message) => {
    vi.mocked(importSkillsCatalog).mockClear();
    await expect(setup().controller.importCatalog(body)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(message) });
    expect(importSkillsCatalog).not.toHaveBeenCalled();
  });
});

describe("a storage failure on the skill routes", () => {
  // Left as it is, the global filter logs it and answers a 500 with no detail.
  const failure = new Error('Failed query: insert into "skills"');
  const response = { setHeader: vi.fn(), send: vi.fn() } as never;
  const bundle = { version: "1.0", exportedAt: "2026-01-01T00:00:00.000Z", type: "skills", skills: [] };

  it.each<[string, () => Promise<unknown>]>([
    ["import", () => {
      vi.mocked(importSkillsCatalog).mockRejectedValueOnce(failure);
      return setup().controller.importCatalog(bundle);
    }],
    ["catalog export", () => {
      vi.mocked(exportSkillsCatalog).mockRejectedValueOnce(failure);
      return setup().controller.exportCatalog(response);
    }],
    ["single export", () => {
      vi.mocked(exportSingleSkill).mockRejectedValueOnce(failure);
      return setup().controller.exportSkill("my-skill", response);
    }],
    ["create", () => new SkillsController({ createSkill: vi.fn().mockRejectedValue(failure) } as unknown as SkillsService)
      .create({ name: "n", description: "d", content: "c" })],
  ])("reaches the global error filter unchanged from %s", async (_label, call) => {
    await expect(call()).rejects.toBe(failure);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  _unregisterSectionForTests,
  findSection,
  readSectionData,
  registerSection,
  registeredSections,
} from "./registry.js";
import type { AgentConfigSection } from "./section.js";

/** A section at format version 3 that renamed `title` (v1) to `label` (v2), then added `weight` (v3). */
const versioned: AgentConfigSection<{ label: string; weight: number }> = {
  name: "test-versioned",
  version: 3,
  schema: z.object({ label: z.string(), weight: z.number() }),
  upgrades: {
    1: (data) => ({ label: (data as { title: string }).title }),
    2: (data) => ({ ...(data as object), weight: 1 }),
  },
  export: async () => ({ label: "", weight: 0 }),
  apply: async () => [],
  diff: () => [],
};

afterEach(() => _unregisterSectionForTests(versioned.name));

describe("configuration section registry", () => {
  it("should_start_with_the_built_in_sections_in_application_order", () => {
    expect(registeredSections().map((s) => s.name)).toEqual([
      "settings",
      "prompts",
      "skills",
      "tools",
      "channels",
      "skillEnv",
      "hooks",
      "room",
      "eventSources",
      "scheduledTasks",
      "mcpServers",
      "secrets",
    ]);
  });

  it("should_take_a_section_registered_later_and_apply_it_after_the_built_in_ones", () => {
    registerSection(versioned);
    expect(findSection("test-versioned")).toBe(versioned);
    expect(registeredSections().at(-1)).toBe(versioned);
  });

  it("should_refuse_a_second_section_under_a_taken_name", () => {
    expect(() => registerSection({ ...versioned, name: "prompts" })).toThrow(/already registered/);
  });

  it("should_upgrade_old_data_step_by_step_before_validating_it", () => {
    expect(readSectionData(versioned, { version: 1, data: { title: "old" } })).toEqual({ label: "old", weight: 1 });
    expect(readSectionData(versioned, { version: 2, data: { label: "mid" } })).toEqual({ label: "mid", weight: 1 });
    expect(readSectionData(versioned, { version: 3, data: { label: "new", weight: 5 } })).toEqual({ label: "new", weight: 5 });
  });

  it("should_refuse_data_newer_than_the_section_reads", () => {
    expect(() => readSectionData(versioned, { version: 4, data: {} })).toThrow(/format version 4/);
  });

  it("should_refuse_invalid_data_naming_the_section_and_the_field", () => {
    expect(() => readSectionData(versioned, { version: 3, data: { label: 1, weight: 1 } })).toThrow(
      /Section "test-versioned" is invalid at label/,
    );
  });
});

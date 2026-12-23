// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException, NotFoundException } from "@nestjs/common";

const m = vi.hoisted(() => ({ lookup: vi.fn(), config: vi.fn(), find: vi.fn() }));
vi.mock("../../ai-gateway/langsmith-key.js", () => ({ lookupLangSmithKey: m.lookup }));
vi.mock("../../instances/config-resolver.js", () => ({ resolveInstanceConfig: m.config }));
vi.mock("./instance-helpers.js", () => ({ findInstanceOrFail: m.find }));

import { InstanceLangSmithController } from "./instance-langsmith.controller.js";

const WS = "05d1d6ad-f36f-4dbc-bd56-6ffb78cebecc";
const controller = new InstanceLangSmithController();

beforeEach(() => {
  vi.resetAllMocks();
  m.find.mockResolvedValue({ id: "i-1", slug: "bot" });
  m.config.mockResolvedValue({ langsmith: { enabled: false, project: null, region: "us", workspaceId: null, apiKey: "stored" } });
  m.lookup.mockResolvedValue({ status: "rejected" });
});

describe("LangSmith key lookup route", () => {
  it("looks up the key being typed, trimmed, before it is saved", async () => {
    await controller.lookupKey("bot", { apiKey: " typed\n", workspaceId: WS });
    expect(m.lookup).toHaveBeenCalledWith("typed", WS);
  });

  it("uses the agent's own key when none is sent", async () => {
    expect(await controller.lookupKey("bot", {})).toEqual({ status: "rejected" });
    expect(m.lookup).toHaveBeenCalledWith("stored", undefined);
  });

  it("refuses without asking LangSmith when there is no key, no agent, or a malformed workspace", async () => {
    m.config.mockResolvedValue({ langsmith: { enabled: false } });
    await expect(controller.lookupKey("bot", {})).rejects.toThrow(BadRequestException);
    await expect(controller.lookupKey("bot", { apiKey: "k", workspaceId: "nope" })).rejects.toThrow(BadRequestException);
    m.find.mockRejectedValue(new NotFoundException());
    await expect(controller.lookupKey("ghost", { apiKey: "k" })).rejects.toThrow(NotFoundException);
    expect(m.lookup).not.toHaveBeenCalled();
  });
});

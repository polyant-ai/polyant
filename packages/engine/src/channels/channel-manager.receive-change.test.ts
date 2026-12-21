// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi } from "vitest";

const { getChannelConfig, findInstanceBySlug } = vi.hoisted(() => ({
  getChannelConfig: vi.fn(),
  findInstanceBySlug: vi.fn(),
}));
vi.mock("../instances/channels.store.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../instances/channels.store.js")>(),
  getChannelConfig,
}));
vi.mock("../instances/store.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../instances/store.js")>(),
  findInstanceBySlug,
}));

import { ChannelManager } from "./channel-manager.js";

describe("channel changes", () => {
  it("suspends the stale adapter and retries after a failed config read", async () => {
    findInstanceBySlug.mockResolvedValue({ status: "active" });
    const manager = new ChannelManager();
    manager.setMessageHandler(async () => ({ text: "", outcome: { kind: "answered" } }));
    await manager.startChannel("shop", "agent", {});
    const previous = manager.getAdapter("shop", "agent");
    expect(previous).toBeDefined();

    getChannelConfig.mockRejectedValueOnce(new Error("database unavailable"));
    const change = { instanceSlug: "shop", channelType: "agent" as const };
    await expect(manager.receiveChange(change)).rejects.toThrow("database unavailable");
    expect(manager.getAdapter("shop", "agent")).toBeUndefined();

    getChannelConfig.mockResolvedValueOnce({ enabled: true, config: {} });
    await manager.receiveChange(change);
    expect(manager.getAdapter("shop", "agent")).toBeDefined();
    expect(manager.getAdapter("shop", "agent")).not.toBe(previous);
    await manager.shutdownAll();
  });
});

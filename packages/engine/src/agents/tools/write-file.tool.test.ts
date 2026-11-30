// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockWriteFile = vi.hoisted(() => vi.fn());
const mockMkdir = vi.hoisted(() => vi.fn());
const mockStat = vi.hoisted(() => vi.fn());
const mockRealpath = vi.hoisted(() => vi.fn(async (p: string) => p));

vi.mock("fs/promises", () => ({
  writeFile: mockWriteFile,
  mkdir: mockMkdir,
  stat: mockStat,
  realpath: mockRealpath,
}));
vi.mock("node:fs/promises", () => ({
  writeFile: mockWriteFile,
  mkdir: mockMkdir,
  stat: mockStat,
  realpath: mockRealpath,
}));
vi.mock("../../utils/error.js", () => ({
  errMsg: (err: unknown) => (err instanceof Error ? err.message : `${err}`),
}));

import { createMockAudit } from "../../test-utils.js";
import { OA_WORKSPACES_ROOT } from "./shared/workspace-utils.js";
import def from "./write-file.tool.js";
import { AuthorityLostError, runWithTurnAuthority, type TurnAuthority } from "../../channels/turn-authority.js";

function buildTool(opts: { conversationId?: string | undefined } = { conversationId: "conv-1" }) {
  const ctx = {
    instanceId: "test-instance",
    secrets: {},
    audit: createMockAudit(),
    conversationId: opts.conversationId,
  } as any;
  return { execute: (input: any) => def.execute(input, ctx), audit: ctx.audit };
}

const WORKSPACE = `${OA_WORKSPACES_ROOT}/test-instance/conversations/conv-1`;

beforeEach(() => {
  vi.clearAllMocks();
  // Default: file does not exist (stat throws ENOENT)
  mockStat.mockRejectedValue(new Error("ENOENT"));
  mockMkdir.mockResolvedValue(undefined);
  mockWriteFile.mockResolvedValue(undefined);
  mockRealpath.mockImplementation(async (p: string) => p);
});

describe("writeFile tool", () => {
  it("registers with correct metadata", () => {
    expect(def.name).toBe("writeFile");
    expect(def.category).toBe("workspace");
  });

  it("writes a file to the workspace at a relative path", async () => {
    const { execute } = buildTool();

    const result = await execute({
      path: "notes.md",
      content: "hello world",
      overwrite: true,
    }) as { path: string; sizeBytes: number; created: boolean };

    expect(result.created).toBe(true);
    expect(result.path).toBe("notes.md");
    expect(result.sizeBytes).toBe(11); // "hello world" in UTF-8
    expect(mockWriteFile).toHaveBeenCalledWith(
      `${WORKSPACE}/notes.md`,
      "hello world",
      { encoding: "utf-8", flag: "w" },
    );
  });

  it("creates parent directories for nested paths", async () => {
    const { execute } = buildTool();

    await execute({
      path: "output/reports/final.md",
      content: "report",
      overwrite: true,
    });

    expect(mockMkdir).toHaveBeenCalledWith(
      `${WORKSPACE}/output/reports`,
      { recursive: true },
    );
    expect(mockWriteFile).toHaveBeenCalledWith(
      `${WORKSPACE}/output/reports/final.md`,
      "report",
      { encoding: "utf-8", flag: "w" },
    );
  });

  it("blocks path traversal attempts", async () => {
    const { execute } = buildTool();

    const result = await execute({
      path: "../../../etc/evil",
      content: "bad",
      overwrite: true,
    }) as { error: string };

    expect(result.error).toMatch(/Access denied/);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it("blocks absolute paths", async () => {
    const { execute } = buildTool();

    const result = await execute({
      path: "/etc/passwd",
      content: "bad",
      overwrite: true,
    }) as { error: string };

    expect(result.error).toMatch(/only accepts relative paths/);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it("blocks null bytes in path", async () => {
    const { execute } = buildTool();

    const result = await execute({
      path: "foo\0bar.txt",
      content: "x",
      overwrite: true,
    }) as { error: string };

    expect(result.error).toMatch(/null byte/);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it("returns error when conversationId is missing", async () => {
    const { execute } = buildTool({ conversationId: undefined });

    const result = await execute({
      path: "notes.md",
      content: "x",
      overwrite: true,
    }) as { error: string };

    expect(result.error).toMatch(/active conversation/i);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it("refuses to overwrite existing file when overwrite=false", async () => {
    // The file appears between any earlier look and the write: only the
    // exclusive create can tell, so the existence answer comes from the write.
    mockWriteFile.mockRejectedValue(Object.assign(new Error("EEXIST"), { code: "EEXIST" }));
    const { execute } = buildTool();

    const result = await execute({
      path: "notes.md",
      content: "new content",
      overwrite: false,
    }) as { error: string };

    expect(result.error).toMatch(/already exists/);
    expect(mockWriteFile).toHaveBeenCalledWith(
      `${WORKSPACE}/notes.md`,
      "new content",
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("reports other write failures under overwrite=false as errors, not as an existing file", async () => {
    mockWriteFile.mockRejectedValue(Object.assign(new Error("EACCES: denied"), { code: "EACCES" }));
    const { execute } = buildTool();

    const result = await execute({
      path: "notes.md",
      content: "x",
      overwrite: false,
    }) as { error: string };

    expect(result.error).toMatch(/EACCES/);
    expect(result.error).not.toMatch(/already exists/);
  });

  it("overwrites existing file when overwrite=true", async () => {
    mockStat.mockResolvedValue({ isFile: () => true, size: 10 });
    const { execute } = buildTool();

    const result = await execute({
      path: "notes.md",
      content: "new content",
      overwrite: true,
    }) as { created: boolean };

    expect(result.created).toBe(true);
    expect(mockWriteFile).toHaveBeenCalled();
  });

  it("defaults to overwrite=true when not specified", async () => {
    mockStat.mockResolvedValue({ isFile: () => true, size: 10 });
    const { execute } = buildTool();

    const result = await execute({
      path: "notes.md",
      content: "new content",
    }) as { created: boolean };

    expect(result.created).toBe(true);
    expect(mockWriteFile).toHaveBeenCalled();
  });

  it("logs audit on success", async () => {
    const { execute, audit } = buildTool();

    await execute({ path: "notes.md", content: "x", overwrite: true });

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "workspace.writeFile",
        success: true,
        details: expect.objectContaining({ path: "notes.md", sizeBytes: 1 }),
      }),
    );
  });

  it("logs audit on error (traversal)", async () => {
    const { execute, audit } = buildTool();

    await execute({ path: "../../evil", content: "x", overwrite: true });

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "workspace.writeFile",
        success: false,
      }),
    );
  });

  it("logs audit on error (write failure)", async () => {
    mockWriteFile.mockRejectedValue(new Error("EACCES: permission denied"));
    const { execute, audit } = buildTool();

    await execute({ path: "notes.md", content: "x", overwrite: true });

    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "workspace.writeFile",
        success: false,
        error: expect.stringContaining("EACCES"),
      }),
    );
  });

  it("sanitizes conversationId with unsafe chars for directory layout", async () => {
    const ctx = {
      instanceId: "test-instance",
      secrets: {},
      audit: createMockAudit(),
      conversationId: "inst:web:chat-1",
    } as any;
    const execute = (input: any) => def.execute(input, ctx);

    await execute({ path: "notes.md", content: "x", overwrite: true });

    expect(mockWriteFile).toHaveBeenCalledWith(
      `${OA_WORKSPACES_ROOT}/test-instance/conversations/inst_web_chat-1/notes.md`,
      "x",
      { encoding: "utf-8", flag: "w" },
    );
  });
});

describe("writeFile tool under a turn authority", () => {
  it("writes nothing when the authority is lost while the directories are made", async () => {
    let valid = true;
    mockMkdir.mockImplementation(async () => {
      valid = false; // the lease runs out meanwhile
    });
    const authority: TurnAuthority = {
      signal: new AbortController().signal,
      valid: () => valid,
      admit: async () => valid,
      fence: async () => valid,
      deliver: (send) => send(async () => undefined),
      forCallee() { return this; },
      finish: async () => undefined,
    };
    const { execute } = buildTool();

    await expect(
      runWithTurnAuthority(authority, () => execute({ path: "notes.txt", content: "x", overwrite: null })),
    ).rejects.toBeInstanceOf(AuthorityLostError);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ImportAgentSheet, type AgentBundle } from "./import-agent-sheet";

vi.mock("@/lib/i18n/context", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
    locale: "en",
    setLocale: vi.fn(),
  })),
}));

const { importNewMock } = vi.hoisted(() => ({
  importNewMock: vi.fn<typeof import("@/lib/api").api.exportImport.importNew>(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { exportImport: { importNew: importNewMock } } };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const bundle: AgentBundle = { type: "instance", instance: { slug: "support", name: "Support" } };

function renderSheet() {
  return render(<ImportAgentSheet bundle={bundle} open onClose={vi.fn()} onImported={vi.fn()} />);
}

describe("ImportAgentSheet", () => {
  beforeEach(() => vi.clearAllMocks());

  it("says when a slug a deleted agent used becomes available, in the user's locale", async () => {
    const { ApiError } = await import("@/lib/api");
    importNewMock.mockRejectedValueOnce(
      new ApiError(409, "raw engine sentence", { code: "agent_slug_quarantined", reusableAt: "2026-12-03T09:15:00.000Z" }),
    );
    renderSheet();

    await userEvent.setup().click(screen.getByRole("button", { name: "exportImport.import.button" }));

    const when = new Date("2026-12-03T09:15:00.000Z").toLocaleString("en", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      `instances.create.slugQuarantined ${JSON.stringify({ time: when })}`,
    );
  });

  it("says another agent uses the slug when it is taken", async () => {
    const { ApiError } = await import("@/lib/api");
    importNewMock.mockRejectedValueOnce(new ApiError(409, 'Slug "support" already exists'));
    renderSheet();

    await userEvent.setup().click(screen.getByRole("button", { name: "exportImport.import.button" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("exportImport.importNew.slugTaken");
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

/** The region an agent's LangSmith traces go to: shown as stored, saved with the page's Save. */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LangsmithCard } from "./langsmith-card";
import { PageActionsProvider, usePageActions } from "./page-actions-context";
import { makeInstance } from "@/test-fixtures/api";

type Api = typeof import("@/lib/api").api;
const { mockUpdate } = vi.hoisted(() => ({ mockUpdate: vi.fn<Api["instances"]["update"]>() }));

vi.mock("@/lib/i18n/context", () => ({
  useI18n: vi.fn(() => ({ t: (key: string) => key, locale: "en", setLocale: vi.fn() })),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/api", () => ({
  api: { instances: { update: (...args: Parameters<Api["instances"]["update"]>) => mockUpdate(...args) } },
  getUserErrorMessage: vi.fn((_e: unknown, d: string) => d),
}));
vi.mock("@/components/instance-secret/use-instance-secret", () => ({
  useInstanceSecret: () => ({
    value: "", setValue: vi.fn(), configured: true, visible: false, toggleVisibility: vi.fn(),
    dirty: false, save: vi.fn(async () => {}), remove: vi.fn(),
  }),
}));

function SaveButton() {
  const { saveAction } = usePageActions();
  return saveAction?.isDirty ? <button onClick={() => saveAction.onSave()}>common.save</button> : null;
}

function renderCard(patch: Parameters<typeof makeInstance>[0]) {
  return render(
    <PageActionsProvider>
      <LangsmithCard instance={makeInstance(patch)} onUpdate={vi.fn()} />
      <SaveButton />
    </PageActionsProvider>,
  );
}

describe("LangsmithCard region", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdate.mockImplementation(async () => ({ instance: makeInstance() }));
  });

  it("saves the region picked", async () => {
    const user = userEvent.setup();
    renderCard({ langsmithEnabled: true, langsmithRegion: "us" });

    await user.click(screen.getByRole("combobox", { name: "settings.tab.langsmithRegion" }));
    await user.click(await screen.findByRole("option", { name: "EU" }));
    expect(mockUpdate).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "common.save" }));

    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ langsmithEnabled: true, langsmithRegion: "eu" }),
      ),
    );
  });

  it("shows the stored region, and none while tracing is off", () => {
    const { unmount } = renderCard({ langsmithEnabled: true, langsmithRegion: "apac" });
    expect(screen.getByRole("combobox", { name: "settings.tab.langsmithRegion" })).toHaveTextContent("APAC");
    unmount();

    renderCard({ langsmithEnabled: false, langsmithRegion: "apac" });
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});

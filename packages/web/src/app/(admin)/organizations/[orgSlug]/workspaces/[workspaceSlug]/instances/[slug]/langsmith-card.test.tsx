// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The LangSmith card: the region and the workspaces come from the key, a lone
 * workspace selects itself, and a key that would lose every trace is not saved.
 */

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LangsmithCard } from "./langsmith-card";
import { PageActionsProvider, usePageActions } from "./page-actions-context";
import { makeInstance } from "@/test-fixtures/api";
import type { LangSmithKeyLookup } from "@/lib/api";

type Api = typeof import("@/lib/api").api;
const m = vi.hoisted(() => ({
  update: vi.fn<Api["instances"]["update"]>(),
  lookup: vi.fn<Api["langsmith"]["lookupKey"]>(),
  list: vi.fn<Api["secrets"]["list"]>(),
  setSecret: vi.fn<Api["secrets"]["set"]>(),
  deleteSecret: vi.fn<Api["secrets"]["delete"]>(),
}));

vi.mock("@/lib/i18n/context", () => {
  const t = (key: string, params?: Record<string, string | number>) =>
    params ? `${key} ${Object.values(params).join(" ")}` : key;
  return { useI18n: () => ({ t, locale: "en", setLocale: vi.fn() }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/api", () => ({
  api: {
    instances: { update: m.update },
    langsmith: { lookupKey: m.lookup },
    secrets: { list: m.list, set: m.setSecret, delete: m.deleteSecret },
  },
  getUserErrorMessage: (_e: unknown, d: string) => d,
}));

const ONE = { id: "05d1d6ad-f36f-4dbc-bd56-6ffb78cebecc", name: "Workspace 1" };
const TWO = { id: "7d3c1f0a-5b1e-4c55-9a53-0c1f6f1e2b3d", name: "Workspace 2" };
const found = (patch: Partial<Extract<LangSmithKeyLookup, { status: "found" }>> = {}): LangSmithKeyLookup => ({
  status: "found", region: "eu", workspaces: [ONE], canTrace: true, ...patch,
});

function Save() {
  const { saveAction } = usePageActions();
  if (!saveAction?.isDirty) return null;
  return (
    <button disabled={!!saveAction.blockedReason} onClick={() => saveAction.onSave()}>
      save {saveAction.blockedReason}
    </button>
  );
}

async function renderCard({ configured = false, ...patch }: Parameters<typeof makeInstance>[0] & { configured?: boolean } = {}) {
  m.list.mockResolvedValue({ secrets: [{ key: "langsmith_api_key", configured }] } as Awaited<ReturnType<Api["secrets"]["list"]>>);
  const { container } = render(
    <PageActionsProvider>
      <LangsmithCard instance={makeInstance({ langsmithEnabled: true, ...patch })} onUpdate={vi.fn()} />
      <Save />
    </PageActionsProvider>,
  );
  await waitFor(() => expect(m.list).toHaveBeenCalled());
  return { user: userEvent.setup(), keyField: container.querySelector<HTMLInputElement>("input[type=password]")! };
}

const saved = () => m.update.mock.calls[0]?.[1];
const saveButton = () => screen.getByRole("button", { name: /^save/ });

beforeEach(() => {
  vi.clearAllMocks();
  m.update.mockImplementation(async () => ({ instance: makeInstance({ langsmithEnabled: true }) }));
});

describe("LangsmithCard", () => {
  it("takes the region and the only workspace from the key typed", async () => {
    m.lookup.mockResolvedValue(found({ canTrace: false }));
    const { user, keyField } = await renderCard();
    await user.click(keyField);
    await user.paste(" lsv2_sk_new ");

    expect(await screen.findByText("settings.tab.langsmithRegionValue EU")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "settings.tab.langsmithWorkspace" })).toHaveTextContent("Workspace 1");
    expect(m.lookup).toHaveBeenCalledExactlyOnceWith(expect.any(String), { apiKey: "lsv2_sk_new" });

    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    await waitFor(() => expect(saved()).toMatchObject({ langsmithRegion: "eu", langsmithWorkspaceId: ONE.id }));
    expect(m.setSecret).toHaveBeenCalledWith(expect.any(String), [{ key: "langsmith_api_key", value: "lsv2_sk_new" }]);
  });

  it("does not save a key covering several workspaces until one is chosen", async () => {
    m.lookup.mockResolvedValue(found({ workspaces: [ONE, TWO], canTrace: false }));
    const { user, keyField } = await renderCard();
    await user.click(keyField);
    await user.paste("lsv2_sk_org");

    const select = await screen.findByRole("combobox", { name: "settings.tab.langsmithWorkspace" });
    expect(saveButton()).toBeDisabled();
    await user.click(select);
    await user.click(await screen.findByRole("option", { name: "Workspace 2" }));
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    await waitFor(() => expect(saved()).toMatchObject({ langsmithWorkspaceId: TWO.id }));
  });

  it("does not save a new key before LangSmith answered, nor one it refuses", async () => {
    let answer!: (r: LangSmithKeyLookup) => void;
    m.lookup.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const { user, keyField } = await renderCard();
    await user.click(keyField);
    await user.paste("wrong");

    expect(saveButton()).toBeDisabled();
    await waitFor(() => expect(m.lookup).toHaveBeenCalled());
    answer({ status: "rejected" });
    expect(await screen.findByText("settings.tab.langsmithKeyRejected")).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it("lets a key be saved, and checked again, when LangSmith does not answer", async () => {
    m.lookup.mockResolvedValueOnce({ status: "unreachable" }).mockResolvedValue(found());
    const { user, keyField } = await renderCard();
    await user.click(keyField);
    await user.paste("lsv2_sk_new");

    const retry = await screen.findByRole("button", { name: "common.retry" });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(retry);
    expect(await screen.findByText("settings.tab.langsmithRegionValue EU")).toBeInTheDocument();
  });

  it("asks for the workspace ID when a tracing key covering several is refused without it", async () => {
    m.lookup.mockImplementation(async (_slug, q) =>
      q.workspaceId === TWO.id ? found({ workspaces: [] }) : { status: "rejected" });
    const { user, keyField } = await renderCard();
    await user.click(keyField);
    await user.paste("lsv2_tr_many");
    await user.click(await screen.findByLabelText("settings.tab.langsmithWorkspaceId"));
    await user.paste(TWO.id);

    expect(await screen.findByText("settings.tab.langsmithRegionValue EU")).toBeInTheDocument();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    await waitFor(() => expect(saved()).toMatchObject({ langsmithRegion: "eu", langsmithWorkspaceId: TWO.id }));
  });

  it("asks for nothing more when a tracing key already works by itself", async () => {
    m.lookup.mockResolvedValue(found({ workspaces: [] }));
    const { user, keyField } = await renderCard();
    await user.click(keyField);
    await user.paste("lsv2_tr_one");

    expect(await screen.findByText("settings.tab.langsmithRegionValue EU")).toBeInTheDocument();
    expect(screen.queryByLabelText("settings.tab.langsmithWorkspaceId")).toBeNull();
    await waitFor(() => expect(saveButton()).toBeEnabled());
  });

  it("leaves a working stored key alone, and offers the fix for one whose traces are refused", async () => {
    m.lookup.mockResolvedValue(found());
    const { unmount } = await renderStored("eu");
    expect(m.lookup).toHaveBeenCalledWith(expect.any(String), {});
    expect(screen.queryByRole("button", { name: /^save/ })).toBeNull();
    unmount();

    m.lookup.mockResolvedValue(found({ canTrace: false }));
    await renderStored("us");
    const user = userEvent.setup();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    await waitFor(() => expect(saved()).toMatchObject({ langsmithRegion: "eu", langsmithWorkspaceId: ONE.id }));
    expect(m.setSecret).not.toHaveBeenCalled();
  });

  it("asks for another workspace when the saved one is no longer the key's", async () => {
    m.lookup.mockResolvedValue(found({ workspaces: [ONE, TWO], canTrace: false }));
    await renderStored("eu", "11111111-2222-4333-8444-555555555555");
    expect(await screen.findByRole("alert")).toHaveTextContent("settings.tab.langsmithWorkspaceRequired");

    const user = userEvent.setup();
    await user.type(screen.getByLabelText("settings.tab.langsmithProject"), "x");
    expect(saveButton()).toBeDisabled();
    await user.click(screen.getByRole("combobox", { name: "settings.tab.langsmithWorkspace" }));
    await user.click(await screen.findByRole("option", { name: "Workspace 2" }));
    await user.click(saveButton());
    await waitFor(() => expect(saved()).toMatchObject({ langsmithWorkspaceId: TWO.id }));
  });

  it("waits for the stored key's region before tracing can be turned on", async () => {
    let answer!: (r: LangSmithKeyLookup) => void;
    m.lookup.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const { user } = await renderCard({ configured: true, langsmithEnabled: false, langsmithRegion: "us" });
    await user.click(screen.getByRole("switch"));
    expect(saveButton()).toBeDisabled();

    await waitFor(() => expect(m.lookup).toHaveBeenCalled());
    answer(found());
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await user.click(saveButton());
    await waitFor(() => expect(saved()).toMatchObject({ langsmithEnabled: true, langsmithRegion: "eu" }));
  });

  it("forgets the workspace with the key it belonged to, unless the key could not be removed", async () => {
    m.lookup.mockResolvedValue(found());
    await renderStored("eu", ONE.id);
    const user = userEvent.setup();
    m.deleteSecret.mockRejectedValueOnce(new Error("down"));
    await removeKey(user);
    await waitFor(() => expect(m.deleteSecret).toHaveBeenCalledTimes(1));
    expect(m.update).not.toHaveBeenCalled();

    m.deleteSecret.mockResolvedValue({ deleted: true });
    await removeKey(user);
    await waitFor(() => expect(saved()).toEqual({ langsmithWorkspaceId: null }));
  });

  it("asks LangSmith nothing while tracing is off", async () => {
    await renderCard({ configured: true, langsmithEnabled: false });
    expect(m.lookup).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

async function removeKey(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /remove|delete/i }));
  const confirm = await screen.findByRole("alertdialog");
  await user.click(within(confirm).getAllByRole("button").at(-1)!);
}

async function renderStored(region: "us" | "eu", workspaceId: string | null = null) {
  m.list.mockResolvedValue({ secrets: [{ key: "langsmith_api_key", configured: true }] } as Awaited<ReturnType<Api["secrets"]["list"]>>);
  const view = render(
    <PageActionsProvider>
      <LangsmithCard instance={makeInstance({ langsmithEnabled: true, langsmithRegion: region, langsmithWorkspaceId: workspaceId })} onUpdate={vi.fn()} />
      <Save />
    </PageActionsProvider>,
  );
  await screen.findByText("settings.tab.langsmithRegionValue EU");
  return view;
}

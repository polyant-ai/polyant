// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CreateInstanceSheet } from "./create-instance-sheet";
import { makeInstance } from "@/test-fixtures/api";

// ── Mocks ───────────────────────────────────────────────────────────

const pushMock = vi.fn();
const refreshMock = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: vi.fn(() => ({ push: pushMock, refresh: refreshMock })),
  useParams: () => ({ orgSlug: "default", workspaceSlug: "general" }),
}));

vi.mock("@/lib/i18n/context", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
    locale: "en",
    setLocale: vi.fn(),
  })),
}));

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn<typeof import("@/lib/api").api.instances.create>(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import("@/lib/api")>()).ApiError,
  quarantinedSlugReusableAt: (await importOriginal<typeof import("@/lib/api")>()).quarantinedSlugReusableAt,
  api: {
    instances: {
      create: createMock,
    },
  },
  getUserErrorMessage: vi.fn((_e: unknown, d: string) => d),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// ── Helpers ─────────────────────────────────────────────────────────

function renderSheet(props: Partial<React.ComponentProps<typeof CreateInstanceSheet>> = {}) {
  const defaults = {
    open: true,
    onOpenChange: vi.fn(),
    onCreated: vi.fn(),
  };
  return render(<CreateInstanceSheet {...defaults} {...props} />);
}

// ── Tests ───────────────────────────────────────────────────────────

describe("CreateInstanceSheet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the form fields in a side drawer when open", () => {
    renderSheet();

    expect(screen.getByText("instances.create.title")).toBeInTheDocument();
    expect(screen.getByText("instances.create.description")).toBeInTheDocument();
    expect(screen.getByLabelText("instances.table.name")).toBeInTheDocument();
    expect(screen.getByLabelText("instances.table.slug")).toBeInTheDocument();
    expect(screen.getByLabelText("instances.table.description")).toBeInTheDocument();
  });

  it("does not render drawer content when closed", () => {
    renderSheet({ open: false });

    expect(screen.queryByText("instances.create.title")).not.toBeInTheDocument();
  });

  it("auto-generates slug from the name", async () => {
    const user = userEvent.setup();
    renderSheet();

    const nameInput = screen.getByLabelText("instances.table.name");
    await user.type(nameInput, "My Test Bot");

    const slugInput = screen.getByLabelText("instances.table.slug") as HTMLInputElement;
    expect(slugInput.value).toBe("my-test-bot");
  });

  it("stops auto-generating slug once user manually edits it", async () => {
    const user = userEvent.setup();
    renderSheet();

    const nameInput = screen.getByLabelText("instances.table.name");
    const slugInput = screen.getByLabelText("instances.table.slug");

    await user.type(nameInput, "Bot");
    expect(slugInput).toHaveValue("bot");

    // Manually edit the slug — toSlug is applied per keystroke, so trailing
    // hyphens are stripped incrementally. "myslug" avoids that edge case.
    await user.clear(slugInput);
    await user.type(slugInput, "myslug");
    expect(slugInput).toHaveValue("myslug");

    // Now typing in name should NOT change slug because slugEdited is true
    await user.clear(nameInput);
    await user.type(nameInput, "Changed Name");
    expect(slugInput).toHaveValue("myslug");
  });

  it("slugifies special characters correctly", async () => {
    const user = userEvent.setup();
    renderSheet();

    const nameInput = screen.getByLabelText("instances.table.name");
    await user.type(nameInput, "Hello World!!! @#$ Test");

    const slugInput = screen.getByLabelText("instances.table.slug") as HTMLInputElement;
    expect(slugInput.value).toBe("hello-world-test");
  });

  it("disables the next button until the name and slug are filled", async () => {
    const user = userEvent.setup();
    renderSheet();

    const next = screen.getByRole("button", { name: "instances.create.next" });
    expect(next).toBeDisabled();

    await user.type(screen.getByLabelText("instances.table.name"), "My Bot");

    expect(next).toBeEnabled();
  });

  it("goes form, then review with what was typed, then back to the form without losing it", async () => {
    const user = userEvent.setup();
    renderSheet();

    await user.type(screen.getByLabelText("instances.table.name"), "My Bot");
    await user.click(screen.getByRole("button", { name: "instances.create.next" }));

    expect(screen.getByText("instances.create.reviewTitle")).toBeInTheDocument();
    expect(screen.getByText("My Bot")).toBeInTheDocument();
    expect(screen.getByText("my-bot")).toBeInTheDocument();
    expect(createMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "common.back" }));

    expect(screen.getByLabelText("instances.table.name")).toHaveValue("My Bot");
  });

  it("calls api.instances.create on submit and navigates to instance page", async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    createMock.mockResolvedValueOnce({ instance: makeInstance({ slug: "my-bot" }) });

    renderSheet({ onCreated });

    await user.type(screen.getByLabelText("instances.table.name"), "My Bot");
    await user.type(screen.getByLabelText("instances.table.description"), "A description");
    await user.click(screen.getByRole("button", { name: "instances.create.next" }));
    await user.click(screen.getByRole("button", { name: "instances.create.button" }));

    await waitFor(() => {
      expect(createMock).toHaveBeenCalledWith({
        name: "My Bot",
        slug: "my-bot",
        description: "A description",
      });
    });

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalled();
      expect(pushMock).toHaveBeenCalledWith(
        "/organizations/default/workspaces/general/instances/my-bot?tab=prompts",
      );
    });
  });

  it("omits description from API call when empty", async () => {
    const user = userEvent.setup();
    createMock.mockResolvedValueOnce({ instance: makeInstance({ slug: "bot" }) });

    renderSheet();

    await user.type(screen.getByLabelText("instances.table.name"), "Bot");
    await user.click(screen.getByRole("button", { name: "instances.create.next" }));
    await user.click(screen.getByRole("button", { name: "instances.create.button" }));

    await waitFor(() => {
      expect(createMock).toHaveBeenCalledWith({
        name: "Bot",
        slug: "bot",
        description: undefined,
      });
    });
  });

  it("shows error toast when creation fails", async () => {
    const user = userEvent.setup();
    const { toast } = await import("sonner");
    createMock.mockRejectedValueOnce(new Error("Conflict"));

    renderSheet();

    await user.type(screen.getByLabelText("instances.table.name"), "Bot");
    await user.click(screen.getByRole("button", { name: "instances.create.next" }));
    await user.click(screen.getByRole("button", { name: "instances.create.button" }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("instances.create.error");
    });
  });

  it("says when a slug a deleted agent used becomes available, in the user's locale", async () => {
    const user = userEvent.setup();
    const { toast } = await import("sonner");
    const { ApiError } = await import("@/lib/api");
    createMock.mockRejectedValueOnce(
      new ApiError(409, "raw engine sentence", { code: "agent_slug_quarantined", reusableAt: "2026-12-03T09:15:00.000Z" }),
    );

    renderSheet();

    await user.type(screen.getByLabelText("instances.table.name"), "Bot");
    await user.click(screen.getByRole("button", { name: "instances.create.next" }));
    await user.click(screen.getByRole("button", { name: "instances.create.button" }));

    const when = new Date("2026-12-03T09:15:00.000Z").toLocaleString("en", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(`instances.create.slugQuarantined ${JSON.stringify({ time: when })}`);
    });
  });
});

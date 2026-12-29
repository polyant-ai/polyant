// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoomConfigResponse } from "@/lib/api-types";
import { RoomTab } from "./room-tab";

const roomGetMock = vi.fn<typeof import("@/lib/api").api.room.get>();
const eventSourcesListMock = vi.fn<typeof import("@/lib/api").api.eventSources.list>();
const roomBacklogMock = vi.fn<typeof import("@/lib/api").api.room.backlog>();
const roomActivityMock = vi.fn<typeof import("@/lib/api").api.room.activity>();
const roomUpsertMock = vi.fn<typeof import("@/lib/api").api.room.upsert>();

// Captures the latest top-bar save registration so assertions can read
// isDirty/saving and invoke onSave without rendering the page header.
const lastSaveAction = vi.hoisted(() => ({
  current: null as null | { isDirty: boolean; saving: boolean; onSave: () => void | Promise<void> },
}));
vi.mock("./page-actions-context", () => ({
  usePageSaveAction: (a: { isDirty: boolean; saving: boolean; onSave: () => void | Promise<void> }) => {
    lastSaveAction.current = a;
  },
  usePageActions: vi.fn(() => ({ saveAction: null, setSaveAction: vi.fn() })),
  PageActionsProvider: ({ children }: { children: React.ReactNode }) => children,
}));

/**
 * Presses the page header's Save, which lives outside this tab: the test calls
 * its handler from outside React, so it runs inside act as a click would.
 */
const save = () => act(() => lastSaveAction.current!.onSave());

vi.mock("@/lib/api", () => ({
  api: {
    room: {
      get: (...args: Parameters<typeof roomGetMock>) => roomGetMock(...args),
      backlog: (...args: Parameters<typeof roomBacklogMock>) => roomBacklogMock(...args),
      activity: (...args: Parameters<typeof roomActivityMock>) => roomActivityMock(...args),
      upsert: (...args: Parameters<typeof roomUpsertMock>) => roomUpsertMock(...args),
      delete: vi.fn(),
    },
    eventSources: {
      list: (...args: Parameters<typeof eventSourcesListMock>) => eventSourcesListMock(...args),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      rotateToken: vi.fn(),
      createDefinition: vi.fn(),
      updateDefinition: vi.fn(),
      deleteDefinition: vi.fn(),
    },
  },
  getUserErrorMessage: vi.fn((_err: unknown, fallback: string) => fallback),
}));

vi.mock("@/lib/i18n/context", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string) => key,
    locale: "en",
    setLocale: vi.fn(),
  })),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const CONFIGURED_ROOM: RoomConfigResponse = {
  configured: true,
  id: "room-1",
  enabled: true,
  prompt: "",
  outboundChannel: "slack",
  outboundTarget: "#general",
};

describe("RoomTab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lastSaveAction.current = null;
    eventSourcesListMock.mockResolvedValue([]);
    roomBacklogMock.mockResolvedValue({ events: [], total: 0 });
    roomActivityMock.mockResolvedValue([]);
    roomUpsertMock.mockResolvedValue({});
  });

  it("renders the new-room state when the API says the room is not configured", async () => {
    roomGetMock.mockResolvedValue({ configured: false });

    render(<RoomTab slug="demo" />);

    await waitFor(() => {
      expect(screen.getByText("room.config.title")).toBeInTheDocument();
    });

    expect(screen.queryByText("room.backlog.title")).not.toBeInTheDocument();
    expect(roomBacklogMock).not.toHaveBeenCalled();
    expect(roomActivityMock).not.toHaveBeenCalled();
  });

  it("keeps the configuration and the backlog when only the activity log cannot be read", async () => {
    roomGetMock.mockResolvedValue(CONFIGURED_ROOM);
    roomActivityMock.mockRejectedValueOnce(new Error("boom"));
    render(<RoomTab slug="demo" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("common.loadFailed");
    expect(screen.getByText("room.config.title")).toBeInTheDocument();
    expect(screen.getByText("room.backlog.title")).toBeInTheDocument();
  });

  it("renders the room prompt textarea with a placeholder", async () => {
    roomGetMock.mockResolvedValue(CONFIGURED_ROOM);

    render(<RoomTab slug="demo" />);

    await waitFor(() => {
      expect(screen.getByText("room.config.title")).toBeInTheDocument();
    });

    const promptTextarea = screen.getByPlaceholderText("room.config.promptPlaceholder");
    expect(promptTextarea).toBeInTheDocument();
  });

  // NOTE: the event-sources + definitions UI moved from RoomTab to
  // TriggersWebhooksTab during the triggers refactor.  The legacy test
  // that lived here ("shows help text in the add-definition form") was
  // tied to the old RoomTab structure and has been replaced by a dedicated
  // test on TriggersWebhooksTab.

  it("registers a header save action that is not dirty until the form changes", async () => {
    roomGetMock.mockResolvedValue(CONFIGURED_ROOM);

    render(<RoomTab slug="demo" />);

    await waitFor(() => {
      expect(screen.getByText("room.config.title")).toBeInTheDocument();
    });

    expect(lastSaveAction.current?.isDirty).toBe(false);
  });

  it("marks dirty and upserts the room config when the header save fires", async () => {
    const user = userEvent.setup();
    roomGetMock.mockResolvedValue(CONFIGURED_ROOM);

    render(<RoomTab slug="demo" />);

    await waitFor(() => {
      expect(screen.getByText("room.config.title")).toBeInTheDocument();
    });

    const promptTextarea = screen.getByPlaceholderText("room.config.promptPlaceholder");
    await user.type(promptTextarea, "hello");

    expect(lastSaveAction.current?.isDirty).toBe(true);

    await save();

    await waitFor(() => {
      expect(roomUpsertMock).toHaveBeenCalledWith(
        "demo",
        expect.objectContaining({ prompt: "hello" }),
      );
    });
  });

  // A failed read shown as "no room yet" would let Save overwrite the real room.
  it("says the room could not be read instead of offering a new one", async () => {
    roomGetMock.mockRejectedValue(new Error("boom"));

    render(<RoomTab slug="demo" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("common.loadFailed");
    expect(screen.queryByText("room.config.title")).not.toBeInTheDocument();
  });

  it("says the backlog could not be read instead of showing it empty", async () => {
    roomGetMock.mockResolvedValue(CONFIGURED_ROOM);
    roomBacklogMock.mockRejectedValue(new Error("boom"));

    render(<RoomTab slug="demo" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("common.loadFailed");
    expect(screen.queryByText("room.backlog.empty")).not.toBeInTheDocument();
  });
});

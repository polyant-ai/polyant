// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The agent page under the flat navigation: TWENTY-THREE sections, every one of
 * them a sidebar row, and no tab row on the page at all.
 *
 * A navigation test only — every section body is stubbed to a one-line marker,
 * because reorganising how a section is REACHED must not change what it renders.
 *
 * What is pinned here:
 *  - the page lands on the overview, alone;
 *  - every section resolves from its `?tab=` address;
 *  - the addresses of the sections that MERGED resolve to nothing and land on the
 *    default, because there is no alias table anywhere in the panel;
 *  - the page renders no tab row, and names the open section itself — with the tab
 *    row gone, the heading is the only thing on the page saying where you are.
 */

import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import type { Instance } from "@/lib/api";

// ── A minimal, stateful next/navigation double ──────────────────────────
// Real enough to prove the query-param addressing survives: `router.push`
// updates a shared store, and `useSearchParams` re-renders from it via
// `useSyncExternalStore` — so a click-driven `?tab=` change is genuinely
// reactive, not just an assertion on the mock's call args.
const { mockRouterPush, resetSearch, setSearch } = vi.hoisted(() => {
  let params = new URLSearchParams();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());
  return {
    mockRouterPush: vi.fn((url: string) => {
      const qs = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
      params = new URLSearchParams(qs);
      notify();
    }),
    resetSearch: (qs: string) => {
      params = new URLSearchParams(qs);
      notify();
    },
    setSearch: {
      subscribe: (onChange: () => void) => {
        listeners.add(onChange);
        return () => listeners.delete(onChange);
      },
      get: () => params,
    },
  };
});

vi.mock("next/navigation", () => ({
  useParams: () => ({ slug: "test-instance" }),
  useRouter: () => ({ push: mockRouterPush }),
  usePathname: () => "/organizations/acme/workspaces/vendite/instances/test-instance",
  useSearchParams: () =>
    useSyncExternalStore(setSearch.subscribe, setSearch.get, setSearch.get),
}));

vi.mock("@/lib/tenant/use-tenant-paths", () => ({
  useTenantPaths: () => ({
    workspace: (sub: string) => `/organizations/acme/workspaces/vendite${sub}`,
    org: (sub?: string) => `/organizations/acme${sub ?? ""}`,
  }),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/lib/i18n/context", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: "en", setLocale: vi.fn() }),
}));

type Api = typeof import("@/lib/api").api;
const mockInstancesGet = vi.fn<Api["instances"]["get"]>();
const mockUseStatusChecks = vi.fn((_input: {
  instance: Instance | null;
  tools: unknown[];
  skills: unknown[];
}) => ({
  checks: [
    {
      id: "provider-no-credentials",
      severity: "broken" as const,
      titleKey: "status.check.providerCredentials.title" as const,
      bodyKey: "status.check.providerCredentials.body" as const,
      section: "credentials",
      sectionKey: "instances.detail.tabCredentials" as const,
    },
  ],
  verdict: "broken" as const,
  loading: false,
  refresh: vi.fn(),
}));

vi.mock("./use-status-checks", () => ({
  useStatusChecks: (input: { instance: Instance | null; tools: unknown[]; skills: unknown[] }) =>
    mockUseStatusChecks(input),
}));

vi.mock("@/lib/api", () => ({
  isForbidden: (err: { status?: number }) => err.status === 403,
  api: {
    instances: { get: (slug: string) => mockInstancesGet(slug), delete: vi.fn() },
    tools: { list: vi.fn<Api["tools"]["list"]>(() => Promise.resolve({ tools: [] })) },
    skills: { list: vi.fn<Api["skills"]["list"]>(() => Promise.resolve({ skills: [] })) },
    prompts: { list: vi.fn<Api["prompts"]["list"]>(() => Promise.resolve({ prompts: [] })) },
    exportImport: { exportInstance: vi.fn() },
    // The star beside the name reads the person's favorites; none here.
    me: { favoriteAgents: vi.fn<Api["me"]["favoriteAgents"]>(() => Promise.resolve({ agentIds: [] })) },
  },
  getUserErrorMessage: vi.fn((_e: unknown, d: string) => d),
}));

// Every section body is stubbed to one marker element — proves the address
// reaches the right body without re-testing eighteen features.
vi.mock("./general-tab", () => ({ GeneralTab: () => <div>tab-body:general</div> }));
vi.mock("./prompts-tab", () => ({ PromptsTab: () => <div>tab-body:prompts</div> }));
// The merged sections are stubbed at the COMPOSITE, not at its parts: what the
// page addresses now is the composite, and the parts' own tests still cover them.
vi.mock("./tools-tab", () => ({ ToolsTab: () => <div>tab-body:tools</div> }));
vi.mock("./mcp-servers-tab", () => ({ McpServersTab: () => <div>tab-body:mcp</div> }));
vi.mock("./skills-tab", () => ({ SkillsTab: () => <div>tab-body:skills</div> }));
vi.mock("./knowledge-tab", () => ({ KnowledgeTab: () => <div>tab-body:knowledge</div> }));
vi.mock("./model-tab", () => ({ ModelTab: () => <div>tab-body:model</div> }));
vi.mock("./channels-section", () => ({ ChannelsSection: () => <div>tab-body:channels</div> }));
vi.mock("./analytics-tab", () => ({ AnalyticsTab: () => <div>tab-body:analytics</div> }));
// Stubbed like every other body: this file is about navigation, and the status
// block makes its own requests (covered by `overview-status.test.tsx`).
vi.mock("./status-tab", () => ({
  StatusTab: ({ status }: { status?: { checks: Array<{ id: string }> } }) => (
    <div>tab-body:status:{status?.checks.map((check) => check.id).join(",")}</div>
  ),
}));
vi.mock("./logs-tab", () => ({ LogsTab: () => <div>tab-body:logs</div> }));
vi.mock("./params-tab", () => ({ ParamsTab: () => <div>tab-body:params</div> }));
vi.mock("./agent-conversations-tab", () => ({
  AgentConversationsTab: () => <div>tab-body:conversations</div>,
}));
vi.mock("./agent-memories-tab", () => ({
  AgentMemoriesTab: () => <div>tab-body:memories</div>,
}));
vi.mock("./triggers-webhooks-tab", () => ({ TriggersWebhooksTab: () => <div>tab-body:webhooks</div> }));
vi.mock("./triggers-scheduled-tab", () => ({ TriggersScheduledTab: () => <div>tab-body:scheduled</div> }));
vi.mock("./room-tab", () => ({ RoomTab: () => <div>tab-body:room</div> }));
vi.mock("./hooks-tab", () => ({ HooksTab: () => <div>tab-body:hooks</div> }));
vi.mock("./privacy-tab", () => ({ PrivacyTab: () => <div>tab-body:privacy</div> }));

import InstanceDetailPage from "./page";
import { api } from "@/lib/api";
import { toast } from "sonner";
import { makeInstance as makeBaseInstance } from "@/test-fixtures/api";
import { DEFAULT_AGENT_TAB } from "@/lib/nav/agent-sections";

const makeInstance = (overrides: Partial<Instance> = {}): Instance =>
  makeBaseInstance({
    slug: "test-instance",
    name: "Test Instance",
    description: "A test instance",
    memoryEnabled: true,
    authEnabled: false,
    datetimeInjectionEnabled: true,
    cacheTtl: "1h",
    sttProvider: "openai",
    createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-01T00:00:00Z",
    ...overrides,
  });

/**
 * Ground truth for the addresses, hard-coded rather than imported from the
 * registry: a reorganisation that drops a section should fail HERE, and it cannot
 * if this list is derived from the same data the page reads.
 */
const EVERY_SECTION = [
  "overview", "analytics",
  "general", "settings", "channels",
  "prompts", "tools", "mcp", "skills", "knowledge", "hooks", "params",
  "webhooks", "scheduled", "room",
  "privacy",
  "conversations", "memories", "logs",
] as const;

/** Which stub body a section renders, where the two differ. */
const BODY_OF: Record<string, string> = {
  overview: "status:provider-no-credentials",
  settings: "model",
};

/**
 * Addresses that used to name a section and no longer resolve — the six
 * per-channel ones, the two halves that merged into a page, and the two logs.
 * There is no alias table anywhere in the panel, so each of these is just an
 * unknown value and lands on the default section.
 *
 * `channels` is deliberately NOT here: the merge gave that address a section
 * again, and it is asserted as reachable above.
 */
const DROPPED_ADDRESSES = [
  "triggers",
  "governance",
  // The tool parameters' page: they are set in each tool's own panel now.
  "toolSecrets",
  // The provider keys' page: each key is set in the Model block of the task that uses it.
  "credentials",
  // Sections this build does not ship. They are not aliases either: an address that names
  // nothing in this build lands on the default section like any other.
  "policy",
  "compliance",
  "traces",
  "runs",
  "governanceEvents",
  "retention",
  "channelWeb",
  "channelTelegram",
  "channelAgent",
] as const;

describe("InstanceDetailPage — sections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInstancesGet.mockResolvedValue({ instance: makeInstance() });
    resetSearch("");
  });

  it("lands on the overview, alone", async () => {
    render(<InstanceDetailPage />);
    await screen.findByText("tab-body:status:provider-no-credentials");

    for (const value of EVERY_SECTION) {
      if (value === "overview") continue;
      expect(screen.queryByText(`tab-body:${BODY_OF[value] ?? value}`)).not.toBeInTheDocument();
    }
  });

  it("resolves the active section directly from its `?tab=` address", async () => {
    resetSearch("tab=privacy");
    render(<InstanceDetailPage />);

    await waitFor(() => expect(screen.getByText("tab-body:privacy")).toBeInTheDocument());
    expect(screen.queryByText("tab-body:prompts")).not.toBeInTheDocument();
  });

  it("keeps every section reachable by address", async () => {
    for (const value of EVERY_SECTION) {
      resetSearch(`tab=${value}`);
      const { unmount } = render(<InstanceDetailPage />);
      const body = BODY_OF[value] ?? value;
      await waitFor(() => expect(screen.getByText(`tab-body:${body}`)).toBeInTheDocument());
      unmount();
    }
  });

  /**
   * The merged sections resolve to NOTHING now: the alias table is gone, matching
   * the rest of the panel, where a legacy address lands rather than forwarding.
   * Pinned so the removal is a decision and not a silent regression.
   */
  it("lands a dropped legacy address on the default section", async () => {
    for (const legacy of DROPPED_ADDRESSES) {
      resetSearch(`tab=${legacy}`);
      const { unmount } = render(<InstanceDetailPage />);
      const body = BODY_OF[DEFAULT_AGENT_TAB] ?? DEFAULT_AGENT_TAB;
      await waitFor(() => expect(screen.getByText(`tab-body:${body}`)).toBeInTheDocument());
      unmount();
    }
  });

  /**
   * There is NO tab row any more: the sidebar lists every section, so a tab bar
   * here would be the same vocabulary said twice, half of it hidden.
   */
  it("renders no tab row at all", async () => {
    resetSearch("tab=tools");
    render(<InstanceDetailPage />);
    await waitFor(() => expect(screen.getByText("tab-body:tools")).toBeInTheDocument());

    expect(screen.queryAllByRole("tab")).toHaveLength(0);
    expect(screen.queryByText("tab-body:prompts")).not.toBeInTheDocument();
  });

  /**
   * The page NAMES the open section. Without the tab row, the only other thing
   * saying which section is open is the lit row in the sidebar — a different
   * surface, 500px away — and half the section bodies open with an unheaded
   * paragraph.
   */
  it("names the open section in a heading", async () => {
    resetSearch("tab=hooks");
    render(<InstanceDetailPage />);

    await waitFor(() => expect(screen.getByText("tab-body:hooks")).toBeInTheDocument());
    expect(
      screen.getByRole("heading", { name: "instances.detail.tabHooks", level: 2 }),
    ).toBeInTheDocument();
  });

  // Prompts, tools and skills are each read with their own permission. A custom
  // role holding agent:read without one of them used to see "agent not found"
  // and be sent back to the list, even for the Providers or Overview section.
  it("opens the agent when a secondary read is refused", async () => {
    vi.mocked(api.skills.list).mockRejectedValueOnce(Object.assign(new Error("forbidden"), { status: 403 }));
    render(<InstanceDetailPage />);

    await screen.findByText("tab-body:status:provider-no-credentials");
    expect(toast.error).not.toHaveBeenCalled();
  });

  // One failed list used to take the whole overview, its checks included, with it.
  it("keeps the overview when the skills cannot be read", async () => {
    vi.mocked(api.skills.list).mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    render(<InstanceDetailPage />);

    await screen.findByText(/^tab-body:status/);
    expect(screen.getByRole("alert")).toHaveTextContent("common.loadFailed");
    for (const tab of ["tools", "skills"]) {
      act(() => resetSearch(`tab=${tab}`));
      expect(await screen.findByRole("alert")).toHaveTextContent("common.loadFailed");
      expect(screen.queryByText(`tab-body:${tab}`)).not.toBeInTheDocument();
    }
  });

  it("keeps the skills when only the tools cannot be read", async () => {
    resetSearch("tab=skills");
    vi.mocked(api.tools.list).mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    render(<InstanceDetailPage />);

    expect(await screen.findByText("tab-body:skills")).toBeInTheDocument();
  });

  // An empty prompt editor over a failed read invites the person to write the
  // prompt again, over the one that could not be read.
  it("says that the prompts could not be read instead of showing none", async () => {
    resetSearch("tab=prompts");
    vi.mocked(api.prompts.list).mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    render(<InstanceDetailPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("common.loadFailed");
    expect(screen.queryByText("tab-body:prompts")).not.toBeInTheDocument();
  });

  // Tools, skills and prompts, and the status checks, serve a few sections. A
  // link straight to another section must not pay for them.
  it("reads only the agent for a section that needs nothing else", async () => {
    resetSearch("tab=conversations");
    render(<InstanceDetailPage />);

    await screen.findByText("tab-body:conversations");
    expect(api.tools.list).not.toHaveBeenCalled();
    expect(api.skills.list).not.toHaveBeenCalled();
    expect(api.prompts.list).not.toHaveBeenCalled();
    expect(mockUseStatusChecks.mock.calls.at(-1)?.[0]).toMatchObject({ instance: null });
  });

  it("reads tools and skills for the Tools section, and not the prompts", async () => {
    resetSearch("tab=tools");
    render(<InstanceDetailPage />);

    await screen.findByText("tab-body:tools");
    expect(api.tools.list).toHaveBeenCalledWith("test-instance");
    expect(api.skills.list).toHaveBeenCalledWith("test-instance");
    expect(api.prompts.list).not.toHaveBeenCalled();
  });

  it("keeps what a section read when the person comes back to it", async () => {
    resetSearch("tab=tools");
    render(<InstanceDetailPage />);
    await screen.findByText("tab-body:tools");

    // The address changes under the mounted page, from outside React, as a link does.
    act(() => resetSearch("tab=logs"));
    await screen.findByText("tab-body:logs");
    act(() => resetSearch("tab=skills"));
    await screen.findByText("tab-body:skills");

    expect(api.tools.list).toHaveBeenCalledTimes(1);
    expect(api.skills.list).toHaveBeenCalledTimes(1);
  });

  // Every section is introduced the same way, by the page: the line under the
  // title is never a section's own paragraph, so no two sections word or place
  // their intro differently.
  // Pages carry no subtitle: the open section is named by its heading alone.
  it("names every section with one heading and no line under it", async () => {
    for (const value of EVERY_SECTION) {
      resetSearch(`tab=${value}`);
      const { unmount } = render(<InstanceDetailPage />);
      await waitFor(() => expect(screen.getByText(`tab-body:${BODY_OF[value] ?? value}`)).toBeInTheDocument());
      const heading = screen.getByRole("heading", { level: 2 });
      expect(heading.nextElementSibling).toBeNull();
      unmount();
    }
  });

  it("shows the agent's icon left of its name, and a bot glyph when it has none", async () => {
    mockInstancesGet.mockResolvedValue({ instance: makeInstance({ icon: "/icons/sofia.png" }) });
    const { unmount } = render(<InstanceDetailPage />);
    // Catches a header that names the agent but drops the picture the agents list shows.
    expect((await screen.findByTestId("agent-icon")).tagName).toBe("IMG");
    unmount();

    mockInstancesGet.mockResolvedValue({ instance: makeInstance({ icon: null }) });
    render(<InstanceDetailPage />);
    expect((await screen.findByTestId("agent-icon")).tagName.toLowerCase()).toBe("svg");
  });

  it("puts icon, name, slug and status in one header group, with the icon sharing the name's row", async () => {
    render(<InstanceDetailPage />);
    const icon = await screen.findByTestId("agent-icon");
    const name = screen.getByRole("heading", { level: 1 });
    // The icon and the name sit in the same group, so the icon cannot drift above the text.
    expect(icon.parentElement).toBe(name.parentElement);
    // Slug and status follow in one group beside it.
    const meta = screen.getByTestId("agent-header-meta");
    expect(meta.parentElement).toBe(icon.parentElement?.parentElement);
    expect(meta.textContent).toContain("test-instance");
  });

  it("falls back to the overview for an unknown `?tab=` value", async () => {
    resetSearch("tab=not-a-real-tab");
    render(<InstanceDetailPage />);

    await waitFor(() => expect(screen.getByText("tab-body:status:provider-no-credentials")).toBeInTheDocument());
  });

  it("builds readiness from the loaded agent", async () => {
    // The overview renders the readiness list; the Model section shows each
    // task's state in its own block instead of the list.
    resetSearch("tab=overview");
    render(<InstanceDetailPage />);

    await screen.findByText("tab-body:status:provider-no-credentials");
    expect(mockUseStatusChecks).toHaveBeenCalled();
    expect(mockUseStatusChecks.mock.calls.at(-1)?.[0]).toMatchObject({
      instance: expect.objectContaining({ slug: "test-instance" }),
    });
  });
});

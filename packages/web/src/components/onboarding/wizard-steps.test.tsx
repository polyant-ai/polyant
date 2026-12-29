// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WizardStepBody, type StepProps } from "./wizard-steps";

vi.mock("@/lib/i18n/context", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it("marks the newly generated agent key as private for replay", () => {
  const p = {
    agent: { slug: "agent", name: "Agent" },
    web: { loaded: true, failed: false, enabled: true, authEnabled: true, keyConfigured: true, freshKey: "example-agent-key" },
    channelsLink: "/channels",
    busy: false,
    error: null,
  } as StepProps;
  render(<WizardStepBody id="channels" p={p} />);
  expect(screen.getByDisplayValue("example-agent-key")).toHaveAttribute("data-private");
});

// Switching Web on writes a new agent key: offered over settings that could not be
// read, it would replace the key an integration already uses.
it("offers no switch when the Web channel's settings could not be read", () => {
  const onRetryWeb = vi.fn();
  const p = {
    agent: { slug: "agent", name: "Agent" },
    web: { loaded: false, failed: true, enabled: false, authEnabled: true, keyConfigured: false, freshKey: null },
    channelsLink: "/channels",
    busy: false,
    error: null,
    onRetryWeb,
  } satisfies Partial<StepProps> as Partial<StepProps> as StepProps;
  render(<WizardStepBody id="channels" p={p} />);
  expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  screen.getByRole("button", { name: "common.retry" }).click();
  expect(onRetryWeb).toHaveBeenCalledTimes(1);
});

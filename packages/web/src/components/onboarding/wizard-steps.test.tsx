// SPDX-License-Identifier: AGPL-3.0-or-later

import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WizardStepBody, type StepProps } from "./wizard-steps";

vi.mock("@/lib/i18n/context", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it("marks the newly generated agent key as private for replay", () => {
  const p = {
    agent: { slug: "agent", name: "Agent" },
    web: { loaded: true, enabled: true, authEnabled: true, keyConfigured: true, freshKey: "example-agent-key" },
    channelsLink: "/channels",
    busy: false,
    error: null,
  } as StepProps;
  render(<WizardStepBody id="channels" p={p} />);
  expect(screen.getByDisplayValue("example-agent-key")).toHaveAttribute("data-private");
});

// SPDX-License-Identifier: AGPL-3.0-or-later

/** The status of an agent that takes traffic; every other status is inactive. */
export const ACTIVE_AGENT_STATUS = "active";

/**
 * Whether an agent takes traffic from outside: its channels, its public HTTP
 * endpoints, A2A, inbound events, a handoff from another agent, its scheduled
 * tasks and its Room cycles. The one rule every entry point asks; an inactive agent is still
 * reachable from the panel's Playground, where it is tested before going live.
 * For a slug, `resolveAgentActive` asks it through the cached agent row.
 */
export function isAgentActive(agent: { readonly status: string } | null | undefined): boolean {
  return agent?.status === ACTIVE_AGENT_STATUS;
}

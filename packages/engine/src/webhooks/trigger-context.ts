// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Where a webhook-triggered turn sends its messages: the outbound channel and
 * target the trigger rendered. The webhook engine hands it to its own turn
 * (`SupervisorInput.triggerContext`), and the supervisor puts it on the context
 * of that turn's harness tools only. It travels with the turn because two
 * triggers can run on one conversation at once, each with its own target.
 */
export interface TriggerContext {
  instanceSlug: string;
  outboundChannel: string;
  outboundTarget: string;
}

/**
 * The trigger context of the turn a tool runs in, or null outside a
 * webhook-triggered turn. Tools are typed against the SDK's context, which does
 * not carry this engine-only field, hence the read through this helper.
 */
export function triggerContextOf(ctx: object): TriggerContext | null {
  return (ctx as { triggerContext?: TriggerContext }).triggerContext ?? null;
}

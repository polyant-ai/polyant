// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Named points inside the scheduler's transactions where a test can pause one
 * process and let another act, so a race is forced instead of left to timing.
 * In production no hook is set and each point is a map lookup.
 */

export type RacePoint =
  /** claimDueTasks: the due rows are locked, nothing claimed yet. `info`: the locked task ids. */
  | "claim-due.locked"
  /** claimManualRun: the task row is locked, the claim not written yet. */
  | "claim-manual.locked"
  /** admitRunEffect: the fence passed, the point of no return not written yet. */
  | "admit.fenced"
  /** fenceRunWrite: the save's first fence passed and wrote its checkpoint. `info`: the run id. */
  | "save.fenced"
  /** recoverExpiredRuns: the run is locked and judged expired, nothing written yet. */
  | "recover.locked"
  /** closeLegacyClaims: before each row's transaction. `info`: the task id. */
  | "legacy.row"
  /** claimDeliveries: the claim's UPDATE returned, not yet handed to the caller. */
  | "delivery-claim.updated"
  /** recordDelivery: the message is written in the transaction, its final check not made yet. */
  | "record.written";

type Hook = (info?: unknown) => Promise<void>;

const hooks = new Map<RacePoint, Hook>();

/** Run the hook a test set on `point`, if any. */
export async function racePoint(point: RacePoint, info?: unknown): Promise<void> {
  const hook = hooks.get(point);
  if (hook) await hook(info);
}

/** For tests: set the hook of `point`; the returned function removes it. */
export function onRacePoint(point: RacePoint, hook: Hook): () => void {
  hooks.set(point, hook);
  return () => {
    if (hooks.get(point) === hook) hooks.delete(point);
  };
}

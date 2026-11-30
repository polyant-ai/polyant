// SPDX-License-Identifier: AGPL-3.0-or-later

import { AsyncLocalStorage } from "node:async_hooks";
import type { InstanceUuid } from "../instances/identifiers.js";

/** The Room cycle a piece of work runs for: its Room, its lease owner and the lease's signal. */
export interface RoomCycleScope {
  instanceId: InstanceUuid;
  /** The room lease's owner: the token its claimed events carry. */
  owner: string;
  /** Aborts when the cycle's lease is lost. */
  signal: AbortSignal;
}

const current = new AsyncLocalStorage<RoomCycleScope>();

/** Runs `work` as part of the Room cycle `scope`, so the Room tools it calls act under its lease. */
export function runInRoomCycle<T>(scope: RoomCycleScope, work: () => T): T {
  return current.run(scope, work);
}

/** The Room cycle this code runs for, if any. */
export function currentRoomCycle(): RoomCycleScope | undefined {
  return current.getStore();
}

/** What a Room tool answers once its cycle's lease was lost: it acts no more. */
export const LOST_ROOM_CYCLE = "This Room cycle no longer holds the Room: another cycle has taken over. Nothing was done.";

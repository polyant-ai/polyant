// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who admits a caller's activity-stream connection under the per-user cap.
 *
 * `acquire` answers a release function when the user holds fewer than `limit`
 * open streams, and null (a refusal) otherwise. The release is called once the
 * stream ends; calling it again does nothing. `signal` aborts when the caller
 * leaves while `acquire` is still pending: the implementation may give up and
 * reject, and a slot granted anyway is released by the caller.
 *
 * The default counts the streams open in this process. A deployment running
 * several engine processes sets one that counts across them, so the cap holds
 * per user whichever process each stream reaches.
 */
export interface ConnectionAdmission {
  acquire(userId: string, limit: number, signal?: AbortSignal): Promise<(() => void) | null>;
}

const perUserConnections = new Map<string, number>();

export const localConnectionAdmission: ConnectionAdmission = {
  async acquire(userId, limit) {
    const current = perUserConnections.get(userId) ?? 0;
    if (current >= limit) return null;
    perUserConnections.set(userId, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (perUserConnections.get(userId) ?? 1) - 1;
      if (remaining <= 0) perUserConnections.delete(userId);
      else perUserConnections.set(userId, remaining);
    };
  },
};

let admission: ConnectionAdmission = localConnectionAdmission;

export function setConnectionAdmission(next: ConnectionAdmission): void {
  admission = next;
}

export function connectionAdmission(): ConnectionAdmission {
  return admission;
}

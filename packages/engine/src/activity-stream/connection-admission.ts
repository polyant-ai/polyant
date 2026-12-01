// SPDX-License-Identifier: AGPL-3.0-or-later

/** A slot granted by {@link ConnectionAdmission.acquire}. */
export interface AdmissionGrant {
  /** Give the slot back. Called once the stream's response has closed; calling it again does nothing. */
  release: () => void;
  /**
   * Aborts when the admission can no longer vouch for this slot (it may have
   * been counted out and given to another stream). The stream holding it ends.
   * An admission that never loses a slot answers a signal that never aborts.
   */
  lost: AbortSignal;
}

/**
 * Who admits a caller's activity-stream connection under the per-user cap.
 *
 * `acquire` answers a grant when the user holds fewer than `limit` open
 * streams, and null (a refusal) otherwise. `signal` aborts when the caller
 * leaves while `acquire` is still pending: the implementation may give up and
 * reject, and a slot granted anyway is released by the caller.
 *
 * The default counts the streams open in this process. A deployment running
 * several engine processes sets one that counts across them, so the cap holds
 * per user whichever process each stream reaches.
 */
export interface ConnectionAdmission {
  acquire(userId: string, limit: number, signal?: AbortSignal): Promise<AdmissionGrant | null>;
}

const perUserConnections = new Map<string, number>();

export const localConnectionAdmission: ConnectionAdmission = {
  async acquire(userId, limit) {
    const current = perUserConnections.get(userId) ?? 0;
    if (current >= limit) return null;
    perUserConnections.set(userId, current + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (perUserConnections.get(userId) ?? 1) - 1;
      if (remaining <= 0) perUserConnections.delete(userId);
      else perUserConnections.set(userId, remaining);
    };
    // Counted in this process alone, so a slot is never lost while held.
    return { release, lost: new AbortController().signal };
  },
};

let admission: ConnectionAdmission = localConnectionAdmission;

export function setConnectionAdmission(next: ConnectionAdmission): void {
  admission = next;
}

export function connectionAdmission(): ConnectionAdmission {
  return admission;
}

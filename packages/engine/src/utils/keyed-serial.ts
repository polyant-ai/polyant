// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Run work one at a time per key, inside this process. Put in front of a database
 * lock, it keeps this process's waiters in memory: only the one whose turn it is
 * takes a pool connection and waits in Postgres, instead of every waiter holding
 * one while the lock is busy.
 */
export class KeyedSerial {
  private readonly tails = new Map<string, { promise: Promise<unknown>; size: number }>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key);
    const result = (previous?.promise ?? Promise.resolve()).then(work);
    const settled = result.then(() => undefined, () => undefined);
    const tail = { promise: settled, size: (previous?.size ?? 0) + 1 };
    this.tails.set(key, tail);
    void settled.then(() => {
      const current = this.tails.get(key);
      if (current === tail) this.tails.delete(key);
      else if (current) current.size -= 1;
    });
    return result;
  }

  /** How many runs of `key` are going on or waiting in this process. */
  pending(key: string): number {
    return this.tails.get(key)?.size ?? 0;
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useState } from "react";
import { toast } from "sonner";
import { getUserErrorMessage } from "@/lib/api";

/**
 * A write to the engine that reports itself: the counterpart of `useResource`.
 * `running` is true until `work` settles. Then the person reads `done` (when
 * there is something to say), or why it failed: the engine's own reason, else
 * `failed`. Put what follows a success (a reload, closing a drawer) in `work`.
 */
export function useAction<Args extends unknown[]>(
  work: (...args: Args) => Promise<unknown>,
  { done, failed }: { done?: string; failed: string },
): [run: (...args: Args) => Promise<void>, running: boolean] {
  const [running, setRunning] = useState(false);
  const run = async (...args: Args) => {
    setRunning(true);
    try {
      await work(...args);
      if (done) toast.success(done);
    } catch (err) {
      toast.error(getUserErrorMessage(err, failed));
    } finally {
      setRunning(false);
    }
  };
  return [run, running];
}

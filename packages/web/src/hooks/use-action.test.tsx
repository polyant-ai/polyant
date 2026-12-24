// SPDX-License-Identifier: AGPL-3.0-or-later

import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { useAction } from "./use-action";

it("runs until the work settles, reports a failure, and can run again", async () => {
  const [success, error] = [vi.spyOn(toast, "success"), vi.spyOn(toast, "error")];
  let work = Promise.withResolvers<void>();
  const { result } = renderHook(() => useAction(() => work.promise, { done: "Saved", failed: "Not saved" }));
  act(() => void result.current[0]());
  expect(result.current[1]).toBe(true);
  await act(async () => work.reject("no reason"));
  expect(result.current[1]).toBe(false);
  expect(error).toHaveBeenCalledWith("Not saved");
  expect(success).not.toHaveBeenCalled();
  work = Promise.withResolvers<void>();
  work.resolve();
  await act(() => result.current[0]());
  expect(success).toHaveBeenCalledWith("Saved");
});

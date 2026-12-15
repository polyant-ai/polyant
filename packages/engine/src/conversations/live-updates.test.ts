// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, afterEach } from "vitest";
import {
  notifyConversationChanged,
  receiveConversationChanged,
  setConversationChangeRelay,
  subscribeConversationChanges,
} from "./live-updates.js";

describe("conversation change signals", () => {
  afterEach(() => setConversationChangeRelay(null));

  it("reaches only the listeners of the changed conversation", () => {
    const heard: string[] = [];
    const offA = subscribeConversationChanges("conv-a", () => heard.push("a"));
    const offB = subscribeConversationChanges("conv-b", () => heard.push("b"));

    notifyConversationChanged("conv-a");

    expect(heard).toEqual(["a"]);
    offA();
    offB();
  });

  it("hands every raised signal to the relay and still reaches the listeners", () => {
    const relayed: string[] = [];
    setConversationChangeRelay((id) => relayed.push(id));
    let heard = 0;
    const off = subscribeConversationChanges("conv-a", () => heard++);

    notifyConversationChanged("conv-a");

    expect(relayed).toEqual(["conv-a"]);
    expect(heard).toBe(1);
    off();
  });

  it("delivers a received signal to the listeners without relaying it again", () => {
    const relayed: string[] = [];
    setConversationChangeRelay((id) => relayed.push(id));
    let heard = 0;
    const off = subscribeConversationChanges("conv-a", () => heard++);

    receiveConversationChanged("conv-a");

    expect(heard).toBe(1);
    expect(relayed).toEqual([]);
    off();
  });

  it("never throws back into the writer when the relay or a listener throws", () => {
    setConversationChangeRelay(() => {
      throw new Error("relay down");
    });
    let heard = 0;
    const off = subscribeConversationChanges("conv-a", () => heard++);
    const offBad = subscribeConversationChanges("conv-a", () => {
      throw new Error("listener down");
    });

    expect(() => notifyConversationChanged("conv-a")).not.toThrow();
    expect(heard).toBe(1);
    off();
    offBad();
  });
});

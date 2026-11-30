// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { storedErrorText } from "./safe-error.js";
import { OperatorSafeError } from "../utils/operator-safe-error.js";
import { AgentRequestRefusedError } from "../instances/agent-refusal.js";

/** An error shaped as the Twilio SDK's RestException. */
function restException(message: string | undefined, code: number, status: number): Error {
  const err = new Error("placeholder");
  Object.assign(err, { name: "RestException", code, status, moreInfo: "https://www.twilio.com/docs/errors/21211" });
  (err as { message: unknown }).message = message;
  return err;
}

describe("storedErrorText", () => {
  it("keeps a provider's class, code and status, never its message", () => {
    const text = storedErrorText(restException("The 'To' number +393331234567 is not a valid phone number.", 21211, 400));
    expect(text).toBe("RestException 21211 (HTTP 400)");
    expect(text).not.toContain("+39");
  });

  it("does not throw on an error without a message", () => {
    expect(storedErrorText(restException(undefined, 20003, 401))).toBe("RestException 20003 (HTTP 401)");
  });

  it("never stores a failed query's parameters", () => {
    const err = Object.assign(new Error("Failed query: insert into x values ($1)\nparams: secret reply,+3933312"), {
      name: "DrizzleQueryError",
      params: ["secret reply"],
    });
    expect(storedErrorText(err)).toBe("DrizzleQueryError");
  });

  it("describes what is not an Error without its content", () => {
    expect(storedErrorText("a string with +3933312")).toBe("string");
    expect(storedErrorText({ message: "+3933312" })).toBe("non-Error value thrown");
  });

  it("keeps the message of an error the engine worded itself", () => {
    expect(storedErrorText(new OperatorSafeError("hook crm-sync timed out after 5000ms")))
      .toBe("OperatorSafeError: hook crm-sync timed out after 5000ms");
    expect(storedErrorText(new AgentRequestRefusedError("the agent's budget for this month is spent", "conflict")))
      .toBe("AgentRequestRefusedError: the agent's budget for this month is spent");
    expect(storedErrorText(new DOMException("The model request timed out.", "TimeoutError")))
      .toBe("TimeoutError: The model request timed out.");
  });

  it("keeps no message of a plain Error, whoever threw it", () => {
    expect(storedErrorText(new Error("+393331234567 refused"))).toBe("Error");
  });
});

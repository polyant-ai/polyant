// SPDX-License-Identifier: AGPL-3.0-or-later

/** The limits an artifact is refused by before the store is asked anything. */

import { describe, it, expect } from "vitest";
import { assertArtifactAccepted } from "./artifact-store.js";

const payload = () => ({ buffer: Buffer.from("%PDF-1.4"), filename: "q.pdf", mime: "application/pdf" });

describe("assertArtifactAccepted", () => {
  it("accepts an artifact within 10 MB and 10 minutes", () => {
    expect(() => assertArtifactAccepted(payload(), 10 * 60 * 1000)).not.toThrow();
    expect(() => assertArtifactAccepted({ ...payload(), buffer: Buffer.alloc(10 * 1024 * 1024) }, 1)).not.toThrow();
  });

  it("refuses an oversized artifact and a TTL out of range", () => {
    expect(() => assertArtifactAccepted({ ...payload(), buffer: Buffer.alloc(10 * 1024 * 1024 + 1) }, 1000)).toThrow(RangeError);
    expect(() => assertArtifactAccepted(payload(), 10 * 60 * 1000 + 1)).toThrow(RangeError);
    expect(() => assertArtifactAccepted(payload(), 0)).toThrow(RangeError);
    expect(() => assertArtifactAccepted(payload(), 1.5)).toThrow(RangeError);
  });
});

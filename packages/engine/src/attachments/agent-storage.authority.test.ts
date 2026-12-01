// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi } from "vitest";
import { S3Client } from "@aws-sdk/client-s3";
import { asInstanceSlug } from "../instances/identifiers.js";
import { AuthorityLostError, runWithTurnAuthority, type TurnAuthority } from "../channels/turn-authority.js";

const lease = vi.hoisted(() => ({ valid: true }));
vi.mock("../instances/secrets.store.js", () => ({
  getAllSecrets: async () => {
    lease.valid = false; // the lease runs out while the storage settings are read
    return { s3_bucket_name: "bucket", aws_region: "eu-west-1", aws_access_key_id: "AKIA", aws_secret_access_key: "s" };
  },
}));

const { uploadAttachment } = await import("./agent-storage.js");

describe("uploadAttachment under a turn authority", () => {
  it("uploads nothing when the turn's authority was lost while the storage was resolved", async () => {
    const send = vi.spyOn(S3Client.prototype, "send").mockResolvedValue({} as never);
    const authority = { valid: () => lease.valid } as unknown as TurnAuthority;

    await expect(
      runWithTurnAuthority(authority, () =>
        uploadAttachment(Buffer.from("x"), { type: "image", instanceId: asInstanceSlug("shop"), conversationId: "c1" }),
      ),
    ).rejects.toBeInstanceOf(AuthorityLostError);
    expect(send).not.toHaveBeenCalled();
  });
});

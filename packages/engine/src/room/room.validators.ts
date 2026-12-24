// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";

export const upsertRoomSchema = z.object({
  enabled: z.boolean().optional(),
  prompt: z.string().optional(),
  outboundChannel: z.string().nullable().optional(),
  outboundTarget: z.string().nullable().optional(),
});

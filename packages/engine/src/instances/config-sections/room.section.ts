// SPDX-License-Identifier: AGPL-3.0-or-later

import { eq } from "drizzle-orm";
import { instanceRoom } from "../../room/room.schema.js";
import { importRoom } from "../room.import.js";
import { exportRoomSchema } from "../export.schema.js";
import { diffRecord } from "./natural-key.js";
import type { AgentConfigSection, SectionChange } from "./section.js";

const schema = exportRoomSchema.nullable();
type Room = ReturnType<typeof schema.parse>;

/**
 * The agent's Room, or null when it has none. One per agent. Applying it keeps
 * the Room's running conversation, which is state, not configuration.
 */
export const roomSection: AgentConfigSection<Room> = {
  name: "room",
  version: 1,
  schema,
  upgrades: {},

  async export(agent, tx) {
    const [row] = await tx
      .select({
        enabled: instanceRoom.enabled,
        prompt: instanceRoom.prompt,
        outboundChannel: instanceRoom.outboundChannel,
        outboundTarget: instanceRoom.outboundTarget,
      })
      .from(instanceRoom)
      .where(eq(instanceRoom.instanceId, agent.id))
      .limit(1);
    return row ?? null;
  },

  async apply(agent, data, tx) {
    if (data) await importRoom(tx, agent.id, data);
    else await tx.delete(instanceRoom).where(eq(instanceRoom.instanceId, agent.id));
    return [];
  },

  diff(before, after): SectionChange[] {
    if (before === null && after === null) return [];
    if (before === null) return [{ op: "added", path: ["room"], after }];
    if (after === null) return [{ op: "removed", path: ["room"], before }];
    return diffRecord(before, after);
  },
};

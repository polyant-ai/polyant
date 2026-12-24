// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ExactReplay, StepDetail } from "./schema.js";

/** A stored message as the history builders read it. */
export interface MessageRow {
  role: string;
  content: string;
  /** Per-step breakdown of a multi-step assistant turn. NULL for user/system rows. */
  steps?: StepDetail[] | null;
  /** The row's messages as sent to the model; NULL unless the agent replays its history exactly. */
  exactReplay?: ExactReplay | null;
  createdAt: Date | null;
}

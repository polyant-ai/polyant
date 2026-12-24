// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";
import { instanceSettingsSchema } from "../../instances/instance-settings.schema.js";

/**
 * The body of `PATCH /api/instances/:slug`: every key the route writes, with
 * its exact JSON type. A boolean is `true` or `false` and nothing else, so a
 * client that sends `"false"` gets a 400 naming the field instead of a yes. A
 * key not listed is dropped, as the store's whitelist always did.
 *
 * `null` on a nullable key is a decision (clear it back to the default);
 * omitting the key leaves the stored value alone.
 */
export const PatchInstanceSchema = instanceSettingsSchema.extend({
  /**
   * Explicit acknowledgement that changing the embedding provider or dimension
   * permanently deletes this agent's memories and knowledge base. Required when
   * the switch would discard existing data.
   */
  confirmWipe: z.boolean(),
}).partial();

export type PatchInstanceBody = z.output<typeof PatchInstanceSchema>;

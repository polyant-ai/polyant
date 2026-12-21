// SPDX-License-Identifier: AGPL-3.0-or-later

import { z } from "zod";

export const modelIdSchema = z.string().max(200);

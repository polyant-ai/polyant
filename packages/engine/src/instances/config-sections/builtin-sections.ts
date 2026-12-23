// SPDX-License-Identifier: AGPL-3.0-or-later

import { settingsSection } from "./settings.section.js";
import { promptsSection } from "./prompts.section.js";
import { skillsSection } from "./skills.section.js";
import { toolsSection } from "./tools.section.js";
import { channelsSection } from "./channels.section.js";
import { skillEnvSection } from "./skill-env.section.js";
import { hooksSection } from "./hooks.section.js";
import { roomSection } from "./room.section.js";
import { eventSourcesSection } from "./event-sources.section.js";
import { scheduledTasksSection } from "./scheduled-tasks.section.js";
import { mcpServersSection } from "./mcp-servers.section.js";
import { secretsSection } from "./secrets.section.js";
import type { AgentConfigSection } from "./section.js";

/**
 * The sections every deployment has, in the order they are applied: settings
 * first, skills before the hand-picked tools, secrets last.
 */
export const BUILTIN_SECTIONS: readonly AgentConfigSection[] = [
  settingsSection,
  promptsSection,
  skillsSection,
  toolsSection,
  channelsSection,
  skillEnvSection,
  hooksSection,
  roomSection,
  eventSourcesSection,
  scheduledTasksSection,
  mcpServersSection,
  secretsSection,
];

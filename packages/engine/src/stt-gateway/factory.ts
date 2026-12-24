// SPDX-License-Identifier: AGPL-3.0-or-later

import type { STTProviderAdapter, STTProviderName } from "./types.js";
import { openAIWhisperAdapter } from "./providers/openai-whisper.js";
import { deepgramAdapter } from "./providers/deepgram.js";
import { awsTranscribeAdapter } from "./providers/aws-transcribe.js";

const BUILT_IN_ADAPTERS: readonly STTProviderAdapter[] = [openAIWhisperAdapter, deepgramAdapter, awsTranscribeAdapter];

const registry = new Map<STTProviderName, STTProviderAdapter>(
  BUILT_IN_ADAPTERS.map((adapter) => [adapter.name, adapter]),
);

export function resolveSTTProvider(name: STTProviderName): STTProviderAdapter {
  const adapter = registry.get(name);
  if (!adapter) {
    throw new Error(`Unknown STT provider: ${name}`);
  }
  return adapter;
}

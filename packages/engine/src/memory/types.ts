// SPDX-License-Identifier: AGPL-3.0-or-later

/** A fact extracted by the LLM before embedding. */
export interface ExtractedFact {
  content: string;
  category: "preference" | "fact" | "event" | "relationship" | "decision" | "general";
  importance: number;
}

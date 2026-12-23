// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The LangSmith Cloud regions and the API each one answers on
 * (https://docs.langchain.com/langsmith/cloud-regions). An organization lives in
 * one region, so an agent's traces go where its key was created.
 */
export const LANGSMITH_REGIONS = ["us", "eu", "apac", "aws-us", "azure-us"] as const;

export type LangSmithRegion = (typeof LANGSMITH_REGIONS)[number];

export const LANGSMITH_API_URLS: Record<LangSmithRegion, string> = {
  us: "https://api.smith.langchain.com",
  eu: "https://eu.api.smith.langchain.com",
  apac: "https://apac.api.smith.langchain.com",
  "aws-us": "https://aws.api.smith.langchain.com",
  "azure-us": "https://azure.api.smith.langchain.com",
};

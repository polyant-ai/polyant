// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { maskMcpConfig, restoreMcpSecretsForUrl } from "./mcp-config-mask.js";
import { stripMcpSecrets } from "../../instances/export.service.js";

const URL_WITH_KEY = "https://mcp.example.com/k3y-s3cret/mcp";

/** What the OAuth client stores for a server that publishes no metadata. */
const fallback = () => ({
  staticClient: { clientId: "cid", issuer: URL_WITH_KEY },
  authServerInfo: {
    issuer: URL_WITH_KEY,
    authorizationServerUrl: URL_WITH_KEY,
    tokenEndpoint: "https://mcp.example.com/token",
  },
});

const external = () => ({
  staticClient: { clientId: "cid", issuer: "https://login.example.net/tenant/v2.0" },
  authServerInfo: {
    authorizationServerUrl: "https://login.example.net/tenant/v2.0",
    tokenEndpoint: "https://login.example.net/tenant/token",
  },
});

describe("an MCP address stored by the OAuth flow", () => {
  it("is masked in the list", () => {
    const listed = maskMcpConfig("oauth", fallback(), URL_WITH_KEY);
    expect(JSON.stringify(listed)).not.toContain("s3cret");
  });

  it("is left out of an export", () => {
    const exported = stripMcpSecrets("oauth", fallback(), URL_WITH_KEY);
    expect(exported).toEqual({ staticClient: { clientId: "cid" } });
  });

  it("is restored when the listed form is saved at the same address", () => {
    const listed = maskMcpConfig("oauth", fallback(), URL_WITH_KEY);
    const saved = restoreMcpSecretsForUrl("oauth", listed, { url: URL_WITH_KEY, config: fallback() }, URL_WITH_KEY);
    expect(saved).toEqual(fallback());
  });

  it("is dropped, not restored, when the address changes", () => {
    const listed = maskMcpConfig("oauth", fallback(), URL_WITH_KEY);
    const saved = restoreMcpSecretsForUrl(
      "oauth",
      listed,
      { url: URL_WITH_KEY, config: fallback() },
      "https://mcp.example.com/n3w-key/mcp",
    );
    expect(saved).toEqual({ staticClient: { clientId: "cid" } });
  });

  it("leaves the addresses of a separate authorization server as they are", () => {
    expect(maskMcpConfig("oauth", external(), URL_WITH_KEY)).toEqual(external());
    expect(stripMcpSecrets("oauth", external(), URL_WITH_KEY)).toEqual(external());
  });
});

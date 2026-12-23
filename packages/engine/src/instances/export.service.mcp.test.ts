// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { asInstanceSlug, asInstanceUuid } from "./identifiers.js";
import { encrypt } from "../crypto/index.js";
import { stripMcpSecrets } from "./export.service.js";
import { mcpServersSection } from "./config-sections/mcp-servers.section.js";

const AGENT = { id: asInstanceUuid("11111111-1111-1111-1111-111111111111"), slug: asInstanceSlug("agent") };

interface StoredServer {
  slug: string;
  name: string;
  url: string;
  authMode: string;
  enabled: boolean;
  config: Record<string, unknown>;
}

/**
 * The section reads its rows through the executor it is given, so a fake one
 * answering `select().from().where()` with stored rows (config encrypted at
 * rest, as the table holds it) is all the export needs.
 */
async function exportServers(rows: StoredServer[]) {
  const stored = rows.map((r) => ({ ...r, config: encrypt(JSON.stringify(r.config)) }));
  const tx = { select: () => ({ from: () => ({ where: async () => stored }) }) };
  return mcpServersSection.export(AGENT, tx as never);
}

describe("stripMcpSecrets", () => {
  it("should_remove_the_bearer_token_from_a_static_config", () => {
    const stripped = stripMcpSecrets("static", {
      auth: { type: "bearer", token: "super-secret-token" },
    });
    expect(stripped.auth).toMatchObject({ type: "bearer" });
    expect((stripped.auth as Record<string, unknown>)).not.toHaveProperty("token");
  });

  it("should_remove_the_header_token_from_a_static_header_config", () => {
    const stripped = stripMcpSecrets("static", {
      auth: { type: "header", headerName: "X-Api-Key", token: "super-secret-token" },
    });
    expect(stripped.auth).toMatchObject({ type: "header", headerName: "X-Api-Key" });
    expect((stripped.auth as Record<string, unknown>)).not.toHaveProperty("token");
  });

  it("should_remove_the_staticClient_clientSecret_from_an_oauth_config", () => {
    const stripped = stripMcpSecrets("oauth", {
      scopes: ["repo"],
      staticClient: { clientId: "abc123", clientSecret: "super-secret-client-secret" },
    });
    expect(stripped.staticClient).toMatchObject({ clientId: "abc123" });
    expect((stripped.staticClient as Record<string, unknown>)).not.toHaveProperty("clientSecret");
  });

  it("should_drop_dcrClient_entirely_from_an_oauth_config", () => {
    const stripped = stripMcpSecrets("oauth", {
      scopes: ["repo"],
      dcrClient: { client_id: "abc", client_secret: "shh", registration_access_token: "leak-me" },
    });
    expect(stripped).not.toHaveProperty("dcrClient");
  });

  it("should_keep_authServerInfo_urls_untouched", () => {
    const stripped = stripMcpSecrets("oauth", {
      authServerInfo: { authorizationServerUrl: "https://auth.example.com", tokenEndpoint: "https://auth.example.com/token" },
    });
    expect(stripped.authServerInfo).toEqual({
      authorizationServerUrl: "https://auth.example.com",
      tokenEndpoint: "https://auth.example.com/token",
    });
  });
});

describe("mcpServersSection.export", () => {
  it("SECURITY: a static server export never carries the bearer token", async () => {
    const exported = await exportServers([
      {
        slug: "github", name: "GitHub", url: "https://mcp.example.com",
        authMode: "static", enabled: true,
        config: { auth: { type: "bearer", token: "super-secret-token" } },
      },
    ]);
    const serialized = JSON.stringify(exported);

    expect(serialized).not.toContain("super-secret-token");
    expect(exported[0].config).not.toHaveProperty("auth.token");
    expect((exported[0].config.auth as Record<string, unknown>)).not.toHaveProperty("token");
  });

  it("SECURITY: an oauth server export never carries the staticClient clientSecret", async () => {
    const exported = await exportServers([
      {
        slug: "linear", name: "Linear", url: "https://mcp.linear.app",
        authMode: "oauth", enabled: true,
        config: {
          scopes: ["read"],
          staticClient: { clientId: "public-id", clientSecret: "super-secret-client-secret" },
        },
      },
    ]);
    const serialized = JSON.stringify(exported);

    expect(serialized).not.toContain("super-secret-client-secret");
    expect((exported[0].config.staticClient as Record<string, unknown>)).not.toHaveProperty("clientSecret");
    expect((exported[0].config.staticClient as Record<string, unknown>)).toMatchObject({ clientId: "public-id" });
  });

  it("SECURITY: an oauth server export never carries the dcrClient client_secret or registration_access_token", async () => {
    const exported = await exportServers([
      {
        slug: "atlassian", name: "Atlassian", url: "https://mcp.atlassian.example.com",
        authMode: "oauth", enabled: true,
        config: {
          scopes: ["read"],
          dcrClient: {
            client_id: "dcr-client-id",
            client_secret: "super-secret-dcr-client-secret",
            registration_access_token: "super-secret-registration-access-token",
          },
        },
      },
    ]);
    const serialized = JSON.stringify(exported);

    expect(serialized).not.toContain("super-secret-dcr-client-secret");
    expect(serialized).not.toContain("super-secret-registration-access-token");
    expect(exported[0].config).not.toHaveProperty("dcrClient");
  });

  it("carries slug/name/url/authMode/enabled through unchanged", async () => {
    const [entry] = await exportServers([
      {
        slug: "jira", name: "Jira", url: "https://mcp.jira.example.com",
        authMode: "static", enabled: false,
        config: { auth: { type: "bearer", token: "t" } },
      },
    ]);
    expect(entry).toMatchObject({
      slug: "jira", name: "Jira", url: "https://mcp.jira.example.com", authMode: "static", enabled: false,
    });
  });
});

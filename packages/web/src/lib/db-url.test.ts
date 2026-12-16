// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { databaseConnectOptionsFromEnv, databaseSslFromEnv, databaseUrlFromEnv } from "./db-url";

describe("databaseUrlFromEnv", () => {
  it("should_return_DATABASE_URL_verbatim_when_set", () => {
    expect(databaseUrlFromEnv({ DATABASE_URL: "postgresql://u:p@h:1/d", POSTGRES_HOST: "ignored" }))
      .toBe("postgresql://u:p@h:1/d");
  });

  it("should_assemble_from_POSTGRES_parts_when_no_url", () => {
    expect(databaseUrlFromEnv({
      POSTGRES_USER: "svc", POSTGRES_PASSWORD: "pw",
      POSTGRES_HOST: "db.internal", POSTGRES_PORT: "6543", POSTGRES_DB: "polyant",
    })).toBe("postgresql://svc:pw@db.internal:6543/polyant");
  });

  it("should_default_every_part_for_a_local_docker_setup", () => {
    expect(databaseUrlFromEnv({})).toBe("postgresql://polyant:@localhost:5432/polyant");
  });

  it("should_percent_encode_credentials_so_a_special_character_cannot_move_the_host", () => {
    // Raw interpolation made this parse as host "evil.example" — the `@` in the
    // password ended the userinfo early.
    const url = databaseUrlFromEnv({ POSTGRES_PASSWORD: "p@s/w", POSTGRES_HOST: "db.internal" });

    expect(url).toBe("postgresql://polyant:p%40s%2Fw@db.internal:5432/polyant");
    expect(new URL(url).hostname).toBe("db.internal");
  });

  it("should_use_the_postgresql_scheme_the_engine_uses", () => {
    expect(databaseUrlFromEnv({})).toMatch(/^postgresql:\/\//);
  });
});

describe("databaseConnectOptionsFromEnv", () => {
  it("should_default_to_twenty_seconds_and_read_milliseconds_from_the_environment", () => {
    expect(databaseConnectOptionsFromEnv({}).connect_timeout).toBe(20);
    expect(databaseConnectOptionsFromEnv({ POSTGRES_CONNECT_TIMEOUT_MS: "5000" }).connect_timeout).toBe(5);
  });

  it("should_keep_the_default_for_a_value_that_is_not_a_whole_second_or_more", () => {
    for (const value of ["", "abc", "500", "-1", "1.5"]) {
      expect(databaseConnectOptionsFromEnv({ POSTGRES_CONNECT_TIMEOUT_MS: value }).connect_timeout, value).toBe(20);
    }
  });

  it("should_wait_at_most_two_seconds_between_connection_attempts", () => {
    const { backoff } = databaseConnectOptionsFromEnv({});
    expect(backoff(1)).toBeLessThan(0.05);
    for (let retries = 1; retries < 30; retries++) expect(backoff(retries)).toBeLessThanOrEqual(2);
  });
});

describe("databaseSslFromEnv", () => {
  it("should_enable_tls_only_for_the_literal_true", () => {
    expect(databaseSslFromEnv({ POSTGRES_SSL: "true" })).toEqual({ rejectUnauthorized: false });
    for (const value of ["false", "1", "yes", "TRUE", ""]) {
      expect(databaseSslFromEnv({ POSTGRES_SSL: value }), value).toBe(false);
    }
    expect(databaseSslFromEnv({})).toBe(false);
  });
});

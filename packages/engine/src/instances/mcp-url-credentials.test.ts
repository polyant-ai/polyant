// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from "vitest";
import { splitUrlCredentials } from "./mcp-url-credentials.js";

describe("splitUrlCredentials", () => {
  it.each([
    ["mongodb://bob:hunter2@h1:27017,h2:27017/db", "mongodb://h1:27017,h2:27017/db", ["user name and password"]],
    ["mongodb://bob:hun@ter2@h1:27017,h2:27017", "mongodb://h1:27017,h2:27017", ["user name and password"]],
    [
      "mongodb://bob:hunter2@h1:27017,h2:27017/db?password=hunter2&replicaSet=a%20b#top",
      "mongodb://h1:27017,h2:27017/db?replicaSet=a%20b#top",
      ["user name and password", "password"],
    ],
    ["jdbc:postgresql://h1/db?password=hunter2", "jdbc:postgresql://h1/db", ["password"]],
  ])("leaves the credentials of %s out and names them", (raw, url, removed) => {
    expect(splitUrlCredentials(raw)).toEqual({ url, removed });
  });

  it.each([
    "mongodb://h1:27017,h2:27017/db?replicaSet=rs0",
    "mongodb://h1:27017,h2:27017/a@b",
    "eu-west",
    "admin@example.test",
    "Reply: sure? code=1",
    "see mongodb://bob:hunter2@h1:27017,h2:27017/db",
    "",
  ])("leaves %j unchanged", (raw) => {
    expect(splitUrlCredentials(raw)).toEqual({ url: raw, removed: [] });
  });
});

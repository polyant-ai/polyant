// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const patterns = require("./secret-patterns.cjs");
const { containsSecret } = patterns;

const byLabel = (label) => patterns.find((entry) => entry.label === label);
const slack = byLabel("Slack Token");
const password = byLabel("Hardcoded Password");

// Secret-shaped values are assembled at runtime so this file does not itself
// trip the scanner it tests.
const realSlackToken = ["xoxb", "1234567890", "0987654321", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
const assign = (key, value, quote = '"') => `${key}: ${quote}${value}${quote}`;
const pass = ["pass", "word"].join("");

test("Slack fixtures that name themselves pass", () => {
  assert.equal(containsSecret(slack, 'const SLACK = { botToken: "xoxb-itest" };'), false);
  assert.equal(containsSecret(slack, 'botToken: "xoxb-itest-2"'), false);
  assert.equal(containsSecret(slack, 'token = "xoxp-fake-token"'), false);
});

test("a realistic Slack token is still caught, in a test file or next to a fixture", () => {
  assert.equal(containsSecret(slack, `botToken: "${realSlackToken}"`), true);
  assert.equal(containsSecret(slack, `a: "xoxb-itest", b: "${realSlackToken}"`), true);
  assert.equal(containsSecret(slack, `"${["xoxb", "itestify"].join("-")}${realSlackToken.slice(4)}"`), true);
});

test("password fixtures that name themselves pass", () => {
  for (const value of ["e2e-owner-password", "itest-password-1", "test-password-long"]) {
    assert.equal(containsSecret(password, assign(pass, value)), false, value);
  }
});

test("a literal password is still caught", () => {
  assert.equal(containsSecret(password, assign(pass, "Sup3rS3cretValue")), true);
  assert.equal(containsSecret(password, assign(pass.toUpperCase(), "prod-db-secret", "'")), true);
});

test("patterns without a fixture rule behave as before", () => {
  const aws = byLabel("AWS Access Key");
  assert.equal(containsSecret(aws, ["AKIA", "ABCDEFGHIJKLMNOP"].join("")), true);
  assert.equal(containsSecret(aws, "no key here"), false);
});

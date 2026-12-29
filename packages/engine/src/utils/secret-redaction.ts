// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Hide the secrets substituted into one tool call from everything that call
 * produces: its result and errors (`buildTool`), and the log lines and audit
 * entries written while it runs, which ask the async context for the secrets
 * in scope. Each value is replaced by the placeholder the model wrote.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** A shorter value is not a credential, and replacing it would mangle ordinary text. */
const MIN_LENGTH = 4;

/** `[form of a secret as it can appear in output, placeholder]`, longest form first. */
type Forms = [string, string][];

const scope = new AsyncLocalStorage<Forms>();

/** The value as it is, and as URL and JSON encoding rewrite it. */
function formsOf(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const forms = [value, json, json.replaceAll("/", "\\/")];
  // A lone surrogate has no URL encoding: `toWellFormed` would change the value.
  try {
    forms.push(encodeURIComponent(value), encodeURI(value));
  } catch {
    /* no URL form */
  }
  forms.push(new URLSearchParams({ v: value }).toString().slice(2));
  const url = new URL("http://host");
  url.pathname = value;
  forms.push(url.pathname.slice(1));
  url.search = value;
  forms.push(url.search.slice(1));
  if (URL.canParse(value)) forms.push(new URL(value).toString());
  return forms;
}

/** Run `fn` with `secrets` (value by placeholder) hidden from its logs and audit entries. */
export function runRedacting<T>(secrets: ReadonlyMap<string, string>, fn: () => T): T {
  if (secrets.size === 0) return fn();
  const forms = new Map<string, string>(scope.getStore());
  for (const [placeholder, value] of secrets) {
    if (value.length < MIN_LENGTH) continue;
    for (const form of formsOf(value)) if (form.length >= MIN_LENGTH) forms.set(form, placeholder);
  }
  return scope.run([...forms].sort((a, b) => b[0].length - a[0].length), fn);
}

function redactText(text: string, forms: Forms): string {
  return forms.reduce((out, [form, placeholder]) => out.replaceAll(form, () => placeholder), text);
}

/**
 * `text` without the secrets in scope. `cut` says the text was truncated, so it
 * may end with the start of one: that tail is replaced too.
 */
export function redactSecrets(text: string, { cut = false } = {}): string {
  const forms = scope.getStore();
  if (!forms) return text;
  const out = redactText(text, forms);
  if (!cut) return out;
  for (const [form, placeholder] of forms) {
    for (let length = Math.min(form.length - 1, out.length); length >= MIN_LENGTH; length--) {
      if (out.endsWith(form.slice(0, length))) return out.slice(0, -length) + placeholder;
    }
  }
  return out;
}

/** A copy of a result or of audit details with the secrets in scope replaced in keys and strings. */
export function redactDeep<T>(value: T): T {
  if (!scope.getStore()) return value;
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redactSecrets(k), redactDeep(v)])) as T;
  }
  return value;
}

/** Redact a thrown error in place, with its `cause` chain: it keeps its class and fields. */
export function redactError(err: unknown): unknown {
  if (typeof err === "string") return redactSecrets(err);
  for (let current = err, depth = 0; current instanceof Error && depth < 6; current = current.cause, depth++) {
    current.message = redactSecrets(current.message);
    if (current.stack) current.stack = redactSecrets(current.stack);
  }
  return err;
}

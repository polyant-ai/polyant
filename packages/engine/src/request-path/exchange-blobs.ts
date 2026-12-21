// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash } from "node:crypto";

/**
 * Debug exchanges repeat two things in every row: the agent's system prompt and
 * its tool definitions. They are taken out of the stored request at record time
 * and kept once per agent; a read puts them back, so the request a caller sees
 * is the one that was sent.
 *
 * The detection does not know provider formats. A string that starts with the
 * call's system prompt is the prompt (whatever follows it, such as the
 * per-conversation tail, stays in the row); the value of a top-level `tools` or
 * `toolConfig` key is the tool definitions.
 */

/** Smallest system prompt or tool definition worth a blob. */
export const MIN_BLOB_SIZE = 1024;

/** Where an extracted value goes back in the request. */
export interface ExchangeBlobRef {
  path: (string | number)[];
  hash: string;
  /** Text that followed the system prompt in the same string. */
  rest?: string;
}

export interface ExtractedBlob {
  hash: string;
  content: unknown;
}

export interface ExtractedRequest {
  /** The request with each extracted value set to null. */
  request: unknown;
  refs: ExchangeBlobRef[];
  blobs: ExtractedBlob[];
}

const TOOL_KEYS = ["tools", "toolConfig"];

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function blobHash(content: unknown): string {
  return createHash("sha256").update(canonical(content)).digest("hex");
}

function setAt(root: unknown, path: (string | number)[], value: unknown): unknown {
  if (path.length === 0) return value;
  let node = root as Record<string | number, unknown>;
  for (let i = 0; i < path.length - 1; i++) node = node[path[i]!] as Record<string | number, unknown>;
  node[path[path.length - 1]!] = value;
  return root;
}

/**
 * Take the system prompt and tool definitions out of `request`. A request that
 * cannot be copied as JSON, or has nothing large enough to take out, comes back
 * unchanged with no references.
 */
export function extractBlobs(request: unknown, system: string | undefined): ExtractedRequest {
  const unchanged = { request, refs: [], blobs: [] };
  if (request === null || request === undefined) return unchanged;
  const prompt = system !== undefined && system.length >= MIN_BLOB_SIZE ? system : undefined;
  let copy: unknown;
  try {
    // What the row would hold: undefined keys and non-JSON values are gone.
    const text = JSON.stringify(request);
    if (text === undefined) return unchanged;
    if (text.length < MIN_BLOB_SIZE) return unchanged;
    copy = JSON.parse(text) as unknown;
  } catch {
    return unchanged;
  }

  const refs: ExchangeBlobRef[] = [];
  const blobs = new Map<string, ExtractedBlob>();
  const keep = (content: unknown): string => {
    const hash = blobHash(content);
    if (!blobs.has(hash)) blobs.set(hash, { hash, content });
    return hash;
  };

  if (copy && typeof copy === "object" && !Array.isArray(copy)) {
    const obj = copy as Record<string, unknown>;
    for (const key of TOOL_KEYS) {
      const value = obj[key];
      if (value === null || value === undefined) continue;
      if (Buffer.byteLength(JSON.stringify(value)) < MIN_BLOB_SIZE) continue;
      refs.push({ path: [key], hash: keep(value) });
      obj[key] = null;
    }
  }

  if (prompt !== undefined) {
    const walk = (node: unknown, path: (string | number)[]): unknown => {
      if (typeof node === "string") {
        if (!node.startsWith(prompt)) return node;
        refs.push({
          path,
          hash: keep(prompt),
          ...(node.length > prompt.length ? { rest: node.slice(prompt.length) } : {}),
        });
        return null;
      }
      if (Array.isArray(node)) {
        node.forEach((item, i) => {
          node[i] = walk(item, [...path, i]);
        });
      } else if (node && typeof node === "object") {
        const o = node as Record<string, unknown>;
        for (const k of Object.keys(o)) o[k] = walk(o[k], [...path, k]);
      }
      return node;
    };
    copy = walk(copy, []);
  }

  if (refs.length === 0) return unchanged;
  return { request: copy, refs, blobs: [...blobs.values()] };
}

/** What a read shows where a blob was swept before the row aged out. */
export function missingBlobText(hash: string): string {
  return `[stored system prompt or tool definitions are no longer available (${hash.slice(0, 12)})]`;
}

/**
 * Put the extracted values back. `contents` maps a hash to its content; a hash
 * it lacks leaves a placeholder at that path, so the rest of the request still reads.
 */
export function rehydrateRequest(request: unknown, refs: readonly ExchangeBlobRef[], contents: ReadonlyMap<string, unknown>): unknown {
  let result = request;
  for (const ref of refs) {
    const found = contents.has(ref.hash);
    const base = found ? contents.get(ref.hash) : missingBlobText(ref.hash);
    const value = ref.rest !== undefined && typeof base === "string" ? base + ref.rest : base;
    result = setAt(result, ref.path, value);
  }
  return result;
}

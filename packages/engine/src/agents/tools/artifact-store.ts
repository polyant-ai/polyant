// SPDX-License-Identifier: AGPL-3.0-or-later

import { randomUUID } from "crypto";

/**
 * Short-lived handoff of a generated binary between two tools of the same
 * conversation.
 *
 * It exists because the producer and the consumer are no longer in the same
 * codebase: a PDF is rendered by one plugin and uploaded by another, and two
 * plugins cannot import each other's module. They exchange a handle instead,
 * and the engine owns the bytes — which is also the only place that can bind
 * the handle to the conversation that produced it.
 *
 * Not a cache and not storage: one `take` consumes the entry, and everything
 * expires. Anything that must outlive the turn belongs in durable storage, such
 * as the extra plugin's `extra:fileUpload` tool.
 *
 * The bytes live behind {@link ArtifactStorePort}. The default keeps them in
 * this process's memory, so a handle produced on one engine process is not
 * found on another, nor after a restart. A deployment of several processes
 * selects the Postgres store with `ARTIFACT_STORE=postgres`
 * (`postgres-artifact.store.ts`). Both enforce the same limits.
 */

export const DEFAULT_TTL_MS = 10 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const MAX_STORED_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 1_000;
/**
 * What one binding — one agent's conversation, or one agent's turns without a
 * conversation — may hold at a time. The store is shared by every tenant, so
 * without it one producer (a plugin stuck in a loop, a dev session pushing
 * frames) filled the whole store and every other conversation's handoff
 * failed until the entries expired.
 */
const MAX_ENTRIES_PER_BINDING = 20;
const MAX_BYTES_PER_BINDING = 25 * 1024 * 1024;

export interface ArtifactPayload {
  buffer: Buffer;
  filename: string;
  mime: string;
}

interface ArtifactEntry extends ArtifactPayload {
  /** Who may take it back: see {@link artifactBinding}. */
  binding: string;
  expiresAt: number;
}

/**
 * The key an artifact is bound to: the agent (by id) and the conversation that
 * produced it. A turn without a conversation (a scheduled task, a webhook
 * trigger) used to bind to `null` alone, which every such turn of every agent
 * shared, so one agent could take a handle another had produced.
 */
export function artifactBinding(instanceId: string, conversationId: string | null | undefined): string {
  return JSON.stringify([instanceId, conversationId ?? null]);
}

/**
 * `ctx.artifacts` as a tool sees it: the plugin SDK's contract, under which
 * either method may answer synchronously (the in-memory store) or
 * asynchronously (the Postgres store). Callers always `await` both.
 *
 * `take` answers null when the handle is unknown, already taken, expired, or
 * was produced in a different conversation — the caller cannot tell which, on
 * purpose: a distinguishable "wrong conversation" answers whether a handle
 * exists.
 */
export interface ToolArtifactApi {
  put(payload: ArtifactPayload, ttlMs?: number): string | Promise<string>;
  take(handle: string): ArtifactPayload | null | Promise<ArtifactPayload | null>;
}

/** Who may take an artifact back: the agent (by id) and the conversation that produced it. */
export interface ArtifactOwner {
  instanceId: string;
  conversationId: string | null;
}

/** Where the bytes live: {@link ArtifactStore} in memory, or `PostgresArtifactStore`. */
export interface ArtifactStorePort {
  put(payload: ArtifactPayload, owner: ArtifactOwner, ttlMs?: number): string | Promise<string>;
  take(handle: string, owner: ArtifactOwner): ArtifactPayload | null | Promise<ArtifactPayload | null>;
}

function bindingOf(owner: ArtifactOwner | string): string {
  return typeof owner === "string" ? owner : artifactBinding(owner.instanceId, owner.conversationId);
}

/** What a store holds when a new artifact asks for room. */
export interface ArtifactStoreUsage {
  entries: number;
  bytes: number;
  bindingEntries: number;
  bindingBytes: number;
}

/** Throws the `RangeError` a tool sees when the TTL or the artifact's size is out of bounds. */
export function assertArtifactAccepted(payload: ArtifactPayload, ttlMs: number): void {
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > DEFAULT_TTL_MS) {
    throw new RangeError("Artifact TTL must be between 1 ms and 10 minutes");
  }
  if (payload.buffer.byteLength > MAX_ARTIFACT_BYTES) {
    throw new RangeError("Artifact exceeds the 10 MB limit");
  }
}

/** Throws the `RangeError` a tool sees when the store, or its conversation's share, is full. */
export function assertArtifactFits(usage: ArtifactStoreUsage, byteLength: number): void {
  if (usage.bindingEntries >= MAX_ENTRIES_PER_BINDING || usage.bindingBytes + byteLength > MAX_BYTES_PER_BINDING) {
    throw new RangeError(
      "This conversation already holds 20 artifacts or 25 MB that nothing has taken; take them or let them expire first",
    );
  }
  if (usage.entries >= MAX_ENTRIES || usage.bytes + byteLength > MAX_STORED_BYTES) {
    throw new RangeError("Artifact store is full");
  }
}

export function newArtifactHandle(): string {
  return `artifact_${randomUUID()}`;
}

/** The in-memory store: the default, and correct while one engine process serves every turn. */
export class ArtifactStore implements ArtifactStorePort {
  private readonly entries = new Map<string, ArtifactEntry>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  /** `owner` may also be a binding from {@link artifactBinding}. */
  put(
    payload: ArtifactPayload,
    owner: ArtifactOwner | string,
    ttlMs: number = DEFAULT_TTL_MS,
  ): string {
    const binding = bindingOf(owner);
    assertArtifactAccepted(payload, ttlMs);
    this.cleanup();
    const usage: ArtifactStoreUsage = { entries: this.entries.size, bytes: 0, bindingEntries: 0, bindingBytes: 0 };
    for (const entry of this.entries.values()) {
      usage.bytes += entry.buffer.byteLength;
      if (entry.binding === binding) {
        usage.bindingEntries++;
        usage.bindingBytes += entry.buffer.byteLength;
      }
    }
    assertArtifactFits(usage, payload.buffer.byteLength);
    const id = newArtifactHandle();
    this.entries.set(id, { ...payload, binding, expiresAt: Date.now() + ttlMs });
    this.ensureCleanupTimer();
    return id;
  }

  take(handle: string, owner: ArtifactOwner | string): ArtifactPayload | null {
    const binding = bindingOf(owner);
    const entry = this.entries.get(handle);
    if (!entry) return null;
    if (entry.binding !== binding) return null;
    this.entries.delete(handle);
    if (entry.expiresAt < Date.now()) return null;
    const { buffer, filename, mime } = entry;
    return { buffer, filename, mime };
  }

  cleanup(): number {
    const now = Date.now();
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt < now) {
        this.entries.delete(id);
        removed++;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private ensureCleanupTimer(): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => this.cleanup(), CLEANUP_INTERVAL_MS);
    if (typeof this.cleanupTimer === "object" && "unref" in this.cleanupTimer) {
      (this.cleanupTimer as { unref?: () => void }).unref?.();
    }
  }
}

export const artifactStore = new ArtifactStore();

let activeStore: ArtifactStorePort = artifactStore;

/** Select where every `ctx.artifacts` keeps its bytes. Called once at boot. */
export function useArtifactStore(store: ArtifactStorePort): void {
  activeStore = store;
}

/**
 * Bind the selected store to one agent's conversation for one tool's `ctx`.
 * `instanceId` is the agent's id, never its slug: a slug can pass to another
 * agent while a handle is still live.
 */
export function artifactApiFor(instanceId: string, conversationId: string | null | undefined): ToolArtifactApi {
  const owner: ArtifactOwner = { instanceId, conversationId: conversationId ?? null };
  return {
    put: (payload, ttlMs) => activeStore.put(payload, owner, ttlMs),
    take: (handle) => activeStore.take(handle, owner),
  };
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it, vi, beforeEach } from "vitest";

const mockGetPrincipalSecret = vi.fn();
const mockSetPrincipalSecrets = vi.fn();
const mockUpdatePrincipalSecrets = vi.fn();
const mockWithPrincipalSecretLock = vi.fn();
const mockGetOAuthProvider = vi.fn();
const mockResolveOAuthCredentials = vi.fn();
const mockRefreshAccessToken = vi.fn();

vi.mock("../../conversations/principal-secrets.store.js", () => ({
  getPrincipalSecret: (...args: unknown[]) => mockGetPrincipalSecret(...args),
  setPrincipalSecrets: (...args: unknown[]) => mockSetPrincipalSecrets(...args),
  updatePrincipalSecrets: (...args: unknown[]) => mockUpdatePrincipalSecrets(...args),
  withPrincipalSecretLock: (...args: unknown[]) => mockWithPrincipalSecretLock(...args),
}));

vi.mock("./oauth-providers.js", () => ({
  getOAuthProvider: (...args: unknown[]) => mockGetOAuthProvider(...args),
  resolveOAuthCredentials: (...args: unknown[]) => mockResolveOAuthCredentials(...args),
  refreshAccessToken: (...args: unknown[]) => mockRefreshAccessToken(...args),
  oauthTokenStateKey: (provider: string, scope?: string | null) => `${scope ? `${scope}:` : ""}${provider}_oauth_token`,
  oauthRefreshStateKey: (provider: string, scope?: string | null) => `${scope ? `${scope}:` : ""}${provider}_oauth_refresh`,
}));

import { needsRefresh, getValidAccessToken } from "./oauth-token-service.js";

describe("needsRefresh", () => {
  const now = 1_000_000_000_000;
  const skew = 60_000;

  it("should_never_refresh_a_non_expiring_token", () => {
    expect(needsRefresh(null, now, skew)).toBe(false);
  });

  it("should_not_refresh_a_token_valid_beyond_the_skew_window", () => {
    expect(needsRefresh(new Date(now + 2 * skew), now, skew)).toBe(false);
  });

  it("should_refresh_a_token_expiring_within_the_skew_window", () => {
    expect(needsRefresh(new Date(now + skew / 2), now, skew)).toBe(true);
  });

  it("should_refresh_an_already_expired_token", () => {
    expect(needsRefresh(new Date(now - 1), now, skew)).toBe(true);
  });
});

describe("getValidAccessToken", () => {
  const SLUG = "default" as any;
  const CONVERSATION_ID = "conv-1";
  const PROVIDER = { name: "google", authorizeUrl: "https://x", tokenUrl: "https://y", scope: "", extraAuthorizeParams: {}, pkce: true };

  const TX = { tx: true };

  beforeEach(() => {
    vi.clearAllMocks();
    mockWithPrincipalSecretLock.mockImplementation((_scopeKey: string, _key: string, work: (tx: unknown) => unknown) => work(TX));
    mockUpdatePrincipalSecrets.mockImplementation(async (_scopeKey: string, entries: unknown[]) => entries.length);
  });

  it("returns null when there is no stored access token", async () => {
    mockGetPrincipalSecret.mockResolvedValueOnce(undefined);

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBeNull();
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
  });

  it("returns the stored token directly when it is not near expiry", async () => {
    mockGetPrincipalSecret.mockResolvedValueOnce({ value: "at-valid", expiresAt: new Date(Date.now() + 3_600_000) });

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBe("at-valid");
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
  });

  it("refreshes an expiring token and persists the new access + refresh token", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) }) // access
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) }) // access, reread under the lock
      .mockResolvedValueOnce({ value: "rt-old", expiresAt: null }); // refresh
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    mockRefreshAccessToken.mockResolvedValue({ accessToken: "at-new", refreshToken: "rt-new", expiresIn: 3600 });

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBe("at-new");
    expect(mockRefreshAccessToken).toHaveBeenCalledWith(PROVIDER, { clientId: "cid", clientSecret: "csecret" }, "rt-old");
    // Both tokens in the locked transaction, over the rows still stored.
    expect(mockUpdatePrincipalSecrets).toHaveBeenCalledTimes(1);
    expect(mockUpdatePrincipalSecrets).toHaveBeenCalledWith(CONVERSATION_ID, [
      { key: "google_oauth_token", value: "at-new", expiresAt: expect.any(Date) },
      { key: "google_oauth_refresh", value: "rt-new", expiresAt: null },
    ], TX);
    expect(mockWithPrincipalSecretLock).toHaveBeenCalledWith(CONVERSATION_ID, "google_oauth_token", expect.any(Function));
  });

  it("uses the token another caller renewed while this one waited for the lock", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "at-renewed", expiresAt: new Date(Date.now() + 3_600_000) });
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBe("at-renewed");
    expect(mockGetPrincipalSecret).toHaveBeenNthCalledWith(2, CONVERSATION_ID, "google_oauth_token", TX);
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(mockUpdatePrincipalSecrets).not.toHaveBeenCalled();
  });

  it("does not clobber the stored refresh token when the provider omits one on refresh", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "rt-old", expiresAt: null });
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    mockRefreshAccessToken.mockResolvedValue({ accessToken: "at-new" });

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBe("at-new");
    expect(mockUpdatePrincipalSecrets).toHaveBeenCalledWith(CONVERSATION_ID, [
      { key: "google_oauth_token", value: "at-new", expiresAt: null },
    ], TX);
  });

  it("returns null when there is no refresh token to fall back on", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce(undefined);
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBeNull();
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
  });

  it("returns null when the refresh call fails", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "rt-old", expiresAt: null });
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    mockRefreshAccessToken.mockRejectedValue(new Error("network error"));

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBeNull();
    expect(mockUpdatePrincipalSecrets).not.toHaveBeenCalled();
  });

  it("returns null when instance credentials are missing at refresh time", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) });
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: undefined, clientSecret: undefined });

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google");

    expect(result).toBeNull();
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
  });

  it("refreshes a scoped token with its scope's provider and keeps it under the scope's keys", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "rt-old", expiresAt: null });
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    mockRefreshAccessToken.mockResolvedValue({ accessToken: "at-new", refreshToken: "rt-new" });

    const result = await getValidAccessToken(SLUG, CONVERSATION_ID, "google", "scope-a");

    expect(result).toBe("at-new");
    expect(mockGetPrincipalSecret).toHaveBeenNthCalledWith(1, CONVERSATION_ID, "scope-a:google_oauth_token");
    expect(mockGetPrincipalSecret).toHaveBeenNthCalledWith(2, CONVERSATION_ID, "scope-a:google_oauth_token", TX);
    expect(mockGetPrincipalSecret).toHaveBeenNthCalledWith(3, CONVERSATION_ID, "scope-a:google_oauth_refresh", TX);
    expect(mockGetOAuthProvider).toHaveBeenCalledWith("google", "scope-a");
    expect(mockWithPrincipalSecretLock).toHaveBeenCalledWith(CONVERSATION_ID, "scope-a:google_oauth_token", expect.any(Function));
    expect(mockUpdatePrincipalSecrets).toHaveBeenCalledWith(CONVERSATION_ID, [
      { key: "scope-a:google_oauth_token", value: "at-new", expiresAt: null },
      { key: "scope-a:google_oauth_refresh", value: "rt-new", expiresAt: null },
    ], TX);
  });

  it("writes nothing and gives no token when the credentials were deleted while the provider answered", async () => {
    mockGetPrincipalSecret
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "at-old", expiresAt: new Date(Date.now() - 1) })
      .mockResolvedValueOnce({ value: "rt-old", expiresAt: null });
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    mockRefreshAccessToken.mockResolvedValue({ accessToken: "at-new", refreshToken: "rt-new" });
    mockUpdatePrincipalSecrets.mockResolvedValue(0);

    expect(await getValidAccessToken(SLUG, CONVERSATION_ID, "google")).toBeNull();
    expect(mockSetPrincipalSecrets).not.toHaveBeenCalled();
  });

  it("concurrent callers in this process share one refresh and take the database lock once", async () => {
    mockGetPrincipalSecret.mockImplementation(async (_scopeKey: string, key: string) =>
      key.endsWith("_refresh") ? { value: "rt-old", expiresAt: null } : { value: "at-old", expiresAt: new Date(Date.now() - 1) },
    );
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    let answer!: () => void;
    mockRefreshAccessToken.mockImplementation(() => new Promise((resolve) => {
      answer = () => resolve({ accessToken: "at-new", refreshToken: "rt-new", expiresIn: 3600 });
    }));

    const callers = Array.from({ length: 6 }, () => getValidAccessToken(SLUG, CONVERSATION_ID, "google"));
    await vi.waitFor(() => expect(mockRefreshAccessToken).toHaveBeenCalled());
    answer();

    expect(await Promise.all(callers)).toEqual(Array(6).fill("at-new"));
    expect(mockWithPrincipalSecretLock).toHaveBeenCalledTimes(1);
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it("a caller holding an older expired token runs its own refresh instead of joining a newer one", async () => {
    let seenAccess = "at-2";
    mockGetPrincipalSecret.mockImplementation(async (_scopeKey: string, key: string) =>
      key.endsWith("_refresh") ? { value: "rt-2", expiresAt: null } : { value: seenAccess, expiresAt: new Date(Date.now() - 1) },
    );
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    let answer!: () => void;
    mockRefreshAccessToken.mockImplementationOnce(() => new Promise((resolve) => {
      answer = () => resolve({ accessToken: "at-3", refreshToken: "rt-3", expiresIn: 3600 });
    })).mockResolvedValue({ accessToken: "at-x", refreshToken: "rt-x", expiresIn: 3600 });

    const current = getValidAccessToken(SLUG, CONVERSATION_ID, "google");
    await vi.waitFor(() => expect(mockRefreshAccessToken).toHaveBeenCalledOnce());
    seenAccess = "at-1"; // a caller that read the pair before the last rotation
    const stale = getValidAccessToken(SLUG, CONVERSATION_ID, "google");
    await vi.waitFor(() => expect(mockWithPrincipalSecretLock).toHaveBeenCalledTimes(2));
    answer();

    expect(await current).toBe("at-3");
    await stale;
  });

  it("callers with the same credentials share one failed refresh: one provider call, null for all", async () => {
    mockGetPrincipalSecret.mockImplementation(async (_scopeKey: string, key: string) =>
      key.endsWith("_refresh") ? { value: "rt-old", expiresAt: null } : { value: "at-old", expiresAt: new Date(Date.now() - 1) },
    );
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials.mockResolvedValue({ clientId: "cid", clientSecret: "csecret" });
    let refuse!: () => void;
    mockRefreshAccessToken.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      refuse = () => reject(new Error("token endpoint returned 503"));
    }));

    const callers = Array.from({ length: 4 }, () => getValidAccessToken(SLUG, CONVERSATION_ID, "google"));
    await vi.waitFor(() => expect(mockRefreshAccessToken).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(mockResolveOAuthCredentials).toHaveBeenCalledTimes(4));
    refuse();

    expect(await Promise.all(callers)).toEqual([null, null, null, null]);
    expect(mockRefreshAccessToken).toHaveBeenCalledOnce();
    expect(mockWithPrincipalSecretLock).toHaveBeenCalledTimes(1);
  });

  it("a caller with corrected client credentials does not join a failing refresh, and gets the token", async () => {
    mockGetPrincipalSecret.mockImplementation(async (_scopeKey: string, key: string) =>
      key.endsWith("_refresh") ? { value: "rt-old", expiresAt: null } : { value: "at-old", expiresAt: new Date(Date.now() - 1) },
    );
    mockGetOAuthProvider.mockReturnValue(PROVIDER);
    mockResolveOAuthCredentials
      .mockResolvedValueOnce({ clientId: "cid", clientSecret: "wrong" })
      .mockResolvedValue({ clientId: "cid", clientSecret: "corrected" });
    let refuse!: () => void;
    mockRefreshAccessToken
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = () => reject(new Error("invalid_client")); }))
      .mockResolvedValue({ accessToken: "at-new", refreshToken: "rt-new", expiresIn: 3600 });

    const failing = getValidAccessToken(SLUG, CONVERSATION_ID, "google");
    await vi.waitFor(() => expect(mockRefreshAccessToken).toHaveBeenCalledOnce());
    const joining = getValidAccessToken(SLUG, CONVERSATION_ID, "google");
    await vi.waitFor(() => expect(mockResolveOAuthCredentials).toHaveBeenCalledTimes(2));
    refuse();

    expect(await failing).toBeNull();
    expect(await joining).toBe("at-new");
    expect(mockRefreshAccessToken).toHaveBeenLastCalledWith(PROVIDER, { clientId: "cid", clientSecret: "corrected" }, "rt-old");
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const { mockFetchMedia } = vi.hoisted(() => ({
  mockFetchMedia: vi.fn(),
}));

vi.mock("./media-fetch.js", () => ({
  fetchMediaFollowingRedirects: mockFetchMedia,
}));

const { mockTranscribeInbound } = vi.hoisted(() => ({ mockTranscribeInbound: vi.fn() }));

vi.mock("../../audio-transcription.js", () => ({
  transcribeInbound: mockTranscribeInbound,
}));

const { mockCreate, mockValidateRequest } = vi.hoisted(() => ({
  mockCreate: vi.fn().mockResolvedValue({ sid: "SM123" }),
  mockValidateRequest: vi.fn().mockReturnValue(true),
}));

vi.mock("twilio", () => {
  const client = { messages: { create: mockCreate } };
  const Twilio = vi.fn(() => client);
  (Twilio as any).validateRequest = mockValidateRequest;
  Object.assign(Twilio, { RequestClient: class { request = vi.fn(); } });
  return { default: Twilio, Twilio };
});

import { WhatsAppAdapter } from "./index.js";
import { asInstanceSlug } from "../../../instances/identifiers.js";
import type { WhatsAppConfig } from "./resolve-credentials.js";
import { COLORS } from "../../../utils/create-logger.js";
import { AuthorityLostError, type ConversationAuthority, type TurnAuthority, type TurnEffect } from "../../turn-authority.js";

const INSTANCE_SLUG = asInstanceSlug("test-instance");

const AUTH_TOKEN_CONFIG: WhatsAppConfig = {
  accountSid: "AC00000000000000000000000000000001",
  authToken: "token123",
  whatsappNumber: "+14155238886",
};

const API_KEY_CONFIG: WhatsAppConfig = {
  authMode: "apiKey",
  accountSid: "AC00000000000000000000000000000001",
  apiKeySid: "SK00000000000000000000000000000002",
  apiKeySecret: "secret-value",
  whatsappNumber: "+14155238886",
};

function emptyMediaResponse(): Response {
  return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as Response;
}

async function initializedAdapter(cfg: WhatsAppConfig): Promise<WhatsAppAdapter> {
  const adapter = new WhatsAppAdapter(INSTANCE_SLUG, cfg);
  await adapter.initialize(vi.fn().mockResolvedValue({ text: "ok" }));
  return adapter;
}

describe("WhatsAppAdapter media download Basic-auth contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchMedia.mockResolvedValue(emptyMediaResponse());
  });

  // Pins the cross-module contract: `basicAuthValue()` returns BARE base64
  // and `fetchMediaFollowingRedirects` (media-fetch.ts) prefixes `Basic ` itself.
  // If `basicAuthValue()` ever starts including the prefix, this test must fail —
  // otherwise a double "Basic Basic ..." header 401s and downloadMedia silently
  // swallows it, dropping the attachment with no visible error.
  it("should_pass_bare_base64_of_accountSid_authToken_in_authToken_mode", async () => {
    const adapter = await initializedAdapter(AUTH_TOKEN_CONFIG);

    await adapter.processInbound({
      from: "whatsapp:+393331234567",
      body: "",
      messageSid: "SM123",
      instanceId: INSTANCE_SLUG,
      media: [{ url: "https://api.twilio.com/media/ME1", contentType: "image/jpeg" }],
    });

    expect(mockFetchMedia).toHaveBeenCalledTimes(1);
    const [, basicAuth] = mockFetchMedia.mock.calls[0] as [string, string];
    const expected = Buffer.from("AC00000000000000000000000000000001:token123").toString("base64");
    expect(basicAuth).toBe(expected);
    expect(basicAuth.startsWith("Basic ")).toBe(false);
  });

  it("should_pass_bare_base64_of_apiKeySid_apiKeySecret_in_apiKey_mode", async () => {
    const adapter = await initializedAdapter(API_KEY_CONFIG);

    await adapter.processInbound({
      from: "whatsapp:+393331234567",
      body: "",
      messageSid: "SM124",
      instanceId: INSTANCE_SLUG,
      media: [{ url: "https://api.twilio.com/media/ME2", contentType: "image/jpeg" }],
    });

    expect(mockFetchMedia).toHaveBeenCalledTimes(1);
    const [, basicAuth] = mockFetchMedia.mock.calls[0] as [string, string];
    const expected = Buffer.from(
      "SK00000000000000000000000000000002:secret-value",
    ).toString("base64");
    expect(basicAuth).toBe(expected);
    expect(basicAuth.startsWith("Basic ")).toBe(false);
  });
});

describe("WhatsAppAdapter.validateSignature error observability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should_log_at_warn_and_not_error_for_the_expected_wrong_mode_case", async () => {
    const adapter = await initializedAdapter(API_KEY_CONFIG);
    // The logger writes warn and error lines to stderr; the level shows in the colour.
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const result = adapter.validateSignature("sig", "https://example.com/webhook", {});

    expect(result).toBe(false);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]![0])).toContain(COLORS.yellow);
    stderr.mockRestore();
  });

  it("should_log_at_error_for_an_unexpected_internal_throw", async () => {
    mockValidateRequest.mockImplementationOnce(() => {
      throw new Error("unexpected SDK failure");
    });
    const adapter = await initializedAdapter(AUTH_TOKEN_CONFIG);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const result = adapter.validateSignature("sig", "https://example.com/webhook", {});

    expect(result).toBe(false);
    expect(stderr).toHaveBeenCalled(); // debug level adds stack lines after the message line
    expect(String(stderr.mock.calls[0]![0])).toContain(COLORS.red);
    stderr.mockRestore();
  });
});

describe("WhatsAppAdapter media download size cap", () => {
  const MB = 1024 * 1024;
  let server: Server | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  /** A media host that streams `totalBytes` with no Content-Length, counting what it managed to write. */
  async function streamingMediaHost(totalBytes: number): Promise<{ url: string; written: () => number }> {
    let written = 0;
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/pdf" });
      const chunk = Buffer.alloc(MB);
      const pump = (): void => {
        while (written < totalBytes) {
          written += chunk.length;
          if (!res.write(chunk)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      res.on("close", () => res.removeAllListeners("drain"));
      pump();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/media`, written: () => written };
  }

  it("drops an attachment whose body grows past the cap instead of buffering all of it", async () => {
    const host = await streamingMediaHost(64 * MB);
    mockFetchMedia.mockImplementation(() => fetch(host.url));
    const onMessage = vi.fn().mockResolvedValue({ text: "" });
    const adapter = new WhatsAppAdapter(INSTANCE_SLUG, AUTH_TOKEN_CONFIG);
    await adapter.initialize(onMessage);

    await adapter.processInbound({
      from: "whatsapp:+393331234567",
      body: "see attached",
      messageSid: "SM900",
      instanceId: INSTANCE_SLUG,
      media: [{ url: "https://api.twilio.com/media/ME9", contentType: "application/pdf" }],
    });

    expect(onMessage).toHaveBeenCalledTimes(1);
    // Compare a count, never the Buffer: a failure must not pretty-print 64 MB.
    expect(onMessage.mock.calls[0]![0].attachments?.length ?? 0).toBe(0);
    expect(onMessage.mock.calls[0]![0].text).toBe("see attached");
    expect(host.written()).toBeLessThan(40 * MB);
  });

  it("keeps an attachment under the cap", async () => {
    const host = await streamingMediaHost(2 * MB);
    mockFetchMedia.mockImplementation(() => fetch(host.url));
    const onMessage = vi.fn().mockResolvedValue({ text: "" });
    const adapter = new WhatsAppAdapter(INSTANCE_SLUG, AUTH_TOKEN_CONFIG);
    await adapter.initialize(onMessage);

    await adapter.processInbound({
      from: "whatsapp:+393331234567",
      body: "",
      messageSid: "SM901",
      instanceId: INSTANCE_SLUG,
      media: [{ url: "https://api.twilio.com/media/ME10", contentType: "application/pdf" }],
    });

    const attachments = onMessage.mock.calls[0]![0].attachments;
    expect(attachments).toHaveLength(1);
    expect(attachments[0].data.length).toBe(2 * MB);
  });
});

describe("WhatsAppAdapter inbound order", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchMedia.mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
  });

  it("hands a voice note to the pipeline before a text the contact sent after it", async () => {
    let finishTranscript!: () => void;
    mockTranscribeInbound.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishTranscript = () => resolve({ ok: true, text: "voice transcript" });
        }),
    );
    const onMessage = vi.fn().mockResolvedValue({ text: "" });
    const adapter = new WhatsAppAdapter(INSTANCE_SLUG, AUTH_TOKEN_CONFIG);
    await adapter.initialize(onMessage);
    const from = "+393331234567";

    const voice = adapter.processInbound({
      from,
      body: "",
      messageSid: "SM1",
      instanceId: INSTANCE_SLUG,
      media: [{ url: "https://api.twilio.com/media/ME1", contentType: "audio/ogg" }],
    });
    await vi.waitFor(() => expect(mockTranscribeInbound).toHaveBeenCalled());
    const text = adapter.processInbound({ from, body: "and also this", messageSid: "SM2", instanceId: INSTANCE_SLUG });
    await new Promise((resolve) => setTimeout(resolve, 10));
    finishTranscript();
    await Promise.all([voice, text]);

    expect(onMessage.mock.calls.map(([msg]) => msg.text)).toEqual(["voice transcript", "and also this"]);
  });

  it("does not hold another contact's message behind a transcription", async () => {
    mockTranscribeInbound.mockImplementation(() => new Promise(() => {}));
    const onMessage = vi.fn().mockResolvedValue({ text: "" });
    const adapter = new WhatsAppAdapter(INSTANCE_SLUG, AUTH_TOKEN_CONFIG);
    await adapter.initialize(onMessage);

    void adapter.processInbound({
      from: "+393330000001",
      body: "",
      messageSid: "SM1",
      instanceId: INSTANCE_SLUG,
      media: [{ url: "https://api.twilio.com/media/ME1", contentType: "audio/ogg" }],
    });
    await adapter.processInbound({ from: "+393330000002", body: "hi", messageSid: "SM2", instanceId: INSTANCE_SLUG });

    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("still hands off the next message when a voice note cannot be transcribed", async () => {
    mockTranscribeInbound.mockResolvedValue({ ok: false, reply: "could not understand" });
    const onMessage = vi.fn().mockResolvedValue({ text: "" });
    const adapter = new WhatsAppAdapter(INSTANCE_SLUG, AUTH_TOKEN_CONFIG);
    await adapter.initialize(onMessage);
    const from = "+393331234567";

    await adapter.processInbound({
      from,
      body: "",
      messageSid: "SM1",
      instanceId: INSTANCE_SLUG,
      media: [{ url: "https://api.twilio.com/media/ME1", contentType: "audio/ogg" }],
    });
    await adapter.processInbound({ from, body: "typed instead", messageSid: "SM2", instanceId: INSTANCE_SLUG });

    expect(onMessage.mock.calls.map(([msg]) => msg.text)).toEqual(["typed instead"]);
  });
});

describe("WhatsAppAdapter under a turn authority", () => {
  /** A conversation whose runs admit every effect but `refuse`; `runs` lists what each run was begun for. */
  const conversation = (refuse?: TurnEffect) => {
    const runs: string[][] = [];
    const attempts: number[] = [];
    const finishes: string[] = [];
    const authorities: TurnAuthority[] = [];
    const state = { valid: true };
    const owner: ConversationAuthority = {
      valid: () => state.valid,
      beginRun: (refs) => {
        runs.push(refs);
        const authority: TurnAuthority = {
          signal: new AbortController().signal,
          valid: () => true,
          admit: async (effect) => effect !== refuse,
          fence: async () => true,
          deliver: (send) => send(async (chunk) => void attempts.push(chunk.index)),
          forCallee() { return this; },
          finish: async (outcome) => void finishes.push(outcome),
        };
        authorities.push(authority);
        return authority;
      },
    };
    return { owner, runs, attempts, authorities, finishes, state };
  };
  const voiceNote = {
    from: "+393331234567",
    body: "",
    messageSid: "SM1",
    instanceId: INSTANCE_SLUG,
    media: [{ url: "https://api.twilio.com/media/ME1", contentType: "audio/ogg" }],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchMedia.mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
  });

  it("does not send the error reply of a failed preparation when the authority refuses it", async () => {
    mockTranscribeInbound.mockResolvedValue({ ok: false, reply: "could not understand" });
    const adapter = await initializedAdapter(AUTH_TOKEN_CONFIG);
    const { owner, runs } = conversation("reply-direct");

    await expect(
      adapter.processInbound(voiceNote, { deliveryRef: "inbox-1", authority: owner }),
    ).rejects.toBeInstanceOf(AuthorityLostError);
    expect(runs).toEqual([["inbox-1"]]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("sends the error reply of a failed preparation through the authority, as an attempt", async () => {
    mockTranscribeInbound.mockResolvedValue({ ok: false, reply: "could not understand" });
    const adapter = await initializedAdapter(AUTH_TOKEN_CONFIG);
    const { owner, attempts } = conversation();

    await adapter.processInbound(voiceNote, { deliveryRef: "inbox-1", authority: owner });

    expect(attempts).toEqual([0]);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("ends the error reply's run as replied, and a refused one not at all", async () => {
    mockTranscribeInbound.mockResolvedValue({ ok: false, reply: "could not understand" });
    const adapter = await initializedAdapter(AUTH_TOKEN_CONFIG);
    const sent = conversation();
    await adapter.processInbound(voiceNote, { deliveryRef: "inbox-1", authority: sent.owner });
    expect(sent.finishes).toEqual(["replied"]);

    const refused = conversation("reply-direct");
    await expect(adapter.processInbound(voiceNote, { deliveryRef: "inbox-2", authority: refused.owner })).rejects.toBeInstanceOf(
      AuthorityLostError,
    );
    expect(refused.finishes).toEqual([]);
  });

  it("does not send a voice note to transcription once the conversation's authority is lost", async () => {
    const adapter = await initializedAdapter(AUTH_TOKEN_CONFIG);
    const lost = conversation();
    mockFetchMedia.mockImplementation(async () => {
      lost.state.valid = false; // the lease runs out during the download
      return new Response(new Uint8Array([1, 2, 3]));
    });

    await expect(adapter.processInbound(voiceNote, { deliveryRef: "inbox-3", authority: lost.owner })).rejects.toBeInstanceOf(
      AuthorityLostError,
    );
    expect(mockTranscribeInbound).not.toHaveBeenCalled();
  });

  it("carries the delivery and the conversation's authority onto the message", async () => {
    const onMessage = vi.fn().mockResolvedValue({ text: "" });
    const adapter = new WhatsAppAdapter(INSTANCE_SLUG, AUTH_TOKEN_CONFIG);
    await adapter.initialize(onMessage);
    const { owner } = conversation();

    await adapter.processInbound(
      { from: "+393331234567", body: "hi", messageSid: "SM2", instanceId: INSTANCE_SLUG },
      { deliveryRef: "inbox-1", authority: owner },
    );

    expect(onMessage.mock.calls[0]![0]).toMatchObject({ deliveryRef: "inbox-1", conversationAuthority: owner });
  });

  it("records the attempt right before each message it sends", async () => {
    const events: string[] = [];
    mockCreate.mockImplementation(async () => {
      events.push("send");
      return { sid: "SM9" };
    });
    const adapter = await initializedAdapter(AUTH_TOKEN_CONFIG);

    await adapter.sendMessage("+393331234567", { text: `${"a".repeat(1500)}\n\n${"b".repeat(1500)}` }, {
      attempt: async (chunk) => void events.push(`attempt ${chunk.index}`),
    });

    expect(events).toEqual(["attempt 0", "send", "attempt 1", "send"]);
  });
});

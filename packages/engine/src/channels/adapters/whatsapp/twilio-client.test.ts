// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TwilioWhatsAppClient, twilioEndpoint } from "./twilio-client.js";

/** Twilio's answer to a message it queued. */
const queued = (sid = "SM123") => Response.json({ sid, status: "queued" }, { status: 201 });

describe("TwilioWhatsAppClient", () => {
  const twilio = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  /** The form of each message posted to Twilio, in order. */
  const sentForms = () => twilio.mock.calls.map(([, init]) => new URLSearchParams(init.body as string));
  const sentFields = () => sentForms().map((form) => Object.fromEntries(form));

  beforeEach(() => {
    twilio.mockReset().mockImplementation(async () => queued());
    vi.stubGlobal("fetch", twilio);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("create", () => {
    it("creates a client with valid credentials", () => {
      const client = TwilioWhatsAppClient.create(
        { mode: "authToken", accountSid: "AC123", authToken: "token123" },
        "+14155238886",
      );
      expect(client).toBeDefined();
    });

    it("throws without an accountSid", () => {
      expect(() =>
        TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "", authToken: "token" }, "+14155238886"),
      ).toThrow();
    });

    it("throws when the accountSid is not an account's (an API key in its place)", () => {
      expect(() =>
        TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "SK123", authToken: "token" }, "+14155238886"),
      ).toThrow("accountSid must start with AC");
    });

    it("throws without an authToken", () => {
      expect(() =>
        TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "" }, "+14155238886"),
      ).toThrow();
    });

    it("throws on a malformed whatsapp number", () => {
      expect(() =>
        TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token" }, "14155238886"),
      ).toThrow();
    });
  });

  describe("sendMessage", () => {
    it("posts to the account's Messages resource with basic auth", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await client.sendMessage("+393331234567", "Hello");

      const [url, init] = twilio.mock.calls[0]!;
      expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
      expect(init.method).toBe("POST");
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Basic " + Buffer.from("AC123:token123").toString("base64"));
      expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    });

    it("sends a message with correct whatsapp: prefixes", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await client.sendMessage("+393331234567", "Hello from agent");

      expect(sentFields()).toEqual([
        { From: "whatsapp:+14155238886", To: "whatsapp:+393331234567", Body: "Hello from agent" },
      ]);
    });

    it("strips whatsapp: prefix from 'to' if already present", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await client.sendMessage("whatsapp:+393331234567", "Hello");

      expect(sentFields()).toEqual([
        { From: "whatsapp:+14155238886", To: "whatsapp:+393331234567", Body: "Hello" },
      ]);
    });

    it("splits long messages below the Twilio 1600-char API limit", async () => {
      // Twilio Programmable Messaging rejects body > 1600 chars (error 21617),
      // so CHANNEL_MAX_LENGTH.whatsapp caps at 1600 even though the WhatsApp
      // app accepts ~4096. Ref: https://www.twilio.com/docs/errors/21617
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      const longText = "A".repeat(4500);
      await client.sendMessage("+393331234567", longText);

      // 4500 chars / 1600 cap = 3 chunks (1600 + 1600 + 1300).
      expect(twilio).toHaveBeenCalledTimes(3);
    });

    it("attaches mediaUrl on the first chunk only", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      const longText = "A".repeat(3500);
      await client.sendMessage("+393331234567", longText, {
        mediaUrl: ["https://hubspot.example/file/abc.pdf"],
      });

      expect(sentForms().map((form) => form.getAll("MediaUrl"))).toEqual([
        ["https://hubspot.example/file/abc.pdf"],
        [],
        [],
      ]);
    });

    it("sends a media-only message with empty body when text is empty", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await client.sendMessage("+393331234567", "", {
        mediaUrl: ["https://hubspot.example/file/abc.pdf"],
      });

      expect(sentFields()).toEqual([
        {
          From: "whatsapp:+14155238886",
          To: "whatsapp:+393331234567",
          Body: "",
          MediaUrl: "https://hubspot.example/file/abc.pdf",
        },
      ]);
    });

    it("sends every media URL as a field of its own", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      const mediaUrl = ["https://files.example/a.png?x=1&y=2", "https://files.example/b.png"];
      await client.sendMessage("+393331234567", "two", { mediaUrl });

      expect(sentForms()[0]!.getAll("MediaUrl")).toEqual(mediaUrl);
    });
  });

  describe("sendTemplate", () => {
    it("sends a template with contentSid and JSON-stringified variables", async () => {
      twilio.mockResolvedValueOnce(queued("SM_TPL_123"));
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      const sid = await client.sendTemplate("+393331234567", "HXabc", { "1": "Mario", "2": "14:30" });

      expect(sentFields()).toEqual([
        {
          From: "whatsapp:+14155238886",
          To: "whatsapp:+393331234567",
          ContentSid: "HXabc",
          ContentVariables: JSON.stringify({ "1": "Mario", "2": "14:30" }),
        },
      ]);
      expect(sid).toBe("SM_TPL_123");
    });

    it("strips whatsapp: prefix from 'to'", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await client.sendTemplate("whatsapp:+393331234567", "HXabc", {});

      expect(sentFields()[0]).toMatchObject({ To: "whatsapp:+393331234567", ContentVariables: "{}" });
    });

    it("fails with the reason Twilio gives", async () => {
      twilio.mockResolvedValueOnce(Response.json({ code: 21655, message: "invalid template", status: 400 }, { status: 400 }));
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await expect(client.sendTemplate("+393331234567", "HXabc", {})).rejects.toMatchObject({
        message: "invalid template",
        status: 400,
      });
    });

    it("names the HTTP status when a refusal gives no reason", async () => {
      twilio.mockResolvedValueOnce(new Response("<html>", { status: 500 }));
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await expect(client.sendTemplate("+393331234567", "HXabc", {})).rejects.toThrow("HTTP 500");
    });
  });

  describe("sendTypingIndicator", () => {
    beforeEach(() => {
      vi.stubGlobal("fetch", vi.fn());
    });

    it("POSTs to the v2 Indicators/Typing endpoint with basic auth and form body", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: vi.fn().mockResolvedValue(""),
      });
      vi.stubGlobal("fetch", mockFetch);

      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await client.sendTypingIndicator("SMabc");

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe("https://messaging.twilio.com/v2/Indicators/Typing.json");
      expect(init.method).toBe("POST");
      expect(init.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
      const expectedAuth = "Basic " + Buffer.from("AC123:token123").toString("base64");
      expect(init.headers.Authorization).toBe(expectedAuth);
      const bodyParams = new URLSearchParams(init.body as string);
      expect(bodyParams.get("messageId")).toBe("SMabc");
      expect(bodyParams.get("channel")).toBe("whatsapp");
    });

    it("throws if Twilio responds with non-ok status", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        text: vi.fn().mockResolvedValue(`{"code":404,"message":"Message not found"}`),
      });
      vi.stubGlobal("fetch", mockFetch);

      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await expect(client.sendTypingIndicator("SMbogus")).rejects.toThrow(/404/);
    });

    it("throws when messageSid is empty", async () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      await expect(client.sendTypingIndicator("")).rejects.toThrow(/messageSid/i);
    });
  });

  describe("validateWebhook", () => {
    // Signed with "token123" as Twilio documents: base64(HMAC-SHA1(token, URL + name + value)).
    const signature = "OBj3EMfrrXgVPX/Jq6ld5A5Rfd8=";

    it("accepts a request signed with the account's auth token", () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "token123" }, "+14155238886");
      expect(client.validateWebhook(signature, "https://example.com/webhook", { Body: "hi" })).toBe(true);
    });

    it("refuses one signed with another", () => {
      const client = TwilioWhatsAppClient.create({ mode: "authToken", accountSid: "AC123", authToken: "other" }, "+14155238886");
      expect(client.validateWebhook(signature, "https://example.com/webhook", { Body: "hi" })).toBe(false);
    });
  });

  describe("apiKey mode", () => {
    const API_KEY_CREDENTIALS = {
      mode: "apiKey" as const,
      accountSid: "AC00000000000000000000000000000001",
      apiKeySid: "SK00000000000000000000000000000002",
      apiKeySecret: "secret-value",
    };

    it("posts to the account's resource, authenticated with the api key", async () => {
      await TwilioWhatsAppClient.create(API_KEY_CREDENTIALS, "+14155238886").sendMessage("+393331234567", "Hello");

      const [url, init] = twilio.mock.calls[0]!;
      expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC00000000000000000000000000000001/Messages.json");
      const expected = Buffer.from("SK00000000000000000000000000000002:secret-value").toString("base64");
      expect(new Headers(init.headers).get("authorization")).toBe(`Basic ${expected}`);
    });

    it("signs hand-rolled Basic auth with the api key, not the account sid", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      vi.stubGlobal("fetch", fetchMock);

      const client = TwilioWhatsAppClient.create(API_KEY_CREDENTIALS, "+14155238886");
      await client.sendTypingIndicator("SM123");

      const expected = Buffer.from(
        "SK00000000000000000000000000000002:secret-value",
      ).toString("base64");
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Basic ${expected}`);

      vi.unstubAllGlobals();
    });

    it("refuses to validate a webhook signature", () => {
      const client = TwilioWhatsAppClient.create(API_KEY_CREDENTIALS, "+14155238886");
      expect(() => client.validateWebhook("sig", "https://example.com/hook", {})).toThrow(
        /auth token/i,
      );
    });

    it("throws without an apiKeySecret", () => {
      expect(() =>
        TwilioWhatsAppClient.create({ ...API_KEY_CREDENTIALS, apiKeySecret: "" }, "+14155238886"),
      ).toThrow();
    });
  });
});

// A deployment without TWILIO_API_BASE_URL must keep talking to Twilio itself;
// one with it (the end-to-end suite's fake Twilio) must get every Twilio host,
// path and query intact.
describe("twilioEndpoint", () => {
  const messages = "https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json";

  it("leaves a Twilio URL untouched when no base URL is configured", () => {
    expect(twilioEndpoint(messages, undefined)).toBe(messages);
  });

  it("sends every Twilio host to the configured origin, keeping path and query", () => {
    const base = "http://127.0.0.1:4612";
    expect(twilioEndpoint(messages, base)).toBe("http://127.0.0.1:4612/2010-04-01/Accounts/AC123/Messages.json");
    expect(twilioEndpoint("https://messaging.twilio.com/v2/Indicators/Typing.json", base)).toBe(
      "http://127.0.0.1:4612/v2/Indicators/Typing.json",
    );
    expect(twilioEndpoint("https://content.twilio.com/v1/Content/HX1?x=1", base)).toBe(
      "http://127.0.0.1:4612/v1/Content/HX1?x=1",
    );
  });
});

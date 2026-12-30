// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { config } from "../../config.js";
import { deepgramAdapter } from "./deepgram.js";
import { STTProviderError, STTMissingCredentialsError, STTTimeoutError } from "../errors.js";

describe("deepgramAdapter", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.clearAllMocks();
  });

  it("returns a normalized transcript on success", async () => {
    (global.fetch as any).mockResolvedValue(
      new Response(
        JSON.stringify({
          results: {
            channels: [
              {
                alternatives: [
                  { transcript: "ciao mondo", confidence: 0.97 },
                ],
                detected_language: "it",
              },
            ],
          },
          metadata: { duration: 3.5 },
        }),
        { status: 200 },
      ),
    );

    const result = await deepgramAdapter.transcribe({
      audio: Buffer.from([0x4f, 0x67, 0x67, 0x53]),
      mimeType: "audio/ogg",
      credentials: { deepgram: { apiKey: "dg-test" } },
    });

    expect(result.text).toBe("ciao mondo");
    expect(result.language).toBe("it");
    expect(result.confidence).toBeCloseTo(0.97);
    expect(result.durationSec).toBeCloseTo(3.5);
    expect(result.provider).toBe("deepgram");
    expect(result.model).toBe("nova-3");
  });

  it("throws STTMissingCredentialsError when credentials.deepgram is undefined", async () => {
    await expect(
      deepgramAdapter.transcribe({
        audio: Buffer.from([0]),
        mimeType: "audio/ogg",
        credentials: {},
      }),
    ).rejects.toBeInstanceOf(STTMissingCredentialsError);
  });

  it("throws STTProviderError on non-2xx response", async () => {
    (global.fetch as any).mockResolvedValue(
      new Response("forbidden", { status: 403 }),
    );

    await expect(
      deepgramAdapter.transcribe({
        audio: Buffer.from([0]),
        mimeType: "audio/ogg",
        credentials: { deepgram: { apiKey: "dg-test" } },
      }),
    ).rejects.toBeInstanceOf(STTProviderError);
  });

  it("forwards languageHint as the language query param", async () => {
    (global.fetch as any).mockResolvedValue(
      new Response(
        JSON.stringify({
          results: { channels: [{ alternatives: [{ transcript: "x" }] }] },
        }),
        { status: 200 },
      ),
    );

    await deepgramAdapter.transcribe({
      audio: Buffer.from([0]),
      mimeType: "audio/ogg",
      languageHint: "it",
      credentials: { deepgram: { apiKey: "dg-test" } },
    });

    const url = (global.fetch as any).mock.calls[0][0] as string;
    expect(url).toContain("language=it");
  });

  const requestedUrl = async () => {
    vi.mocked(global.fetch).mockResolvedValue(new Response('{"results":{"channels":[]}}', { status: 200 }));
    await deepgramAdapter.transcribe({
      audio: Buffer.from([0]),
      mimeType: "audio/ogg",
      credentials: { deepgram: { apiKey: "dg-test" } },
    });
    return new URL(String(vi.mocked(global.fetch).mock.calls[0]![0]));
  };

  it("sends the audio to the EU endpoint by default, opted out of model training", async () => {
    const url = await requestedUrl();
    expect(url.origin + url.pathname).toBe("https://api.eu.deepgram.com/v1/listen");
    expect(url.searchParams.get("mip_opt_out")).toBe("true");
  });

  it("uses the default endpoint when the process asks for it, still opted out", async () => {
    const previous = config.stt.deepgramRegion;
    config.stt.deepgramRegion = "global";
    try {
      const url = await requestedUrl();
      expect(url.origin + url.pathname).toBe("https://api.deepgram.com/v1/listen");
      expect(url.searchParams.get("mip_opt_out")).toBe("true");
    } finally {
      config.stt.deepgramRegion = previous;
    }
  });

  const abortableFetch = () =>
    (global.fetch as any).mockImplementation((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("This operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
    );

  it("throws STTTimeoutError when its own deadline fires", async () => {
    abortableFetch();
    await expect(
      deepgramAdapter.transcribe({
        audio: Buffer.from([0]),
        mimeType: "audio/ogg",
        credentials: { deepgram: { apiKey: "dg-test" } },
        timeoutMs: 5,
      }),
    ).rejects.toBeInstanceOf(STTTimeoutError);
  });

  it("times out an answer whose body never finishes arriving", async () => {
    const stalled = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"results":')); } });
    vi.mocked(global.fetch).mockResolvedValue(new Response(stalled, { status: 200 }));

    await expect(
      deepgramAdapter.transcribe({
        audio: Buffer.from([0]),
        mimeType: "audio/ogg",
        credentials: { deepgram: { apiKey: "dg-test" } },
        timeoutMs: 20,
      }),
    ).rejects.toBeInstanceOf(STTTimeoutError);
  });

  it("throws a provider error, not a timeout, when the caller aborts", async () => {
    abortableFetch();
    const caller = new AbortController();
    const pending = deepgramAdapter.transcribe({
      audio: Buffer.from([0]),
      mimeType: "audio/ogg",
      credentials: { deepgram: { apiKey: "dg-test" } },
      timeoutMs: 60_000,
      abortSignal: caller.signal,
    });
    caller.abort();
    await expect(pending).rejects.toBeInstanceOf(STTProviderError);
  });
  it("removes its listener from the caller's abort signal once the request settles", async () => {
    (global.fetch as any).mockResolvedValue(new Response('{"results":{"channels":[{"alternatives":[{"transcript":"x"}]}]}}', { status: 200 }));
    const caller = new AbortController();
    const added = vi.spyOn(caller.signal, "addEventListener");
    const removed = vi.spyOn(caller.signal, "removeEventListener");

    await deepgramAdapter.transcribe({
      audio: Buffer.from([0]),
      mimeType: "audio/ogg",
      credentials: { deepgram: { apiKey: "k" } },
      abortSignal: caller.signal,
    });

    const [, listener] = added.mock.calls.find(([type]) => type === "abort")!;
    expect(removed).toHaveBeenCalledWith("abort", listener);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest";
import { isTwilioSignature, type SignedParams } from "./webhook-signature.js";

/*
  Requests signed with Twilio's own Node library (6.4.0), for the cases in
  which the URL received is not character for character the one signed.
*/

const TOKEN = "0123456789abcdef0123456789abcdef";
const HOOK = "https://agents.example.com/webhooks/twilio/shop/whatsapp";

const SIGNED: Array<[label: string, url: string, params: SignedParams, signature: string]> = [
  ["plain parameters", HOOK, { Body: "hello", From: "whatsapp:+390000000000", MessageSid: "SM1" }, "KGNpGvVrW0hFfqbMtEAj1yHRPHI="],
  ["text outside ASCII", HOOK, { Body: "Però 你好 🎉\nnew line", ProfileName: "Zoë" }, "s01I1rGMU+IA2ti1f953hLTsO1s="],
  ["a parameter sent several times", HOOK, { Tag: ["b", "a", "b"], Body: "x" }, "LIykujbb56wQuk5jVwOXGnTN82Q="],
  ["the https port signed, not received", HOOK, { Body: "a" }, "0/qf2oaAFcmuVHmHq4KpPDRDhIY="],
  ["the http port signed, not received", "http://agents.example.com/hook?a=1", { Body: "a" }, "wqN0ewJDWrq6Pjd/kSkbGcJTcZ0="],
  ["a port received, not signed", HOOK.replace(".com", ".com:8443"), { Body: "a" }, "uIE53gjSpgeAOz0M7t9tFauTIVc="],
  ["a port after an IPv6 address", "https://[2001:db8::1]:8443/hook", {}, "yhjF2AdF3jZ8lPiv1E+C5Ty3Dio="],
  [
    "a body hash in the query",
    `${HOOK}?bodySHA256=44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a`,
    {},
    "5/hNiG6y2lT6vQE2YiWN74z+UvE=",
  ],
  ["a quote signed as received", `${HOOK}?name=l'agent`, { Body: "a" }, "S2bP5DoYcCTJAjbBon53zclDlJ8="],
  ["a quote signed escaped", `${HOOK}?name=l'agent`, { Body: "a" }, "3oJ+nYquA9no5sOHpMI7UmTbheo="],
  ["a plus signed as %20", `${HOOK}?q=a+b`, { Body: "a" }, "XxBGVOkSy73VEbFrbglKuwgyCQY="],
];

describe("isTwilioSignature", () => {
  it.each(SIGNED)("accepts %s", (_label, url, params, signature) => {
    expect(isTwilioSignature(TOKEN, signature, url, params)).toBe(true);
  });

  it.each(SIGNED)("refuses %s when the path or a parameter differs", (_label, url, params, signature) => {
    expect(isTwilioSignature(TOKEN, signature, url.replace("/hook", "/hooks").replace("/shop", "/shops"), params)).toBe(false);
    expect(isTwilioSignature(TOKEN, signature, url, { ...params, Extra: "1" })).toBe(false);
  });
});

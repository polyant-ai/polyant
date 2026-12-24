// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The first render waits for the language's strings, so the served HTML names
 * their file. Only a production build shows it: the file name is a built one.
 */

import { expect, test } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] } });

const SENTENCES = {
  en: "Your unsaved changes will be lost.",
  it: "Le modifiche non salvate andranno perse.",
};

for (const [locale, sentence] of Object.entries(SENTENCES)) {
  test(`the served HTML preloads the ${locale} strings and no other language's`, async ({ request }) => {
    const html = await (await request.get("/login", { headers: { "accept-language": locale } })).text();
    const preloads = [...html.matchAll(/<link rel="preload" href="([^"]+)" as="script"/g)].map((match) => match[1]);
    const scripts = await Promise.all(preloads.map(async (href) => (await request.get(href)).text()));
    const found = Object.values(SENTENCES).filter((s) => scripts.some((script) => script.includes(s)));
    expect(found).toEqual([sentence]);
  });
}

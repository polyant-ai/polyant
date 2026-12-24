// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderMarkdown, type MarkdownDialect } from "../../render-markdown.js";

const escapeCode = (text: string): string => text.replace(/[`\\]/g, "\\$&");

const pre = (text: string, language: string): string =>
  `\`\`\`${language.replace(/[`\\].*/, "")}\n${escapeCode(text)}\n\`\`\``;

/**
 * Telegram MarkdownV2. Telegram refuses the whole message when one reserved
 * character is not escaped, and each context reserves its own.
 * @see https://core.telegram.org/bots/api#markdownv2-style
 */
const TELEGRAM: MarkdownDialect = {
  strong: "*",
  em: "_",
  s: "~",
  bullet: "•",
  quote: ">",
  escape: (text) => text.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&"),
  code: (text) => `\`${escapeCode(text)}\``,
  pre,
  link: (label, url) => `[${label}](${url.replace(/[)\\]/g, "\\$&")})`,
  table: (header, _rule, rows) => pre([header, ...rows].join("\n"), ""),
};

/** Convert standard Markdown (LLM output) to Telegram MarkdownV2. */
export function toTelegramMarkdownV2(markdown: string): string {
  return renderMarkdown(markdown, TELEGRAM);
}

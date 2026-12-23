// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderMarkdown, type MarkdownDialect } from "../../render-markdown.js";

const pre = (text: string): string => `\`\`\`${text}\`\`\``;

/** WhatsApp's own formatting. It has no escape: an unmatched marker shows as it is. */
const WHATSAPP: MarkdownDialect = {
  strong: "*",
  em: "_",
  s: "~",
  bullet: "-",
  quote: "> ",
  escape: (text) => text,
  code: (text) => `\`${text}\``,
  pre,
  // No link syntax either, but WhatsApp makes a bare URL clickable.
  link: (label, url, plain) => (plain.trim() === url ? url : `${label} (${url})`),
  table: (header, _rule, rows) => pre([header, ...rows].join("\n")),
};

/** Convert standard Markdown (LLM output) to WhatsApp's native formatting. */
export function toWhatsAppText(markdown: string): string {
  return renderMarkdown(markdown, WHATSAPP);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderMarkdown, type MarkdownDialect } from "../../render-markdown.js";

/** Slack mrkdwn. @see https://api.slack.com/reference/surfaces/formatting */
const SLACK: MarkdownDialect = {
  strong: "*",
  em: "_",
  s: "~",
  bullet: "•",
  quote: ">",
  // Left as written, so an agent can still use Slack's own `<@user>` and `<url|label>`.
  escape: (text) => text,
  code: (text) => `\`${text}\``,
  // Slack shows a language tag as code, so it is dropped.
  pre: (text) => `\`\`\`${text}\`\`\``,
  // Slack does not format a label; `>` would end the link there.
  link: (_label, url, plain) =>
    `<${url}|${plain.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}>`,
  table: (header, rule, rows) => `\`\`\`\n${[header, rule, ...rows].join("\n")}\n\`\`\``,
};

/** Convert standard Markdown (LLM output) to Slack mrkdwn. */
export function toSlackMrkdwn(markdown: string): string {
  return renderMarkdown(markdown, SLACK);
}

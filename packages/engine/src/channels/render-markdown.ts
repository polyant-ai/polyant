// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Renders the Markdown a model writes in a messaging channel's own formatting.
 *
 * The parser says what is markup; everything else leaves as it was written:
 * indentation, single line breaks, blank lines and list numbers. So the block
 * markers are read back from the source lines, through the line numbers the
 * parser gives, instead of being laid out again.
 */

import MarkdownIt, { type Token } from "markdown-it";

/** How one channel writes each construct. */
export interface MarkdownDialect {
  /** Markers of bold, italic and strikethrough, the same at both ends. */
  strong: string;
  em: string;
  s: string;
  bullet: string;
  quote: string;
  /** Makes text literal, where the channel needs it. */
  escape(text: string): string;
  code(text: string): string;
  /** A code block; `text` has no final line break. */
  pre(text: string, language: string): string;
  /** `label` is already formatted, `plain` is the same without markup. */
  link(label: string, url: string, plain: string): string;
  /** A table laid out in columns, as text to show in a monospace font. */
  table(header: string, rule: string, rows: string[]): string;
}

const md = new MarkdownIt({ linkify: true }).disable([
  // Not markup in a chat message: indented text, a line above dashes, `[a]: b`, `&amp;`, `<https://…>`.
  "code", "lheading", "reference", "entity", "autolink",
]);
// The inline half of linkify stays: it keeps `_` and `*` inside a bare URL from being read as emphasis.
md.core.ruler.disable("linkify");
md.normalizeLink = (url) => url.replace(/[\s<>|]/g, encodeURIComponent);
md.normalizeLinkText = (text) => text;
// CommonMark leaves `**Note:**text` and most bold in Chinese or Japanese
// unformatted, because punctuation touches the marker. Only a space counts here.
// One `*` inside a word or a number (`3*4`, `10*20*30`) is not markup.
md.inline.State = class extends md.inline.State {
  override scanDelims(start: number, canSplitWord: boolean) {
    const run = super.scanDelims(start, canSplitWord);
    if (!canSplitWord) return run;
    const before = this.src[start - 1] ?? " ";
    const after = this.src[start + run.length] ?? " ";
    const insideWord = run.length === 1 && /[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(after);
    return { ...run, can_open: !insideWord && /\S/.test(after), can_close: !insideWord && /\S/.test(before) };
  }
};

/** The text of inline tokens, without any markup. */
function plainText(tokens: Token[]): string {
  return tokens.map((t) => (t.type.endsWith("break") ? " " : t.content)).join("");
}

/**
 * Formats inline tokens. `around` holds the markers already written before them.
 * Markers are written only when text follows, so none is ever empty, doubled,
 * or left open across a line break, where the channels stop reading it.
 */
function renderInline(tokens: Token[], dialect: MarkdownDialect, wanted: string[], around: string[] = []): string {
  const opened: string[] = [];
  let written = around;
  let out = "";
  const mark = (next: string[]) => {
    let same = 0;
    while (same < written.length && written[same] === next[same]) same++;
    out += written.slice(same).reverse().join("") + next.slice(same).join("");
    written = next;
  };

  tokens = tokens.filter((t) => t.markup !== "linkify" && (t.type !== "text" || t.content));
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "text") {
      mark(wanted);
      out += dialect.escape(token.content);
    } else if (token.type === "code_inline") {
      mark(wanted);
      out += dialect.code(token.content);
    } else if (token.type === "softbreak" || token.type === "hardbreak") {
      mark([]);
      out += "\n";
    } else if (token.type === "link_open" || token.type === "image") {
      const inner = (token.children ?? []).filter((t) => !t.type.startsWith("link_"));
      if (token.type === "link_open") while (tokens[++i].type !== "link_close") inner.push(tokens[i]);
      // A label is one line of text: no line break, image or link inside it.
      for (const t of inner) {
        if (t.type.endsWith("break")) t.content = " ";
        if (t.type.endsWith("break") || t.type === "image") t.type = "text";
      }
      const url = String(token.attrGet("href") ?? token.attrGet("src"));
      const plain = plainText(inner);
      mark(wanted);
      out += plain.trim()
        ? dialect.link(renderInline(inner, dialect, wanted, wanted), url, plain)
        : dialect.link(dialect.escape(url), url, url);
    } else if (token.nesting === 1) {
      const marker = dialect[token.tag as "strong" | "em" | "s"];
      // Bold inside italic is written as bold alone; a marker inside itself adds nothing.
      const skip = tokens[i + 1]?.type === "strong_open" || wanted.includes(marker);
      opened.push(skip ? "" : marker);
      if (!skip) wanted = [...wanted, marker];
    } else if (opened.pop()) {
      wanted = wanted.slice(0, -1);
    }
  }
  mark(around);
  return out;
}

/** Columns a string takes in a monospace font: an emoji takes two. */
function width(text: string): number {
  let columns = 0;
  for (const char of text) columns += char.codePointAt(0)! > 0xffff ? 2 : 1;
  return columns;
}

/** Formats the tokens of one table, which hold its cells row by row. */
function renderTable(tokens: Token[], dialect: MarkdownDialect): string {
  const rows: string[][] = [];
  for (const token of tokens) {
    if (token.type === "tr_open") rows.push([]);
    if (token.type === "inline") rows[rows.length - 1].push(plainText(token.children ?? []));
  }
  const widths = rows[0].map(() => 0);
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i], width(cell))));
  const line = (cells: string[]) =>
    cells.map((cell, i) => cell + " ".repeat(widths[i] - width(cell))).join("  ").trimEnd();
  const [header, ...body] = rows.map(line);
  return dialect.table(header, widths.map((w) => "-".repeat(w)).join("  "), body);
}

/** Rows with no `|---|` line, the rest of a table cut by the message splitter: the first one acts as header. */
function parseCutTable(text: string): Token[] | undefined {
  const lines = text.split("\n").filter((line) => !/^[\s|:-]+$/.test(line));
  if (lines.length === 0 || !lines.every((line) => /^\s*\|.*\|\s*$/.test(line))) return undefined;
  const columns = lines[0].split(/(?<!\\)\|/).length - 2;
  const tokens = md.parse([lines[0], "|" + "-|".repeat(columns), ...lines.slice(1)].join("\n"), {});
  return tokens[0]?.type === "table_open" ? tokens : undefined;
}

const LIST_MARKERS = /^[\s>]*((?:(?:[-*+]|\d+[.)])\s+)*)/;

/** Renders `markdown` in the formatting of `dialect`'s channel. */
export function renderMarkdown(markdown: string, dialect: MarkdownDialect): string {
  const source = markdown.replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  const out: string[] = [];
  let next = 0; // the first source line not written yet

  /** What a source line holds before its content: indentation, quote and list markers. */
  const markers = (text: string): string => {
    const quote = /^\s*> ?/.exec(text)?.[0] ?? "";
    const rest = text
      .slice(quote.length)
      .replace(/(\d+)[.)](?:\s+|$)|([-*+])(?:\s+|$)|\S/g, (other, number?: string, bullet?: string) => {
        if (number) return `${dialect.escape(`${number}.`)} `;
        return bullet ? `${dialect.bullet} ` : dialect.escape(other);
      });
    return (quote && dialect.quote) + rest;
  };
  /** Lines the parser gives no content for: blank ones, and markers with nothing after them. */
  const writeUpTo = (end: number) => {
    for (; next < end; next++) out.push(lines[next].trim() && markers(lines[next].trimEnd()));
  };

  const tokens = md.parse(source, {});
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.map) continue;
    const [start, end] = token.map;
    const block = (text: string) => out.push(markers(LIST_MARKERS.exec(lines[start])![1]) + text);

    if (token.type === "inline" && token.content) {
      writeUpTo(start);
      const heading = tokens[i - 1].type === "heading_open";
      const cutTable = heading ? undefined : parseCutTable(token.content);
      if (cutTable) {
        block(renderTable(cutTable, dialect));
      } else if (heading) {
        const before = lines[start].slice(0, lines[start].indexOf("#"));
        out.push(markers(before) + renderInline(token.children!, dialect, [dialect.strong]));
      } else {
        const content = token.content.split("\n");
        const text = renderInline(token.children!, dialect, []).split("\n");
        text.forEach((line, k) => {
          const raw = lines[start + k].trimEnd();
          out.push(markers(raw.slice(0, raw.length - content[k].replace(/^[ \t]+/, "").trimEnd().length)) + line);
        });
      }
    } else if (token.type === "fence") {
      writeUpTo(start);
      block(dialect.pre(token.content.replace(/\n$/, ""), token.info.trim().split(/\s/)[0]));
    } else if (token.type === "table_open") {
      writeUpTo(start);
      const first = i;
      while (tokens[i].type !== "table_close") i++;
      block(renderTable(tokens.slice(first, i), dialect));
    } else if (token.type === "hr") {
      writeUpTo(start);
    } else {
      continue;
    }
    next = end;
  }
  writeUpTo(lines.length);
  return out.join("\n");
}

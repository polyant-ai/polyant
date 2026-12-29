// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What the three channels send for the Markdown a model writes. Telegram is
 * read back by a small parser written from its documented MarkdownV2 rules,
 * because it refuses a whole message for one wrong escape.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toSlackMrkdwn } from "./adapters/slack/slack-mrkdwn.js";
import { toTelegramMarkdownV2 } from "./adapters/telegram/markdown-v2.js";
import { toWhatsAppText } from "./adapters/whatsapp/whatsapp-format.js";

/** Reads MarkdownV2 as Telegram does: the visible text, or an error where Telegram answers 400. */
function readMarkdownV2(source: string): string {
  let text = "";
  const open: string[] = [];
  const fail = (at: number, why: string): never => {
    throw new Error(`${why} at ${at}: ${JSON.stringify(source)}`);
  };
  /** Reads up to `end`, where only a backslash escapes and nothing else is special. */
  const readUntil = (from: number, end: string): number => {
    for (let i = from; i < source.length; i++) {
      if (source[i] === "\\") text += source[++i] ?? fail(i, "dangling escape");
      else if (source.startsWith(end, i)) return i + end.length;
      else if (source[i] === "`") fail(i, "bare backtick in code");
      else text += source[i];
    }
    return fail(from, `unclosed ${end}`);
  };
  for (let i = 0; i < source.length; ) {
    const char = source[i];
    const lineStart = i === 0 || source[i - 1] === "\n";
    if (char === "\\") {
      text += source[i + 1] ?? fail(i, "dangling escape");
      i += 2;
    } else if (source.startsWith("```", i)) {
      const language = /^[^\s`]*(?=\n)/.exec(source.slice(i + 3))?.[0] ?? "";
      i = readUntil(i + 3 + language.length, "```");
    } else if (char === "`") {
      i = readUntil(i + 1, "`");
    } else if (char === "_" && source[i + 1] === "_") {
      fail(i, "underline marker");
    } else if (char === "*" || char === "_" || char === "~") {
      if (open.at(-1) === char) open.pop();
      else if (open.includes(char)) fail(i, "crossed markers");
      else open.push(char);
      i++;
    } else if (char === "[") {
      if (open.includes("]")) fail(i, "nested link");
      open.push("]");
      i++;
    } else if (char === "]") {
      if (open.pop() !== "]" || source[i + 1] !== "(") fail(i, "stray ]");
      const before = text;
      i = i + 2;
      for (; source[i] !== ")"; i++) {
        if (i >= source.length) fail(i, "unclosed url");
        if (source[i] === "\\") i++;
      }
      text = before;
      i++;
    } else if (char === ">" && lineStart) {
      i++;
    } else if ("()~`>#+-=|{}.!".includes(char)) {
      fail(i, `unescaped ${char}`);
    } else {
      if (char === "\n" && open.length > 0) fail(i, "marker open across a line");
      text += char;
      i++;
    }
  }
  if (open.length > 0) fail(source.length, `unclosed ${open.join("")}`);
  return text;
}

describe("inline markup", () => {
  it.each([
    ["**[Docs](https://x.y/a)**", "*<https://x.y/a|Docs>*", "*Docs (https://x.y/a)*", "*[Docs](https://x.y/a)*"],
    ["**run `npm i` now**", "*run `npm i` now*", "*run `npm i` now*", "*run `npm i` now*"],
    ["__bold__ and _it_", "*bold* and _it_", "*bold* and _it_", "*bold* and _it_"],
    ["**a _b_ ~~c~~**", "*a _b_ ~c~*", "*a _b_ ~c~*", "*a _b_ ~c~*"],
    ["***both***", "*both*", "*both*", "*both*"],
    ["*a*_b_", "_ab_", "_ab_", "_ab_"],
    ["**Note:**text", "*Note:*text", "*Note:*text", "*Note:*text"],
    ["**「重点」**です", "*「重点」*です", "*「重点」*です", "*「重点」*です"],
    ["**two\nlines**", "*two*\n*lines*", "*two*\n*lines*", "*two*\n*lines*"],
    ["# A **b** `c`", "*A b `c`*", "*A b `c`*", "*A b `c`*"],
    ["2 * 3 * 4 ** 5", "2 * 3 * 4 ** 5", "2 * 3 * 4 ** 5", "2 \\* 3 \\* 4 \\*\\* 5"],
    ["Costa 3*4 e 5*6 euro", "Costa 3*4 e 5*6 euro", "Costa 3*4 e 5*6 euro", "Costa 3\\*4 e 5\\*6 euro"],
    ["misura 10*20*30 cm", "misura 10*20*30 cm", "misura 10*20*30 cm", "misura 10\\*20\\*30 cm"],
    ["AB*12*CD", "AB*12*CD", "AB*12*CD", "AB\\*12\\*CD"],
    ["(*word*)", "(_word_)", "(_word_)", "\\(_word_\\)"],
    ["*word*,", "_word_,", "_word_,", "_word_,"],
    ["**a**b", "*a*b", "*a*b", "*a*b"],
    ["**open and *unclosed", "**open and *unclosed", "**open and *unclosed", "\\*\\*open and \\*unclosed"],
    ["snake_case_name", "snake_case_name", "snake_case_name", "snake\\_case\\_name"],
    ["\\*literal\\*", "*literal*", "*literal*", "\\*literal\\*"],
    ["https://x.y/_a_/*b*", "https://x.y/_a_/*b*", "https://x.y/_a_/*b*", "https://x\\.y/\\_a\\_/\\*b\\*"],
    ["<b>hi</b> &amp; <@U1>", "<b>hi</b> &amp; <@U1>", "<b>hi</b> &amp; <@U1>", "<b\\>hi</b\\> &amp; <@U1\\>"],
  ])("%j", (markdown, slack, whatsapp, telegram) => {
    expect(toSlackMrkdwn(markdown)).toBe(slack);
    expect(toWhatsAppText(markdown)).toBe(whatsapp);
    expect(toTelegramMarkdownV2(markdown)).toBe(telegram);
  });
});

describe("links", () => {
  it.each([
    ["[a](https://x.y/f_(b))", "<https://x.y/f_(b)|a>", "a (https://x.y/f_(b))", "[a](https://x.y/f_(b\\))"],
    ["[R&D > **all**](https://x.y)", "<https://x.y|R&amp;D &gt; all>", "R&D > *all* (https://x.y)", "[R&D \\> *all*](https://x.y)"],
    ["![logo](https://x.y/l.png)", "<https://x.y/l.png|logo>", "logo (https://x.y/l.png)", "[logo](https://x.y/l.png)"],
    ["[![logo](https://x.y/l.png)](https://x.y)", "<https://x.y|logo>", "logo (https://x.y)", "[logo](https://x.y)"],
    ["![the [new *logo*](https://x.y)](https://x.y/l.png)", "<https://x.y/l.png|the new logo>", "the new _logo_ (https://x.y/l.png)", "[the new _logo_](https://x.y/l.png)"],
    ["**[two\nlines](https://x.y)**", "*<https://x.y|two lines>*", "*two lines (https://x.y)*", "*[two lines](https://x.y)*"],
    ["[](https://x.y)", "<https://x.y|https://x.y>", "https://x.y", "[https://x\\.y](https://x.y)"],
    ["[città](https://x.y/città)", "<https://x.y/città|città>", "città (https://x.y/città)", "[città](https://x.y/città)"],
    ["[x](see below)", "[x](see below)", "[x](see below)", "\\[x\\]\\(see below\\)"],
  ])("%j", (markdown, slack, whatsapp, telegram) => {
    expect(toSlackMrkdwn(markdown)).toBe(slack);
    expect(toWhatsAppText(markdown)).toBe(whatsapp);
    expect(toTelegramMarkdownV2(markdown)).toBe(telegram);
  });
});

describe("blocks", () => {
  it("keeps nested lists, their indentation and their numbers", () => {
    const markdown = "Steps:\n3. one\n   - sub **a**\n     more\n   - sub b\n\n4) two\n* star\n    + deep";
    expect(toWhatsAppText(markdown)).toBe("Steps:\n3. one\n   - sub *a*\n     more\n   - sub b\n\n4. two\n- star\n    - deep");
    expect(toTelegramMarkdownV2(markdown)).toBe(
      "Steps:\n3\\. one\n   • sub *a*\n     more\n   • sub b\n\n4\\. two\n• star\n    • deep",
    );
  });

  it("marks a quote only at the start of a line", () => {
    expect(toTelegramMarkdownV2("> a\n>\n> > b\n- > c")).toBe(">a\n>\n>\\> b\n• \\> c");
    expect(toWhatsAppText("> a\n>\n> - b")).toBe("> a\n> \n> - b");
  });

  it("escapes code for Telegram, and closes a block left open", () => {
    expect(toTelegramMarkdownV2("``a`b\\c``")).toBe("`a\\`b\\\\c`");
    expect(toTelegramMarkdownV2("```c++\nx = `a\\n`")).toBe("```c++\nx = \\`a\\\\n\\`\n```");
    expect(toTelegramMarkdownV2("1. run\n   ```\n   a\n     b\n   ```\n2. end")).toBe("1\\. run\n```\na\n  b\n```\n2\\. end");
  });

  it("strips the markup of table cells, which a monospace block shows as it is", () => {
    const markdown = "| a | b |\n|---|---|\n| **x** | [`y`](https://x.y) |\n\nend";
    expect(toSlackMrkdwn(markdown)).toBe("```\na  b\n-  -\nx  y\n```\n\nend");
    expect(toWhatsAppText(markdown)).toBe("```a  b\nx  y```\n\nend");
    expect(toTelegramMarkdownV2(markdown)).toBe("```\na  b\nx  y\n```\n\nend");
  });

  it("still shows as a table the rows the message splitter cut from their header", () => {
    expect(toWhatsAppText("| **x** | y |\n| long | z |")).toBe("```x     y\nlong  z```");
  });
});

describe("any input", () => {
  const plainLine = fc.stringMatching(/^ {0,6}(\p{L}[\p{L}\p{N} .,;:!?'"()$%/-]*[\p{L}\p{N}.])?$/u);

  it("keeps text without markup exactly as it is", () => {
    fc.assert(
      fc.property(fc.array(plainLine, { maxLength: 8 }), (plainLines) => {
        // A line of spaces is a blank line.
        const text = plainLines.map((line) => (line.trim() ? line : "")).join("\n");
        expect(toSlackMrkdwn(text)).toBe(text);
        expect(toWhatsAppText(text)).toBe(text);
        expect(readMarkdownV2(toTelegramMarkdownV2(text))).toBe(text);
      }),
      { numRuns: 500 },
    );
  });

  it("never gives Telegram a message it refuses", () => {
    const piece = fc.constantFrom(
      "**", "*", "_", "__", "~~", "~", "`", "```", "[", "](", ")", "!", "|", "|-|-|", "\n", "\n\n", "> ", "- ", "1. ", "# ",
      "  ", "    ", "\\", "<b>", "&lt;", "a", "b c", "https://x.y/_a", "[l](https://x.y/a_(b))", "| a | b |", "---", "😀", "é", "\t", "=",
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 30 }), (pieces) => {
        expect(() => readMarkdownV2(toTelegramMarkdownV2(pieces.join("")))).not.toThrow();
      }),
      { numRuns: 5000 },
    );
  });

  // The time of a converter that rescans the text at each marker grows with the
  // square of the length: 64 times for a text 8 times longer, against 8 for one
  // that reads it once. The growth is compared, not the seconds, which depend on
  // the machine; the faster of two runs leaves out most pauses.
  it.each(["[", "![", "[a](", "a`", "*a ", "~~a", "- a\n"])("does not slow down on a long run of %j", (unit) => {
    const time = (length: number) => {
      const text = unit.repeat(Math.ceil(length / unit.length));
      return Math.min(...[1, 2].map(() => {
        const start = performance.now();
        toTelegramMarkdownV2(text);
        return performance.now() - start;
      }));
    };
    const short = time(3_000);
    expect(time(24_000)).toBeLessThan(24 * short + 50);
  });
});

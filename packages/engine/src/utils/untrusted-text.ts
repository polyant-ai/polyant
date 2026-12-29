// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Putting somebody else's text into a prompt.
 *
 * A model cannot tell, inside the text it receives, what the operator wrote from
 * what a stranger wrote. The only thing that separates them is a boundary the
 * stranger cannot forge — which means a per-use random nonce in the tag, and the
 * closing tag scrubbed from the content as defence in depth.
 *
 * This discipline existed, correctly implemented, as two private functions in
 * `room/room-engine.ts` (see #84) — and nowhere else, so every later place that
 * interpolated untrusted text into a prompt did it plainly. Exported here so the
 * next author finds it instead of reinventing the plain version.
 *
 * Two shapes, because the threat differs:
 *
 * - `makeDelimiter` + `scrubClosing` for FREE TEXT of unknown shape (a webhook
 *   body, a fetched document): a nonce-tagged block, closing tag scrubbed.
 * - `singleLineValue` for a VALUE in a line-oriented block (`user_name: …`),
 *   where the whole attack is adding a line. No nonce needed — a value that
 *   cannot contain a newline or an angle bracket cannot open or close anything.
 */

export function makeDelimiter(tag: string, nonce: string): { open: string; close: string } {
  return { open: `<${tag}_${nonce}>`, close: `</${tag}_${nonce}>` };
}

export function scrubClosing(input: string, close: string): string {
  return input.split(close).join("[CLOSING-TAG-REMOVED]");
}

/**
 * Flatten an untrusted value for a `key: value` line.
 *
 * Newlines and carriage returns become spaces (the whole injection is the extra
 * line), and angle brackets are replaced so the value cannot close the block it
 * sits in or open a fake one. Long values are cut — a display name is a display
 * name.
 */
export function singleLineValue(value: string, maxLength = 200): string {
  const flat = value
    .replace(/[\r\n]+/g, " ")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength)}…` : flat;
}

/** The tags of the per-turn block the system prompt tells the model to trust (see `CONTEXT_TAGS_NOTE`). */
const CONTEXT_TAGS = ["context", "current_datetime", "channel_identity", "conversation_summary", "conversation_state"];

/** Letters of other scripts that read as the Latin ones of those names. */
const LOOK_ALIKES: Record<string, string> = {
  a: "\u0430\u03B1\u0251",
  c: "\u0441\u03F2",
  d: "\u0501",
  e: "\u0435\u04BD",
  h: "\u04BB",
  i: "\u0456\u03B9\u0131",
  l: "\u04CF",
  m: "\u043C",
  n: "\u0578\u057C",
  o: "\u043E\u03BF\u0585",
  r: "\u0433",
  s: "\u0455",
  t: "\u0442\u03C4",
  u: "\u057D\u03C5",
  v: "\u03BD\u0475",
  x: "\u0445\u03C7",
  y: "\u0443\u03B3",
};

/** Characters that draw nothing: a name split by them still reads as the name. */
const UNSEEN = String.raw`\p{Default_Ignorable_Code_Point}\p{Cf}\p{Mn}`;

/** One character of a tag name, in any of the ways it can be written. */
function letter(char: string): string {
  if (char === "_") return "[_\uFF3F]";
  // The fullwidth form sits at a fixed distance from the ASCII one.
  return `[${char}${String.fromCodePoint(char.charCodeAt(0) + 0xfee0)}${LOOK_ALIKES[char] ?? ""}]`;
}

const NAMES = CONTEXT_TAGS.map((tag) => [...tag].map(letter).join(`[${UNSEEN}]*`)).join("|");

const CONTEXT_TAG_OPENER = new RegExp(
  String.raw`<(?=[\s/\\\uFF0F\u2215${UNSEEN}]*(?:${NAMES})(?![\w.-]))`,
  "giu",
);

/**
 * Keep text the engine did not write from opening or closing one of those tags.
 * Only the `<` of such a tag changes, and the same input always gives the same
 * output, so a replayed turn stays byte for byte what the provider cached.
 */
export function neutralizeContextTags(text: string): string {
  return text.replace(CONTEXT_TAG_OPENER, "‹");
}

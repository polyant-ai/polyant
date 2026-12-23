// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { memo } from "react";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useI18n } from "@/lib/i18n/context";
import { rehypeStreamWords } from "@/lib/markdown/rehype-stream-words";

// Allow highlight.js class names on code/span elements
const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code ?? []), "className"],
    span: [...(defaultSchema.attributes?.span ?? []), "className"],
  },
};

interface MarkdownRendererProps {
  content: string;
  className?: string;
  /** The text is still streaming: its words fade in as they arrive. */
  streaming?: boolean;
  /** The text is end-user content: marked `data-private` (the default). Pass `false` for panel text such as skills or release notes. */
  private?: boolean;
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const { copy, copied } = useCopyToClipboard();

  return (
    <button
      onClick={() => void copy(text)}
      className="absolute right-2 top-2 rounded-sm bg-secondary p-1.5 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100"
      aria-label={t("playground.copyCode")}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/**
 * Defined once, outside the render: a component created inline is a new type on
 * every render, so React would throw away and rebuild every paragraph and list
 * each time the text grows. A streaming reply then replayed the fade of all its
 * words at every chunk, and the whole message blinked.
 */
const MARKDOWN_COMPONENTS: Components = {
  pre({ children, ...props }) {
    // Extract text content for copy button
    const codeElement = Array.isArray(children)
      ? children.find(
          (child) =>
            typeof child === "object" &&
            child !== null &&
            "type" in child &&
            child.type === "code",
        )
      : typeof children === "object" &&
          children !== null &&
          "type" in children &&
          children.type === "code"
        ? children
        : null;

    const codeText =
      codeElement &&
      typeof codeElement === "object" &&
      "props" in codeElement
        ? String(
            (codeElement as { props: { children?: unknown } }).props
              .children ?? "",
          )
        : "";

    return (
      <div className="group relative">
        <pre
          className="overflow-x-auto whitespace-pre-wrap break-words rounded-sm bg-current/10 p-4 text-xs"
          {...props}
        >
          {children}
        </pre>
        {codeText && <CopyButton text={codeText} />}
      </div>
    );
  },
  code({ className: codeClassName, children, ...props }) {
    const isInline = !codeClassName;
    if (isInline) {
      return (
        <code
          className="rounded-sm bg-current/10 px-1.5 py-0.5 text-xs font-medium"
          {...props}
        >
          {children}
        </code>
      );
    }
    return (
      <code className={codeClassName} {...props}>
        {children}
      </code>
    );
  },
  a({ href, children, ...props }) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        // The message's own colour, underlined, like every other link in the
        // panel: the lime accent as text reads at about 1.6:1 on the light bubble.
        className="underline underline-offset-4 hover:text-accent-strong"
        {...props}
      >
        {children}
      </a>
    );
  },
  table({ children, ...props }) {
    return (
      <div className="overflow-x-auto">
        <table
          className="w-full border-collapse text-sm"
          {...props}
        >
          {children}
        </table>
      </div>
    );
  },
  th({ children, ...props }) {
    return (
      <th
        className="border border-border bg-muted px-3 py-2 text-left text-xs font-semibold"
        {...props}
      >
        {children}
      </th>
    );
  },
  td({ children, ...props }) {
    return (
      <td className="border border-border px-3 py-2 text-xs" {...props}>
        {children}
      </td>
    );
  },
  ul({ children, ...props }) {
    return (
      <ul className="list-disc space-y-1 pl-4" {...props}>
        {children}
      </ul>
    );
  },
  ol({ children, ...props }) {
    return (
      <ol className="list-decimal space-y-1 pl-4" {...props}>
        {children}
      </ol>
    );
  },
  p({ children, ...props }) {
    return (
      <p className="leading-relaxed [&:not(:first-child)]:mt-3" {...props}>
        {children}
      </p>
    );
  },
  blockquote({ children, ...props }) {
    return (
      <blockquote
        className="border-l-2 border-border pl-4 text-muted-foreground italic"
        {...props}
      >
        {children}
      </blockquote>
    );
  },
};

type PluggableList = NonNullable<Options["rehypePlugins"]>;

const REMARK_PLUGINS: PluggableList = [remarkGfm];
const REHYPE_PLUGINS: PluggableList = [rehypeHighlight, [rehypeSanitize, sanitizeSchema]];
// Word spans are added after sanitizing, which would otherwise strip their class.
const REHYPE_PLUGINS_STREAMING: PluggableList = [...REHYPE_PLUGINS, rehypeStreamWords];

/**
 * Memoized: a streamed reply updates the message list at every chunk, and each
 * message already shown would parse and highlight its whole text again. Every
 * prop is a primitive, so comparing them is enough.
 */
export const MarkdownRenderer = memo(function MarkdownRenderer({ content, className, streaming = false, private: isPrivate = true }: MarkdownRendererProps) {
  return (
    // `data-private` marks the element that holds what an end user wrote or what identifies
    // them. Replay and analytics tools rely on it. It is a plain attribute: each deployment
    // decides what reads it.
    <div className={cn("prose-sm max-w-none", className)} data-private={isPrivate ? "" : undefined}>
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={streaming ? REHYPE_PLUGINS_STREAMING : REHYPE_PLUGINS}
      components={MARKDOWN_COMPONENTS}
    >
      {content}
    </ReactMarkdown>
    </div>
  );
});

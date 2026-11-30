// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

/**
 * JsonTree
 *
 * A JSON value laid out as a tree whose objects and arrays open and close with
 * a click on their key or its +/− toggle. Only the first level is shown open: a
 * turn's payload is several screens tall, and the reader goes looking for one
 * branch of it. A leaf value copies itself to the clipboard on click.
 *
 * `command` opens or closes every branch at once ("Espandi tutto" / "Comprimi
 * tutto"). A branch that mounts afterwards follows the last command, which is
 * what makes "expand all" reach the deepest levels: each opened branch mounts
 * its children, and they open in turn.
 */

import { createContext, useContext, useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useI18n } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";

type Composite = Record<string, unknown> | unknown[];

/** The last "open all" / "close all" given to a tree; `seq` changes with every click, so a repeat applies again. */
export interface JsonTreeCommand {
  mode: "expand" | "collapse";
  seq: number;
}

const TreeCommand = createContext<JsonTreeCommand | null>(null);

function isComposite(value: unknown): value is Composite {
  return value !== null && typeof value === "object";
}

function entriesOf(value: Composite): Array<[string, unknown]> {
  return Array.isArray(value) ? value.map((item, i) => [String(i), item]) : Object.entries(value);
}

function Scalar({ value }: { value: unknown }) {
  if (typeof value === "string") {
    return <span className="whitespace-pre-wrap break-words text-foreground">&quot;{value}&quot;</span>;
  }
  if (value === undefined) return <span className="text-muted-foreground">undefined</span>;
  return <span className="text-primary">{JSON.stringify(value)}</span>;
}

/** A leaf value that copies itself on click: a string as its bare text, anything else as JSON. */
function CopyableValue({ name, value }: { name: string; value: unknown }) {
  const { t } = useI18n();
  const { copy, copied } = useCopyToClipboard(1500);
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "undefined";
  const label = copied ? t("common.copied") : t("common.copy");
  return (
    <button
      type="button"
      title={label}
      aria-label={`${label} ${name}`}
      onClick={() => void copy(text)}
      className="group/value -mx-1 inline-flex min-w-0 items-start gap-1.5 rounded-sm px-1 text-left hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Scalar value={value} />
      {copied ? (
        <Check className="mt-0.5 size-3.5 shrink-0 text-success" />
      ) : (
        <Copy className="mt-0.5 size-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/value:opacity-100 group-focus-visible/value:opacity-100" />
      )}
    </button>
  );
}

/** An empty object or array, written as its literal. */
function Empty({ value }: { value: Composite }) {
  return <span className="text-muted-foreground">{Array.isArray(value) ? "[]" : "{}"}</span>;
}

function Node({ name, value }: { name: string; value: unknown }) {
  const command = useContext(TreeCommand);
  const [open, setOpen] = useState(command?.mode === "expand");
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- an explicit "open/close all" overrides each branch's own toggle
    if (command) setOpen(command.mode === "expand");
  }, [command]);
  const composite = isComposite(value);
  const empty = composite && entriesOf(value).length === 0;
  const keyClass = "shrink-0 font-semibold text-foreground";

  return (
    <li>
      {composite && !empty ? (
        // The key opens the branch as much as the toggle does: one button spans both.
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="-mx-1 flex items-start gap-1 rounded-sm px-1 text-left hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border bg-background text-xs leading-none text-muted-foreground"
          >
            {open ? "−" : "+"}
          </span>
          <span className={keyClass}>{name}</span>
        </button>
      ) : (
        <div className="flex items-start gap-1">
          <span className="size-4 shrink-0" />
          <span className={keyClass}>{name}:</span>
          <span className="min-w-0">{empty ? <Empty value={value} /> : <CopyableValue name={name} value={value} />}</span>
        </div>
      )}
      {composite && open && <Entries value={value} nested />}
    </li>
  );
}

function Entries({ value, nested = false }: { value: Composite; nested?: boolean }) {
  return (
    <ul className={cn("flex flex-col gap-0.5", nested && "ml-2 mt-0.5 border-l pl-3")}>
      {entriesOf(value).map(([key, item]) => (
        <Node key={key} name={key} value={item} />
      ))}
    </ul>
  );
}

/** Shows a turn's runtime payload, which carries what the end user wrote: marked `data-private`. */
export function JsonTree({
  value,
  className,
  command = null,
}: {
  value: unknown;
  className?: string;
  command?: JsonTreeCommand | null;
}) {
  return (
    <TreeCommand.Provider value={command}>
    <div className={cn("overflow-x-auto rounded-md border bg-muted/30 p-3 font-mono text-[13px] leading-relaxed", className)} data-private>
      {isComposite(value) && entriesOf(value).length > 0 ? (
        <Entries value={value} />
      ) : isComposite(value) ? (
        <Empty value={value} />
      ) : (
        <Scalar value={value} />
      )}
    </div>
    </TreeCommand.Provider>
  );
}

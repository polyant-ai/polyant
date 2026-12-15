// SPDX-License-Identifier: AGPL-3.0-or-later

"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Caps a list's box at the room left in the window, so the list scrolls inside
 * the box, its column headings stay in view and the page itself does not
 * scroll. The room is the window minus what sits above the box and what sits
 * below it (pagination, the page's padding), both measured.
 *
 * Only for a list that starts in the upper part of the window and has little
 * below it: anywhere else the box keeps no cap, since a box squeezed into a
 * strip of the window would be worse than the page scrolling.
 */
function useFillViewport(ref: React.RefObject<HTMLDivElement | null>, enabled: boolean) {
  React.useEffect(() => {
    const el = ref.current
    if (!enabled || !el) return
    const fit = () => {
      const top = el.getBoundingClientRect().top + window.scrollY
      const below = document.documentElement.scrollHeight - (top + el.offsetHeight)
      if (top > window.innerHeight * 0.6 || below > 240) {
        el.style.maxHeight = ""
        return
      }
      el.style.maxHeight = `${Math.max(320, window.innerHeight - top - below)}px`
    }
    fit()
    window.addEventListener("resize", fit)
    // What sits around the list (a notice, filters that wrap, pagination) can change after it mounts.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit)
    observer?.observe(document.body)
    return () => {
      window.removeEventListener("resize", fit)
      observer?.disconnect()
    }
  }, [ref, enabled])
}

/**
 * `flush`: the cells' text lines up with the headings and paragraphs around the
 * table — the cell padding moves into a negative margin, so a row's highlight
 * keeps its inset. For a list placed directly in a page's content; a table
 * inside a bordered or scrolling box keeps the default.
 *
 * `stickyHeader`: the list scrolls inside its own box, sized to the window, and
 * the column headings stay at its top. The page's own scroll cannot carry them:
 * the box scrolls sideways, and a sideways-scrolling box is where a sticky
 * heading sticks.
 */
function Table({
  className,
  flush = false,
  stickyHeader = false,
  ...props
}: React.ComponentProps<"table"> & { flush?: boolean; stickyHeader?: boolean }) {
  const containerRef = React.useRef<HTMLDivElement>(null)
  useFillViewport(containerRef, stickyHeader)
  return (
    <div
      ref={containerRef}
      data-slot="table-container"
      className={cn(
        "relative w-full overflow-x-auto",
        flush && "-mx-2 w-[calc(100%+1rem)]",
        stickyHeader && "overflow-y-auto [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10 [&_thead]:bg-background [&_thead]:shadow-[inset_0_-1px_0_var(--border)]",
      )}
    >
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-sm", className)}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "bg-muted/50 border-t font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "hover:bg-muted/50 data-[state=selected]:bg-muted border-b transition-colors",
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "text-foreground h-10 px-2 text-left align-middle font-medium whitespace-nowrap [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "p-2 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("text-muted-foreground mt-4 text-sm", className)}
      {...props}
    />
  )
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
}

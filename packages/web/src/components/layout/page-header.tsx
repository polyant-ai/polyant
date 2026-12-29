// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * What keeps a page's title block at the top while the rest of the page
 * scrolls: the document scrolls, so the block sticks to the viewport, right under the
 * top bar (`AppTopbar`). The
 * negative margins cancel the layout's `p-6` so the opaque background reaches
 * the edges and nothing scrolling beneath shows around it. Exported for the
 * pages that draw their own title block (an agent's) instead of `PageHeader`;
 * those also set `data-page-header="sticky"`, which `PageOutline` measures.
 */
export const STICKY_PAGE_TOP_CLASS =
  "sticky top-(--app-topbar-h) z-20 -mx-6 -mt-6 border-b bg-background px-6 pt-6 pb-4";

/**
 * The title block at the top of a page: h1, optional subtitle, optional actions
 * on the right. Render it once above a body that switches between loading and
 * content, so the heading does not jump when data arrives.
 *
 * It stays in view, with its actions (Save, period pickers), while the page
 * scrolls under it. `sticky={false}` only where the block is nested in a
 * smaller box it could not stick out of.
 */
export function PageHeader({
  title,
  actions,
  sticky = true,
}: {
  title: ReactNode;
  actions?: ReactNode;
  sticky?: boolean;
}) {
  // Wraps so actions wider than the room beside the title (the period picker on a
  // phone) move under it instead of pushing the page sideways.
  return (
    <div
      data-page-header={sticky ? "sticky" : undefined}
      className={cn("flex flex-wrap items-start justify-between gap-4", sticky && STICKY_PAGE_TOP_CLASS)}
    >
      <div className="min-w-0">
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
      </div>
      {actions && <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

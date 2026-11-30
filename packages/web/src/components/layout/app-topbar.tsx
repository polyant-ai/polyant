// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useEffect, useRef, type ReactNode } from "react";

/**
 * The bar across the top of every page (the header, and anything stacked with
 * it), held in view while the page scrolls.
 *
 * Its height is published as `--app-topbar-h` on the document, because the
 * page's own title block sticks right under it and what the bar holds can wrap
 * on a narrow screen: a fixed number would leave a gap or an overlap.
 */
export function AppTopbar({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const publish = () => root.style.setProperty("--app-topbar-h", `${el.offsetHeight}px`);
    publish();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--app-topbar-h");
    };
  }, []);
  return (
    <div ref={ref} className="sticky top-0 z-30 bg-background">
      {children}
    </div>
  );
}

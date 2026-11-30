// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useI18n } from "@/lib/i18n/context";
import { cn } from "@/lib/utils";

/**
 * A page's content with an index of its parts on the right ("On this page").
 *
 * A part is any element inside `children` carrying `data-outline="<its title>"`;
 * `data-outline-dirty` marks one with unsaved edits. The index reads them from
 * the DOM instead of taking a list, because a page's forms render their own
 * parts, some only after their data loads; a list kept beside them would drift
 * from what the page shows.
 */
export function OutlineLayout({ children, className }: { children: ReactNode; className?: string }) {
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <div className="flex items-start gap-12">
      <div ref={contentRef} className={cn("min-w-0 flex-1", className)}>
        {children}
      </div>
      <PageOutline contentRef={contentRef} />
    </div>
  );
}

interface Part {
  title: string;
  dirty: boolean;
}

/** Where the page's sticky title block ends once stuck: below it a part is in view. */
function stuckHeaderBottom(): number {
  const header = document.querySelector<HTMLElement>('[data-page-header="sticky"]');
  if (!header) return 0;
  return (parseFloat(getComputedStyle(header).top) || 0) + header.offsetHeight;
}

function PageOutline({ contentRef }: { contentRef: RefObject<HTMLDivElement | null> }) {
  const { t } = useI18n();
  const [parts, setParts] = useState<Part[]>([]);
  const [active, setActive] = useState(0);
  const [top, setTop] = useState(0);

  const elements = () =>
    Array.from(contentRef.current?.querySelectorAll<HTMLElement>("[data-outline]") ?? []);

  // Parts appear as their forms load; titles follow the language, dirty marks the edits.
  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const read = () => {
      const next = elements().map((el) => ({
        title: el.dataset.outline ?? "",
        dirty: el.dataset.outlineDirty !== undefined,
      }));
      setParts((prev) =>
        prev.length === next.length && prev.every((p, i) => p.title === next[i].title && p.dirty === next[i].dirty)
          ? prev
          : next,
      );
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-outline", "data-outline-dirty"],
    });
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `elements` reads the same ref
  }, [contentRef]);

  // The part being read is the last one whose top has passed under the title
  // block; scrolled to the bottom of the page it is the last part, however
  // short. A page that fits the window whole has not been scrolled: its first
  // part is the one being read, whatever the window's height.
  useEffect(() => {
    const update = () => {
      const bottom = stuckHeaderBottom();
      setTop(bottom + 32);
      const els = elements();
      if (els.length === 0) return;
      const scrolled = window.scrollY > 0;
      const atBottom = scrolled && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      if (atBottom) return setActive(els.length - 1);
      let index = 0;
      els.forEach((el, i) => {
        if (el.getBoundingClientRect().top <= bottom + 32) index = i;
      });
      setActive(index);
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `elements` reads the same ref
  }, [parts.length]);

  const jump = (index: number) => {
    const el = elements()[index];
    if (!el) return;
    const y = el.getBoundingClientRect().top + window.scrollY - stuckHeaderBottom() - 24;
    window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
  };

  if (parts.length < 2) return null;

  return (
    <nav aria-label={t("common.onThisPage")} className="sticky hidden w-56 shrink-0 xl:block" style={{ top }}>
      <p className="mb-3 text-xs font-medium text-muted-foreground">{t("common.onThisPage")}</p>
      <ul className="space-y-1 border-l">
        {parts.map((part, i) => (
          <li key={`${i}-${part.title}`}>
            <button
              type="button"
              aria-current={i === active ? "true" : undefined}
              onClick={() => jump(i)}
              className={cn(
                "-ml-px flex w-full items-center gap-2 border-l-2 py-1 pl-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                i === active
                  ? "border-primary font-medium text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="truncate">{part.title}</span>
              {part.dirty && (
                <span aria-label={t("prompts.modified")} className="size-1.5 shrink-0 rounded-full bg-accent" />
              )}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

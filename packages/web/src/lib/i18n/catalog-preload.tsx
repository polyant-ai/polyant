// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import type { ComponentType } from "react";
import dynamic from "next/dynamic";
import type { Locale } from "./types";

const Nothing = () => null;
const nothing = () => Nothing;

/**
 * On the server `next/dynamic` writes a preload for the chunks behind its
 * `import()` into the HTML, with their built names. These render nothing: they
 * are here for that preload. `I18nProvider` owns the load itself, so a failure
 * is ignored here, and `loading` keeps the wait in a boundary of its own.
 */
const PRELOADS: Record<Locale, ComponentType> = {
  en: dynamic(() => import("./locales/en.json").then(nothing, nothing), { loading: Nothing }),
  it: dynamic(() => import("./locales/it.json").then(nothing, nothing), { loading: Nothing }),
};

/**
 * Names the language's catalogue in the served HTML, so the browser downloads it
 * with the page's scripts instead of after they have run.
 */
export function CatalogPreload({ locale }: { locale: Locale }) {
  const Preload = PRELOADS[locale];
  return <Preload />;
}

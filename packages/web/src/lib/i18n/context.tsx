// SPDX-License-Identifier: AGPL-3.0-or-later

"use client";

import {
  createContext,
  use,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import type { Locale, TranslationKey } from "./types";
import { LOCALE_COOKIE, isLocale } from "./types";
import { catalogFor, loadCatalog } from "./catalogs";

/** Legacy storage of the choice, before it moved to a cookie the server can read. */
const LEGACY_STORAGE_KEY = "locale";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

function persistLocale(locale: Locale) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${LOCALE_COOKIE}=${locale}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
}

const pluralRules = new Map<Locale, Intl.PluralRules>();

/**
 * Looks a key up and fills its `{placeholders}`. Reads the locale's catalogue
 * once it has loaded (`I18nProvider` waits for it); before that a key reads as
 * itself.
 *
 * Plurals: when `params.count` is a number (or its string form) and the file also holds `<key>_one`
 * (or `_zero`, `_two`, `_few`, `_many` for locales that need them), the form the
 * locale's plural rules pick for that count is used. The plain key stays the
 * general form, so a string only needs a `_one` sibling where its singular reads
 * differently ("1 documento" against "{count} documenti").
 */
export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: Record<string, string | number>,
): string {
  const table = (catalogFor(locale) ?? {}) as Record<string, string>;
  let value: string | undefined;
  // `count` arrives as a number or, from older call sites, as its string form.
  const count = params?.count === undefined || params.count === "" ? Number.NaN : Number(params.count);
  if (Number.isFinite(count)) {
    let rules = pluralRules.get(locale);
    if (!rules) pluralRules.set(locale, (rules = new Intl.PluralRules(locale)));
    const category = rules.select(count);
    if (category !== "other") value = table[`${key}_${category}`];
  }
  value ??= table[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replaceAll(`{${k}}`, String(v));
    }
  }
  return value;
}

type TranslateFn = (
  key: TranslationKey,
  params?: Record<string, string | number>,
) => string;

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: TranslateFn;
}

const I18nContext = createContext<I18nContextValue | null>(null);

const RETRY_DELAYS_MS = [250, 1_000, 3_000, 10_000];
const firstLoads = new Map<Locale, Promise<unknown>>();

/**
 * The catalogue the first render waits for. The provider sits at the root of the
 * page with no boundary above it, so a failed download would fail the page: it
 * is tried again, with the server's HTML on screen meanwhile, once after each
 * delay. A catalogue still missing after the last one (its chunk is gone) fails
 * the page, so the error page says so instead of an inert page saying nothing.
 *
 * The load stays once settled. React requires the render that completes a
 * component that suspended in `use()` to call `use()` again, and that render can
 * start over after the catalogue has arrived: it reads the same settled load. A
 * load that gave up fails that render the same way, instead of starting over.
 */
function firstCatalog(locale: Locale): Promise<unknown> {
  let load = firstLoads.get(locale);
  if (!load) {
    load = (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await loadCatalog(locale);
        } catch (err) {
          if (attempt >= RETRY_DELAYS_MS.length) throw err;
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
        }
      }
    })();
    firstLoads.set(locale, load);
  }
  return load;
}

/**
 * `initialLocale` is resolved on the server (cookie, then Accept-Language), so
 * the first render already speaks the right language. Only that language's
 * catalogue is downloaded: the provider waits for it (the server's HTML stays on
 * screen meanwhile), and a change of language takes effect once the other
 * catalogue has arrived, so no screen ever shows bare keys.
 */
export function I18nProvider({
  initialLocale,
  children,
}: {
  initialLocale: Locale;
  children: ReactNode;
}) {
  // The wait lives in a component with no other hooks. Once a load has started,
  // every render reads it, also after the catalogue has arrived (see
  // `firstCatalog`); a catalogue already in the page needs no load.
  const load = firstLoads.get(initialLocale) ?? (catalogFor(initialLocale) ? undefined : firstCatalog(initialLocale));
  if (load) use(load);
  return <LocaleProvider initialLocale={initialLocale}>{children}</LocaleProvider>;
}

function LocaleProvider({
  initialLocale,
  children,
}: {
  initialLocale: Locale;
  children: ReactNode;
}) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);
  // The last language asked for: a slower catalogue must not undo a later choice.
  const requested = useRef(locale);
  // The language on screen, for a message about a change that did not happen.
  const shown = useRef(locale);
  useEffect(() => {
    shown.current = locale;
  }, [locale]);

  const setLocale = useCallback((newLocale: Locale) => {
    requested.current = newLocale;
    const apply = () => {
      if (requested.current !== newLocale) return;
      setLocaleState(newLocale);
      persistLocale(newLocale);
    };
    // A catalogue that fails to load (a deploy removed the old chunks, the
    // connection dropped) leaves the current language and says so in it;
    // asking again retries.
    const fail = () => {
      if (requested.current !== newLocale) return;
      requested.current = shown.current;
      toast.error(translate(shown.current, "common.languageLoadFailed"));
    };
    if (catalogFor(newLocale)) apply();
    else loadCatalog(newLocale).then(apply, fail);
  }, []);

  useEffect(() => {
    // One-time move of a choice stored before the cookie existed.
    try {
      const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacy === null) return;
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      if (isLocale(legacy)) setLocale(legacy);
    } catch {
      // Storage unavailable: nothing to migrate.
    }
  }, [setLocale]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const t: TranslateFn = useCallback(
    (key, params) => translate(locale, key, params),
    [locale],
  );

  return (
    <I18nContext.Provider value={{ locale, setLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}

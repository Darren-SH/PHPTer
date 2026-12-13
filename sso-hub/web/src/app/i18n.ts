import { Pipe, PipeTransform, signal } from '@angular/core';
import enGB from '../lang/en-GB.json';
import enUS from '../lang/en-US.json';

/** Supported locales (BCP 47). Each one has a file in src/lang/. */
export const LOCALES = ['en-GB', 'en-US'] as const;
export type Locale = (typeof LOCALES)[number];

/** The default locale, and the fallback for any key missing from another locale. */
export const DEFAULT_LOCALE: Locale = 'en-GB';

type Catalogue = Readonly<Record<string, string>>;

const catalogues: Readonly<Record<Locale, Catalogue>> = {
  'en-GB': enGB,
  'en-US': enUS,
};

const STORAGE_KEY = 'phpter.locale';

function isLocale(value: string | null | undefined): value is Locale {
  return value !== null && value !== undefined && (LOCALES as readonly string[]).includes(value);
}

/** The saved choice, else the browser language, else en-GB. */
function startingLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (isLocale(saved)) {
      return saved;
    }
  } catch {
    // Storage can be blocked; fall through to the browser language.
  }
  const browser = typeof navigator === 'undefined' ? '' : navigator.language;
  return browser.toLowerCase() === 'en-us' ? 'en-US' : DEFAULT_LOCALE;
}

/** The locale in use. Reading it in a template makes the view update when it changes. */
export const locale = signal<Locale>(startingLocale());

/** Switches the whole app to another locale and remembers the choice on this device. */
export function setLocale(next: Locale): void {
  locale.set(next);
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Storage can be blocked; the choice then lasts for this page only.
  }
}

/**
 * Text for a key in the current locale. `{name}` in the text is replaced by params.name.
 * A missing key returns the key itself, so a gap shows up on screen instead of failing silently.
 */
export function t(key: string, params?: Readonly<Record<string, string | number>>): string {
  const text = catalogues[locale()][key] ?? catalogues[DEFAULT_LOCALE][key] ?? key;
  if (!params) {
    return text;
  }

  return text.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];

    return value === undefined ? match : String(value);
  });
}

/** Use in templates as {{ 'login.heading' | t }} or {{ 'retry' | t: { seconds: 30 } }}. */
@Pipe({ name: 't', pure: false })
export class TranslatePipe implements PipeTransform {
  transform(key: string, params?: Readonly<Record<string, string | number>>): string {
    return t(key, params);
  }
}

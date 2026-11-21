/**
 * Localization runtime.
 *
 * Each locale is a static page under its own subfolder (/, /es/, /pt/, …) with
 * the UI strings already rendered into the markup and its dictionary inlined as
 * JSON — so first paint needs no fetch and crawlers see real translated text.
 * This module covers what the static build can't: strings for DOM built at
 * runtime, and an optional in-page language override the user has chosen before.
 */

export const SUPPORTED = ['en', 'es', 'pt', 'fr', 'hi', 'id', 'ar'];
export const DEFAULT_LOCALE = 'en';

/** Right-to-left locales, for when the set grows beyond these four. */
const RTL = new Set(['ar', 'he', 'fa', 'ur']);

const INTERPOLATION_RE = /\{(\w+)\}/g;

/** Locale from the URL subfolder: /es/… -> 'es', / -> 'en'. */
export function localeFromPath(pathname = window.location.pathname) {
  const first = pathname.split('/').filter(Boolean)[0];
  return first && SUPPORTED.includes(first) ? first : DEFAULT_LOCALE;
}

/** Path to the same page in another locale, preserving the trailing segment. */
export function pathForLocale(locale, pathname = window.location.pathname) {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length && SUPPORTED.includes(segments[0])) segments.shift();
  const rest = segments.join('/');
  const prefix = locale === DEFAULT_LOCALE ? '/' : `/${locale}/`;
  return rest ? `${prefix}${rest}` : prefix;
}

function readInlineDict() {
  const node = document.getElementById('i18n-dict');
  if (!node) return {};
  try {
    const parsed = JSON.parse(node.textContent);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export const pageLocale = localeFromPath();

let active = pageLocale;
let dict = readInlineDict();
const cache = new Map([[pageLocale, dict]]);

export function currentLocale() {
  return active;
}

/**
 * Translate a key, with plural selection and locale number formatting.
 *
 * A dictionary value may be a string, or an object of CLDR plural categories
 * ({ one, other, … }) chosen by `vars.count` — Arabic needs six of them, English
 * two, Indonesian one, and hardcoding "{count} items" gets all of them wrong.
 * Numeric vars are formatted for the locale, so callers pass raw numbers.
 */
export function t(key, vars) {
  let raw = Object.hasOwn(dict, key) ? dict[key] : key;

  if (raw !== null && typeof raw === 'object') {
    raw = selectPlural(raw, vars?.count);
  }
  if (!vars) return raw;

  return raw.replace(INTERPOLATION_RE, (match, name) => {
    if (!Object.hasOwn(vars, name)) return match;
    const value = vars[name];
    return typeof value === 'number' ? formatNumber(value) : String(value);
  });
}

function selectPlural(forms, count) {
  if (typeof count !== 'number' || !Number.isFinite(count)) {
    return forms.other ?? Object.values(forms)[0] ?? '';
  }
  const category = pluralRules().select(Math.abs(count));
  return forms[category] ?? forms.other ?? Object.values(forms)[0] ?? '';
}

let rules = null;
let rulesLocale = '';

function pluralRules() {
  if (!rules || rulesLocale !== active) {
    rules = new Intl.PluralRules(active);
    rulesLocale = active;
  }
  return rules;
}

/**
 * Inject translations into a subtree.
 *
 * - `data-i18n`      -> element text
 * - `data-i18n-attr` -> comma-separated attributes, e.g. "placeholder:key,title:key"
 *
 * Text is written with textContent, never innerHTML, so a dictionary can never
 * inject markup.
 */
export function applyTranslations(root = document) {
  const scope = root instanceof Element || root instanceof DocumentFragment ? root : document;

  for (const el of scope.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  }

  for (const el of scope.querySelectorAll('[data-i18n-attr]')) {
    const spec = el.getAttribute('data-i18n-attr') || '';
    for (const pair of spec.split(',')) {
      const [attr, key] = pair.split(':').map((s) => s && s.trim());
      if (attr && key) el.setAttribute(attr, t(key));
    }
  }
}

async function loadDict(locale) {
  if (cache.has(locale)) return cache.get(locale);
  // Resolved against this module's own URL, so it works from any page depth.
  const url = new URL(`../i18n/${locale}.json`, import.meta.url);
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok) throw new Error(`Dictionary ${locale} failed: ${response.status}`);
  const data = await response.json();
  cache.set(locale, data);
  return data;
}

/**
 * Switch language in place. Used only for a stored override; the visible language
 * picker navigates to the locale's own URL instead, so each language keeps a
 * canonical, crawlable address.
 */
export async function setLanguage(locale) {
  if (!SUPPORTED.includes(locale) || locale === active) return false;
  const loaded = await loadDict(locale);
  dict = loaded;
  active = locale;
  document.documentElement.lang = locale;
  document.documentElement.dir = RTL.has(locale) ? 'rtl' : 'ltr';
  applyTranslations(document);
  return true;
}

/**
 * Locale-aware number formatting.
 *
 * Latin digits are forced: these numbers are compared against what a platform's
 * own composer shows, and every composer counts in Latin digits.
 */
let numberFormat = makeNumberFormat(pageLocale);
let numberFormatLocale = pageLocale;

function makeNumberFormat(locale) {
  return new Intl.NumberFormat(`${locale}-u-nu-latn`);
}

export function formatNumber(n) {
  if (numberFormatLocale !== active) {
    numberFormat = makeNumberFormat(active);
    numberFormatLocale = active;
  }
  return numberFormat.format(n);
}

/**
 * Signed percentage, e.g. -12.4%.
 *
 * Intl emits the direction marks that keep the sign on the correct side of the
 * digits in RTL; hand-concatenating "−" renders as "12.4%-" in Arabic.
 */
export function formatPercent(value, fractionDigits = 1) {
  return new Intl.NumberFormat(`${active}-u-nu-latn`, {
    style: 'percent',
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
    signDisplay: 'exceptZero',
  }).format(value);
}

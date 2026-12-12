/** Rendering helpers shared by the page and landing-page builders. */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DICT_DIR = path.join(ROOT, 'assets', 'i18n');

/**
 * Cache-busting query for the stylesheet.
 *
 * The filename is not hashed, so without this a returning visitor keeps a
 * year-old CSS after a deploy. The query changes whenever the bytes do, which
 * is what lets `_headers` cache it as immutable.
 */
export async function cssVersion() {
  try {
    const css = await readFile(path.join(ROOT, 'assets', 'css', 'app.css'));
    return `?v=${createHash('sha256').update(css).digest('hex').slice(0, 8)}`;
  } catch {
    // CSS not built yet (first run): ship an unversioned link rather than fail.
    return '';
  }
}

/** Escape for HTML text and double-quoted attributes. */
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Escape JSON for embedding in a <script> block: only `<` can break out. */
export function escapeJsonForScript(json) {
  return json
    .replaceAll('<', '\\u003c')
    .replaceAll(' ', '\\u2028')
    .replaceAll(' ', '\\u2029');
}

export async function loadDictionary(code) {
  return JSON.parse(await readFile(path.join(DICT_DIR, `${code}.json`), 'utf8'));
}

/**
 * Replace every {{t.some.key}} token with its escaped translation.
 *
 * Throws on a missing key, and on a plural key, which needs a count at runtime
 * and therefore cannot be baked into static markup.
 */
export function applyTranslationTokens(html, dict, localeCode) {
  const missing = new Set();
  const plural = new Set();

  const out = html.replace(/\{\{t\.([A-Za-z0-9_.]+)\}\}/g, (_match, key) => {
    if (!Object.hasOwn(dict, key)) {
      missing.add(key);
      return '';
    }
    if (typeof dict[key] !== 'string') {
      plural.add(key);
      return '';
    }
    return escapeHtml(dict[key]);
  });

  if (missing.size) throw new Error(`[${localeCode}] missing dictionary keys: ${[...missing].join(', ')}`);
  if (plural.size) throw new Error(`[${localeCode}] plural keys used in static markup: ${[...plural].join(', ')}`);
  return out;
}

/** Fill a translation string's {placeholders}. Values are escaped. */
export function fill(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (match, name) =>
    Object.hasOwn(vars, name) ? escapeHtml(vars[name]) : match,
  );
}

/** Same as fill(), but for values going into an attribute or <title>. */
export function fillPlain(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (match, name) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
}

/**
 * hreflang link tags.
 * `entries` is [{ code, url }]; `defaultUrl` becomes the x-default.
 */
export function hreflangTags(entries, defaultUrl) {
  const lines = entries.map(
    (entry) => `    <link rel="alternate" hreflang="${entry.code}" href="${escapeHtml(entry.url)}" />`,
  );
  lines.push(`    <link rel="alternate" hreflang="x-default" href="${escapeHtml(defaultUrl)}" />`);
  return lines.join('\n');
}

const CURRENT_LANG_CLASSES =
  'rounded-lg px-2 py-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300';
const OTHER_LANG_CLASSES =
  'rounded-lg px-2 py-1.5 text-xs font-medium text-ink-500 hover:bg-ink-100 hover:text-ink-800 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100';

/**
 * Language switcher links.
 * `targets` is [{ locale, href }]; the current locale gets aria-current.
 */
export function langLinks(targets, currentCode) {
  return targets
    .map(({ locale, href }) => {
      const isCurrent = locale.code === currentCode;
      return [
        `          <a href="${escapeHtml(href)}"`,
        `hreflang="${locale.code}"`,
        `lang="${locale.code}"`,
        `data-lang-link="${locale.code}"`,
        isCurrent ? 'aria-current="page"' : '',
        `class="${isCurrent ? CURRENT_LANG_CLASSES : OTHER_LANG_CLASSES}"`,
        `>${escapeHtml(locale.code.toUpperCase())}<span class="sr-only"> — ${escapeHtml(locale.label)}</span></a>`,
      ]
        .filter(Boolean)
        .join(' ');
    })
    .join('\n');
}

/** Fail the build rather than ship a page with an unresolved token. */
export function assertNoTokensLeft(html, label) {
  const leftover = html.match(/\{\{[A-Z_]+\}\}/g);
  if (leftover) {
    throw new Error(`[${label}] unreplaced tokens: ${[...new Set(leftover)].join(', ')}`);
  }
}

/**
 * SHA-256 of every executable inline script in a template, for the CSP
 * allowlist.
 *
 * Every template must be hashed, not just the home page: the landing pages
 * carry their own copies of these scripts, and omitting them blocks the theme
 * switch on every one of those URLs with nothing but a console warning.
 *
 * ## Line endings, which are not a detail here
 *
 * The hash is taken over **LF-normalised** text, because that is what the
 * browser hashes. An HTML parser rewrites every CRLF and lone CR to LF before
 * the script ever becomes a token, so a CSP hash computed over the bytes on
 * disk matches only when those bytes already use LF.
 *
 * On Windows the templates are checked out with CRLF, the rendered pages
 * inherit them, and the build then allowlists a hash of something no browser
 * will ever compute. Every inline script on the site is blocked, the theme
 * flashes and the copyright year stops updating — and the only evidence is a
 * console message on a page nobody is watching. It is silent, it is total, and
 * it depends on which machine ran the build.
 */
export function inlineScriptHashes(html) {
  const hashes = new Set();
  // Commented-out snippets (the analytics block) must not be allowlisted.
  const live = html.replace(/<!--[\s\S]*?-->/g, '');
  const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g;
  for (const match of live.matchAll(re)) {
    // JSON-LD and the inlined dictionary are data blocks, not executable code.
    if (/type\s*=\s*["'](application\/(ld\+json|json))["']/.test(match[1])) continue;
    const source = match[2].replace(/\r\n?/g, '\n');
    hashes.add(`sha256-${createHash('sha256').update(source, 'utf8').digest('base64')}`);
  }
  return [...hashes];
}

/**
 * Where a search result stops showing the rest of the line.
 *
 * Neither number is a ranking rule and nothing is penalised for passing them —
 * they are the width of the box Google draws. What they cost is the part of
 * the line that gets cut, and on a page whose topic is already a sentence
 * ("why can't I edit text in my PDF?") the part being cut is the whole of the
 * value proposition, leaving a title that trails off for no gain.
 */
export const TITLE_BUDGET = 60;
export const DESCRIPTION_BUDGET = 160;

/**
 * The most informative candidate that fits, in the order given.
 *
 * Candidates run longest-first, so a short topic keeps the full line and a
 * long one drops to a shorter form rather than being cut by the search engine
 * at whatever character it happens to reach. The last candidate is used even
 * when it is over budget: a topic name on its own cannot be shortened here,
 * and it is the one part of the line that has to survive, because it is what
 * somebody searched for.
 *
 * Lengths are measured on the text, before HTML escaping — `&#39;` is five
 * characters in the file and one on the screen, and it is the screen that has
 * the limit.
 */
export function withinBudget(candidates, budget) {
  const usable = (candidates ?? []).filter((text) => typeof text === 'string' && text.trim().length > 0);
  return usable.find((text) => text.length <= budget) ?? usable[usable.length - 1] ?? '';
}

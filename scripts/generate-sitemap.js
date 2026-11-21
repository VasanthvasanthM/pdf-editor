/**
 * Generates sitemap.xml and robots.txt for Cloudflare Pages.
 *
 * URLs are discovered by walking the built output for index.html files rather
 * than from a hardcoded list, so the sitemap is structurally incapable of
 * advertising a page that 404s.
 *
 * Translations are grouped by a logical key rather than by path, because
 * localized slugs differ (/instagram-character-limits/ vs
 * /es/limites-de-caracteres-instagram/) yet must still declare each other as
 * hreflang alternates.
 *
 *   node scripts/generate-sitemap.js
 */

import { readdir, stat, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { LOCALES, DEFAULT_LOCALE, SITE_URL, USING_PLACEHOLDER_URL, ADSENSE_ID } from './site.config.js';
import { allLandingPages } from './landing-pages.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Source and tooling directories, never deployed output. */
const SKIP_DIRS = new Set(['node_modules', 'src', 'scripts', 'docs', 'marketing', 'assets', '.git', '.wrangler']);

const LOCALE_BY_DIR = new Map(LOCALES.filter((l) => l.dir).map((l) => [l.dir, l]));
const DEFAULT = LOCALES.find((l) => l.code === DEFAULT_LOCALE);

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function absoluteUrl(urlPath) {
  return urlPath ? `${SITE_URL}/${urlPath}/` : `${SITE_URL}/`;
}

/** Every directory containing an index.html, as a '/'-joined relative path. */
async function findPages(dir = ROOT, prefix = '') {
  const found = [];
  const entries = await readdir(dir, { withFileTypes: true });

  if (entries.some((e) => e.isFile() && e.name === 'index.html')) found.push(prefix);

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    found.push(...(await findPages(path.join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name)));
  }
  return found;
}

async function lastModified(urlPath) {
  const info = await stat(path.join(ROOT, urlPath, 'index.html'));
  return info.mtime.toISOString().slice(0, 10);
}

/**
 * urlPath -> { key, locale }.
 *
 * Built from the generators that own each page, with a path-based fallback so a
 * hand-added page still lands in the sitemap.
 */
function buildPageIndex() {
  const index = new Map();

  for (const locale of LOCALES) {
    index.set(locale.dir, { key: 'home', locale });
  }
  for (const page of allLandingPages()) {
    index.set(page.urlPath, { key: page.key, locale: page.locale });
  }
  return index;
}

function inferFromPath(urlPath) {
  const segments = urlPath ? urlPath.split('/') : [];
  const locale = LOCALE_BY_DIR.get(segments[0]);
  if (locale) return { key: `path:${segments.slice(1).join('/')}`, locale };
  return { key: `path:${segments.join('/')}`, locale: DEFAULT };
}

function urlEntry(entry, group) {
  const lines = [
    '  <url>',
    `    <loc>${escapeXml(absoluteUrl(entry.urlPath))}</loc>`,
    `    <lastmod>${entry.lastmod}</lastmod>`,
  ];

  for (const alt of group) {
    lines.push(
      `    <xhtml:link rel="alternate" hreflang="${alt.locale.code}" href="${escapeXml(absoluteUrl(alt.urlPath))}" />`,
    );
  }
  const fallback = group.find((a) => a.locale.code === DEFAULT_LOCALE);
  if (fallback) {
    lines.push(
      `    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(absoluteUrl(fallback.urlPath))}" />`,
    );
  }

  lines.push('  </url>');
  return lines.join('\n');
}

async function main() {
  if (USING_PLACEHOLDER_URL) {
    console.warn(
      `! SITE_URL is not set — the sitemap will list ${SITE_URL} URLs.\n` +
        '  Set SITE_URL to your real domain before submitting to Search Console.',
    );
  }

  const index = buildPageIndex();
  const found = await findPages();

  const groups = new Map();
  for (const urlPath of found) {
    const meta = index.get(urlPath) ?? inferFromPath(urlPath);
    const lastmod = await lastModified(urlPath);
    if (!groups.has(meta.key)) groups.set(meta.key, []);
    groups.get(meta.key).push({ urlPath, locale: meta.locale, lastmod });
  }

  // Home first, then landing pages alphabetically, for a readable sitemap.
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === 'home') return -1;
    if (b === 'home') return 1;
    return a.localeCompare(b);
  });

  const entries = [];
  for (const key of keys) {
    const group = groups.get(key).sort((a, b) => LOCALES.indexOf(a.locale) - LOCALES.indexOf(b.locale));
    for (const entry of group) entries.push(urlEntry(entry, group));
  }

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    '        xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...entries,
    '</urlset>',
    '',
  ].join('\n');
  await writeFile(path.join(ROOT, 'sitemap.xml'), xml, 'utf8');

  const robots = ['User-agent: *', 'Allow: /', '', `Sitemap: ${SITE_URL}/sitemap.xml`, ''].join('\n');
  await writeFile(path.join(ROOT, 'robots.txt'), robots, 'utf8');

  // ads.txt proves to advertisers that these slots are ours to sell. Missing,
  // the inventory is treated as unauthorised and most demand will not bid on
  // it — the adverts still appear, they just earn less, with nothing in any
  // log to say why. Removed when no publisher id is configured, so a stale
  // file cannot outlive the account it names.
  const adsTxtPath = path.join(ROOT, 'ads.txt');
  if (ADSENSE_ID) {
    const publisher = ADSENSE_ID.replace(/^ca-/, '');
    await writeFile(
      adsTxtPath,
      `google.com, ${publisher}, DIRECT, f08c47fec0942fa0\n`,
      'utf8',
    );
  } else {
    await rm(adsTxtPath, { force: true });
  }

  const orphans = keys.filter((k) => k.startsWith('path:') && k !== 'path:');
  console.log(`sitemap.xml: ${entries.length} URLs across ${groups.size} page groups`);
  console.log(`  home: ${groups.get('home')?.length ?? 0} locales`);
  console.log(`  topic pages: ${keys.filter((k) => k.startsWith('topic:')).length}`);
  if (orphans.length) console.log(`  ungrouped paths: ${orphans.join(', ')}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});

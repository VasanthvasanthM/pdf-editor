#!/usr/bin/env node
/**
 * Builds Privacy, Terms, About and Contact in every locale.
 *
 * ## Why this project gets its own template
 *
 * The newer projects in this family render their legal pages through
 * `landing.html`, which already emits the header, footer, language switcher
 * and every meta tag. This project's landing template is built around a topic
 * page — it wants {{TOPIC_NAME}}, {{FACTS}}, {{EXAMPLE}} — and a privacy
 * policy has none of those. Feeding it blanks would produce a page shaped like
 * a landing page with the middle cut out.
 *
 * `src/legal.template.html` is therefore its own thing: small, self-contained,
 * and carrying only what a policy page needs. It still uses the site's own
 * stylesheet, so it looks like the rest of the site rather than a bare
 * document.
 *
 * ## Why all seven locales
 *
 * So that a visitor reading the site in Hindi is not dropped into English to
 * find out what happens to their data, and so the language switcher in the
 * footer has somewhere to go from every page.
 */

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { LOCALES, DEFAULT_LOCALE, SITE_URL, GA4_ID, ADSENSE_ID, ga4Snippet } from './site.config.js';
import { LEGAL, LEGAL_PAGES, PUBLISHER } from './legal-content.js';
import { escapeHtml, escapeJsonForScript, fill, hreflangTags, assertNoTokensLeft } from './render-utils.js';

import { pageGraph, preconnectTags } from './seo.js';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');

const localeDir = (locale) => (locale.code === DEFAULT_LOCALE ? '' : locale.code);

function urlPathFor(slug, locale) {
  const dir = localeDir(locale);
  return dir ? `${dir}/${slug}` : slug;
}

function absoluteUrl(urlPath) {
  return urlPath ? `${SITE_URL}/${urlPath}/` : `${SITE_URL}/`;
}

async function cssVersion() {
  try {
    const css = await readFile(path.join(ROOT, 'assets', 'css', 'app.css'));
    return createHash('sha256').update(css).digest('hex').slice(0, 8);
  } catch {
    return 'dev';
  }
}

function substitute(text, { dict, locale }) {
  const doc = LEGAL[locale.code];
  return text
    .replaceAll('{site}', dict['app.name'])
    .replaceAll('{publisher}', PUBLISHER.name)
    .replaceAll('{email}', PUBLISHER.email)
    .replaceAll('{location}', PUBLISHER.location)
    .replaceAll('{country}', PUBLISHER.country)
    .replaceAll('{forum}', PUBLISHER.forum)
    .replaceAll('{intro}', dict['meta.description'] ?? dict['app.name'])
    .replaceAll('{analytics}', GA4_ID ? doc.privacy.analyticsOn : doc.privacy.analyticsOff)
    .replaceAll('{advertising}', ADSENSE_ID ? doc.privacy.adsOn : doc.privacy.adsOff)
    .replaceAll('{funding}', ADSENSE_ID ? doc.about.fundingAds : doc.about.fundingFree);
}

function renderSections(sections, context) {
  return sections
    .map(([heading, body]) => [
      `      <h2>${escapeHtml(substitute(heading, context))}</h2>`,
      `      <p>${escapeHtml(substitute(body, context))}</p>`,
    ].join('\n'))
    .join('\n');
}

function legalJsonLd({ canonical, name, description, dict, locale, dateModified }) {
  // These four are the pages where a reader is actually looking for who runs
  // the site, so withContact puts the email and address here rather than on
  // every page in the build. The publisher's "@id" is the one every other
  // page references, so the two descriptions merge into one person.
  return escapeJsonForScript(
    JSON.stringify(
      pageGraph({
        canonical,
        locale,
        dict,
        blocks: [],
        name,
        description,
        hasImage: false,
        withContact: true,
        dateModified,
      }),
    ),
  );
}

async function loadDictionary(code) {
  return JSON.parse(await readFile(path.join(ROOT, 'assets', 'i18n', `${code}.json`), 'utf8'));
}

async function main() {
  const [template, cssV] = await Promise.all([
    readFile(path.join(SRC, 'legal.template.html'), 'utf8'),
    cssVersion(),
  ]);

  const dicts = new Map();
  for (const locale of LOCALES) dicts.set(locale.code, await loadDictionary(locale.code));

  const today = new Date().toISOString().slice(0, 10);
  const year = today.slice(0, 4);
  let written = 0;
  let bytes = 0;

  for (const slug of LEGAL_PAGES) {
    const group = LOCALES.map((locale) => ({ locale, urlPath: urlPathFor(slug, locale) }));

    for (const { locale, urlPath } of group) {
      const dict = dicts.get(locale.code);
      const doc = LEGAL[locale.code][slug];
      const ui = LEGAL[locale.code].ui;
      const context = { dict, locale };

      const depth = urlPath.split('/').filter(Boolean).length;
      const prefix = '../'.repeat(depth);
      const canonical = absoluteUrl(urlPath);
      const title = substitute(doc.title, context);
      const description = substitute(doc.description, context);

      const body = [
        slug === 'privacy'
          ? `      <p class="legal-updated">${escapeHtml(fill(ui.updated, { date: today }))}</p>`
          : '',
        renderSections(doc.sections, context),
      ].filter(Boolean).join('\n');

      const replacements = {
        '{{LANG}}': locale.code,
        '{{DIR}}': locale.dirAttr ?? locale.dir_attr ?? 'ltr',
        '{{SITE_URL}}': SITE_URL,
        '{{SITE_NAME}}': escapeHtml(dict['app.name']),
        '{{CANONICAL}}': escapeHtml(canonical),
        '{{OG_LOCALE}}': locale.og ?? locale.ogLocale ?? 'en_US',
        '{{HREFLANG_TAGS}}': hreflangTags(
          group.map((alt) => ({ code: alt.locale.code, url: absoluteUrl(alt.urlPath) })),
          absoluteUrl(group.find((alt) => alt.locale.code === DEFAULT_LOCALE).urlPath),
        ),
        '{{ASSET_BASE}}': `${prefix}assets`,
        '{{CSS_V}}': cssV,
        '{{HOME_HREF}}': prefix || './',
        '{{PAGE_TITLE}}': escapeHtml(`${title} — ${dict['app.name']}`),
        '{{PAGE_DESCRIPTION}}': escapeHtml(description),
        '{{PAGE_H1}}': escapeHtml(title),
        '{{PAGE_BODY}}': body,
        '{{JSON_LD}}': legalJsonLd({ canonical, name: title, description, dict, locale, dateModified: today }),
        '{{PRECONNECT}}': preconnectTags(),
        '{{GA4}}': ga4Snippet(`${prefix}assets`),
        '{{SECTION_LABEL}}': escapeHtml(ui.section),
        '{{BACK_LABEL}}': escapeHtml(ui.back),
        '{{LEGAL_NAV}}': LEGAL_PAGES.filter((other) => other !== slug)
          .map((other) => `        <a href="${escapeHtml(prefix + urlPathFor(other, locale))}/">${escapeHtml(substitute(LEGAL[locale.code][other].title, context))}</a>`)
          .join('\n'),
        '{{LANG_LINKS}}': group
          .filter((alt) => alt.locale.code !== locale.code)
          .map((alt) => `        <li><a href="${escapeHtml(prefix + alt.urlPath)}/" hreflang="${alt.locale.code}">${escapeHtml(alt.locale.label)}</a></li>`)
          .join('\n'),
        '{{COPYRIGHT}}': escapeHtml(
          dict['foot.copyright']
            ? fill(dict['foot.copyright'], { year, name: dict['app.name'] })
            : `© ${year} ${dict['app.name']}`,
        ),
      };

      let html = template;
      for (const [token, value] of Object.entries(replacements)) html = html.replaceAll(token, value);
      assertNoTokensLeft(html, urlPath);

      const dir = path.join(ROOT, urlPath);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'index.html'), html, 'utf8');
      written += 1;
      bytes += Buffer.byteLength(html);
    }
  }

  console.log(`build:legal — ${written} pages (${LEGAL_PAGES.length} documents x ${LOCALES.length} locales), ${(bytes / 1024).toFixed(0)} KB`);
}

main().catch((error) => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});

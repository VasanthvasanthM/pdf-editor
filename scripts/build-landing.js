/**
 * Builds one landing page per task, per locale.
 *
 *   node scripts/build-landing.js
 */

import { writeFile, mkdir, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  LOCALES,
  DEFAULT_LOCALE,
  SITE_URL,
  USING_PLACEHOLDER_URL,
  BUILD_DATE,
  BUILD_YEAR,
  urlFor, ga4Snippet, adsenseSnippet, adSlot } from './site.config.js';
import { allLandingPages, alternatesFor, TOPICS, slugFor } from './landing-pages.js';
import {
  escapeHtml,
  escapeJsonForScript,
  loadDictionary,
  applyTranslationTokens,
  fill,
  fillPlain,
  hreflangTags,
  langLinks,
  assertNoTokensLeft,
  cssVersion,
  withinBudget,
  TITLE_BUDGET,
  DESCRIPTION_BUDGET,
} from './render-utils.js';

import { pageGraph, preconnectTags } from './seo.js';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = path.join(ROOT, 'src', 'landing.template.html');

const upPrefix = (urlPath) => '../'.repeat(urlPath.split('/').length);

function relatedLinks(page, dict) {
  return TOPICS.filter((t) => t.id !== page.topic.id)
    .map((topic) => {
      const href = `../${slugFor(page.locale.code, topic)}/`;
      return `              <a class="chip no-underline" href="${escapeHtml(href)}">${escapeHtml(
        dict[topic.titleKey],
      )}</a>`;
    })
    .join('\n');
}

/**
 * Copy that has to exist. `escapeHtml(undefined)` is the string "undefined",
 * so a topic kind with no expectation text or tips does not fail the build —
 * it publishes a page with the word "undefined" where the sentence should be.
 * `npm run check` asserts these keys per kind; this is the same assertion at
 * the point of use, for a build run on its own.
 */
function required(dict, key, page) {
  const value = dict[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${page.locale.code}/${page.slug}: ${key} is missing from the dictionary`);
  }
  return value;
}

function jsonLd(page, dict, title, description, steps) {
  const canonical = `${SITE_URL}/${page.urlPath}/`;
  const howTo = {
    '@context': 'https://schema.org',
    '@type': 'HowTo',
    name: title,
    description,
    url: canonical,
    inLanguage: page.locale.code,
    dateModified: BUILD_DATE,
    totalTime: 'PT1M',
    step: steps.map((text, index) => ({
      '@type': 'HowToStep',
      position: index + 1,
      text,
    })),
  };

  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: dict['lp.breadcrumbTool'], item: urlFor(page.locale) },
      { '@type': 'ListItem', position: 2, name: title, item: canonical },
    ],
  };

  // There was no WebPage node here, so these blocks were floating: nothing
  // said which URL they described or which site they belonged to. pageGraph()
  // adds it, along with the shared publisher and WebSite nodes.
  return escapeJsonForScript(
    JSON.stringify(
      pageGraph({
        canonical: canonical,
        locale: page.locale,
        dict,
        blocks: [howTo, breadcrumb],
        imageUrl: `${SITE_URL}/assets/og-image.png`,
        name: title,
        description: description,
        dateModified: BUILD_DATE,
      }),
      null,
      2,
    ),
  );
}

async function buildPage(template, page, dict, cssV) {
  const topicName = required(dict, page.topic.titleKey, page);
  const topicLower = required(dict, page.topic.lowerKey, page);
  // The heading is the page's own promise and is never trimmed; the title tag
  // and the description are what a search result has room for, which is a
  // different question and now answered separately.
  const heading = fillPlain(required(dict, 'lp.title', page), { topic: topicName });
  const title = withinBudget(
    [
      heading,
      fillPlain(required(dict, 'lp.titleShort', page), { topic: topicName }),
      topicName,
    ],
    TITLE_BUDGET,
  );
  const description = withinBudget(
    [
      fillPlain(required(dict, 'lp.metaDescription', page), { topic: topicName, topicLower }),
      fillPlain(required(dict, 'lp.metaDescriptionShort', page), { topic: topicName, topicLower }),
    ],
    DESCRIPTION_BUDGET,
  );
  const up = upPrefix(page.urlPath);

  const alternates = alternatesFor(page.topic);
  const defaultAlt = alternates.find((a) => a.locale.code === DEFAULT_LOCALE);
  // Tips and the expectation note are written per job, because "what to
  // expect when you sign a PDF" and "what to expect when you fill a scanned
  // form" are genuinely different answers — and a page that gives the generic
  // one is the kind of thin content that does not rank.
  const kind = page.topic.kind;
  const suffix = `${kind[0].toUpperCase()}${kind.slice(1)}`;
  const tipPrefix = `lp.tip${suffix}`;

  // Step one is the same for nearly every job — open the editor, choose your
  // PDF — and wrong for the one job that starts without a PDF: a scan starts
  // with a photograph. Steps two and three override the same way, because the
  // generic pair ends at "press Save": right for the jobs that change the
  // document, wrong for every conversion, which downloads a second file and
  // leaves the PDF alone.
  const stepOne = dict[`lp.step1${suffix}`] ?? required(dict, 'lp.step1', page);
  const stepTwo = dict[`lp.step2${suffix}`] ?? required(dict, 'lp.step2', page);
  const stepThree = dict[`lp.step3${suffix}`] ?? required(dict, 'lp.step3', page);

  let html = applyTranslationTokens(template, dict, page.locale.code);

  const replacements = {
    '{{LANG}}': page.locale.code,
    '{{DIR}}': page.locale.dirAttr,
    '{{SITE_URL}}': SITE_URL,
    '{{CANONICAL}}': `${SITE_URL}/${page.urlPath}/`,
    '{{HREFLANG_TAGS}}': hreflangTags(
      alternates.map((a) => ({ code: a.locale.code, url: `${SITE_URL}/${a.urlPath}/` })),
      `${SITE_URL}/${defaultAlt.urlPath}/`,
    ),
    '{{OG_LOCALE}}': page.locale.og,
    '{{LANG_LINKS}}': langLinks(
      alternates.map((a) => ({ locale: a.locale, href: `${up}${a.urlPath}/` })),
      page.locale.code,
    ),
    '{{ASSET_BASE}}': `${up}assets`,
    '{{PRECONNECT}}': preconnectTags(),
    '{{GA4}}': ga4Snippet(`${up}assets`),
    '{{ADS_HEAD}}': adsenseSnippet(`${up}assets`),
    '{{AD_MID}}': adSlot('mid'),
    '{{AD_END}}': adSlot('end'),
    '{{HOME_HREF}}': '../',
    '{{JSON_LD}}': jsonLd(page, dict, heading, description, [stepOne, stepTwo, stepThree]),
    '{{PAGE_TITLE}}': escapeHtml(title),
    '{{PAGE_DESCRIPTION}}': escapeHtml(description),
    '{{PAGE_H1}}': escapeHtml(heading),
    '{{PAGE_INTRO}}': fill(dict['lp.intro'], { topic: topicName, topicLower }),
    '{{TOPIC_NAME}}': escapeHtml(topicName),
    '{{HOW_HEADING}}': fill(dict['lp.howHeading'], { topic: topicName, topicLower }),
    '{{STEP_1}}': fill(stepOne, { topic: topicName, topicLower }),
    '{{STEP_2}}': fill(stepTwo, { topic: topicName, topicLower }),
    '{{STEP_3}}': fill(stepThree, { topic: topicName, topicLower }),
    '{{EXPECT}}': escapeHtml(required(dict, `expect.${kind}`, page)),
    '{{TIP_1}}': escapeHtml(required(dict, `${tipPrefix}1`, page)),
    '{{TIP_2}}': escapeHtml(required(dict, `${tipPrefix}2`, page)),
    '{{TIP_3}}': escapeHtml(required(dict, `${tipPrefix}3`, page)),
    '{{RELATED_LINKS}}': relatedLinks(page, dict),
    '{{CSS_V}}': cssV,
    '{{BUILD_DATE}}': BUILD_DATE,
    '{{BUILD_YEAR}}': BUILD_YEAR,
  };

  for (const [token, value] of Object.entries(replacements)) {
    html = html.replaceAll(token, value);
  }
  assertNoTokensLeft(html, `${page.locale.code}/${page.slug}`);

  const outDir = path.join(ROOT, ...page.urlPath.split('/'));
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'index.html'), html, 'utf8');
  return Buffer.byteLength(html);
}

/** Drop directories that are no longer generated, so no orphan stays indexable. */
async function pruneStale(current) {
  const manifestPath = path.join(ROOT, '.landing-manifest.json');
  let previous = [];
  try {
    previous = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    /* first run */
  }

  const live = new Set(current);
  let removed = 0;
  for (const urlPath of previous) {
    if (live.has(urlPath)) continue;
    await rm(path.join(ROOT, ...urlPath.split('/')), { recursive: true, force: true });
    removed += 1;
  }

  await writeFile(manifestPath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return removed;
}

async function main() {
  if (USING_PLACEHOLDER_URL) {
    console.warn(`! SITE_URL is not set — landing pages will use ${SITE_URL}.`);
  }

  const template = await readFile(TEMPLATE, 'utf8');
  const cssV = await cssVersion();
  const dicts = new Map();
  for (const locale of LOCALES) dicts.set(locale.code, await loadDictionary(locale.code));

  const pages = allLandingPages();
  let bytes = 0;
  for (const page of pages) {
    bytes += await buildPage(template, page, dicts.get(page.locale.code), cssV);
  }

  const removed = await pruneStale(pages.map((p) => p.urlPath));

  console.log(
    `Built ${pages.length} landing pages (${TOPICS.length} topics × ${LOCALES.length} locales), ` +
      `${(bytes / 1024 / 1024).toFixed(2)} MB total`,
  );
  if (removed) console.log(`  pruned ${removed} stale page${removed === 1 ? '' : 's'}`);
  console.log(`  example: /${slugFor('en', TOPICS[0])}/ and /es/${slugFor('es', TOPICS[0])}/`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});

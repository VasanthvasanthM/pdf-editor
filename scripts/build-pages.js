/**
 * Renders src/index.template.html into one static page per locale, and writes
 * the Cloudflare _headers file.
 *
 * The CSP hash list is computed from *every* template, not just this one. The
 * landing pages carry their own copies of the theme and copyright scripts, and
 * hashing only the home page silently blocks them on 90+ URLs — a failure that
 * does not show up until the deployed site is opened with a console in view.
 *
 *   node scripts/build-pages.js
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  LOCALES,
  DEFAULT_LOCALE,
  SITE_URL,
  USING_PLACEHOLDER_URL,
  BUILD_DATE,
  BUILD_YEAR,
  urlFor,
  relativeHref,
  assetBase,
  GA4_ID,
  ADSENSE_ID,
  ADS_ON_EDITOR,
  ga4Snippet,
  adsenseSnippet,
} from './site.config.js';
import { TOPICS, slugFor } from './landing-pages.js';
import {
  escapeHtml,
  escapeJsonForScript,
  loadDictionary,
  applyTranslationTokens,
  hreflangTags,
  langLinks,
  assertNoTokensLeft,
  cssVersion,
  inlineScriptHashes,
} from './render-utils.js';

import { pageGraph, preconnectTags } from './seo.js';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = path.join(ROOT, 'src', 'index.template.html');
const LANDING_TEMPLATE = path.join(ROOT, 'src', 'landing.template.html');

function topicLinks(locale, dict) {
  return TOPICS.map(
    (topic) =>
      `          <a class="chip no-underline" href="./${escapeHtml(slugFor(locale.code, topic))}/">${escapeHtml(
        dict[topic.titleKey],
      )}</a>`,
  ).join('\n');
}

function ogLocaleAlternates(current) {
  return LOCALES.filter((l) => l.code !== current.code)
    .map((l) => `    <meta property="og:locale:alternate" content="${l.og}" />`)
    .join('\n');
}

function jsonLd(locale, dict) {
  const url = urlFor(locale);
  const webApp = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: dict['app.name'],
    alternateName: dict['meta.title'],
    url,
    description: dict['meta.description'],
    applicationCategory: 'UtilitiesApplication',
    applicationSubCategory: 'PDF editor',
    operatingSystem: 'Any browser',
    browserRequirements: 'Requires JavaScript',
    inLanguage: locale.code,
    isAccessibleForFree: true,
    isFamilyFriendly: true,
    dateModified: BUILD_DATE,
    image: `${SITE_URL}/assets/og-image.png`,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    featureList: [
      dict['topic.signPdf'],
      dict['topic.fillForm'],
      dict['topic.fillScanned'],
      dict['topic.addText'],
      dict['topic.whiteout'],
    ],
    permissions: 'none',
    storageRequirements: 'Local browser storage only',
  };

  const faq = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    inLanguage: locale.code,
    mainEntity: [1, 2, 3, 4, 5, 6].map((n) => ({
      '@type': 'Question',
      name: dict[`faq.q${n}`],
      acceptedAnswer: { '@type': 'Answer', text: dict[`faq.a${n}`] },
    })),
  };

  // One graph rather than several self-contained blocks. The blocks above keep
  // their own contents; pageGraph() strips the per-block "@context", gives
  // each node an "@id" derived from its type, and prepends the publisher, the
  // WebSite, the page and its image -- so the things on this page are stated
  // to be parts of one thing rather than several unrelated ones.
  return escapeJsonForScript(
    JSON.stringify(
      pageGraph({
        canonical: url,
        locale: locale,
        dict,
        blocks: [webApp, faq],
        imageUrl: `${SITE_URL}/assets/og-image.png`,
        name: dict['meta.title'],
        description: dict['meta.description'],
        dateModified: BUILD_DATE,
      }),
      null,
      2,
    ),
  );
}

async function buildLocale(template, locale, cssV) {
  const dict = await loadDictionary(locale.code);
  let html = applyTranslationTokens(template, dict, locale.code);

  const replacements = {
    '{{LANG}}': locale.code,
    '{{DIR}}': locale.dirAttr,
    '{{SITE_URL}}': SITE_URL,
    '{{CANONICAL}}': urlFor(locale),
    '{{HREFLANG_TAGS}}': hreflangTags(
      LOCALES.map((l) => ({ code: l.code, url: urlFor(l) })),
      urlFor(LOCALES.find((l) => l.code === DEFAULT_LOCALE)),
    ),
    '{{OG_LOCALE}}': locale.og,
    '{{OG_LOCALE_ALT}}': ogLocaleAlternates(locale),
    '{{LANG_LINKS}}': langLinks(
      LOCALES.map((l) => ({ locale: l, href: relativeHref(locale, l) })),
      locale.code,
    ),
    '{{ASSET_BASE}}': assetBase(locale),
    '{{HOME_HREF}}': './',
    '{{JSON_LD}}': jsonLd(locale, dict),
    '{{I18N_DICT}}': escapeJsonForScript(JSON.stringify(dict)),
    '{{PRECONNECT}}': preconnectTags(),
    '{{GA4}}': ga4Snippet(assetBase(locale)),
    // Deliberately empty unless ADS_ON_EDITOR is set: see site.config.js for
    // why the editor page is treated differently from the guide pages.
    '{{ADS_HEAD}}': ADS_ON_EDITOR ? adsenseSnippet(assetBase(locale)) : '',
    '{{TOPIC_LINKS}}': topicLinks(locale, dict),
    '{{CSS_V}}': cssV,
    '{{BUILD_DATE}}': BUILD_DATE,
    '{{BUILD_YEAR}}': BUILD_YEAR,
  };

  for (const [token, value] of Object.entries(replacements)) {
    html = html.replaceAll(token, value);
  }
  assertNoTokensLeft(html, locale.code);

  const outDir = locale.dir ? path.join(ROOT, locale.dir) : ROOT;
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, 'index.html');
  await writeFile(outFile, html, 'utf8');

  return { outFile, bytes: Buffer.byteLength(html), keys: Object.keys(dict).length, html };
}

async function writeHeaders(scriptHashes) {
  // Every Google host that AdSense frames. Missing one shows no advert and
  // logs nothing a visitor or an operator would ever see.
  const AD_FRAME_SRC = [
    'https://googleads.g.doubleclick.net',
    'https://tpc.googlesyndication.com',
    'https://www.google.com',
    // The ad traffic quality endpoints are framed as well as fetched.
    'https://ep1.adtrafficquality.google',
    'https://ep2.adtrafficquality.google',
    // The consent message, for EEA and UK visitors.
    'https://fundingchoicesmessages.google.com',
  ].join(' ');

  const csp = [
    "default-src 'self'",
    // `'wasm-unsafe-eval'` is what lets the OCR engine compile. It permits
    // WebAssembly compilation and nothing else — in particular it does not
    // re-open `eval` or `new Function`, which the browser suite still checks
    // are refused. Without it the engine fails inside its worker, where the
    // console error nobody sees is the only symptom.
    `script-src 'self' 'wasm-unsafe-eval' ${scriptHashes.map((h) => `'${h}'`).join(' ')}${GA4_ID ? ' https://www.googletagmanager.com' : ''}${ADSENSE_ID ? ' https://pagead2.googlesyndication.com https://partner.googleadservices.com https://tpc.googlesyndication.com https://adservice.google.com https://fundingchoicesmessages.google.com' : ''}`,
    // The renderer runs in a worker, which is a separate directive: without it
    // pdf.js silently falls back to parsing on the main thread and every page
    // freezes the tab for seconds at a time.
    "worker-src 'self' blob:",
    // pdf.js rasterises some images through a blob URL child context.
    "child-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    ADSENSE_ID ? "img-src 'self' data: blob: https:" : "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' blob:${GA4_ID ? ' https://www.google-analytics.com https://*.analytics.google.com' : ''}${ADSENSE_ID ? ' https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net https://ep1.adtrafficquality.google https://ep2.adtrafficquality.google https://fundingchoicesmessages.google.com' : ''}`,
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    // pdf.js frames a blob URL of its own, with adverts on or off, so the ad
    // origins are appended to 'self' blob: rather than replacing it.
    `frame-src 'self' blob:${ADSENSE_ID ? ` ${AD_FRAME_SRC}` : ''}`,
    "form-action 'none'",
    "frame-ancestors 'none'",
    'upgrade-insecure-requests',
  ].join('; ');

  // A directive written twice is not merged: the browser keeps the first and
  // ignores every repeat, with only a console notice nobody reads. The failure
  // is silent in the worst way — the page is fine and the adverts simply never
  // appear — so it is caught here, where the policy is assembled.
  const named = csp.split('; ').map((directive) => directive.split(' ')[0]);
  const repeated = [...new Set(named.filter((d, i) => named.indexOf(d) !== i))];
  if (repeated.length) {
    throw new Error(
      `CSP names ${repeated.join(', ')} more than once. A repeated directive is `
      + 'ignored, not merged; fold the values into a single one.',
    );
  }

  // And the policy has to agree with the configuration, in both directions.
  const allowsAds = /frame-src[^;]*googleads\.g\.doubleclick\.net/.test(csp)
    && /script-src[^;]*pagead2\.googlesyndication\.com/.test(csp);
  if (ADSENSE_ID && !allowsAds) {
    throw new Error('ADSENSE_ID is set but the CSP does not allow the AdSense origins.');
  }
  if (!ADSENSE_ID && allowsAds) {
    throw new Error('The CSP allows the AdSense origins with no ADSENSE_ID configured.');
  }

  // `camera=(self)` rather than `camera=()`: Scan to PDF photographs a page,
  // and a Permissions-Policy that forbids the camera to this origin makes
  // `getUserMedia` reject with NotAllowedError before any prompt appears —
  // which is exactly how it shipped until the browser suite caught it.
  // Everything else stays denied, including the microphone: this tool has no
  // business with any of it.
  const permissionsPolicy = 'camera=(self), microphone=(), geolocation=(), payment=(), usb=()';

  const headers = `# Generated by scripts/build-pages.js — edit the generator, not this file.

/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: ${permissionsPolicy}
  Cross-Origin-Opener-Policy: same-origin

# Hashed filenames are not in use, so HTML must revalidate.
/*.html
  Cache-Control: public, max-age=0, must-revalidate

/
  Cache-Control: public, max-age=0, must-revalidate

# The stylesheet is requested with a ?v=<content hash>, so it is safe to pin.
/assets/css/*
  Cache-Control: public, max-age=31536000, immutable

# Module filenames carry no hash and import each other by bare path, so a long
# max-age would strand a visitor on a mix of old and new modules.
/assets/js/*
  Cache-Control: public, max-age=0, must-revalidate

/assets/i18n/*
  Cache-Control: public, max-age=0, must-revalidate

# The vendored renderer is pinned to a version in its own path, so it never
# changes without the path changing. It is also two megabytes, which is exactly
# the kind of thing that should be fetched once per visitor and not again.
/assets/vendor/*
  Cache-Control: public, max-age=31536000, immutable

/assets/*.png
  Cache-Control: public, max-age=2592000

/assets/*.svg
  Cache-Control: public, max-age=2592000

/sitemap.xml
  Cache-Control: public, max-age=3600
`;

  await writeFile(path.join(ROOT, '_headers'), headers, 'utf8');
}

async function main() {
  const template = await readFile(TEMPLATE, 'utf8');

  if (USING_PLACEHOLDER_URL) {
    console.warn(
      `! SITE_URL is not set — canonical and hreflang tags will point at ${SITE_URL}.\n` +
        '  Set SITE_URL to your real domain before deploying.',
    );
  }

  const cssV = await cssVersion();
  const results = [];
  for (const locale of LOCALES) {
    results.push({ locale, ...(await buildLocale(template, locale, cssV)) });
  }

  const baseline = await loadDictionary(DEFAULT_LOCALE);
  const baselineKeys = Object.keys(baseline);
  for (const locale of LOCALES) {
    if (locale.code === DEFAULT_LOCALE) continue;
    const dict = await loadDictionary(locale.code);
    const missing = baselineKeys.filter((k) => !Object.hasOwn(dict, k));
    const extra = Object.keys(dict).filter((k) => !baselineKeys.includes(k));
    if (missing.length) console.warn(`! ${locale.code}: missing ${missing.length} keys: ${missing.slice(0, 8).join(', ')}`);
    if (extra.length) console.warn(`! ${locale.code}: ${extra.length} keys not in en: ${extra.slice(0, 8).join(', ')}`);
  }

  // Hash the inline scripts of every template, not just the home page: the
  // landing pages carry their own copies and would otherwise be blocked.
  const hashes = new Set(results.flatMap((r) => inlineScriptHashes(r.html)));
  try {
    const landing = await readFile(LANDING_TEMPLATE, 'utf8');
    for (const hash of inlineScriptHashes(landing)) hashes.add(hash);
  } catch {
    /* no landing template yet */
  }

  await writeHeaders([...hashes]);

  console.log(`Built ${results.length} pages (${baselineKeys.length} strings each):`);
  for (const r of results) {
    console.log(`  ${(r.locale.dir || '/').padEnd(4)} ${path.relative(ROOT, r.outFile).padEnd(16)} ${(r.bytes / 1024).toFixed(1)} KB`);
  }
  console.log(`_headers written with ${hashes.size} inline-script hash${hashes.size === 1 ? '' : 'es'} (home + landing templates)`);
  if (ADSENSE_ID) {
    console.log(`  adverts: guide pages${ADS_ON_EDITOR ? ' and the editor page' : ' only (set ADS_ON_EDITOR=1 to include the editor)'}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});

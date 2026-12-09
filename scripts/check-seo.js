/**
 * Guards the SEO path — the one path on the site that brings the traffic.
 *
 * ## Why this is its own file
 *
 * Same reason as `check-ads.js`: `check.js` is different in every project in
 * the family because it verifies whatever that site computes, whereas the SEO
 * path is byte-for-byte the same in all of them. Keeping it separate means a
 * fix gets copied rather than re-derived in twenty diverging scripts.
 *
 * ## Why it reads the built pages
 *
 * Every defect in this area is invisible to a passing build. A dangling `@id`
 * reference, a canonical pointing one directory up, a page absent from the
 * sitemap, a `preconnect` to an origin the policy forbids: the generator runs,
 * the build goes green, and the page is quietly worth less than it should be.
 * Nothing logs it and no unit test is looking at the *relationship* between
 * two values that are each individually fine.
 *
 * ## Why it passes in both states
 *
 * Adverts are dormant until ADSENSE_ID is set, and analytics until GA4_ID is,
 * so there is no single correct artefact to diff against. Like `check-ads.js`
 * these assertions ask whether the pages, the sitemap, `robots.txt` and the
 * security policy agree with *each other*, which holds in either state and
 * fails the moment two halves drift apart.
 *
 *   node scripts/check-seo.js
 */

import { readFile, readdir, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
const failures = [];
const advisories = [];

function ok(condition, label) {
  if (condition) passed += 1;
  else failures.push(label);
}

function is(actual, expected, label) {
  if (Object.is(actual, expected)) passed += 1;
  else failures.push(`${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
}

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

const config = await import('./site.config.js');
const { GA4_ID, ADSENSE_ID, LOCALES, DEFAULT_LOCALE } = config;

const LOCALE_DIRS = new Set(
  LOCALES.map((locale) => (locale.dir === undefined ? locale.code : locale.dir)).filter(Boolean),
);
const LOCALE_CODES = LOCALES.map((locale) => locale.code);

// Directories that hold no pages of our own.
const SKIP_DIRS = new Set(['node_modules', '.git', 'assets', 'scripts', 'src', 'docs', 'marketing', '.github']);

/** Every built page, as a repo-relative posix path. */
async function collectPages(dir = ROOT, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.well-known') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await collectPages(full, out);
    } else if (entry.name.endsWith('.html')) {
      out.push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  }
  return out;
}

const allPages = (await collectPages()).sort();
ok(allPages.length > 0, 'the build produced pages to check');

/** The URL path a built file is served at: `foo/index.html` -> `foo/`. */
function servedPath(file) {
  if (file === 'index.html') return '';
  if (file.endsWith('/index.html')) return `${file.slice(0, -'index.html'.length)}`;
  return file;
}

const attr = (html, re) => {
  const match = html.match(re);
  return match ? match[1] : null;
};

const canonicalOf = (html) => attr(html, /<link[^>]+rel="canonical"[^>]+href="([^"]+)"/);
const metaOf = (html, name) =>
  attr(html, new RegExp(`<meta[^>]+name="${name}"[^>]+content="([^"]*)"`)) ;
const propOf = (html, prop) =>
  attr(html, new RegExp(`<meta[^>]+property="${prop}"[^>]+content="([^"]*)"`));

const decode = (value) =>
  String(value)
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

// ---------------------------------------------------------------------------
// Per-page assertions
// ---------------------------------------------------------------------------

const origins = new Set();
const canonicalSeen = new Map();
const indexablePages = [];
let graphPages = 0;
const longTitles = [];
const longDescriptions = [];

for (const file of allPages) {
  const html = await readFile(path.join(ROOT, file), 'utf8');
  const is404 = file === '404.html';
  const robots = metaOf(html, 'robots');

  // --- the basics every page needs -----------------------------------------

  const title = attr(html, /<title>([\s\S]*?)<\/title>/);
  ok(title && title.trim().length > 0, `${file}: has a non-empty <title>`);
  ok(robots !== null, `${file}: declares a robots policy`);
  ok(/<html[^>]+lang="[a-z]{2}"/.test(html), `${file}: <html> carries a lang`);
  ok(metaOf(html, 'viewport') !== null, `${file}: has a viewport meta`);

  // A 404 that is indexable competes with the real pages for the same terms.
  // Nothing else is asked of it: it is noindex, so a description, a canonical
  // and a graph on it would all be effort spent on a page no result shows.
  if (is404) {
    ok(/noindex/.test(robots || ''), '404.html: is noindex');
    continue;
  }

  const description = metaOf(html, 'description');
  ok(description && description.trim().length > 0, `${file}: has a meta description`);
  ok(!/noindex/.test(robots || ''), `${file}: is indexable`);
  indexablePages.push(file);

  // Where a result page truncates is a content judgement, and in seven
  // languages it is a translation judgement too -- French runs 40% longer
  // than the English it came from, so a ceiling tight enough to be useful
  // advice would fail the build on prose nobody has decided to rewrite.
  // So the ideal lengths are *reported* at the end, and the hard ceilings
  // here are deliberately loose: they exist to catch a template that has
  // started concatenating, not to police wording.
  if (title && decode(title).length > 60) longTitles.push([decode(title).length, file]);
  if (description && decode(description).length > 160) longDescriptions.push([decode(description).length, file]);
  // 400 is not advice -- it is the point past which a description can only be
  // a template that has started concatenating. The longest legitimate one in
  // this estate is 313 characters of French prose.
  ok(!title || decode(title).length <= 120, `${file}: <title> is under the runaway ceiling`);
  ok(!description || decode(description).length <= 400, `${file}: meta description is under the runaway ceiling`);

  // --- canonical ------------------------------------------------------------

  const canonical = canonicalOf(html);
  ok(canonical !== null, `${file}: has a canonical link`);
  is((html.match(/rel="canonical"/g) || []).length, 1, `${file}: declares exactly one canonical`);

  if (canonical) {
    let url;
    try { url = new URL(canonical); } catch { url = null; }
    ok(url !== null, `${file}: canonical is an absolute URL`);
    if (url) {
      origins.add(url.origin);
      // The canonical has to name the page it is on. A canonical pointing
      // somewhere else deindexes this page in favour of that one, which is
      // the single most expensive thing to get wrong here.
      is(url.pathname.replace(/^\//, ''), servedPath(file), `${file}: canonical names its own path`);
      // Two pages claiming one canonical means one of them is being discarded.
      const prior = canonicalSeen.get(canonical);
      ok(prior === undefined, `${file}: canonical is unique (also claimed by ${prior})`);
      canonicalSeen.set(canonical, file);
    }

    // og:url disagreeing with the canonical is how a shared link and an
    // indexed link become two different URLs for one page.
    const ogUrl = propOf(html, 'og:url');
    if (ogUrl) is(decode(ogUrl), canonical, `${file}: og:url matches the canonical`);
  }

  // --- social images must be absolute, and must exist ----------------------

  for (const [label, value] of [
    ['og:image', propOf(html, 'og:image')],
    ['twitter:image', metaOf(html, 'twitter:image')],
  ]) {
    if (value !== null) {
      const url = decode(value);
      ok(/^https?:\/\//.test(url), `${file}: ${label} is an absolute URL`);
      // And it has to be a file that exists. A social image is the one tag
      // nothing on the page reveals as broken: the markup is well-formed,
      // the build is green, and the only symptom is that a shared link shows
      // no preview card. This project's legal template pointed all 28 of its
      // pages at `assets/og/cover.png` -- the path the *other* harness layout
      // in this family uses -- while the image here is `assets/og-image.png`.
      const asPath = url.replace(/^https?:\/\/[^/]+\//, '');
      if (asPath && !asPath.includes('..')) {
        ok(await exists(path.join(ROOT, asPath)), `${file}: ${label} resolves to a file (${asPath})`);
      }
    }
  }

  // --- theme-color ---------------------------------------------------------

  // Not a ranking signal, but it is the difference between a browser chrome
  // that matches the page and one that flashes white on a dark device.
  ok(metaOf(html, 'theme-color') !== null, `${file}: declares a theme-color`);

  // --- hreflang ------------------------------------------------------------

  const hreflangs = [...html.matchAll(/<link[^>]+rel="alternate"[^>]+hreflang="([^"]+)"[^>]+href="([^"]+)"/g)];
  if (hreflangs.length) {
    const codes = hreflangs.map(([, code]) => code);
    ok(codes.includes('x-default'), `${file}: hreflang set names an x-default`);
    for (const code of LOCALE_CODES) {
      ok(codes.includes(code), `${file}: hreflang set names ${code}`);
    }
    // A set that omits the page it is on is ignored wholesale by Google.
    const selfDeclared = hreflangs.some(([, , href]) => decode(href) === canonical);
    ok(selfDeclared, `${file}: hreflang set is self-referencing`);
    is(new Set(codes).size, codes.length, `${file}: no hreflang code is declared twice`);
  }

  // --- structured data -----------------------------------------------------

  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  ok(blocks.length > 0, `${file}: carries structured data`);

  for (const [index, [, raw]] of blocks.entries()) {
    let parsed = null;
    try {
      // `<` is escaped on the way in so the block cannot be closed early.
      parsed = JSON.parse(raw.replaceAll('\\u003c', '<'));
    } catch (error) {
      failures.push(`${file}: JSON-LD block ${index + 1} does not parse (${error.message})`);
      continue;
    }
    passed += 1;

    // One graph per page, not a list of unrelated blocks.
    ok(parsed['@context'] === 'https://schema.org', `${file}: JSON-LD declares the schema.org context`);
    const nodes = parsed['@graph'];
    ok(Array.isArray(nodes) && nodes.length > 0, `${file}: JSON-LD is a non-empty @graph`);
    if (!Array.isArray(nodes)) continue;
    graphPages += 1;

    // Collect what the graph defines, and what it points at.
    const defined = new Map();
    const referenced = new Set();
    const duplicates = [];

    const walk = (value) => {
      if (Array.isArray(value)) { value.forEach(walk); return; }
      if (!value || typeof value !== 'object') return;
      const keys = Object.keys(value);
      if (keys.length === 1 && keys[0] === '@id') {
        // A lone @id is a reference to a node defined elsewhere.
        referenced.add(value['@id']);
        return;
      }
      for (const key of keys) walk(value[key]);
    };

    for (const node of nodes) {
      const id = node && node['@id'];
      if (id) {
        if (defined.has(id)) duplicates.push(id);
        defined.set(id, node);
      }
      ok(Boolean(node && node['@type']), `${file}: every graph node declares an @type`);
      // Walk the node's values, not the node itself, so its own @id is not
      // mistaken for a reference to itself.
      for (const key of Object.keys(node || {})) {
        if (key !== '@id') walk(node[key]);
      }
    }

    is(duplicates.length, 0, `${file}: no @id defines two nodes (${duplicates.join(', ')})`);

    // The invariant that catches typos: a reference to a node that is not in
    // the graph is silently dropped, taking the relationship with it.
    const dangling = [...referenced].filter((id) => !defined.has(id));
    is(dangling.length, 0, `${file}: every @id reference resolves (dangling: ${dangling.join(', ')})`);

    // The two site-wide entities, present on every page so that the
    // references above always have something to resolve to.
    const byType = (type) => nodes.filter((node) => node['@type'] === type);
    const publishers = nodes.filter((node) => String(node['@id']).endsWith('/#publisher'));
    is(publishers.length, 1, `${file}: graph defines exactly one publisher`);
    is(byType('WebSite').length, 1, `${file}: graph defines exactly one WebSite`);

    const website = byType('WebSite')[0];
    const publisher = publishers[0];
    if (publisher) {
      ok(
        publisher['@type'] === 'Person' || publisher['@type'] === 'Organization',
        `${file}: the publisher is a Person or an Organization`,
      );
      ok(Boolean(publisher.name), `${file}: the publisher has a name`);
    }
    if (website && publisher) {
      ok(
        website.publisher && website.publisher['@id'] === publisher['@id'],
        `${file}: the WebSite names its publisher`,
      );
      // Origin-rooted, so every page in every locale describes one entity.
      ok(String(website['@id']).endsWith('/#website'), `${file}: the WebSite @id is origin-rooted`);
    }

    // The page entity has to be the page, and has to join the site.
    const webPages = nodes.filter((node) => String(node['@type']).endsWith('WebPage') || node['@type'] === 'WebPage');
    if (webPages.length) {
      for (const page of webPages) {
        ok(page.isPartOf && page.isPartOf['@id'] === (website && website['@id']),
          `${file}: the WebPage is part of the WebSite`);
        if (canonical && page.url) is(page.url, canonical, `${file}: the WebPage url is the canonical`);
      }
    }

    // A breadcrumb has to be ordered from 1 with no gaps, or it is dropped.
    for (const crumb of byType('BreadcrumbList')) {
      const positions = (crumb.itemListElement || []).map((item) => item.position);
      is(
        JSON.stringify(positions),
        JSON.stringify(positions.map((_, i) => i + 1)),
        `${file}: breadcrumb positions run 1..n in order`,
      );
      for (const item of crumb.itemListElement || []) {
        ok(Boolean(item.name), `${file}: every breadcrumb entry has a name`);
        ok(/^https?:\/\//.test(String(item.item)), `${file}: every breadcrumb entry has an absolute item`);
      }
    }

    // An empty question or answer is a structured-data error, not a thin one.
    for (const faq of byType('FAQPage')) {
      ok((faq.mainEntity || []).length > 0, `${file}: the FAQPage has questions`);
      for (const question of faq.mainEntity || []) {
        ok(Boolean(question.name && String(question.name).trim()), `${file}: every FAQ question has text`);
        const answer = question.acceptedAnswer && question.acceptedAnswer.text;
        ok(Boolean(answer && String(answer).trim()), `${file}: every FAQ answer has text`);
      }
    }

    // Ratings and review counts are the one part of this vocabulary that is
    // worth money to fake, and the one Google issues manual actions over.
    // Nothing here has reviews, so nothing here may claim them.
    ok(!JSON.stringify(nodes).includes('aggregateRating'), `${file}: claims no aggregateRating`);
    ok(!JSON.stringify(nodes).includes('"Review"'), `${file}: claims no reviews`);

    // A null in the graph means a dictionary key that does not exist in this
    // project -- almost always a feature list copied from the previous site,
    // which `JSON.stringify` turns from `undefined` into `null` inside an
    // array rather than dropping. The build succeeds, the property ships
    // empty, and only a validator ever sees it.
    const nulled = [];
    const findNulls = (value, trail) => {
      if (value === null) { nulled.push(trail); return; }
      if (Array.isArray(value)) { value.forEach((item, i) => findNulls(item, `${trail}[${i}]`)); return; }
      if (value && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value)) findNulls(inner, `${trail}.${key}`);
      }
    };
    nodes.forEach((node, i) => findNulls(node, `@graph[${i}]`));
    is(nulled.length, 0, `${file}: no null values in the graph (${nulled.slice(0, 4).join(', ')})`);

    // Same class, caught from the other side: an empty string is a key that
    // exists but was never translated.
    ok(
      !/:\s*""/.test(JSON.stringify(nodes).replaceAll(' ', '')),
      `${file}: no empty-string values in the graph`,
    );
  }

  // --- connection hints ----------------------------------------------------

  // Emitted if and only if the thing they point at is configured. A hint to
  // an origin the page never contacts is a handshake paid for nothing.
  const hinted = [...html.matchAll(/<link[^>]+rel="(?:preconnect|dns-prefetch)"[^>]+href="([^"]+)"/g)]
    .map(([, href]) => href);
  is(
    hinted.some((href) => href.includes('googletagmanager')),
    Boolean(GA4_ID),
    `${file}: hints googletagmanager only when GA4 is configured`,
  );
  is(
    hinted.some((href) => href.includes('googlesyndication')),
    Boolean(ADSENSE_ID),
    `${file}: hints the ad loader only when AdSense is configured`,
  );
  // A preconnect whose CORS mode differs from the eventual request opens a
  // connection that cannot be reused, so the browser opens a second one and
  // the hint has made the page slower. The ad loader is fetched with
  // crossorigin; the analytics tag is not.
  if (ADSENSE_ID) {
    ok(
      /<link[^>]+rel="preconnect"[^>]+href="https:\/\/pagead2\.googlesyndication\.com"[^>]+crossorigin/.test(html),
      `${file}: the ad-loader preconnect is a CORS preconnect`,
    );
  }
  if (GA4_ID) {
    const tag = html.match(/<link[^>]+rel="preconnect"[^>]+href="https:\/\/www\.googletagmanager\.com"[^>]*>/);
    ok(tag !== null && !/crossorigin/.test(tag[0]), `${file}: the analytics preconnect is not a CORS preconnect`);
  }
}

// Every page agreeing on one origin is what makes the canonical checks above
// meaningful in both the placeholder and the configured state.
is(origins.size, 1, `every page shares one origin (saw ${[...origins].join(', ')})`);
const ORIGIN = [...origins][0] || '';
ok(graphPages === indexablePages.length, 'every indexable page carries a graph');

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

if (await exists(path.join(ROOT, 'robots.txt'))) {
  const robots = await readFile(path.join(ROOT, 'robots.txt'), 'utf8');
  ok(/^User-agent:\s*\*/m.test(robots), 'robots.txt addresses every crawler');
  ok(!/^Disallow:\s*\/\s*$/m.test(robots), 'robots.txt does not disallow the whole site');
  const sitemap = robots.match(/^Sitemap:\s*(\S+)/m);
  ok(sitemap !== null, 'robots.txt names a sitemap');
  if (sitemap && ORIGIN) {
    // A sitemap advertised at the wrong origin is fetched from a site that
    // does not exist, and nothing in the build notices.
    is(sitemap[1], `${ORIGIN}/sitemap.xml`, 'robots.txt names the sitemap at this origin');
  }
} else {
  failures.push('robots.txt exists');
}

// ---------------------------------------------------------------------------
// sitemap.xml
// ---------------------------------------------------------------------------

if (await exists(path.join(ROOT, 'sitemap.xml'))) {
  const xml = await readFile(path.join(ROOT, 'sitemap.xml'), 'utf8');
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => decode(loc));
  ok(locs.length > 0, 'sitemap lists URLs');
  is(new Set(locs).size, locs.length, 'sitemap lists no URL twice');

  for (const loc of locs) {
    ok(loc.startsWith(`${ORIGIN}/`), `sitemap entry is on this origin: ${loc}`);
  }

  // Both directions. A listed URL that does not exist wastes crawl budget on
  // a 404; a page missing from the sitemap is one Google has to find on its
  // own, which on a 500-page static site is the difference between indexed
  // this week and indexed eventually.
  const listed = new Set(locs.map((loc) => loc.slice(ORIGIN.length + 1)));
  const built = new Set(indexablePages.map(servedPath));
  const ghosts = [...listed].filter((p) => !built.has(p));
  const orphans = [...built].filter((p) => !listed.has(p));
  is(ghosts.length, 0, `every sitemap entry is a built page (missing: ${ghosts.slice(0, 5).join(', ')})`);
  is(orphans.length, 0, `every built page is in the sitemap (absent: ${orphans.slice(0, 5).join(', ')})`);

  // The canonical is the URL the sitemap must name: listing a non-canonical
  // URL asks Google to index a page that then points away from itself.
  for (const loc of locs.slice(0, 50)) {
    ok(canonicalSeen.has(loc), `sitemap names a canonical URL: ${loc}`);
  }

  if (/<xhtml:link/.test(xml)) {
    ok(
      /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/.test(xml),
      'sitemap declares the xhtml namespace it uses',
    );
    const alternates = [...xml.matchAll(/hreflang="([^"]+)"/g)].map(([, code]) => code);
    for (const code of LOCALE_CODES) {
      ok(alternates.includes(code), `sitemap carries ${code} alternates`);
    }
    ok(alternates.includes('x-default'), 'sitemap carries x-default alternates');
  }
} else {
  failures.push('sitemap.xml exists');
}

// ---------------------------------------------------------------------------
// Locale coverage
// ---------------------------------------------------------------------------

// A locale whose pages never got built is a seventh of the addressable
// traffic missing, and the only symptom is a smaller sitemap.
for (const dir of LOCALE_DIRS) {
  ok(await exists(path.join(ROOT, dir, 'index.html')), `the ${dir} locale has a home page`);
}
ok(LOCALE_CODES.includes(DEFAULT_LOCALE), 'the default locale is one of the locales');

// ---------------------------------------------------------------------------
// Content Security Policy agreement
// ---------------------------------------------------------------------------

if (await exists(path.join(ROOT, '_headers'))) {
  const headers = await readFile(path.join(ROOT, '_headers'), 'utf8');
  const csp = (headers.match(/Content-Security-Policy:\s*([^\n]+)/) || [])[1] || '';
  if (csp) {
    // A hint to an origin the policy forbids advertises a connection the
    // browser is then not allowed to use.
    if (GA4_ID) ok(csp.includes('googletagmanager.com'), 'the CSP allows the origin the page preconnects to');
    if (ADSENSE_ID) ok(csp.includes('googlesyndication.com'), 'the CSP allows the ad origin the page preconnects to');
    // Robots read the markup, but a policy that blocks the stylesheet makes
    // the rendered page Google evaluates look unstyled.
    ok(/style-src[^;]*'self'/.test(csp) || /default-src[^;]*'self'/.test(csp), 'the CSP allows our own stylesheet');
  }
}

// ---------------------------------------------------------------------------

/**
 * Report the over-long titles and descriptions, worst first.
 *
 * Advisory rather than fatal, because where a result page truncates is a
 * content judgement and in seven languages a translation one -- but named
 * rather than merely counted, because "54 pages are too long" is not
 * actionable and "fr/index.html is 313 characters" is.
 */
function advise(entries, what, ideal) {
  if (!entries.length) return;
  entries.sort((a, b) => b[0] - a[0]);
  const worst = entries.slice(0, 3).map(([length, file]) => `${file} (${length})`).join(', ');
  advisories.push(
    `${entries.length} page(s) have a ${what} over ${ideal} characters and may be truncated in results — longest: ${worst}`,
  );
}

advise(longTitles, '<title>', 60);
advise(longDescriptions, 'meta description', 160);

if (failures.length) {
  console.error(`\n${failures.length} FAILED, ${passed} passed\n`);
  for (const failure of failures) console.error(`  x ${failure}\n`);
  process.exitCode = 1;
} else {
  console.log(`All ${passed} SEO checks passed (${indexablePages.length} indexable pages, ${LOCALE_CODES.length} locales).`);
  for (const advisory of advisories) console.log(`  ! ${advisory}`);
}

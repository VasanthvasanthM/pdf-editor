/**
 * Guards the advertising path — the one path on the site that earns money.
 *
 * ## Why this is its own file
 *
 * `check.js` is different in every project in the family, because it verifies
 * whatever that particular site computes. The advertising path is the
 * opposite: byte for byte the same in all of them. So it is checked here, in a
 * file that can be copied between projects unchanged, rather than merged into
 * nineteen different check scripts that would then drift apart.
 *
 * ## Why it reads the built pages and not just the generator
 *
 * Every defect this file exists to catch was invisible to a passing build. An
 * `<ins>` carrying a client id and no unit id, a wrapper whose attribute name
 * AdSense also reads, a policy missing one ad origin: the generator runs, the
 * build goes green, and the pages simply never earn — with nothing in any log
 * to say why, and no way to tell it apart from an approved account that has
 * sold nothing yet. Checking the generator alone would have caught none of
 * them, so the assertions below read the artefact on disk.
 *
 * ## Why it passes in both states
 *
 * Adverts are dormant until ADSENSE_ID is set at build time, so there is no
 * one correct artefact to compare against. These checks instead assert that
 * the pages, ads.txt, the stylesheet and the security policy all agree with
 * *each other*. That holds whether or not the last build had a publisher id,
 * and fails the moment the two halves drift apart — which is exactly the
 * shape every real defect here has taken.
 *
 *   node scripts/check-ads.js
 */

import { readFile, readdir, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
const failures = [];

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

// The family keeps these helpers in site.config.js in some projects and in
// render-utils.js in others. Both shapes are correct; look in both rather
// than making this file care which generation of the harness it landed in.
const config = await import('./site.config.js');
const { ADSENSE_ID, ADSENSE_SLOTS } = config;
const helpers = typeof config.adSlot === 'function'
  ? config
  : await import('./render-utils.js');
const { adSlot, adsenseSnippet } = helpers;

ok(typeof adSlot === 'function', 'adSlot is defined somewhere in scripts/');
ok(typeof adsenseSnippet === 'function', 'adsenseSnippet is defined somewhere in scripts/');
ok(ADSENSE_SLOTS && typeof ADSENSE_SLOTS === 'object', 'ADSENSE_SLOTS is configured');

const LABELS = Object.keys(ADSENSE_SLOTS ?? {});
ok(LABELS.length > 0, 'at least one ad placement label is configured');

// ---------------------------------------------------------------------------
// The generator, in whichever state it is configured for
// ---------------------------------------------------------------------------

if (ADSENSE_ID) {
  ok(/^ca-pub-\d{16}$/.test(ADSENSE_ID), `ADSENSE_ID ${ADSENSE_ID} is a publisher id`);

  for (const label of LABELS) {
    const unit = ADSENSE_SLOTS[label];
    ok(/^\d{10}$/.test(unit), `${label}: ad unit id is ten digits`);

    const html = adSlot(label);
    ok(html.includes(`data-ad-placement="${label}"`), `${label}: wrapper carries data-ad-placement`);
    ok(html.includes(`data-ad-client="${ADSENSE_ID}"`), `${label}: <ins> names the account`);
    ok(html.includes(`data-ad-slot="${unit}"`), `${label}: <ins> names the ad unit`);
    is((html.match(/<ins\b/g) ?? []).length, 1, `${label}: exactly one <ins> per placement`);

    // The defect that cost the most to find: the wrapper used to carry
    // data-ad-slot="mid" as a label, which is the same attribute AdSense reads
    // for the unit id. Google saw a slot id of "mid", found no such unit and
    // filled nothing, silently.
    const wrapper = html.slice(0, html.indexOf('<ins'));
    ok(!wrapper.includes('data-ad-slot'), `${label}: wrapper does not reuse data-ad-slot as a label`);
  }

  const snippet = adsenseSnippet('/assets');
  ok(
    snippet.includes(`pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_ID}`),
    'the loader is the client-scoped AdSense URL',
  );
  ok(snippet.includes('js/ads.js'), 'the snippet also loads ads.js, which does the pushing');
  ok(snippet.includes('crossorigin="anonymous"'), 'the loader is requested with crossorigin=anonymous');
} else {
  // Dormant. Nothing may leak onto the page, including a half-built slot.
  for (const label of LABELS) is(adSlot(label), '', `${label}: no markup without a publisher id`);
  is(adsenseSnippet('/assets'), '', 'no loader without a publisher id');
  for (const label of LABELS) {
    is(ADSENSE_SLOTS[label], '', `${label}: no ad unit id without a publisher id`);
  }
}

// ---------------------------------------------------------------------------
// ads.js — the file that actually fills the slots
// ---------------------------------------------------------------------------

{
  const adsJsPath = path.join(ROOT, 'assets', 'js', 'ads.js');
  ok(await exists(adsJsPath), 'assets/js/ads.js ships with the site');
  if (await exists(adsJsPath)) {
    const src = await readFile(adsJsPath, 'utf8');
    ok(src.includes('ins.adsbygoogle'), 'ads.js selects the <ins> elements');
    ok(src.includes('[data-ad-placement]'), 'ads.js collapses the wrapper by its placement attribute');

    // If this file ever selects on [data-ad-slot] again it will match the
    // <ins> itself rather than the wrapper, and a blocked advert will leave a
    // labelled empty box on the page instead of collapsing.
    ok(!src.includes('[data-ad-slot]'), 'ads.js does not select on the AdSense unit attribute');
  }
}

// ---------------------------------------------------------------------------
// The stylesheet must book the space before the advert arrives
// ---------------------------------------------------------------------------

{
  // The compiled stylesheet, not src/input.css. Projects in this family
  // declare this rule both ways — plain CSS in most, a Tailwind `@apply
  // min-h-[280px]` in others — and the two compile to the same declaration.
  // Reading the compiled file keeps the check indifferent to which, and it is
  // the file that actually ships.
  const cssPath = path.join(ROOT, 'assets', 'css', 'app.css');
  ok(await exists(cssPath), 'the compiled stylesheet ships with the site');
  if (await exists(cssPath)) {
    const css = await readFile(cssPath, 'utf8');
    const rule = /\.ad-slot\s*\{([^}]*)\}/.exec(css);
    ok(rule, '.ad-slot is styled in the compiled stylesheet');
    if (rule) {
      ok(
        /min-height:\s*\d|min-block-size:\s*\d/.test(rule[1]),
        '.ad-slot reserves a minimum height, so the page does not jump when an advert loads',
      );
    }
  }
}

// ---------------------------------------------------------------------------
// The artefact on disk, which has to agree with itself
// ---------------------------------------------------------------------------

const SKIP = new Set(['node_modules', '.git', 'scripts', 'src', 'docs', 'marketing', 'assets']);

async function builtPages(dir = ROOT, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP.has(entry.name)) continue;
      await builtPages(path.join(dir, entry.name), out);
    } else if (entry.name.endsWith('.html')) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const pages = await builtPages();
ok(pages.length > 0, 'the site has been built');

const withAds = [];
for (const file of pages) {
  const html = await readFile(file, 'utf8');
  const rel = path.relative(ROOT, file).split(path.sep).join('/');

  // The old wrapper spelling, anywhere, in any locale.
  ok(!/data-ad-slot="(?:mid|end)"/.test(html), `${rel}: no placement label in data-ad-slot`);

  if (!html.includes('adsbygoogle')) continue;
  withAds.push(rel);

  ok(/data-ad-slot="\d{10}"/.test(html), `${rel}: every <ins> names a real ad unit`);
  ok(/data-ad-placement="[a-z]+"/.test(html), `${rel}: the wrapper carries a placement label`);
  ok(
    html.includes('pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'),
    `${rel}: carries adverts and the loader that fills them`,
  );
  ok(html.includes('js/ads.js'), `${rel}: carries adverts and ads.js`);

  // Placement labels on the page have to be ones the build knows about,
  // otherwise a slot is rendered that no configuration can ever fill.
  for (const [, label] of html.matchAll(/data-ad-placement="([a-z]+)"/g)) {
    ok(LABELS.includes(label), `${rel}: placement "${label}" is a configured slot`);
  }

  // Legal pages are the first thing a reviewer opens, and a tool page with an
  // advert beside a running job costs the visit that would bring someone back.
  const segments = rel.split('/');
  const isLegal = segments.some((s) => ['privacy', 'terms', 'about', 'contact'].includes(s));
  ok(!isLegal, `${rel}: legal and contact pages carry no adverts`);
}

// ---------------------------------------------------------------------------
// ads.txt, which decides whether the inventory is worth bidding on
// ---------------------------------------------------------------------------

{
  const adsTxtPath = path.join(ROOT, 'ads.txt');
  const present = await exists(adsTxtPath);

  if (ADSENSE_ID) {
    ok(present, 'ads.txt is written when a publisher id is configured');
    if (present) {
      const publisher = ADSENSE_ID.replace(/^ca-/, '');
      is(
        (await readFile(adsTxtPath, 'utf8')).trim(),
        `google.com, ${publisher}, DIRECT, f08c47fec0942fa0`,
        'ads.txt authorises this publisher, in the form advertisers parse',
      );
    }
  } else {
    // A stale ads.txt naming an account the site no longer uses is worse than
    // none at all, so the build removes it rather than leaving it behind.
    ok(!present, 'ads.txt is removed when no publisher id is configured');
  }

  // And it has to agree with the pages, whichever state the build was in.
  is(
    present,
    withAds.length > 0,
    `ads.txt and the pages agree (${withAds.length} pages carry adverts, ads.txt ${present ? 'present' : 'absent'})`,
  );
}

// ---------------------------------------------------------------------------
// The security policy, which can block every advert without saying so
// ---------------------------------------------------------------------------

{
  const headersPath = path.join(ROOT, '_headers');
  if (await exists(headersPath)) {
    const policies = (await readFile(headersPath, 'utf8'))
      .split('\n')
      .filter((line) => /content-security-policy:/i.test(line));

    ok(policies.length > 0, '_headers sets a Content-Security-Policy');

    for (const line of policies) {
      const csp = line.slice(line.indexOf(':') + 1).trim();
      const directives = csp.split(';').map((d) => d.trim()).filter(Boolean);
      const names = directives.map((d) => d.split(/\s+/)[0]);

      // A directive written twice is not merged: the browser keeps the first
      // and ignores every repeat, with only a console notice nobody reads.
      const repeated = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
      is(repeated.length, 0, `CSP names no directive twice (${repeated.join(', ')})`);

      const directive = (name) => directives.find((d) => d.split(/\s+/)[0] === name) ?? '';

      if (ADSENSE_ID) {
        const required = {
          'script-src': ['pagead2.googlesyndication.com'],
          'connect-src': [
            'pagead2.googlesyndication.com',
            'googleads.g.doubleclick.net',
            'ep1.adtrafficquality.google',
            'ep2.adtrafficquality.google',
          ],
          // Every Google host that frames an advert. Missing one shows no
          // advert and logs nothing a visitor or an operator would ever see.
          'frame-src': [
            'googleads.g.doubleclick.net',
            'tpc.googlesyndication.com',
            'www.google.com',
            'ep1.adtrafficquality.google',
            'ep2.adtrafficquality.google',
          ],
        };
        for (const [name, origins] of Object.entries(required)) {
          const value = directive(name);
          for (const origin of origins) {
            ok(value.includes(origin), `CSP ${name} allows ${origin}`);
          }
        }

        // The consent message shown to visitors in the EEA and the UK. Without
        // it those visitors see no advert at all, which is most of the
        // valuable traffic.
        for (const name of ['script-src', 'connect-src', 'frame-src']) {
          ok(
            directive(name).includes('fundingchoicesmessages.google.com'),
            `CSP ${name} allows the consent message host`,
          );
        }

        // Creatives are served from hosts that cannot be enumerated.
        ok(/img-src[^;]*https:/.test(csp), 'CSP img-src allows the creative hosts');
      } else {
        ok(
          !/googlesyndication|doubleclick|adtrafficquality/.test(csp),
          'CSP allows no ad origin while adverts are dormant',
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------

if (failures.length) {
  console.error(`\n${failures.length} FAILED, ${passed} passed\n`);
  for (const failure of failures) console.error(`  x ${failure}\n`);
  process.exitCode = 1;
} else {
  const state = ADSENSE_ID ? `live, ${withAds.length} pages carry adverts` : 'dormant';
  console.log(`All ${passed} advert checks passed (${state}).`);
}

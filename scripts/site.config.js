/**
 * Shared build configuration.
 *
 * SITE_URL must match the deployed origin exactly — canonical and hreflang tags
 * are absolute URLs, and a wrong origin there is an SEO bug, not a cosmetic one.
 * Override per environment: SITE_URL=https://example.com npm run build
 */

const PLACEHOLDER_URL = 'https://pdf-editor.pages.dev';

export const SITE_URL = (process.env.SITE_URL || PLACEHOLDER_URL).replace(/\/+$/, '');
export const USING_PLACEHOLDER_URL = !process.env.SITE_URL;

export const DEFAULT_LOCALE = 'en';

/** Locale code -> directory, native label, and OG locale tag. */
export const LOCALES = [
  { code: 'en', dir: '', label: 'English', og: 'en_US', dirAttr: 'ltr' },
  { code: 'es', dir: 'es', label: 'Español', og: 'es_ES', dirAttr: 'ltr' },
  { code: 'pt', dir: 'pt', label: 'Português', og: 'pt_BR', dirAttr: 'ltr' },
  { code: 'fr', dir: 'fr', label: 'Français', og: 'fr_FR', dirAttr: 'ltr' },
  { code: 'hi', dir: 'hi', label: 'हिन्दी', og: 'hi_IN', dirAttr: 'ltr' },
  { code: 'id', dir: 'id', label: 'Bahasa Indonesia', og: 'id_ID', dirAttr: 'ltr' },
  { code: 'ar', dir: 'ar', label: 'العربية', og: 'ar_AR', dirAttr: 'rtl' },
];

/**
 * The key the page's own theme script reads before first paint.
 *
 * Deliberately different from the compress-and-merge tool's key: the two are
 * separate deployments, and sharing a key would mean one site's stored tool
 * selection landing in the other's state validator.
 */
export const STORAGE_KEY = 'pdfedit.state.v1';

/** Absolute URL of a locale's page. */
export function urlFor(locale, path = '') {
  const segments = [locale.dir, path].filter(Boolean).join('/');
  return segments ? `${SITE_URL}/${segments}/` : `${SITE_URL}/`;
}

/** Relative href from one locale's page to another's — keeps the site portable. */
export function relativeHref(fromLocale, toLocale) {
  const up = fromLocale.dir ? '../' : './';
  return toLocale.dir ? `${up}${toLocale.dir}/` : up;
}

/** Where assets live relative to a locale's page. */
export function assetBase(locale) {
  return locale.dir ? '../assets' : './assets';
}

export const BUILD_DATE = new Date().toISOString().slice(0, 10);

/**
 * Year baked into the copyright line.
 *
 * It is a fallback: a small script bumps it to the visitor's current year, so
 * the notice stays right even if the site is not rebuilt in January.
 */
export const BUILD_YEAR = BUILD_DATE.slice(0, 4);


// ---------------------------------------------------------------------------
// Analytics and ads
// ---------------------------------------------------------------------------

/**
 * Both are opt-in through the environment, and both produce *nothing* when
 * unset: no third-party script, no markup, and no widened CSP. A build
 * without them is byte-identical to a build from before they existed.
 *
 * The snippet builders live here, beside the ids they depend on, because both
 * build scripts already import this module and neither has a shared render
 * helper to put them in.
 */
export const GA4_ID = (process.env.GA4_ID || '').trim();
export const ADSENSE_ID = (process.env.ADSENSE_ID || '').trim();

/**
 * One ad unit id per slot label the pages use.
 *
 * A manual AdSense unit needs two attributes, not one: `data-ad-client` names
 * the account and `data-ad-slot` names the unit inside it. Google's loader
 * fills an `<ins>` only when both are present. With the client alone it
 * reports "No slot size for availableWidth" to the console and leaves the box
 * empty — which looks identical to an approved account with nothing sold, so
 * it is the kind of mistake that survives for months. The ids are therefore
 * required alongside ADSENSE_ID rather than optional, and the build refuses a
 * half-configured account in either direction.
 */
export const ADSENSE_SLOTS = Object.freeze({
  mid: (process.env.ADSENSE_SLOT_MID || '').trim(),
  end: (process.env.ADSENSE_SLOT_END || '').trim(),
});

if (GA4_ID && !/^G-[A-Z0-9]{6,}$/.test(GA4_ID)) {
  throw new Error(`GA4_ID "${GA4_ID}" is not a valid measurement ID (expected G-XXXXXXXXXX).`);
}

if (ADSENSE_ID && !/^ca-pub-\d{16}$/.test(ADSENSE_ID)) {
  throw new Error(`ADSENSE_ID "${ADSENSE_ID}" is not a valid publisher id (expected ca-pub- and 16 digits).`);
}

// Checked in both directions, like the publisher id itself, so neither half of
// an ad unit can ship without the other.
for (const [label, unit] of Object.entries(ADSENSE_SLOTS)) {
  const envName = `ADSENSE_SLOT_${label.toUpperCase()}`;
  if (ADSENSE_ID && !unit) {
    throw new Error(
      `${envName} is unset but ADSENSE_ID is set. Create the "${label}" display unit in `
      + 'AdSense and set its ten-digit id; without it that slot renders an empty box.',
    );
  }
  if (!ADSENSE_ID && unit) {
    throw new Error(`${envName} is set with no ADSENSE_ID. Set both, or neither.`);
  }
  if (unit && !/^\d{10}$/.test(unit)) {
    throw new Error(`${envName} "${unit}" is not an ad unit id (expected ten digits).`);
  }
}

/** The GA4 tags, or nothing. External file, so no hash is ever needed. */
export function ga4Snippet(assetBase) {
  if (!GA4_ID) return '';
  return [
    `    <script async src="https://www.googletagmanager.com/gtag/js?id=${GA4_ID}"></script>`,
    `    <script src="${assetBase}/js/analytics.js" data-ga4-id="${GA4_ID}" defer></script>`,
  ].join('\n');
}

/** The AdSense loader, or nothing. The push loop is a file, never inline. */
export function adsenseSnippet(assetBase) {
  if (!ADSENSE_ID) return '';
  return [
    `    <script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_ID}" crossorigin="anonymous"></script>`,
    `    <script src="${assetBase}/js/ads.js" data-adsense-id="${ADSENSE_ID}" defer></script>`,
  ].join('\n');
}

/**
 * One ad slot, or nothing. The wrapper reserves height before the advert
 * arrives, so the page someone is reading does not jump when it loads.
 */
export function adSlot(label) {
  if (!ADSENSE_ID) return '';
  // Both attributes, or none at all. An `<ins>` carrying a client id and no
  // unit id is the one shape AdSense accepts onto the page and then never
  // fills, so a missing id fails the build rather than shipping a blank box.
  const unit = ADSENSE_SLOTS[label];
  if (!unit) throw new Error('adSlot("' + label + '") has no ad unit id in ADSENSE_SLOTS.');
  return [
    `      <aside class="ad-slot" data-ad-placement="${label}" aria-label="Advertisement">`,
    `        <ins class="adsbygoogle" style="display:block" data-ad-client="${ADSENSE_ID}" data-ad-slot="${unit}" data-ad-format="auto" data-full-width-responsive="true"></ins>`,
    '      </aside>',
  ].join('\n');
}

/**
 * Whether adverts also appear on the editor page, not just the guide pages.
 *
 * Off by default, and the reason is worth stating because it is a revenue
 * decision, not a design preference.
 *
 * The guide pages are where search traffic lands, so they are where ad
 * impressions are worth the most anyway. The editor page is different: it is
 * the page with someone's bank statement or signed contract open in it. An ad
 * network's script running in that page does not read the file — it cannot —
 * but it does make the central claim ("nothing about your file leaves the
 * browser") something a visitor has to take on trust rather than something
 * they can verify by watching the network tab. For a tool whose only real
 * advantage over Smallpdf and Adobe is that claim, that trade is usually worth
 * more than the extra impressions.
 *
 * It is a flag rather than a decision baked into the markup, so it can be
 * turned on for a build and measured:
 *
 *   ADS_ON_EDITOR=1 ADSENSE_ID=ca-pub-… npm run build
 *
 * AdSense's own policy is also worth checking before enabling it: a page whose
 * main content is a file-editing canvas can be judged thin on content, and
 * ad-heavy utility pages are a common reason for limited serving.
 */
export const ADS_ON_EDITOR = /^(1|true|yes)$/i.test((process.env.ADS_ON_EDITOR || '').trim());

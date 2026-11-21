# Analytics, Search Console and Core Web Vitals

Everything here is opt-in through environment variables. A build without
`GA4_ID` and `ADSENSE_ID` ships **no** third-party script, no markup for them,
and no third-party origin in the Content-Security-Policy — it is byte-identical
to a build from before they existed. That matters for this project: the privacy
claim is the product, so the default has to be the honest one.

---

## 1. Google Analytics 4

### 1.1 Get a measurement ID

1. [analytics.google.com](https://analytics.google.com) → **Admin** → **Create**
   → **Account**, then a **Property** for the site.
2. Pick **Web** as the platform and enter the final domain.
3. Copy the **Measurement ID** — the `G-XXXXXXXXXX` value.

### 1.2 Install it

Set the environment variable and rebuild. There is nothing to paste into any
file:

```bash
GA4_ID=G-XXXXXXXXXX SITE_URL=https://your-domain.com npm run build
```

In Cloudflare Pages, add `GA4_ID` under **Settings → Environment variables**.

The build then emits two tags into `<head>`, in this order:

```html
<script async src="https://www.googletagmanager.com/gtag/js?id=G-XXXXXXXXXX"></script>
<script src="./assets/js/analytics.js" data-ga4-id="G-XXXXXXXXXX" defer></script>
```

### 1.3 Why it goes there, and why it does not block the page

- **In `<head>`, not at the end of `<body>`.** The loader is `async`, so it
  does not block parsing wherever it sits, and starting the request early means
  the measurement is in place before someone bounces.
- **`async` on the loader, `defer` on the configuration.** `async` lets the
  loader fetch in parallel and run as soon as it arrives. `defer` makes the
  configuration file run after the document is parsed, so it never competes
  with first paint.
- **The measurement ID arrives on a data attribute.** `analytics.js` reads
  `data-ga4-id` from its own tag. The build therefore never interpolates a
  value into executable code, and the file's bytes are identical on every
  build, which is what lets it be cached and hashed.
- **It is a file, not an inline script.** The CSP has no `'unsafe-inline'`, so
  Google's copy-paste `gtag()` snippet would be blocked outright.

Neither script is on the critical path: both are in the CSP's
`script-src`/`connect-src` only when `GA4_ID` is set, and the page works with
both blocked.

### 1.4 What it measures, and what it must never measure

`assets/js/analytics.js` configures GA4 with:

```js
anonymize_ip: true,
allow_google_signals: false,
allow_ad_personalization_signals: false,
```

and records page views plus clicks on elements carrying `data-track` — which in
this project is exactly two: **save** and **download**.

**Nothing about the document is ever sent.** Not its name, not its size, not
its page count, not a hash of it. That is not only a privacy position: the
documents people bring here are contracts and bank statements, and a tool that
promises local processing and then measures the file has broken its promise
whatever the field is named.

If you want to know which tool gets used, add `data-track="…"` to a button. Do
not add anything derived from the file.

---

## 2. Verify the domain in Search Console

A DNS TXT record verifies the whole domain, including every subdomain, and does
not depend on a file staying deployed. With Cloudflare DNS:

1. [search.google.com/search-console](https://search.google.com/search-console)
   → **Add property** → **Domain** (the left-hand option, not URL prefix).
2. Enter `your-domain.com` — no `https://`, no `www`.
3. Google shows a TXT value like
   `google-site-verification=AbCdEf...`. Copy it.
4. In the Cloudflare dashboard: **your domain → DNS → Records → Add record**
   - Type: `TXT`
   - Name: `@` (Cloudflare shows this as the apex/root)
   - Content: the full `google-site-verification=…` string
   - TTL: Auto
   - **Proxy status: not applicable** — TXT records are never proxied. If you
     see an orange cloud you are editing the wrong record type.
5. Save, wait a minute or two, then press **Verify** in Search Console.

If verification fails, check the record resolves before retrying:

```bash
dig +short TXT your-domain.com
nslookup -type=TXT your-domain.com      # Windows
```

Two gotchas that account for most failures: entering `your-domain.com` in the
**Name** field instead of `@` (which creates
`your-domain.com.your-domain.com`), and Cloudflare's **DNSSEC** being
mid-rollout, which can delay propagation.

---

## 3. Submit the sitemap

`npm run build` regenerates `sitemap.xml` by **walking the built output** for
`index.html` files rather than from a hardcoded list, so it is structurally
incapable of advertising a page that 404s. It currently lists 126 URLs: 7
locale home pages, 91 guide pages (13 topics × 7 locales), and the legal pages.

Each entry carries `<loc>`, `<lastmod>` and one
`<xhtml:link rel="alternate" hreflang="…">` per locale plus `x-default`, which
is what stops the seven translations of a page being read as duplicates.

In Search Console: **Sitemaps** → enter `sitemap.xml` → **Submit**.

### Checklist

- [ ] `SITE_URL` was set at build time, and `sitemap.xml` lists the real domain
      (`grep -c 'pages.dev' sitemap.xml` should print `0`)
- [ ] `robots.txt` names the sitemap and does not disallow anything
- [ ] Sitemap submitted and reporting **Success**, not "Couldn't fetch"
- [ ] **URL Inspection** on `/` and on one guide page → *URL is on Google*
- [ ] **Indexing → Pages** shows no "Alternate page with proper canonical
      tag" surprises; if it does, `SITE_URL` was wrong on some build
- [ ] **Experience → Core Web Vitals** has data (needs ~28 days of traffic)
- [ ] Enhancements shows the **FAQ** and **HowTo** structured data without
      errors

Re-submission is not needed after each deploy — Google re-reads the sitemap on
its own schedule and `<lastmod>` tells it what changed.

---

## 4. Core Web Vitals

### What to expect

This site should score well without any tuning, because there is almost nothing
to it: no framework, no web fonts, one stylesheet, and the heavy work happens
only after a deliberate user action.

| Metric | Expectation | Why |
| --- | --- | --- |
| **LCP** | Good | The largest element is the heading. No render-blocking font, no hero image. |
| **CLS** | Good | Ad slots reserve their height before the advert arrives; the theme is applied before first paint, so there is no flash and no reflow. |
| **INP** | Good on the guide pages | They are documents. |

### The one that needs watching: INP on the editor page

Everything that could block the main thread lives here, and three things keep
it from doing so:

- **Rendering happens in a worker.** This is the big one, and it is why the
  CSP's `worker-src` directive is asserted in `npm run check`. If the worker is
  blocked, pdf.js falls back to the main thread and INP collapses — without
  throwing an error anywhere.
- **Pages render one at a time** as they scroll into view, and canvases are
  released when they scroll well out of it. A 200-page document rendered
  eagerly would be gigabytes of canvas.
- **The renderer is fetched during idle time**, so the first open feels
  immediate rather than pausing for two megabytes.

Saving a very large document is a single synchronous-feeling burst of work in
the engine. It is behind an explicit button press with a progress curtain,
which is the right place for it — but it is the first thing to look at if INP
regresses.

### How to check

```bash
# Lighthouse, mobile profile, against the deployed site
npx lighthouse https://your-domain.com/ \
  --preset=desktop --only-categories=performance --view

npx lighthouse https://your-domain.com/sign-pdf/ \
  --form-factor=mobile --throttling-method=simulate --view
```

Lighthouse cannot measure INP (it needs real interactions), so for the editor
page use Chrome DevTools → **Performance** → record while opening a PDF and
placing a signature, and look for long tasks over 200 ms.

Field data, which is what Search Console reports, comes from the Chrome User
Experience Report and needs real traffic before it appears.

### After each deploy

- [ ] `npm run check` passes (4,900+ assertions, including the CSP directives)
- [ ] `node scripts/browser-test.js` passes against the built site — this is
      the check that proves the renderer actually rendered
- [ ] Open a PDF on a phone, sign it, save it
- [ ] Turn off the network after the page loads and confirm it still works

---

## 5. AdSense

Set `ADSENSE_ID=ca-pub-…` and rebuild. The build then:

- adds the loader to the **guide pages** (and to the editor page only when
  `ADS_ON_EDITOR=1` — see `docs/DEPLOY.md` for why that is off by default),
- widens the CSP to exactly the Google ad origins and no others,
- writes `ads.txt` with your publisher ID, and deletes it again if the ID is
  removed, so a stale file cannot outlive the account it names.

`assets/js/ads.js` activates the slots from a file rather than inline, because
Google's own `(adsbygoogle = window.adsbygoogle || []).push({})` snippet is
inline script and the CSP forbids it. It also collapses the reserved space when
the loader never arrives, so an ad blocker leaves no labelled empty box.

### The privacy claim and adverts

Running adverts changes what the privacy policy must say, and
`scripts/legal-content.js` already handles it: the advertising paragraph swaps
between an "no adverts, no advertising cookies" version and one that discloses
Google's cookie use, EEA/UK consent, and what Google receives. It is driven by
the same environment variable, so the policy cannot drift out of step with the
build.

What does **not** change is the central claim, and it is worth being precise
about why: the ad script runs in the page, but the document is never uploaded
by anyone — there is no server to upload it to. A visitor can verify that in
their own network tab, which is why keeping the editor page free of
third-party script by default is worth more than the extra impressions.

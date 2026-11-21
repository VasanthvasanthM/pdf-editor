# Code review

A review of this codebase against the criteria that matter for a static,
client-side utility: performance, responsiveness, SEO and accessibility, state
handling and security, and Cloudflare Pages compatibility.

Issues found during the review were fixed rather than listed as outstanding;
each is recorded below with what the symptom would have been, because the
symptom is the useful part.

---

## Critical issues found and fixed

### 1. Exponent notation could truncate a page's content stream

`num()` in `pdf-content.js` formats every number written into a content
stream. `Number.prototype.toFixed` switches to exponent notation at 1e21
regardless of the precision requested, so a coordinate that large produced
`1.2e+21` — which is not a PDF number. A reader that meets one abandons the
rest of the stream, so the page renders up to the mistake and then goes blank.

No real coordinate comes near this (the largest page PDF permits is 14,400
points on a side), so the fix is to clamp before formatting rather than to
widen the formatter. Caught by an assertion that no output of `num()` may
contain `e`.

### 2. Work in progress could be lost by its own debounce

The snapshot that protects against an accidental refresh was written 1,200 ms
after the last edit. If the page went away inside that window — which is
precisely when an accidental refresh happens — the edit was lost. The feature's
one promise failed in its own worst case.

Fixed by flushing on `visibilitychange` → hidden and on `pagehide`, the same
pattern `store.js` already used for `localStorage`. Caught by the browser test,
which now makes an edit and hides the page with no wait at all.

### 3. A pending autosave could be stored against the wrong document

Closing a document, or opening a second one, left the previous document's
debounced snapshot armed. It could then fire and write *that* document's
placements into the record holding the *new* document's bytes — so a restore
would reopen one file with another file's edits positioned on it.

Fixed by cancelling the timer in both `closeDocument()` and `openFile()`.

---

## Performance and efficiency

**Rendering is the only expensive thing here, and it is bounded three ways.**

- It runs in a **worker**. This is load-bearing and silent when broken: if the
  CSP blocks the worker, pdf.js falls back to the main thread and every
  document freezes the tab for seconds without throwing. `npm run check`
  asserts `worker-src` is in the generated `_headers`, and the browser test
  asserts a page actually rendered.
- Pages render **one at a time** as they scroll into view, via
  `IntersectionObserver`. A rendered A4 page at readable zoom on a 2× screen is
  roughly 30 MB of canvas; a 200-page document rendered eagerly would be
  several gigabytes and the tab would die with no message, which is the worst
  failure mode available because the user loses everything and learns nothing.
- Canvases are **released** when they scroll well out of view, by setting
  `width` and `height` to zero. Removing the element alone leaves the backing
  store allocated until the collector runs, which on iOS is routinely too late.

**Device pixel ratio is capped at 2.** A phone reporting 3 or 4 triples the
memory for sharpness nobody can see at that size, and those are the devices
with the least to spare. Past a total pixel budget the viewer drops to 1× and
says so, rather than refusing to open the document.

**The renderer is fetched during idle time** (`requestIdleCallback`) while the
user is still choosing a file, and `_headers` caches `assets/vendor/*` as
immutable, so it is fetched once per visitor rather than once per visit.

**Signatures are vector, not bitmap.** A drawn signature is stored as stroke
points and written as Bézier curves — a few hundred bytes rather than a few
hundred kilobytes, resolution-independent, and crisp when printed. This was a
correctness decision as much as a size one: a bitmap drawn in a 400-pixel box
and placed at 200 points is visibly soft, which is what makes a signed PDF look
like a photocopy of one.

**Where the main thread does block:** saving a very large document rewrites the
whole object graph in one pass. It is behind an explicit button with a progress
curtain, which is the right place for it, but it is the first thing to look at
if INP regresses. The engine yields to the UI every few pages during the copy.

**No dependencies ship to the browser** except the vendored renderer. No
framework, no bundler, no web font. `pdf-lib` and `puppeteer-core` are
dev-only, used to generate test fixtures and to verify the output against an
independent implementation.

---

## Responsiveness and UI/UX

- Layout is a single `lg:grid-cols-12` split — palette and document — that
  stacks to one column below the `lg` breakpoint. Verified at 390 px in the
  browser test, which asserts
  `documentElement.scrollWidth - clientWidth <= 1`.
- Touch targets: `.btn` has `min-h-[2.75rem]` (44 px), and every inline
  checkbox and radio label carries `min-h-[2.5rem]` so the label, not just the
  12 px control, is tappable.
- `touch-action: none` on the signature pad and on placements, so drawing and
  dragging do not fight the page's scroll.
- **Pointer events throughout**, never separate mouse and touch paths. The
  "works on my phone but not my tablet" complaints in this category come from
  two code paths drifting apart with only one of them tested.
- Logical CSS properties (`inset-inline-end`, `padding-block`, `ps-*`/`pe-*`)
  so the Arabic layout mirrors without a second stylesheet.
- The theme is applied by an inline script **before first paint**, so there is
  no flash of the wrong palette. `npm run check` asserts that script and
  `store.js` agree on the storage key — a mismatch is invisible except as a
  flash on every visit.

### Honest scoping on mobile

The spec is explicit that faking mobile support is what users complain about in
paid tools. Sign, fill and view work properly on a phone. The palette stacks
above the document rather than beside it, which is the right trade for the
narrow width.

---

## SEO and accessibility

**Semantics.** One `<h1>` per page, `<header>`/`<main>`/`<footer>`, `<nav>`
with `aria-label`, `role="tablist"`/`tab` on the tool palette with
`aria-selected` and managed `tabIndex`, and `<dl>` for the summary's
label/value pairs.

**Announcements.** A `role="status" aria-live="polite"` region announces
opening a document, placing an item, and completing a download — the three
moments where something happens away from the keyboard focus. Toasts are also
`role="status"`.

**Keyboard.** Placements are focusable, deletable with Delete/Backspace, and
nudgeable with arrow keys (one point, or ten with Shift). That is not a
nicety: placing a signature precisely on a line with a trackpad is awkward, and
on a form it genuinely matters.

**Decorative vs meaningful.** Every inline SVG is `aria-hidden="true"` with the
label on the control. The page canvases are `aria-hidden` too — a screen reader
should not be told about a picture of a page it cannot read.

**Meta and structured data.** Title, description, keywords, canonical, Open
Graph (with `og:locale` and six `og:locale:alternate`), Twitter card, and
JSON-LD: `WebApplication` + `FAQPage` on the home pages, `HowTo` +
`BreadcrumbList` on the 91 guide pages. The browser test parses every
`application/ld+json` block to confirm it is valid JSON, because a trailing
comma there is silent.

**hreflang.** Every page declares all seven locales plus `x-default`, in the
markup and again in the sitemap. `lang` and `dir` are set per locale, and
`check.js` verifies no locale is missing a key and that every `{placeholder}`
matches English — a dropped placeholder renders a literal brace to users of
that one language and nobody else.

**The `noscript` case.** The editor needs JavaScript and says so plainly,
pointing at the guide pages, which are static prose and work without it.

### One real limitation

Non-Latin text cannot be *added* to a PDF in this release, and the site says so
in all seven locales — including Hindi and Arabic, where the people most likely
to try are reading. The alternative would be writing a row of empty boxes into
someone's document, so the editor detects the script and refuses with a
specific message naming it. The refusal is checked in both the Node and browser
suites.

---

## State management and security

**`localStorage` is treated as untrusted input.** It is writable by anything
that can run script on this origin, and its values reach the PDF engine, so
every field is validated individually on read against an explicit validator and
replaced with its default if it fails. Saved signatures get a structural
validator (stroke counts, point counts, a strict data-URL pattern, a size cap).

**Access is probed once in a `try`/`catch`.** Safari's private mode and blocked
cookies throw on access rather than returning null, and the UI says storage is
unavailable instead of failing silently.

**Quota is handled.** On a failed write the signatures — the only large thing
stored — are dropped and the preferences retried, rather than losing both.

**No XSS surface.** Nothing user-supplied is ever assigned to `innerHTML`.
Every dynamic node is built with `createElement` and `textContent`, including
field labels and tooltips read out of the PDF — which are attacker-controlled
if the document is. `applyTranslations` writes with `textContent` too, so a
dictionary cannot inject markup either. There is no `eval`, no `new Function`,
no inline event handler, and `isEvalSupported: false` is passed to pdf.js so a
document's own script is never run.

**The CSP is the backstop**, and it is strict: `script-src 'self'` plus two
SHA-256 hashes with no `'unsafe-inline'`, `connect-src 'self'`,
`object-src 'none'`, `form-action 'none'`, `frame-ancestors 'none'`. Because
`connect-src` is `'self'`, the page is not *permitted* to send a document
anywhere even if it tried — the privacy claim is enforced by the browser, not
only by the code.

**The document is written to disk, and this is disclosed.** Keeping work across
a refresh means keeping the file in IndexedDB. It is off-able, deleted
automatically after a day, removable in one click, and described in the privacy
policy in all seven locales — the policy was amended for this project
specifically, because the inherited text said only preferences were stored and
a published claim that is false is worse than no page at all.

**The output contains no history.** Saving rewrites the whole document rather
than appending an incremental update. An incremental update leaves the previous
version of every object in the bytes, so a cleared field or a removed
signature would still be recoverable with a text editor — unacceptable for a
tool whose argument is privacy. The full rewrite also drops unreferenced
objects, which usually makes the edited file smaller than the original.

**Metadata is stripped by default**: author, producer and timestamps. People
sending a filled form to a stranger generally do not intend to send their
computer's account name with it.

---

## Cloudflare Pages compatibility

- **100% static.** No functions, no `_worker.js`, no middleware, no runtime
  environment variables. The build produces HTML, CSS, JS and JSON.
- **Relative asset paths throughout**, resolved per locale depth
  (`./assets` at the root, `../assets` in `/es/`, `../../assets` on a guide
  page), so the site works from a subfolder and locale folders are not special.
- The i18n runtime resolves dictionary URLs against `import.meta.url`, not
  against the page, so a fetch from any page depth lands correctly.
- **Absolute URLs only where the spec requires them** — canonical, `hreflang`,
  `og:url`, JSON-LD, sitemap — all from `SITE_URL`, with a build warning when
  it is unset because the wrong origin there is an SEO fault, not a cosmetic
  one.
- `_headers` is generated, never hand-edited, so the CSP hash list cannot drift
  from the templates. The dev server parses the same file, so a CSP that breaks
  the app fails locally rather than after deploy.
- `.assetsignore` keeps `node_modules`, `src`, `scripts` and `docs` out of the
  upload.
- `404.html` is present, and the dev server serves it the way Pages does.

---

## Optimisations and best practices

### Deliberate decisions worth keeping

- **Coordinate mapping lives in one module with its own tests.** Canvas y
  versus PDF y, an offset `/MediaBox`, a `/CropBox`, and `/Rotate` are four
  separate things that must all agree; getting one right and three wrong
  produces a bug that looks random ("the signature landed in the wrong
  corner"). `pdf-geometry.js` has round-trip assertions for every rotation at a
  non-unit scale, and nothing else in the codebase is allowed to subtract a y
  coordinate by hand.
- **Font metrics are the published AFM widths, not canvas measurements.**
  Canvas measures the *browser's* font; the reader will use its own. A text box
  positioned from canvas metrics drifts along the line, which is the usual cause
  of text overflowing a form field by a character or two.
- **Appearance streams are generated rather than left to `/NeedAppearances`.**
  Acrobat honours that flag; Preview, Chrome, Firefox and most phone viewers do
  not. Relying on it produces the single worst outcome in this category: the
  user fills the form, sends it, and the recipient opens an empty one.
- **Overlays are bracketed in their own graphics state,** and the page's
  original content is bracketed too. Content streams in the wild routinely end
  mid-state, and appended content inherits the leftover clip path or transform.
- **The engine is verified against pdf-lib, not against itself.** Fixtures are
  built with it and every output is read back with it, so an unrelated
  implementation has to agree before a check passes.

### Possible future work

- **`fitSize` is a linear scan** in 0.5 pt steps and re-wraps at each one. It
  runs once per auto-sized field, so it is irrelevant at real form sizes; a
  binary search would be tidier on a form with hundreds of fields.
- **`#releaseDistant` calls `getBoundingClientRect` per rendered page** on
  every intersection change. Bounded by the keep-margin (a handful of pages),
  but it reads layout in a scroll-adjacent path and could use the observer's
  own `boundingClientRect` instead.
- **The nasty-file corpus is still synthetic.** Fixtures are generated, plus a
  deliberately corrupted xref and a truncated file. The spec is right that a
  corpus of real linearised, incrementally-updated and hybrid-xref files should
  exist; the inherited parser already does recovery-by-scanning, which is the
  right foundation, but it is not yet tested against the genuinely strange
  files it was written for.
- **Unbalanced `q` in page content** is handled by bracketing, which fixes one
  leftover level. A page leaking several would still affect an overlay. Fixing
  it properly needs a graphics-state-tracking parse of the original stream,
  which is a real cost for a rare and visibly-wrong-rather-than-silently-wrong
  failure.

---

## Verification

```bash
npm run check                  # 4,963 assertions: engine + content pipeline
npm run serve                  # dev server, applying the real _headers
node scripts/browser-test.js   # 63 assertions in real Chrome, end to end
```

The two suites are deliberately split. `check.js` covers everything that is a
pure function of its input — parsing, writing, geometry, metrics, appearance
streams, the object-graph rewrite, and every dictionary — and runs in Node.
`browser-test.js` covers what only exists in a browser: the renderer, the
canvas work, IndexedDB, pointer input, and whether the shipped CSP actually
permits the app to run. The last of those is invisible to every other check
and would break the whole tool on the deployed site.

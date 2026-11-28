# Acrobat-style rebuild — working note

**Written 2026-11-20. Read this first if the conversation was lost.**

This note exists because the session that started this work was lost once
already. It records the decision, not the conversation.

---

## 1. What the user asked for

The user reviewed the editor as it stands and said it was built **the wrong
way**. They then supplied seven screenshots of **Adobe Acrobat (web)** as the
reference for what "right" looks like, and asked for:

- a **real-time PDF editor** — direct manipulation on the page, not a form
  with an Apply button;
- support for **text, tables and images** in the document;
- **every tool visible in those screenshots** (enumerated in §3);
- **Google AdSense** on the site, because the point is to earn.

## 2. What was wrong with the current build

Nothing in the engine. The fault is the **interaction model** in
`src/index.template.html` and `assets/js/app.js`.

Today the page is a **task form**: an intro screen, a drop zone, then a
`#workspace` with left-hand accordion panels (add text, signature, form
fields, explain) beside a read-only `#pages` viewer. To put text on a page you
fill in `#text-value`, `#text-face`, `#text-size`, `#text-color`, then click to
place, then press Apply. Each panel owns one job and the document is only
changed when a panel says so.

Acrobat inverts this. **The page is the interface.** You pick a tool from a
strip, act directly on the document, and what you placed stays live — select
it, drag it, resize it, restyle it, delete it, undo it — until you save. The
panels are secondary.

So the rebuild is a **UI and document-model rebuild, not an engine rewrite**:

- **Keep** every `assets/js/pdf-*.js` module. The from-scratch engine (lexer,
  xref, filters, writer, fonts, geometry, content streams, image embedding,
  rewrite, AcroForm) is the expensive part and it is sound. Keep `viewer.js`
  (pdf.js integration), `signature-pad.js`, `store.js`, `i18n.js`.
- **Keep** the whole site harness: 7 locales, landing pages, sitemap, legal
  pages, `_headers`, both test suites.
- **Replace** `app.js` and the `#workspace` half of the template with an
  object-model editor (§4).

## 3. The tools in the screenshots — the checklist

The left rail is **All tools**; the floating vertical strip holds the live
tools, each a button with a **flyout submenu**. Top bar, right rail and the
text-selection popup complete it. This is the acceptance list.

### Top bar
`All tools` · `Edit` · `Convert` · `E-Sign` | undo · redo | find text ·
accessibility · save · upload · print | `Share` | AI assistant

> `Convert` and the AI assistant are **not** in scope — there is no server and
> no model. Decide between dropping them and replacing them with something
> honest (see §7).

### Floating tool strip, top to bottom
| # | Tool | Flyout items |
| --- | --- | --- |
| 1 | Selection | Select · Pan |
| 2 | Comment | Add a comment · Replace selected text · Insert text · Add text comment · Attach file |
| 3 | Markup | Highlight · Underline · Strikethrough |
| 4 | Draw | Draw · Line · Arrow · Rectangle · Circle · Text callout · Polygon · Cloud · Connected lines · Stamps palette |
| 5 | Fill & Sign | Type text · Crossmark · Checkmark · Dot · Circle around · Cross out |
| 6 | Signature | Add Signature · Add Initials |
| 7 | Snapshot | capture a page region as an image |

Each strip tool also carries its own **persistent options** below the
flyout — colour swatch, thickness/weight menu, eraser, pin (keep tool active
after one use). Those are visible in screenshots 3 and 4 and are part of the
work, not decoration.

### Right rail
rotate · add page · delete page · extract/export page · bookmarks ·
duplicate · page number box with prev/next · zoom in · zoom out · fit

### Text-selection popup (screenshot 7)
Appears on selecting page text, anchored to the selection: a row of markup
icons (comment, highlight, underline, strikethrough, snapshot, two text
styles) above a menu — `Copy text` · `Edit text` · and Acrobat's AI items
(`Simplify`, `Define`, `Ask AI Assistant`, `Share text to WhatsApp`).

> Ours: keep **Copy text**, **Edit text**, the markup row, and a plain
> **Share text** (Web Share API, no WhatsApp branding). Drop the AI items.

### Left "All tools" panel
A scrollable list — Export · Edit · Create · Combine files · Organize pages ·
Scan & OCR · Protect · Redact · Compress · Prepare a form · Request
e-signatures. It is the discovery surface; each row selects the matching strip
tool or panel. Rows we cannot honestly serve (OCR, Protect, Convert) must be
**absent, not disabled-with-an-upsell** — the README's "what it deliberately
does not do" promise still holds.

## 4. The architecture that makes it real-time

One idea carries the whole rebuild: **an edit layer of live objects over each
rendered page, committed to the PDF only on save.**

```
pdf.js canvas  (pixels, never written to)
  + text layer (pdf.js, for selection and the popup)
  + EDIT LAYER (ours — absolutely positioned DOM/SVG, one per page)
      every object: { id, page, type, x, y, w, h, rot, style, payload }
      types: text, whiteout, image, signature, highlight, underline,
             strike, draw, line, arrow, rect, ellipse, polygon, cloud,
             callout, stamp, tick, cross, dot, circle-around, note, table
```

- **Model first.** One `doc.objects` array is the single source of truth.
  Every tool creates/edits objects; nothing touches the PDF until save.
- **Undo/redo is a command stack over that array**, not per-panel state. The
  top bar's undo arrows are real and global.
- **Selection and handles are generic** — one transform controller for every
  object type, so a new tool costs a renderer and a serialiser, nothing else.
- **Save walks `doc.objects` once** and routes each to the existing engine:
  text/table → `pdf-content.js` + `pdf-fonts.js`; images/signatures →
  `pdf-image-embed.js`; shapes and markup → new content-stream ops (or real
  `/Annot`s for comment, highlight, underline, strike — a comment must stay a
  comment in Acrobat); form fills → `pdf-form.js`. Then `pdf-rewrite.js`.
- **`pdf-geometry.js` stays the one place canvas ↔ PDF space is converted.**
  The README is right that this is the trap; the edit layer must use it rather
  than inventing a second mapping, and it must hold at every page rotation.

### Where the hard parts are
- **Editing existing text** (`Edit text` in the popup). Already half-built:
  `pdf-text-extract.js`, `pdf-text-rewrite.js`, `pdf-explain.js`. Acrobat-like
  "click the paragraph and type" needs line-box grouping + re-layout within the
  original box. Keep `pdf-explain.js` honest for the cases it cannot do.
- **Tables.** A PDF has no table objects. Scope is: **draw a new table** (grid
  of cells, editable text per cell, rendered as lines + text at save) and
  **extract an existing one** to CSV. Editing a table already in the file as a
  table is not achievable and must not be implied in the UI.
- **Non-Latin text** still needs shaping + font embedding — unchanged, still
  refused with an explanation, still listed in §"deliberately does not do".

## 5. Ads

Google AdSense. `assets/js/ads.js` already exists and is correct — it pushes
one `{}` per `<ins>` from a file because the CSP forbids inline script.

**Corrected 2026-11-20 after reading the code — the earlier draft of this
section was wrong, and acting on it would have meant rebuilding what is
already there.** The ad system is **complete and dormant**, not missing:

- **The CSP is already conditional and correct.** `scripts/build-pages.js`
  adds every Google origin — `script-src`, `frame-src`, `img-src`,
  `connect-src`, including the ad-traffic-quality and consent hosts — the
  moment `ADSENSE_ID` is set. Better, it **fails the build in both
  directions**: an `ADSENSE_ID` with a CSP that would block it, or a CSP that
  allows ads with no id configured. That is the bug class from the memory note
  already designed out.
- **`scripts/check-ads.js` is 149 assertions** that run on every `npm run
  check`, currently reporting "passed (dormant)".
- **Slot ids are validated too**: `ADSENSE_SLOT_MID` and `ADSENSE_SLOT_END`
  are required alongside the publisher id, and a half-configured account is
  refused rather than shipped.

**So the only thing missing is a real account.** To switch ads on:

```bash
ADSENSE_ID=ca-pub-0000000000000000 \
ADSENSE_SLOT_MID=0000000000 \
ADSENSE_SLOT_END=0000000000 \
SITE_URL=https://the-real-domain npm run build
```

**Placement is already policy-safe and should stay that way.** Slots live on
the 13 SEO landing pages and the legal/guide pages — the pages that will
actually rank and earn. The editor page carries **no `<ins>` at all** unless
`ADS_ON_EDITOR=1`, and even then only the loader. Do **not** put ads inside the
editor chrome: AdSense forbids units that could be mistaken for part of the
interface, and a strip beside a floating toolbar is exactly that.

The genuine blocker is the one in the project memory: **launch**. AdSense
approval needs a real domain and real traffic, and `thetoolcove.com` plus
approval are still unfinished across all eighteen sites. No code change here
moves that.

## 5a. What is built (2026-11-20)

Steps 1–3 of the build order below are done and verified in a real browser.

| Piece | Where | State |
| --- | --- | --- |
| Shape and markup engine | `assets/js/pdf-shapes.js` | 18 new placement kinds, drawn into the page content stream |
| Session dispatch | `assets/js/pdf-edit.js` | kinds merged in, wording script-checked, `batch()` and `forgetLast()` added |
| Tool catalogue | `assets/js/editor-tools.js` | 7 strip groups, 30 tools, the gesture taxonomy, icons, shortcuts |
| Chrome and object layer | `assets/js/editor-ui.js` | command bar, catalogue column, floating strip with flyouts, page rail, selection popup, live objects |
| Styling | `src/input.css` | the whole shell, logical properties throughout, phone layout |
| Wiring | `assets/js/app.js` | hosts the shell; the old panel-driven placement layer deleted |

Working end to end: select/pan, type text **in place on the page**, all six
fill-and-sign marks, signatures and initials, freehand ink, line, arrow,
rectangle, circle, callout, polygon, cloud, connected lines, stamps,
highlight/underline/strikethrough **snapped to the document's own text lines**,
notes, images, tables, white-out, snapshot; selection with drag, corner
resize, endpoint drag, arrow-key nudge, duplicate, delete; a per-object
options bar; global undo/redo; page rail and zoom.

**Four real bugs were found and fixed while verifying, three of them
pre-existing:**

1. **Every inline script was CSP-blocked on any Windows build.** The build
   hashed the file's CRLF bytes; browsers normalise CRLF to LF before hashing.
   Fixed in `scripts/render-utils.js`. This silently disabled the theme script
   and the copyright-year script on the deployed site.
2. **Restoring stored work reused placement ids.** `nextId` restarts at 1 on
   every page load, so the first new placement collided with a restored one —
   and since `update`/`remove` match by id and take the first hit, editing the
   new object silently changed the old one. Fixed in `restore()`.
3. **`update()` could not undo a key it had added.** `Object.assign` restores
   values but cannot remove keys, so undoing a colour left the colour behind.
   Fixed by recording which keys the patch introduced.
4. The markup hit test used a threshold proportional to the line height, so a
   horizontal swipe — a band a few pixels tall — never matched anything.

### Page commands (2026-11-21)

The rail's five buttons are live: **rotate, insert a blank page, delete,
duplicate, and keep this page only.** Each is a replayable operation on
`EditSession.pageOps`, applied to a fresh rewriter on every save exactly as
placements are, so saving twice stays idempotent and page changes survive into
the stored snapshot.

- `pdf-rewrite.js` gained the tree surgery: `flattenPageTree` (materialising
  inherited `/MediaBox`, `/Resources`, `/CropBox` and `/Rotate` first, which is
  the step that stops a moved page silently changing size), then `rotatePage`,
  `deletePage`, `duplicatePage`, `insertBlankPage` and `keepPages`.
- Deleting prunes `/AcroForm` fields whose widgets lived on the removed page,
  and duplicating drops widgets from the copy — two widgets for one field is
  not a valid form.
- `write()` now drops unreachable objects, so deleting a scanned page actually
  shrinks the file rather than leaving its image in the table.
- The viewer is **reopened** on rebuilt bytes after every page command. There
  is no way to add a page to a document pdf.js has already parsed, and faking
  it in the overlay would put the preview and the output out of step.

**Three more bugs found and fixed while building it:**

5. **Rotating a page spun every mark already on it.** Drawing is uprighted for
   the reader, so the matrix depends on `/Rotate` — using the page's *current*
   rotation meant a mark stayed at the same spot on the paper but no longer
   lined up with the words under it. A placement now records the rotation it
   was made under and is drawn with that, in the file and in the preview.
6. **A blank page could not be added at the end**, because the guard treated
   the position as a page index rather than a gap between pages.
7. **`work.saveSnapshot` read and wrote in two transactions.** Closing one
   document and opening another inside that window stored one file's bytes
   with another file's edits, and the next restore offered a document whose
   marks belonged elsewhere — or none at all. It is one transaction now, and
   records carry a `docKey` so a snapshot already in flight when the document
   changes is refused rather than grafted on. This was caught as a one-in-
   several-runs flake in the browser suite; it was real.

### The page panel (2026-11-21)

"Organise pages" in the catalogue, and the thumbnails button on the rail, open
a column of page thumbnails — the only place the document's shape is visible
as a whole. Each row carries rotate, duplicate and delete for that page, the
page being read is marked, and clicking a thumbnail jumps to it.

**Dragging a thumbnail reorders the document.** That is a sixth page
operation, `reorder`, validated as a permutation rather than a position: a
short, repeated or out-of-range order would quietly drop or double pages, so it
is refused outright. An order that changes nothing is not recorded, because a
no-op in the history is an undo that appears to do nothing.

Implementation notes worth keeping:

- Thumbnails rasterise as they scroll into view, through an
  `IntersectionObserver` against the viewport — a 200-page document would
  otherwise render 200 pages the moment the panel opens.
- Rows have a **fixed height**. Sizing them from the page's aspect ratio made
  a portrait thumbnail 364px tall in a 280px column, so two filled the panel
  and the list could not be scanned — which is the one thing a page panel is
  for. The browser suite now asserts rows stay under 220px.
- The drag uses pointer events rather than HTML drag-and-drop, so the same
  gesture works with a finger, and the drop line is drawn *between* rows
  because "between page 2 and page 3" is what is being chosen.
- The panel rebuilds itself on `structureChanged`, since every thumbnail is of
  a page that may now be somewhere else, or gone.

### Redesigned away from Acrobat (2026-11-23)

The user looked at the finished Acrobat-shaped interface and said it looked
like Adobe and Microsoft, and asked for something people would enjoy opening.
Fair: §3 of this note is an acceptance list copied from screenshots of a
professional tool, and following it faithfully produced a professional tool.

What changed — chrome only; modes, gestures and the object layer are
untouched:

- **One horizontal toolbar with words on it.** Eleven buttons, each an icon
  *and* a label, with a menu only where the variants are genuinely siblings
  (markup, shapes, sign, ticks, comments). Everything rarer is under one
  **More** button. The dark floating column of unlabelled symbols is gone.
- **The catalogue column is gone.** It listed the same tools a second time and
  cost a sixth of the window. The column now opens only when a tool needs the
  room — the signature pad, the form, the page thumbnails — and closes after.
- **The right rail is gone.** Page number and zoom live in a soft pill at the
  foot of the document, where every reader people already use puts them. The
  page commands moved onto the thumbnails, which is the only place the
  document is visible as a sequence; "Add a blank page" sits under that list.
- **Warm palette.** Paper rather than steel, one violet accent, rounder
  corners, softer shadows, and the blue Acrobat band removed.

**One real bug fell out of it:** the toast and the new pill both sat
bottom-centre, and the toast is above everything, so for the seconds a
message was showing it silently swallowed every click on the page and zoom
controls. The toast is raised, and the suite now asserts the two do not
overlap.

### Table cells (2026-11-22)

A table can be typed into. Double-click a cell to edit it in place; **Tab**
commits and steps to the next cell, Shift-Tab back, Enter commits, Escape
reverts. A table dragged out opens on its first cell, because a grid that
gives no sign it wants words is a dead end.

The cells are **real elements over the SVG grid**, not text drawn into it.
Drawing them into the SVG would have meant reimplementing the engine's
wrapping to keep the two in step, and the cells have to be elements anyway —
they are what a double-click edits. Their geometry comes from the same track
fractions and padding `drawTable` uses, so what is typed is where it lands;
this was checked by screenshotting the preview and the reopened saved file
over the same region.

**Two bugs fixed with it:**

8. **The table preview drew an empty grid while the save wrote the wording.**
   A straight preview/output mismatch — the one thing this editor must not
   ship — and invisible until a table with content was actually looked at.
9. **`editOnCreate` never fired for anything dragged out.** Only the click
   gesture honoured it, so a callout and a text comment — both drag-created —
   appeared as empty boxes with no caret and no hint they wanted words. Both
   now go through one `openForTyping` door.

### Retyping the document's own words, on the page (2026-11-25)

The last operation still done in a side panel. Clicking a line offered what
could be done with it; now double-clicking retypes it where it sits, and the
side panel is the fallback rather than the way.

- The line is **covered** before it is edited, because the original glyphs are
  painted into the page canvas and cannot be hidden — editing on top of them
  without a cover shows both copies at once.
- The cover's paper and ink colours are **sampled from the canvas** (brightest
  and darkest pixel in the line box), not assumed black-on-white, so a shaded
  table row or a coloured heading band does not get a white scar across it.
  Two near-identical samples fall back to dark ink, or pale text on pale paper
  would be typed invisibly.
- The box carries `data-editing-line`, deliberately **not** `data-line-id`:
  the text layer clears everything with that attribute whenever a page
  re-renders, which deleted the box mid-sentence and committed the two letters
  typed so far. The layer also refuses to rebuild at all while a line is open.
- **Enter commits** rather than inserting a newline — a PDF line has no wrap —
  and Escape reverts. A line retyped to nothing is a deletion, and is marked
  by its absence: the "changed" tint is dropped, because an empty green
  rectangle where words used to be reads as a fault.
- The commit path is the engine call the panel already made, with the same
  refusals, so a line this release cannot re-encode is refused **before** a box
  opens on it, with the reason.

The document's own lines are now live whenever the arrow is the tool, not only
inside the edit panel; picking a drawing tool takes them out of the way so a
stroke across a paragraph draws rather than selects.

**One bug came with that last sentence:**

10. **Nothing rebuilt the text layer when the tool changed.** Making the lines
    depend on the mode meant the layer had to be rebuilt on a mode change, and
    it was only ever rebuilt when a page re-rendered — so picking any tool and
    coming back to the arrow left the document's words unreachable until
    something else happened to redraw the page. `commitMode` now tells the host
    (`modeChanged`), which refreshes the layer. The browser suite caught this
    on the first run of the stage above, which is the stage existing because of
    it.

### The tool labels, in all seven locales (2026-11-25)

The 98 keys the chrome asks for — the eleven toolbar buttons, everything under
**More**, the catalogue, the flyouts, the options bar, the page commands, the
selection popup and the sentences the tools say while being used — are
translated in all seven dictionaries. 436 keys each, parity enforced.

**The interesting part is why nobody noticed they were missing.** `labelFor`
falls back to the English written beside the key, which is what let the
interface ship before the translation pass — and also meant every locale
rendered `Highlight` with nothing failing anywhere. The existing parity check
could not catch it either: a key absent from *all seven* dictionaries is
perfectly consistent.

So two checks were added, and both were confirmed to fail before they passed:

- `npm run check` now scans `editor-tools.js`, `editor-ui.js` and `app.js` for
  `labelFor` pairs and asserts **every key exists in `en.json`** — with a key
  missing everywhere, this is the only assertion in 7,466 that fails.
- `npm run check:browser` reads each locale's shipped dictionary and asserts
  the **rendered** toolbar words equal its values. The toolbar is built at
  runtime, so its text never reaches the markup the other checks grep.

`labelFor` also takes interpolation vars now, for the thickness menu: the
dictionary holds `{weight} pt`, so Hindi reads `3 पॉइंट` rather than a literal
brace. A key cannot itself contain a placeholder — asserted — or substituting
into it would defeat the `value === key` miss test.

**Still to do:** nothing from §3 that is in scope. `Convert`, OCR and the AI
items remain the open questions in §7.

## 6. Build order

1. **Shell** — top bar, left All-tools panel, floating strip with flyouts,
   right rail, responsive/mobile collapse. No behaviour yet.
2. **Edit layer + model + selection/handles + undo/redo.** The spine.
3. **Tools in dependency order** — Select/Pan → Type text → Signature/Initials
   → Fill & Sign ticks → Markup (needs pdf.js text layer) → Draw shapes →
   Comment/notes → Snapshot → Stamps.
4. **Save path** — serialise every object type; verify in `pdf-lib` and in a
   third-party viewer, not just ours.
5. **Tables** — draw-new first, extract-to-CSV second.
6. **Edit existing text** — the hardest; last, behind `pdf-explain.js`.
7. **Ads + CSP + ADSENSE_ID**, then re-run `check:browser` because only it
   sees whether the shipped CSP lets the app run.

## 7. Open questions for the user

Not blockers — build order above does not depend on them — but they change the
top bar:

- **`Convert`** (PDF→Word/Excel) and **`Scan & OCR`**: both need either a
  server or a large WASM payload. Drop, or build later as WASM?
- **AI assistant / Simplify / Define**: there is no model and no backend.
  Drop, or wire to Chrome's built-in on-device AI where available (the same
  idea already deferred for `copywriter-text-toolkit`)?
- **`Share`**: Web Share API shares the file from the device, which fits the
  no-upload promise. Confirm that is what is wanted rather than a share link.

## 8. Ground rules carried over

- 7 locales, every string through `assets/i18n/*.json`; Arabic is RTL and the
  whole new chrome must mirror.
- Footer year is set at runtime, and it must not render as `2,026`.
- Both suites must pass: `npm run check` and `npm run check:browser`.
- Smoke-test the built site, not just the units — grep the generated HTML.
- No upload, no sign-in, no watermark, no page limit. That is the product.

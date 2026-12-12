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
the SEO landing pages — 29 topics in 7 locales — and the legal/guide pages — the pages that will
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

## 9. Added since this note was written (2026-12-09)

The six document-wide tools from the "All tools" list that could be built
honestly with the engine as it stands. All of them are reachable from the
More menu, each has its panel in `assets/js/editor-panels.js`, and all are
covered by both suites.

| Tool | Module | Note |
| --- | --- | --- |
| Page numbers | `pdf-decorate.js` | A rule, not placements — see the module's own note on why. |
| Watermark | `pdf-decorate.js` | Text or image; drawn over the page with a multiply blend. |
| Crop | `pdf-rewrite.js` `cropPage` | Writes `/CropBox`. The panel says outright that this hides rather than deletes. |
| Split / extract | `pdf-rewrite.js` `keepPages` | A `keep` page op, so it is undoable; or written out as a separate file. |
| Export as images | `pdf-raster.js`, `zip.js` | Its own pdf.js document, one page of canvas at a time. |
| Repair | `pdf-repair.js` | Mostly a report: the rewrite already repaired, it just never said so. |

Fixing Repair meant fixing recovery itself. `#recoverByScanning` treated
finding a `/Root` **key** as success without checking the object resolved, so
on any file using cross-reference streams and object streams — which is
nearly every modern PDF — the catalogue sat compressed inside an `ObjStm`
that the `N G obj` scan could not see, and recovery returned a document whose
every read was null. `pdf-doc.js` now expands object streams during recovery
and reads an xref stream's dictionary as the trailer.

Still not built at the time of writing, and deliberately absent rather than
disabled: protect and unlock, redact, compare, OCR, and the Office and PDF/A
conversions. Everything in that list except OCR and the conversions was built
in phase 2 — see sections 10 to 14. The `Convert` and `Scan & OCR`
questions in §7 are unchanged.

One loose end, since resolved: `CATALOGUE` in `editor-tools.js` was exported
and imported by nothing — the left-hand "All tools" list it was written for
was never built, and `MORE_MENU` is the live surface. Rows were added to both
for a while so the two could not drift; it was deleted in §15.

## 10. Phase 2, part one: protect and unlock (2026-12-09)

`Protect` is now a real row, and an encrypted file now opens instead of
being refused. Both are the same security handler, which is why they were
built together.

**Reading** covers revisions 2 to 6: RC4 at 40 and 128 bit, AES-128, and
AES-256 including the withdrawn revision 5 draft. **Writing** is AES-256
only, deliberately — see the note at the top of `pdf-crypt.js`.

Three things are worth knowing before touching any of it:

- **MD5 and RC4 are in the tree**, in `crypto-legacy.js`. WebCrypto offers
  neither, and both are needed to *open* an old file. Nothing writes RC4.
- **WebCrypto cannot do unpadded CBC**, which the specification needs in
  three places. `aesCbcDecryptNoPad` appends a block that decrypts to valid
  padding so WebCrypto strips exactly that block; the arithmetic is
  explained where it is written.
- **The viewer must never see encrypted bytes.** pdf.js would ask for the
  password again, so `previewBytes()` no longer short-circuits to the
  original when the source was encrypted. Four downstream paths — renderer,
  thumbnails, image export, re-layout — stay ignorant of encryption because
  of that one change.

The fixtures under `tests/fixtures/encrypted/` are committed on purpose:
`pdf-lib` cannot encrypt, so there was no way to check decryption against an
unrelated implementation without checking in files **pypdf** wrote. Verifying
our decryption against our own encryption would pass while opening none of
the user's real files. Their README says how to regenerate them.

Still to do in phase 2: redact, prepare a form, compare, and scan to PDF.

## 11. Phase 2, part two: redact (2026-12-09)

`Redact` is a real tool, and it removes content rather than covering it.
`pdf-redact.js` deletes the drawing operators, the pictures, the annotations
over the area and the metadata; the black box is drawn last, over nothing.

Two things in there are worth knowing before changing any of it:

- **A partly-covered run is re-emitted as a `TJ` array** whose numeric
  entries skip exactly the advance the deleted glyphs occupied. Without that
  the rest of the line slides left, which is both visibly wrong and a tell
  that something was removed. The arithmetic is in `redrawWithout`.
- **Rotated or sheared text is removed whole**, because the per-glyph walk
  assumes a horizontal baseline. Over-removal is the only acceptable
  direction to fail in here, and the panel says so.

Two defects were found and fixed while building it, both of the same shape —
the kind that leaves the marked content in place while appearing to work:

1. **The source page was taken from `doc.pages()[pageIndex]`.** That is the
   same page as `rewriter.pages[pageIndex]` only until a page is deleted,
   inserted or reordered. After that, splice offsets measured on one page's
   content stream were applied to another's — cutting the wrong bytes out of
   the wrong page and leaving the secret. The streams are usually the same
   length, so nothing threw. `applyPageRedactions` now takes the source page
   explicitly and the session passes `rewriter.pages[i].source`.
2. **`duplicatePage` set `source: null`.** A duplicate therefore had no
   source page to plan against and was skipped, so the copy kept the content
   that had just been removed from the page it was copied from. The duplicate
   now inherits the original's source record.

Both are why the checks read the pages back **by name** and search the raw
bytes in *both* encodings. `pdf-lib` writes hex strings, so a search for
plain ASCII passes on an untouched file — a check that is green before
anything has happened.

## 12. Phase 2, part three: prepare a form (2026-12-10)

The other half of filling a form: making one. A drag with a field tool adds a
pending field, the panel names it, and the save writes a real AcroForm —
`/Fields`, `/DA`, `/DR`, an appearance stream per widget, and `/NeedAppearances`
left alone because the appearances are there.

Worth knowing:

- **A radio group is one field with several widget annotations**, each with its
  own `/AP` and its own on-state name. Written as several fields it looks right
  in a viewer and behaves as unrelated tick boxes, which is the bug nobody
  notices until a form is filled in anger.
- **The appearance is redrawn on every change**, because a field whose box was
  resized but whose `/AP` was not is drawn at the old size by Acrobat and at
  the new size by everything else.

One interface defect, of a kind this project keeps meeting: the panel rebuilt
itself on every keystroke, so typing a field's name took the focus out of the
input after the first letter. Renaming now writes through without rebuilding
(`rebuildPanel: false`), and only structural changes rebuild.

Verified against pypdf in both directions: it reads the fields this writes,
*fills* them, and the fields it writes are read back here. Round-tripping
against our own reader would pass while producing a form no other tool can
use.

## 13. Phase 2, part four: compare two PDFs (2026-12-10)

Two answers, because neither alone is honest:

- **The word diff** (`diffTokens`, an LCS table) reports words added and
  removed per page. It sees through a reflow: an inserted first line moves
  every later line down the page, and a pixel comparison lights up from top to
  bottom and says nothing. Past `limit` tokens the table would be 25 million
  cells, so it reports wholesale difference instead of freezing the tab.
- **The pixel diff** renders both versions of one page at the same size and
  marks every differing pixel. It is the only answer available for a scan, and
  the only one that catches a swapped logo or a line moved a fraction.

A pair of documents with no text at all is called out as such rather than
reported as identical — "identical" would be a lie about two scans that may
differ completely.

It reports; it does not merge. There is no sound way to write a change back
into a PDF whose fonts may not contain the letters.

## 14. Phase 2, part five: scan to PDF (2026-12-10)

Phase 2's last tool, and the only one that produces a document rather than
changing one — so its button is on the drop screen beside "Blank page" as well
as in the More menu, and it is a dialog rather than a side panel. Someone who
needs a form scanned has no PDF to open first.

Three corrections, in `pdf-scan.js`:

1. **Find the paper.** Not Canny edges and a Hough transform: threshold with
   Otsu, take the extreme points of the bright region along both diagonals,
   and those four points *are* the corners of a convex quadrilateral — which
   paper is. Shorter, more robust on a soft-edged photograph, and it reports a
   `confidence` instead of guessing.
2. **Flatten it.** A projective transform (`squareToQuad`, closed form) maps
   those corners onto a rectangle, removing the rotation and the perspective
   together. Sampled bilinearly, walking the *output*: walking the input
   leaves gaps wherever the transform stretches.
3. **Clean it up.** The local background is estimated over a grid and divided
   out *before* the contrast is stretched, because a global stretch applied to
   a photograph lit from one side turns the dim half grey.

No OpenCV: 8 MB of WebAssembly for four functions, against a few hundred lines
that load as ordinary script. On a phone that is not a close call.

Three bugs found while building it, all in the maths rather than the interface:

1. **The background estimate was the ink.** "The high percentile of a patch is
   the paper" holds only while the patch contains some paper, and a grid cell
   filled entirely by a dense paragraph does not. Its percentile was the ink,
   the ink became the background, and the paragraph came out white — it
   vanished. Fixed with a finer grid plus a 3×3 max-dilation, so each cell
   takes the brightest estimate among its neighbours.
2. **`squareToQuad` returned a zero matrix** for a degenerate quadrilateral
   instead of refusing, which warped the page to nothing.
3. **A JPEG page was refused for having no dimensions**, because the layout
   needs them before the image is embedded. They are now read from the JPEG's
   own header rather than demanded of the caller.

Two encodings, chosen by mode, in `scanToPdf`:

- A cleaned-up page is grey, mostly white, and deflates losslessly to a
  fraction of its size — which matters for small print that JPEG would ring
  around.
- An untouched photograph is a photograph: it arrives as JPEG and is handed to
  `/DCTDecode` unchanged. Deflating it would be both enormous and pointless.

**One header shipped it dead**, and it is the reason the browser suite exists.
The site sent `Permissions-Policy: camera=()`, which denies the camera to this
origin — so `getUserMedia` rejected with `NotAllowedError` before any prompt
could appear. No Node check could see it; the dialog's own error message was
accurate and useless ("permit it in the address bar", where there was nothing to
permit); and on a phone it would have looked like a broken feature rather than a
blocked one. The policy now reads `camera=(self)`, everything else stays denied,
and `check.js` asserts both so that tightening the headers cannot quietly
switch the tool off again.

**The other constraint is memory, and it is the phone's.** Forty captures held
as RGBA samples is about seven hundred megabytes — the device that took the
photographs is exactly the one that cannot spare it. So a capture is stored as
a JPEG and its correction is derived on demand, which costs tens of
milliseconds to turn a page and keeps a review session at a few megabytes. The
write path follows the same rule: `scanToPdf` accepts a page as a *function*,
resolves one, deflates it into its stream and releases it before asking for the
next, so one page's samples are alive at a time. It is the discipline
`pdf-raster.js` already uses for canvases, for the same reason.

Stated plainly in the dialog, because each is discovered painfully otherwise:
the result is a **picture** of a page and cannot be searched or copied from
(there is no OCR here); the detection wants a dark surround, so a white table
defeats it; where the edges cannot be made out the whole photo is used and the
page says so; and 40 pages is the limit for one go. The camera is reached only
when the button is pressed and the track is stopped when the view closes, so
the indicator light goes out when the user expects it to.

Phase 2 is done. Phase 3 — OCR, PDF→Word/Excel/PowerPoint and PDF/A, the
`Convert` and `Scan & OCR` questions from §7 — was deferred here on the
grounds that all four need either a WebAssembly engine of several megabytes
or a server. One of them did. See §16.

## 15. Page index is the one thing everything agrees on (2026-12-10)

The loose end this section used to record — `imageRemovals` not being remapped
by page operations — is fixed, and fixing it turned up three more defects of
the same family. All four are the same mistake in four places, and none of them
throws: **an edit keyed to a page index that has moved is silently applied to
the wrong page, or silently not applied at all.**

Five things are keyed by page index: placements, text edits, redactions,
pending form fields and picture removals. Three separate things can go wrong
with each, and each had gone wrong somewhere:

1. **The remap missed it.** `#remapEdits` moved four of the five for every
   operation and moved `imageRemovals` only for `keep`. A picture marked on
   page 3 with page 1 then deleted took the picture out of whichever page
   landed on index 3.
2. **The undo did not restore it.** The `before` snapshot held only
   placements, text edits and page geometry, so after "delete a page, undo"
   a redaction sat one page early — content deleted from a page nobody had
   marked — and `redo` then shifted it a second time. The snapshot now covers
   all five, and hands back **fresh copies** each time: it used to return the
   same objects `redo` had already mutated, so undo/redo/undo drifted.
3. **The save looked on the wrong page.** `#rewritePageContent` took its
   source page from `doc.pages()[pageIndex]` — the source document at the
   *output* index. After any page operation that is a different page, so a
   retyped line and a marked picture were looked for in a stream that does not
   contain them, found neither, and did nothing. `#applyRedactions` had been
   fixed for exactly this in §11; this was the last place that had not.
4. **The editor read the wrong page.** `textLines(i)` and `images(i)` are
   asked for the page on screen and also indexed the source document directly,
   so after a page operation the editor offered one page's lines and pictures
   for another — and caching them under the screen position made it stick.
   Each output page now records the source page it came from
   (`pageInfo[i].sourceIndex`, matched on the page's ref rather than on object
   identity, because `pages()` builds fresh records on every call), and both
   caches are keyed by the **source** page, which never moves.

Each of the four was put back one at a time to watch the new checks fail
before they were trusted: 5, 10, 12 and 6 failed assertions respectively. The
checks count the pictures a saved page actually **draws** rather than the
entries in its `/Resources`, which is the only instrument that proves
anything here — see the next item for why.

**Deleting a picture now takes it out of the file.** Removing the `Do`
operator stops the page drawing the picture, but the page's `/Resources` still
named the image XObject — and a named object is a reachable object, so
`write()` kept it and the image bytes stayed in the file for anyone who parses
it. That is the white-out-versus-redaction distinction this project makes
loudly everywhere else. `orphanedImageNames` now reports the resource names a
page has stopped drawing and the session prunes them, **copy-on-write**: a
resource dictionary is routinely shared between pages, and cutting a name in
place would take the picture off every page that used it — a far worse bug
than the one being fixed. An image still drawn somewhere keeps its object,
because `write()` only drops what nothing reaches.

**And deleting an inline image never did anything at all.** An inline image
carries its bytes in the content stream between `ID` and `EI`; the tokeniser
cannot tokenise binary data, so on `BI` it consumes the whole image itself and
emits **no `EI` operator** — and the removal code waited for one. The branch
was dead from the day it was written, while `extractImages` happily offered
inline images to the editor: select one, press delete, watch nothing happen.
The span is now taken from where the tokeniser resumed, which is the only
record of how much it swallowed. Both fixes were negative-tested the same way
as the four above: 2 and 3 failed assertions respectively.

**And the dead code is gone.** `CATALOGUE` — the rows for a left-hand "All
tools" list that was never built, imported by nothing, and kept in step with
`MORE_MENU` by hand — is deleted, along with the seven `cat.*` strings only it
used, in all seven dictionaries. Building the list instead would have meant
walking back into the Acrobat-shaped chrome the user rejected (see "Redesigned
away from Acrobat" above); `MORE_MENU` is the live surface. A comment where it
stood says so, because the obvious reading of its absence is that somebody
forgot it.

`check.js` now also runs the label scan **backwards** for that one prefix:
every `cat.*` string in the dictionary must be asked for by the chrome. The
forward check has always caught a row with no translation; this catches the
opposite — a row deleted and seven translations left behind.

## 16. Phase 3: the five that needed more than the engine (2026-12-11)

Converting to Word, PowerPoint and Excel; reading a scan; writing PDF/A. All
five were deferred twice on the grounds that they "need megabytes of
WebAssembly or a server". That was right about one of them.

### What each actually needed

| Tool | What it turned out to need |
| --- | --- |
| Word, PowerPoint, Excel | Nothing new to download. A `.docx` is a ZIP of XML, and the hard part is **reconstruction**, not the format |
| OCR | The one real dependency: Tesseract as WebAssembly, 6.7 MB, vendored and lazy |
| PDF/A | Font programs — which were already in the repository, beside the renderer |

### The shared half

`pdf-export-model.js` is one reading of a page — lines with position, size,
weight, colour and font; paragraphs grouped; images converted — and all three
Office writers consume it. Writing three readings would have meant three
different answers to "is this a heading".

Underneath it: `ooxml.js` for the parts every Office file needs,
`png-encode.js` because Word takes a PNG and not a PDF image stream,
`pdf-image-decode.js` to get from one to the other, and a compressing path in
`zip.js`.

**Coordinates go through `pdf-geometry.js`'s display space at scale 1.** Every
Office format measures from the top-left in points, which is the opposite of
PDF user space on both axes; that conversion is already tested at every page
rotation, so none of it is re-derived here.

### Nine defects, and the two that were pre-existing

1. **WinAnsi's 0x80–0x9F block was read as Latin-1.** The *writing* side has
   had the table since the beginning, with a note saying a curly apostrophe
   getting it wrong "would happen on the very first real sentence anyone
   pasted". The reading side had no table at all, so a bullet came back as
   U+0095, a curly quote as U+0092, an em dash as U+0097. Word produces all of
   those by default. This was live in the **line editor**, in **Compare**'s
   word diff, and in anything that searched — not only in the new exports.
   One shared decoder now, built from the forward table.
2. **ZIP's method 8 is raw deflate; PDF's `/FlateDecode` is zlib.** Reusing
   the PDF deflate produced archives that every reader rejected with "invalid
   stored block lengths" — the two bytes of zlib header read as a block
   header. `deflateRaw` sits two lines away from `deflate` with a comment
   saying why.
3. **The list marker was stripped from the paragraph's text and not from its
   runs**, and every writer builds its content from the runs — so Word drew
   its own bullet and kept the document's.
4. **The body text size was measured per page.** A page holding nothing but a
   section title compared that title against itself and called it body text.
   Measured across the document now.
5. **Paragraph building was not idempotent.** It strips the marker out of the
   line it read it from, and `documentModel` runs it twice — so the second
   pass saw lines that no longer looked like list items and merged them into
   the paragraph above. Classification reads the line's original text, which
   nothing mutates.
6. **`($5.00)` stayed text and `20%` would have displayed as 2000%.** The
   first because the currency symbol was stripped before the brackets, the
   second because a per-cent format multiplies by a hundred: the stored value
   has to be the fraction. Both are the kind of error that survives a review.
7. **The OCR recognised every page perfectly and reported no words.** This
   release of tesseract.js returns only the plain text unless the caller asks
   for the block tree, and the word boxes are in the block tree. One argument.
8. **The OCR paths were wrong in two different ways at once.** A dynamic
   import resolves against the *module's* URL, so `../assets/vendor/...` from
   `/assets/js/` asked for `/assets/assets/vendor/...`; and the paths handed
   to the worker were document-relative, which means `/es/assets/...` on the
   Spanish page — a 404 in six of the seven languages. `new URL(…,
   import.meta.url)`, which is what `viewer.js` already does.
9. **Every Foxit font pdf.js ships is called `.pfb` and is really a bare
   CFF.** Embedded as Type 1 with three lengths, a CFF draws nothing at all
   and reports nothing at all. The format is now read from the first bytes,
   never the extension.

And one the browser suite found rather than a person: **the More menu grew
past the height of a laptop window.** Adding Convert and Make-searchable put
Redact, Protect and Repair below the bottom of the screen with no way to reach
them. The menu scrolls now. Nothing in Node could have seen it.

### PDF/A, and what it does not claim

PDF/A-2b. Part 2 because part 1 forbids transparency, which most real
documents contain — including anything this editor has watermarked. Level B
because level A additionally promises a tagged reading order, and a document
that has none cannot be given one honestly.

Two decisions worth keeping:

- **The sRGB profile is written, not vendored.** Every system has a copy of
  the 1998 Hewlett-Packard profile and its redistribution terms are a question
  nobody here can answer; "probably fine" is not a licence. `icc-srgb.js`
  builds a v2.1 profile from the published colorimetry — 2.5 KB of structured
  numbers, verified by opening it with LittleCMS and transforming a pixel
  through it.
- **The fonts come from the repository.** The vendored renderer already ships
  the substitutes pdf.js uses for the standard fourteen, so a document that
  only *names* Helvetica gets a real embedded program with the same widths and
  nothing is downloaded. The glyphs are drawn by a different font, which the
  panel says: that is what every converter does and the only way to make such
  a file self-contained.

**It is a converter, not a validator**, and the panel says so. It fixes what
it can identify, reports what it cannot — a composite font with no program is
the usual one — and never labels a file conformant when it knows it is not.

### Verification

- `npm run check`: 16,758 assertions, including the ICC structure, the CFF and
  TrueType readers, the table detector, every number format a finance document
  uses, and the OCR text layer round-tripped through our own extractor.
- `tests/office/verify.py`: 44 assertions in **python-docx, python-pptx,
  openpyxl and Pillow** — four implementations that know nothing about this
  project. Our reader agreeing with our writer proves almost nothing about an
  OPC package; those libraries parse the content types and the whole
  relationship graph before they hand over a paragraph. Its README argues the
  case at length.
- `npm run check:browser`: the engine's own ground. OCR is driven end to end —
  a page of known words, rasterised until the words are only ink, recognised,
  and the words read back out of the file at the point the ink was.

### The pages, and the three strings that became false

Five landing pages went with them — `pdf-to-word`, `pdf-to-excel`,
`pdf-to-powerpoint`, `ocr-pdf`, `pdf-to-pdfa` — which is 29 topics, 203 pages.
This is the largest search family on the list and the one where every
competitor asks for an upload: a contract going to Word and a bank statement
going to Excel are precisely the documents nobody wants to post to a
stranger's server. Each page leads with the limits — columns are not detected,
a page that is not a table says so — because the conversion that disappoints
is the one that promised a perfect copy.

Two things worth keeping from building them:

- **Steps 2 and 3 were generic and now end at "press Save".** True for every
  job that changes the document, false for all five of these, which download a
  second file and leave the PDF alone. `lp.step2<Kind>` and `lp.step3<Kind>`
  override the same way `lp.step1Scan` already did, and the HowTo structured
  data is built from the same three strings the page shows — so a page cannot
  tell Google one procedure and the reader another.
- **Shipping OCR made three strings false.** The scan dialog, the scan landing
  page and the convert panel all said there was no character recognition here.
  A feature that arrives has to be searched for in the copy of every feature
  that mentioned its absence; `scan.noteNoOcr` was renamed rather than
  reworded, because a key called "no OCR" holding a sentence about how to run
  the OCR is how the next reader gets it wrong.

`escapeHtml(undefined)` is the string `"undefined"`, so a topic kind with no
expectation text published a page with the word *undefined* in it rather than
failing the build. `build-landing.js` now refuses to write a page whose copy
is missing, which was negative-tested by deleting `expect.pdfa` and watching
it name the page and the key.

## 17. Composite fonts: the half of the world the text engine could not read (2026-12-11)

The last item on the user's list was "deeper in-place editing of the
document's own text". The deeper problem turned out to be one layer below
editing: **the engine could not read the fonts most documents are made of.**

A Type 0 font's character code is neither a byte nor a character. It is
usually a glyph index into an embedded subset, two bytes wide, and it means
nothing without the `/ToUnicode` map the producer writes for exactly this
purpose. The engine read codes one byte at a time, ignored `/ToUnicode`
entirely, and measured every composite glyph as 1000/1000 em. On a file from
Word, LaTeX, Chrome's print-to-PDF or any modern print driver, that produced:

- text that was glyph indices rendered as control characters — `\u0000,\u0000Q`
  where "In" was drawn;
- twice as many characters as the page had;
- line boxes **four times too wide**;
- and a flat refusal to edit the line, with the reason "this font is mapped in
  a way this release cannot rewrite".

Every feature that reads text was affected at once: the line editor, search,
Compare's word diff, the table detector, the three Office conversions and the
"does this page already have text" test the OCR panel uses.

### Why the suite could not see it

Because every fixture in it was written by pdf-lib with a standard-14 font,
and `check.js` read back what `check.js` had written. A reader that cuts codes
wrongly cuts them wrongly on both sides of its own test.

`tests/text/verify.py` exists for that: it writes files with **MuPDF** and
**reportlab** — the two shapes that break a reader, Identity-H subsets and
non-standard single-byte encodings — reads them with our engine, and compares
the words, the positions and the widths against **MuPDF's own** extraction.
MuPDF agreed to within a hundredth of a point once `/W` was read by CID.

Then the part only another implementation can check: our engine **edits** a
word in the composite file and MuPDF is asked what the line now says. Writing
cannot be verified by reading back what we wrote.

### What it now does

- `pdf-cmap.js` parses CMaps: `codespacerange` (the only thing that says how
  wide a code is, and it is per-range, so one CMap can mix one- and two-byte
  codes), `bfchar`, `bfrange` in both its forms, `cidchar`, `cidrange`, and
  `/W` in both of its forms. `usecmap` is **reported, not followed** — a chain
  followed wrongly produces confident nonsense.
- **`/ToUnicode` outranks every encoding table, for simple fonts too.** That
  one change also fixed the reportlab case, where a bullet sat on code 3.
- A code with no map reads as U+FFFD and is **counted**. The conversion panel
  had claimed such a count since it was written; now there is one.
- Editing works through the same map read backwards — which doubles as the
  subset inventory, so the same lookup answers "which code" and "is that glyph
  even in this file". Codes are written as a hex string.

### Three things this turned up on the way

1. **`run.codes` stopped being bytes, and redaction was writing it as bytes.**
   `Uint8Array.from(codes)` truncates every code above 255, so redacting one
   word out of a composite line would have redrawn the rest as different
   glyphs. Everything that rebuilds a show-text operator now goes through
   `showOperand(font, codes)`.
2. **The refusal message had a second copy of the reason table**, in `app.js`,
   listing the reasons by hand. It drifted the moment the engine stopped
   saying `composite-font`, and the key it named had been deleted — so the one
   sentence a user would ever see about such a font became a raw key. The key
   is built from a template string, so no scan could catch it; `check.js` now
   asks `describeRefusal` itself what keys exist.
3. **A failing browser suite hung instead of failing.** `main().catch` set the
   exit code and never closed Chrome, so the live connection kept Node alive:
   on CI that is a job that runs to the runner's own timeout with no output.
   Found by negative-testing this feature — putting the lock back and watching
   the suite not come back.

### Verification

- `npm run check`: 16,942 assertions, including the CMap parser on its own, a
  hand-built Identity-H document (`tests/text/type0-fixture.mjs`, shared with
  the browser suite), and the edit round-tripped through our own extractor.
  Each of the three mechanisms — code splitting, `/ToUnicode` decoding, CID
  widths — was negative-tested by restoring the bug and watching the new
  checks fail.
- `tests/text/verify.py`: 31 assertions in MuPDF and pypdf, on files written
  by MuPDF and reportlab. Its README argues why this is the only kind of test
  that could have caught the original defect.
- `npm run check:browser`: 354, including a composite line retyped through the
  interface — because the engine being right is no use if the line still
  arrives locked.

## 18. Titles that fit the box they are shown in (2026-12-12)

`check:seo` had been reporting **167 titles over 60 characters and 56
descriptions over 160** for weeks, and the note in the project memory said
rewriting them was a translation decision across seven languages. It was not.
Almost all of it was one missing idea.

Neither limit is a ranking rule — they are the width of the box Google draws.
What they cost is the part of the line that gets cut, and on a page whose topic
is already a sentence the part being cut was the whole value proposition:

```
Pourquoi je ne peux pas modifier le texte de mon PDF ? — gratuit, dans…
```

### The idea

Give each templated line a **second, shorter form** and let the builder pick
the most informative one that fits. `withinBudget(candidates, budget)` lives in
`render-utils.js`, takes candidates longest-first, and falls through to the bare
topic name — which is over budget in a handful of cases and used anyway,
because a topic name cannot be shortened here and it is the one part of the
line that has to survive: it is what somebody searched for.

That took the landing pages from **160 over to 0**, without touching a topic
name or a translation. Only the seven home titles and six home descriptions
were rewritten by hand, which is right: they are the most valuable lines on the
site and there is one of each per language.

### Three things worth keeping

- **The title tag and the H1 were the same string.** They answer different
  questions — the heading is the page's promise, the title is a line in a
  result — so trimming one was trimming the other. They are separate now, and
  the structured data names the heading.
- **Measure the rendered text, not the HTML.** `&#39;` is five characters in
  the file and one on the screen; a grep over the built pages reports a 57-
  character title as 61. `check-seo.js` was already right about this, which is
  how the discrepancy showed up.
- **Assert the outcome, not a proxy.** The first version of the check limited
  the *suffix* to 24 characters and failed six locales — including Hindi,
  whose titles do in fact fit, because Devanagari spends more characters per
  word. The assertion now measures what matters: that most of a locale's
  titles keep the value proposition. Both new checks were negative-tested.

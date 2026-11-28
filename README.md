# Client-side PDF Editor

Sign a PDF, fill in a form, add or white out text — entirely in the browser.
No upload, no sign-in, no page limit, no watermark.

A static site for Cloudflare Pages. There is no backend, and the PDF engine is
JavaScript shipped to the visitor's tab.

```bash
npm install
npm run build          # set SITE_URL before a real deploy (see docs/DEPLOY.md)
npm run serve          # http://localhost:4173
npm run check          # 7,466 engine and content assertions, in Node
npm run check:browser  # 142 end-to-end assertions, in real Chrome (serve first)
```

---

## Why it exists

Every well-known online PDF editor uploads your document to a server. That is
why they all cap what you can do — two or three tasks a day, a size limit, a
page ceiling, a watermark above a certain size, a sign-in wall — because each
file costs them computing time and has to be metered.

Moving the work into the browser removes the cost, and with it the caps:
unlimited documents, unlimited pages, no size limit beyond the device's own
memory, full image resolution, no watermark, no account. It is a cost-structure
advantage rather than a feature race, which is why a funded competitor cannot
match it without abandoning their own architecture.

It also makes one claim possible that no server-based tool can make: **load the
page, turn off the network, and it still works.** That is the fastest
end-to-end test of this project and the most persuasive thing about it.

## What it does

| Job | What happens |
| --- | --- |
| **Sign** | Draw with a finger, mouse or stylus; type it; or photograph one on paper. Drawn signatures are written as Bézier curves, not pixels, so they stay sharp at any size and when printed. Saved on the device for reuse. |
| **Fill a form** | AcroForm fields are detected and filled, with `/AP` appearance streams regenerated so every viewer shows the answers — not just Acrobat. Optionally flattened so the recipient cannot change them. |
| **Fill a form that has no fields** | The scanned-form case. Detected and said plainly, then click-to-place text and ticks instead. |
| **Add or cover text** | Ten standard-14 faces, so nothing needs embedding. White-out with a colour picker, then retype on top. |
| **Retype a line that is already there** | Double-click a line and type over it where it sits. The line is covered in the paper colour sampled from around it, so one copy of the words shows rather than two; a line retyped to nothing is deleted. Lines this release cannot re-encode are refused before a box opens, with the reason. |
| **Explain why** | When a file cannot be text-edited, it says which of the three reasons applies: it is a scan, the font is not embedded, or the glyph is not in the subset. |
| **What changed** | A summary before download: pages touched, fields filled, metadata removed, size before and after. |

Seven locales: English, Spanish, Portuguese, French, Hindi, Indonesian and
Arabic (right-to-left), each on its own crawlable URL. Every string the
interface can show is in all seven dictionaries, including the ones the
toolbar builds at runtime — which the suites now check, in the markup and in
the rendered page, because an English fallback is invisible by design.

## What it deliberately does not do

Stated here and on the site, because finding out mid-job is worse than knowing
first.

- **Non-Latin text insertion.** Hindi, Arabic and other scripts need complex
  shaping plus an embedded font subset. The editor detects the script and says
  so rather than writing a row of empty boxes.
- **Full reflow text editing.** A PDF page has no paragraphs to reflow into;
  Acrobat is still poor at this after thirty years. Adding text and covering
  text are the honest options and both work well.
- **Legally auditable e-signatures.** Placing a signature image is what almost
  everyone means by signing a PDF, but it is not DocuSign-grade proof of
  identity.
- **Password removal, OCR, PDF→Word.** Not in this release.

## Layout

```
assets/js/
  pdf-lex.js          tokeniser
  pdf-doc.js          xref tables and streams, object streams, page tree, recovery
  pdf-filters.js      Flate, LZW, ASCIIHex, ASCII85, RunLength, PNG predictors
  pdf-write.js        serialiser
  pdf-merge.js        object-graph copy for merging
  pdf-compress.js     image recoding and stream recompression
  pdf-images.js       canvas-backed image recoding

  pdf-fonts.js        standard-14 AFM metrics, WinAnsi encoding, wrapping
  pdf-geometry.js     canvas ↔ PDF user space, MediaBox/CropBox/Rotate
  pdf-content.js      content-stream generation
  pdf-image-embed.js  bitmaps and JPEGs as image XObjects, with /SMask
  pdf-rewrite.js      whole-document rewrite, preserving annotations and forms
  pdf-form.js         AcroForm read, fill, /AP generation, flatten
  pdf-explain.js      why this file cannot be text-edited
  pdf-edit.js         the editing session and the save path

  pdf-shapes.js       shapes, markup, stamps, notes and tables

  viewer.js           pdf.js integration, page-at-a-time rendering
  signature-pad.js    drawing, typing and photographing a signature
  store.js            preferences, saved signatures, work in progress
  editor-tools.js     the tool catalogue: groups, gestures, icons, shortcuts
  editor-ui.js        the editor shell and the live object layer
  app.js              the file, the save path and the side panels
  i18n.js             localisation runtime

scripts/              build, validation, dev server, vendoring
src/                  templates and the Tailwind entry point
assets/vendor/pdfjs/  the renderer, vendored (see scripts/vendor-pdfjs.js)
docs/                 deploy, analytics and SEO, code review
marketing/            launch copy
```

The interface is built on one rule: **`EditSession.placements` is the truth and
everything on screen is a view of it.** No element holds state the session does
not have, which is why undo is a pointer into a list rather than a pile of DOM
repairs, and why a restored document comes back exactly as it was left.

The division of responsibility is equally strict and worth preserving: **pdf.js
renders the page; the engine in `assets/js/` writes the file.** Nothing pdf.js produces
decides what goes into the output, because its coordinate conventions are its
own. The single place the two must agree is the viewport transform, which
`pdf-geometry.js` reproduces deliberately so a click and a written coordinate
refer to the same point.

## Testing

Two suites, split by what each can actually reach.

**`npm run check`** — 7,466 assertions in Node. Everything that is a pure
function of its input: parsing, writing, geometry round-trips at every page
rotation, font metrics against published AFM widths, form reading and filling,
appearance streams, flattening, the object-graph rewrite, and every dictionary
in every locale. Fixtures are built with `pdf-lib` and every produced file is
read back with `pdf-lib`, so an unrelated implementation has to agree before a
check passes.

**`npm run check:browser`** — 142 assertions in real Chrome against the dev
server, which serves the real `_headers`. Covers what only exists in a browser:
the renderer, canvas work, IndexedDB, pointer input, and whether the shipped
Content-Security-Policy actually permits the app to run. That last one is
invisible to every other check here and would break the whole tool on the
deployed site.

Needs Chrome or Edge installed; set `CHROME_PATH` if it is somewhere unusual.

## Relationship to the compress-and-merge project

`docs/EDITOR-SPEC.md` in the sibling `pdf-compress-merge` project is the
research this was built from, and it argues for building the editor *inside*
that project to avoid duplicating the engine. This is the other choice: a
separate project with its own domain, sitemap and ad units, which was the
decision taken for deployment reasons.

The seven inherited engine modules (`pdf-lex`, `pdf-doc`, `pdf-filters`,
`pdf-write`, `pdf-merge`, `pdf-compress`, `pdf-images`) began as copies. **A
bug fixed in one will not reach the other** — that is the real cost of the
split and it is worth knowing before touching them. The eight modules added
here are specific to editing and have no counterpart over there.

## Licence

MIT for this project's own code. The vendored renderer is pdf.js, Apache-2.0 —
see `assets/vendor/pdfjs/LICENSE`.

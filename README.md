# Client-side PDF Editor

Sign a PDF, fill in a form, add or white out text — entirely in the browser.
No upload, no sign-in, no page limit, no watermark.

A static site for Cloudflare Pages. There is no backend, and the PDF engine is
JavaScript shipped to the visitor's tab.

```bash
npm install
npm run build          # set SITE_URL before a real deploy (see docs/DEPLOY.md)
npm run serve          # http://localhost:4173
npm run check          # 16,942 engine and content assertions, in Node
npm run check:browser  # 354 end-to-end assertions, in real Chrome (serve first)
python tests/text/verify.py    # 31 more, in MuPDF and pypdf
python tests/office/verify.py  # 44 more, in python-docx, python-pptx and openpyxl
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
| **Number the pages** | A rule rather than forty marks: a pattern, a position chosen on a picture of a page, a range, and a starting number — so a report with an unnumbered cover still begins at 1. Decimal, roman or letters. |
| **Watermark** | Text or an image, diagonal, straight or tiled, over the page with a multiply blend so the words underneath stay readable. Fitted to each page, so one setting looks right on A4 and on a landscape slide. |
| **Crop** | Drag a rectangle, apply it to one page, every page, or alternating sides for a scan with a shifting gutter. Says plainly that cropping hides the edges rather than deleting them. |
| **Split and extract** | Keep a range in place, which can be undone, or write it out as its own file, which leaves the document alone. |
| **Export as images** | Every page as JPEG, PNG or WebP at a chosen resolution; more than one arrives as a ZIP, written here because a browser cannot hand over forty files. |
| **Repair** | Checks the cross-reference table, the page tree and what the writing tool left behind, then says what was wrong in sentences rather than handing back a file and implying it helped. |
| **Open a protected PDF** | RC4 40 and 128 bit, AES-128 and AES-256, revisions 2 to 6 — so a file encrypted in 2009 opens. A file with only a permissions password opens with no prompt at all, which is most of them. |
| **Protect** | A password, written as AES-256 and nothing weaker. The permission flags are offered and labelled as what they are: a request readers honour voluntarily, which any PDF tool can ignore. |
| **Convert to Word, PowerPoint or Excel** | All three are written here, as OOXML in a ZIP. Word gets flowing paragraphs, headings and lists you can edit; PowerPoint gets one slide a page with the text in boxes where it was; Excel looks for a table and writes figures as numbers you can sum — and says when a page is not a table rather than inventing one. |
| **Make a scan searchable (OCR)** | Tesseract, compiled to WebAssembly and served from this origin. The words are recognised and written back **invisibly behind the picture**, so the page looks identical and can then be searched, selected, copied — and converted or compared like any other document. 6.7 MB downloads once, when asked for, and the panel says so before the button. |
| **Save for archiving (PDF/A)** | PDF/A-2b: every font the document only *named* is embedded for real, an sRGB output intent is added, the XMP declares the part and level, scripts and attachments go. It reports what it substituted and what it could not fix — and says plainly that it is a converter, not a validator. |
| **Prepare a form** | Drag the fields a blank form needs — text, multi-line, tick box, radio group, dropdown, signature — and the result is a real AcroForm, fillable in Acrobat and readable by pypdf. The other half of filling a form: making one. |
| **Compare two PDFs** | Word by word and page by page, with the words that differ shown in place. The word diff sees through a reflow, so an inserted paragraph reads as one insertion rather than every later page changing. A picture comparison marks every differing pixel, which is the only answer available for a scan. Neither file is changed. |
| **Scan to PDF** | Photograph a sheet of paper, or choose photos already taken. The bright sheet is found against the darker background, a projective transform flattens the perspective and the rotation together, and the lighting is evened out locally so the dim side of the page does not go grey. Where the edges cannot be made out it says so and uses the whole photo rather than cropping at a guess. |
| **Redact** | Drag over anything that must go and it is **deleted** — the drawing operators, the pictures, the annotations over the area, and the metadata. Not a black rectangle over text that is still underneath. A box over part of a line keeps the rest of the line exactly where it was. |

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
- **Reading anything but English.** The OCR ships one language model,
  because one is 2.8 MB and a dozen is a download nobody wants. A German page
  will be read badly rather than refused, and the panel says which language it
  knows.
- **Certifying PDF/A.** The archive copy is written to PDF/A-2b and reports
  what it could not fix, but this is a converter and not a validator. A file
  that has to be certified should be checked with veraPDF.
- **Recovering text from a font with no character map.** Text in a composite
  font *is* read, written and edited here — through the `/ToUnicode` map its
  producer supplies, which is what makes a file from Word or LaTeX editable at
  all. A font carrying no such map is the exception: its codes are glyph
  indices that nothing in the file explains, so those characters cannot be
  recovered by anyone. They are counted and reported rather than guessed at,
  and a line drawn with one is refused with that reason rather than a
  generic no.
- **Merging the differences it finds.** Comparing reports; it does not write a
  change back into the other document. There is no sound way to do that when
  the receiving file's fonts may not contain the letters.
- **Weak encryption on the way out.** Protected files are written as AES-256
  only. RC4 and AES-128 can be *read*, because an old file is still the
  user's own file, but offering them as an option would mean most people
  chose one. A reader older than PDF 2.0 may not open the result.
- **Pretending an owner password is a lock.** It is not, in any PDF, and the
  interface says so where it matters rather than in a footnote.
- **Redacting part of a scan.** A scanned page is one picture with no words
  in it, so the whole picture under the box goes rather than part of it. Said
  in the panel, not discovered afterwards.
- **Redacting part of a line of rotated text.** Removed whole instead, which
  takes a little more than the box. Failing in that direction is the only
  acceptable one for this tool.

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
  pdf-text-extract.js the text state machine: runs, lines, fonts and widths
  pdf-cmap.js         CMaps: how wide a code is, and which character it is
  pdf-text-rewrite.js changing text already in the file, as a byte splice
  pdf-edit.js         the editing session and the save path

  pdf-shapes.js       shapes, markup, stamps, notes and tables
  pdf-decorate.js     page numbers and watermarks, positioned in display space
  pdf-crypt.js        the standard security handler: revisions 2-6 in, AES-256 out
  pdf-redact.js       removing content, rather than covering it
  crypto-legacy.js    MD5 and RC4, for opening old files only
  pdf-repair.js       structural diagnosis, and the rebuild
  pdf-raster.js       pages to JPEG/PNG/WebP, one page of canvas at a time
  pdf-compare.js      the word diff and the pixel diff between two documents
  pdf-scan.js         corner finding, perspective flattening, scan clean-up, and the file
  pdf-export-model.js one reading of a page for all three Office writers
  pdf-to-docx.js      Word: paragraphs, headings, lists, inline pictures
  pdf-to-pptx.js      PowerPoint: a slide a page, text boxes where the text was
  pdf-to-xlsx.js      Excel: table detection, and numbers written as numbers
  ooxml.js            the parts every Office file needs, and the XML escaping
  png-encode.js       PNG, for the formats that will not take a PDF image
  pdf-image-decode.js a PDF image as a PNG or a JPEG, or an honest refusal
  pdf-ocr.js          the text layer: recognised words, written invisibly
  pdf-pdfa.js         PDF/A-2b: embedding, output intent, XMP, and what it cannot fix
  pdf-fontfile.js     font programs — TrueType and CFF — and their descriptors
  icc-srgb.js         an sRGB ICC profile, written from the published numbers
  zip.js              a stored-only ZIP writer, for multi-page image export

  viewer.js           pdf.js integration, page-at-a-time rendering
  signature-pad.js    drawing, typing and photographing a signature
  store.js            preferences, saved signatures, work in progress
  editor-tools.js     the tool catalogue: groups, gestures, icons, shortcuts
  editor-ui.js        the editor shell and the live object layer
  editor-panels.js    the panels for the document-wide tools
  scan-ui.js          the capture dialog: the camera, the review list, the modes

assets/vendor/
  pdfjs/              the renderer, and the font programs PDF/A embeds
  tesseract/          the OCR engine and the English model, 6.7 MB, lazy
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

**`npm run check`** — 16,942 assertions in Node. Everything that is a pure
function of its input: parsing, writing, geometry round-trips at every page
rotation, font metrics against published AFM widths, form reading and filling,
appearance streams, flattening, the object-graph rewrite, page-number and
watermark placement at every rotation and against a crop box, the crop
rectangle's refusals, the ZIP writer against Node's own CRC-32, the repair
findings against eight kinds of deliberately damaged file, MD5 and RC4
against their published vectors, decryption against nine files pypdf
encrypted, redaction read back page by page with the raw bytes searched in
both encodings, the word diff against a reflow that a pixel comparison
cannot see through, the scan corrections against a synthetic photograph of a
sheet of paper, the scanned file read back for its page size and its image,
every edit keyed by a page index followed through a delete, insert,
duplicate, extract, reorder and undo — counting the pictures a page really
draws rather than the entries in its resources — and every dictionary in
every locale.

Fixtures are built with `pdf-lib` and every produced file is read back with
`pdf-lib`, so an unrelated implementation has to agree before a
check passes. The exception is encryption, which `pdf-lib` cannot do: those
fixtures are committed under `tests/fixtures/encrypted/` and were written by
pypdf, for the reason its README gives.

**`python tests/text/verify.py`** — 31 assertions in **MuPDF** and **pypdf**,
on files written by MuPDF and reportlab. This is the suite that exists because
the others could not have worked: the text engine read composite fonts one byte
at a time for months with everything passing, because every fixture had been
written by code that made the same assumption. A reader can only be checked
against a reader that has never seen this code — and the strongest check in it
is the reverse one, where this engine *edits* a word and MuPDF is asked what
the line now says. `tests/text/README.md` makes the argument in full;
`tests/office/verify.py` is the same argument for OOXML, in python-docx,
python-pptx, openpyxl and Pillow.

**`npm run check:browser`** — 354 assertions in real Chrome against the dev
server, which serves the real `_headers`. Covers what only exists in a browser:
the renderer, canvas work, IndexedDB, pointer input, the camera (with Chrome's
fake capture device), WebCrypto — a different implementation from Node's — and
whether the shipped Content-Security-Policy and Permissions-Policy actually
permit the app to run. That last one is invisible to every other check here
and would break the whole tool on the deployed site: the scan tool's camera
shipped dead for exactly that reason — `camera=()` in the permissions policy
denied it to the page itself — until this suite tried to start it.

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

# Reading text, checked against somebody else's reader

`npm run check` reads composite-font text out of a document that `check.js`
itself wrote. That is worth less than it looks. If this project cuts a two-byte
code the wrong way, it will cut it the wrong way on both sides of the test and
every assertion will still pass — which is exactly what happened: the engine
read Type 0 text one byte at a time for months, with a full suite passing,
because every fixture in it was written by code that made the same assumption.

A reader can only be checked against a reader that has never seen this code.

## What is here

| File | What it is |
| --- | --- |
| `verify.py` | Writes PDFs with **MuPDF** and **reportlab**, reads them with our engine, and compares the words, positions and widths against **MuPDF's own** extraction. Then has our engine *edit* a word and checks MuPDF reads the new word back. |
| `harness.mjs` | Our text engine on the command line, so Python can ask it questions: `read` dumps the lines and fonts as JSON, `edit` retypes a line and saves. |
| `type0-fixture.mjs` | A composite-font document built by hand, shared by `check.js` and the browser suite. |

```
pip install pymupdf reportlab pypdf
python tests/text/verify.py
```

Nothing is written to the repository: the fixtures go to a temporary directory
and are deleted.

## Why these two producers

They are the two shapes that break a reader, and neither is exotic — between
them they describe most of the PDFs anyone is given.

- **MuPDF** embeds a TrueType font as **Type 0 / Identity-H**: two-byte codes
  that are glyph indices into a subset, meaningless without the `/ToUnicode`
  map, with widths listed by CID in `/W`. This is what Word, LaTeX, Chrome's
  print-to-PDF and every modern print driver produce.
- **reportlab** embeds the same font as **simple TrueType subsets** and puts
  the curly quotes, the bullet and the em dash on codes 1 to 4 — which match no
  standard encoding at all. Read as Latin-1, as this engine used to, they come
  back as control characters.

MuPDF is also the reference for *geometry*, not only text. Line widths agreed
to within a hundredth of a point once `/W` was read; before that they were four
times too wide, and nothing in our own suite could see it, because the width
only matters when something else measures the same line.

## The edit is the strongest check here

Reading is checked by comparison. Writing cannot be: a file we wrote and read
back proves only that we are self-consistent. So `verify.py` has our engine
replace `2024` with `2025` in the composite file and then asks **MuPDF** what
the line says. If the codes we wrote meant anything different to another
reader — a code from the wrong map, a byte order reversed, an operand in a form
the font's code size does not fit — that check is the one that notices, and it
is the only check in this project that can.

`pypdf` then opens the same file, because a document can extract correctly and
still be structurally broken in a way only a different parser complains about.
See `tests/fixtures/encrypted/README.md` for the same argument about
encryption, and `tests/office/README.md` for the OOXML version of it.

# Reading the Office conversions with somebody else's code

`npm run check` asserts that `pdf-to-docx.js`, `pdf-to-pptx.js` and
`pdf-to-xlsx.js` write the parts, the relationships and the XML they are
supposed to. That is **our reader agreeing with our writer**, which is worth
much less than the number of assertions suggests: a wrong namespace, a missing
`[Content_Types].xml` override or a relationship id that points at nothing is
consistent on both sides of our own code, and still produces a file Word
offers to repair and Excel opens empty.

This directory is the answer to that, and it is the same argument the
encryption fixtures make in `tests/fixtures/encrypted/README.md`.

```
pip install python-docx python-pptx openpyxl pillow
python tests/office/verify.py
```

`verify.py` runs `make-fixtures.mjs` to build one PDF — a heading, a wrapped
paragraph, both kinds of list, a styled run, a picture, a four-column table of
the number formats a finance document uses, a page of prose that is *not* a
table, and a page turned on its side — converts it to all three formats, and
opens the results with **python-docx**, **python-pptx**, **openpyxl** and
**Pillow**. None of those know anything about this project.

What it is really checking:

- The package opens at all, which is most of the value: those libraries parse
  the content types and the relationship graph before they will hand over a
  single paragraph.
- Structure survived — headings are headings, a wrapped sentence is one
  paragraph, a list is a list and the bullet is not *also* in the text.
- Position and style survived: a slide's text box is at the point the PDF drew
  the words, in the size and weight it drew them in.
- The numbers are numbers. A currency cell sums, an accounting negative is
  negative, a per cent is stored as its fraction, and an account number with a
  leading zero is still text — the last one being the classic spreadsheet
  import that silently destroys data.
- The embedded picture is a real PNG, decoded by Pillow rather than trusted
  because we wrote it.

Nothing here is written into the repository: the fixtures go to a temporary
directory and are removed. It is not part of `npm run check` because it needs
Python and three packages; run it after touching any of the three writers,
`ooxml.js`, `zip.js`, `png-encode.js` or `pdf-export-model.js`.

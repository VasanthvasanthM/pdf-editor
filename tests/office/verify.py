"""Read the Office conversions with implementations that are not ours.

`check.js` asserts that the three writers produce the parts and the XML they
are supposed to. That is our reader agreeing with our writer, which is worth
much less than it looks: a wrong namespace or a missing relationship is
consistent on both sides and still produces a file Word offers to repair.

So this opens the three files with python-docx, python-pptx and openpyxl —
three unrelated implementations that fail loudly on exactly the structural
mistakes our own checks cannot see.

    pip install python-docx python-pptx openpyxl
    python tests/office/verify.py

Exits non-zero on the first disagreement. Nothing here writes to the repo: the
fixtures go to a temporary directory and are deleted.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

passed = 0
failures: list[str] = []


def ok(condition: object, label: str) -> None:
    global passed
    if condition:
        passed += 1
    else:
        failures.append(label)


def same(actual: object, expected: object, label: str) -> None:
    global passed
    if actual == expected:
        passed += 1
    else:
        failures.append(f"{label}\n    expected: {expected!r}\n    actual:   {actual!r}")


def near(actual: float, expected: float, tolerance: float, label: str) -> None:
    global passed
    if abs(actual - expected) <= tolerance:
        passed += 1
    else:
        failures.append(f"{label}\n    expected: ~{expected}\n    actual:   {actual}")


def build(directory: Path) -> dict:
    root = Path(__file__).resolve().parents[2]
    result = subprocess.run(
        ["node", str(root / "tests" / "office" / "make-fixtures.mjs"), str(directory)],
        cwd=root,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        print(result.stdout)
        print(result.stderr, file=sys.stderr)
        raise SystemExit("the fixtures could not be built")
    return json.loads((directory / "summaries.json").read_text())


def check_docx(path: Path, summary: dict) -> None:
    import docx

    document = docx.Document(path)
    paragraphs = document.paragraphs

    styles = [p.style.name for p in paragraphs]
    ok("Heading 1" in styles, "docx: the title is a heading")
    ok("Heading 2" in styles, "docx: the section heading is one too")

    # The wrapped sentence is one paragraph, not two.
    body = [p for p in paragraphs if p.text.startswith("The quarter closed")]
    same(len(body), 1, "docx: the wrapped sentence is one paragraph")
    ok(
        body and "eleven per cent" in body[0].text,
        "docx: and holds both of its lines",
    )

    numbered = [p for p in paragraphs if p._p.xpath("./w:pPr/w:numPr")]
    same(len(numbered), 3, "docx: both bullets and the numbered item are lists")
    for paragraph in numbered:
        ok(
            not paragraph.text.lstrip().startswith(("•", "1.")),
            f"docx: the marker is not also in the text ({paragraph.text[:20]!r})",
        )

    italics = [
        run
        for paragraph in paragraphs
        for run in paragraph.runs
        if run.italic and run.font.name == "Times New Roman"
    ]
    ok(italics, "docx: the italic Times run keeps both its style and its family")

    greys = [
        str(run.font.color.rgb)
        for paragraph in paragraphs
        for run in paragraph.runs
        if run.font.color and run.font.color.type is not None
    ]
    ok("4D4D4D" in greys, "docx: and its colour")

    same(len(document.inline_shapes), 1, "docx: the picture is an inline shape")
    section = document.sections[0]
    near(section.page_width.pt, 595, 1, "docx: the page is as wide as the PDF's")
    near(section.page_height.pt, 842, 1, "docx: and as tall")
    same(document.core_properties.title, "Quarterly Report", "docx: the title is set")
    same(summary["pictures"], 1, "docx: the summary counts the picture")


def check_pptx(path: Path, summary: dict) -> None:
    from pptx import Presentation
    from pptx.util import Emu

    deck = Presentation(path)
    same(len(deck.slides), 4, "pptx: one slide per page")
    near(Emu(deck.slide_width).pt, 595, 1, "pptx: the slide is the first page's size")
    near(Emu(deck.slide_height).pt, 842, 1, "pptx: in both directions")

    first = deck.slides[0]
    texts = [
        shape.text_frame.text
        for shape in first.shapes
        if shape.has_text_frame
    ]
    ok(any("Quarterly Report" in text for text in texts), "pptx: the title is on slide one")

    heading = next(
        shape
        for shape in first.shapes
        if shape.has_text_frame and "Quarterly Report" in shape.text_frame.text
    )
    near(Emu(heading.left).pt, 72, 1, "pptx: at the left it was drawn at")
    # Top-left origin: a baseline at y=760 on an 842pt page is ~59pt down.
    near(Emu(heading.top).pt, 842 - 760 - 24 * 0.96, 8, "pptx: and measured from the top")

    run = heading.text_frame.paragraphs[0].runs[0]
    same(run.font.size.pt, 24.0, "pptx: at the size it was")
    same(run.font.bold, True, "pptx: and bold")

    pictures = [shape for shape in first.shapes if shape.shape_type == 13]
    same(len(pictures), 1, "pptx: the picture is a picture")
    same(pictures[0].image.content_type, "image/png", "pptx: of the right type")

    same(summary["slides"], 4, "pptx: the summary counts the slides")


def check_xlsx(path: Path, summary: dict) -> None:
    import openpyxl

    book = openpyxl.load_workbook(path)
    same(len(book.sheetnames), 4, "xlsx: one sheet per page")
    same(book.sheetnames[0], "Page 1", "xlsx: named after the page")

    table = book["Page 2"]
    header = [cell.value for cell in table[1]]
    ok("Item" in header and "Total" in header, f"xlsx: the header row is read ({header})")

    # The money column, as numbers rather than text.
    values = [
        cell.value
        for row in table.iter_rows()
        for cell in row
        if isinstance(cell.value, (int, float))
    ]
    ok(54 in values, "xlsx: a currency cell is a number")
    ok(-5 in values, "xlsx: an accounting negative is negative")
    ok(0.2 in values, "xlsx: a per cent is stored as its fraction")

    text_cells = [
        cell.value
        for row in table.iter_rows()
        for cell in row
        if isinstance(cell.value, str)
    ]
    ok("00123" in text_cells, "xlsx: a leading zero stays text")
    ok("1234567890123456" in text_cells, "xlsx: and so does a sixteen-digit number")

    formats = {
        cell.number_format
        for row in table.iter_rows()
        for cell in row
        if cell.data_type == "n"
    }
    ok(any("$" in fmt for fmt in formats), f"xlsx: the currency format survives ({formats})")
    ok(any("%" in fmt for fmt in formats), "xlsx: and the per-cent format")

    ok(3 in summary["pagesWithoutTable"], "xlsx: the page of prose is reported as no table")
    same(summary["tables"], 1, "xlsx: and the table page is the only table")


def check_embedded_png(path: Path) -> None:
    """The picture inside the .docx, decoded by Pillow.

    `png-encode.js` writes the PNG by hand — signature, IHDR, a zlib IDAT and
    the chunk CRCs. Every one of those is something our own code would read
    back happily while a real decoder refused it, so the file is opened by a
    decoder that has never heard of us.
    """
    import io
    import zipfile

    from PIL import Image

    with zipfile.ZipFile(path) as package:
        media = [name for name in package.namelist() if name.startswith("word/media/")]
        same(len(media), 1, "png: one picture is embedded")
        data = package.read(media[0])

    signature = bytes([137, 80, 78, 71, 13, 10, 26, 10])
    ok(data[:8] == signature, "png: it has a PNG signature")
    image = Image.open(io.BytesIO(data))
    image.load()  # forces the IDAT and the CRCs to be read
    same(image.size, (2, 2), "png: Pillow reads the dimensions we wrote")
    ok(image.mode in ("RGB", "L", "RGBA"), f"png: in a sane mode ({image.mode})")
    pixel = image.getpixel((0, 0))
    same(pixel[:3], (255, 0, 0), "png: and the colour the PDF held")
    # pdf-lib gives even an opaque PNG a soft mask, so the decoder returns
    # RGBA; either way the picture has to be fully opaque.
    ok(len(pixel) == 3 or pixel[3] == 255, "png: fully opaque, as it went in")


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="pdf-editor-office-") as temporary:
        directory = Path(temporary)
        summaries = build(directory)

        print("--- Word ---")
        check_docx(directory / "converted.docx", summaries["docx"])
        print("--- PowerPoint ---")
        check_pptx(directory / "converted.pptx", summaries["pptx"])
        print("--- Excel ---")
        check_xlsx(directory / "converted.xlsx", summaries["xlsx"])
        print("--- the PNG we wrote by hand ---")
        check_embedded_png(directory / "converted.docx")

    if failures:
        print(f"\n{len(failures)} FAILED, {passed} passed\n")
        for failure in failures:
            print(f"  x {failure}")
        return 1

    print(f"\nAll {passed} checks passed — read by python-docx, python-pptx and openpyxl.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Check the text engine against MuPDF, on files written by other programs.

`check.js` reads composite-font text out of a document built by `check.js`. That
is worth less than it looks: if this project cuts a two-byte code the wrong way
it will do so consistently on both sides and every assertion will still pass.
What it cannot fake is agreement with an unrelated implementation on a file
neither side wrote.

So this script:

1. writes one PDF with **MuPDF** (a Type 0 font, Identity-H, a subset of
   Liberation Sans) and one with **reportlab** (simple TrueType subsets whose
   high characters sit on codes 1-4, which is not any standard encoding);
2. reads both with our engine, through `harness.mjs`;
3. compares the words, the line positions and the line widths against MuPDF's
   own extraction;
4. has our engine **edit** a word in the composite file, and checks that MuPDF
   reads the new word back — the only way to know the codes we wrote mean to
   another reader what they mean to us;
5. opens the edited file with **pypdf** as well, because a file that extracts
   correctly and no longer parses is not a success.

    pip install pymupdf reportlab pypdf
    python tests/text/verify.py

Exits non-zero on the first disagreement. Nothing is written to the repo: the
fixtures go to a temporary directory and are deleted.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FONT = ROOT / 'assets' / 'vendor' / 'pdfjs' / 'standard_fonts' / 'LiberationSans-Regular.ttf'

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
        failures.append(f'{label}\n      expected: {expected!r}\n      actual:   {actual!r}')


def close(actual: float, expected: float, label: str, tolerance: float = 0.5) -> None:
    global passed
    if abs(actual - expected) <= tolerance:
        passed += 1
    else:
        failures.append(f'{label}\n      expected: {expected:.2f} +- {tolerance}\n      actual:   {actual:.2f}')


def normalise(text: str) -> str:
    """Collapse whitespace, U+00A0 included.

    MuPDF's /ToUnicode maps its own space glyph to a no-break space, so a file
    it writes really does say U+00A0 where a space was drawn. Written as
    chr(0xA0) rather than as a literal, which several editors silently turn
    back into an ordinary space — making this function look like a no-op.
    """
    return re.sub(r'\s+', ' ', text.replace(chr(0xA0), ' ')).strip()


def ours(mode: str, *args: object) -> dict:
    """Run our engine over a file and return what it says."""
    result = subprocess.run(
        [node(), str(ROOT / 'tests' / 'text' / 'harness.mjs'), mode, *[str(a) for a in args]],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding='utf-8',
    )
    if result.returncode != 0:
        print(f'harness {mode} failed ({result.returncode}):\n{result.stdout}\n{result.stderr}')
        sys.exit(1)
    return json.loads(result.stdout)


def node() -> str:
    return 'node.exe' if sys.platform == 'win32' else 'node'


def mupdf_lines(path: Path) -> list[dict]:
    """Every span MuPDF finds, in reading order."""
    import fitz

    out = []
    with fitz.open(path) as document:
        for page in document:
            for block in page.get_text('dict')['blocks']:
                for line in block.get('lines', []):
                    for span in line['spans']:
                        x0, _, x1, _ = span['bbox']
                        out.append(
                            {
                                'text': normalise(span['text']),
                                'x': x0,
                                'width': x1 - x0,
                                'size': span['size'],
                            }
                        )
    return out


def write_composite(path: Path) -> None:
    """A Type 0 / Identity-H document, written by MuPDF."""
    import fitz

    document = fitz.open()
    page = document.new_page(width=595, height=842)
    page.insert_font(fontname='Lib', fontfile=str(FONT))
    page.insert_text((72, 82), 'Invoice total 2024 was 1,250.00', fontname='Lib', fontsize=14)
    page.insert_text(
        (72, 122), 'Curly “quotes” and a bullet • and an em dash — here.',
        fontname='Lib', fontsize=11,
    )
    document.save(path)
    document.close()


def write_simple(path: Path) -> None:
    """Simple TrueType subsets, written by reportlab."""
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.pdfgen import canvas

    pdfmetrics.registerFont(TTFont('Lib', str(FONT)))
    sheet = canvas.Canvas(str(path), pagesize=(595, 842))
    sheet.setFont('Lib', 14)
    sheet.drawString(72, 760, 'Invoice total 2024 was 1,250.00')
    sheet.setFont('Lib', 11)
    sheet.drawString(72, 720, 'Curly “quotes” and a bullet • and an em dash — here.')
    sheet.save()


def main() -> int:
    try:
        import fitz  # noqa: F401
        import reportlab  # noqa: F401
        import pypdf  # noqa: F401
    except ImportError as error:
        print(f'missing a reference implementation: {error}')
        print('    pip install pymupdf reportlab pypdf')
        return 2

    if not FONT.exists():
        print(f'the vendored font is missing: {FONT}')
        return 2

    with tempfile.TemporaryDirectory() as temporary:
        workspace = Path(temporary)
        composite = workspace / 'composite.pdf'
        simple = workspace / 'simple.pdf'
        write_composite(composite)
        write_simple(simple)

        # --- The composite file -------------------------------------------
        print('--- Type 0, Identity-H (written by MuPDF) ---')
        read = ours('read', composite)
        page = read['pages'][0]
        font = page['fonts'][0]

        same(font['subtype'], 'Type0', 'the font is read as Type 0')
        same(font['composite'], True, 'and treated as composite')
        same(font['mapped'], True, 'with the producer\'s character map')
        same(font['codeLength'], 2, 'so its codes are two bytes wide')
        same(font['editable'], True, 'which makes the text editable')

        reference = mupdf_lines(composite)
        same(len(page['lines']), len(reference), 'the same number of lines as MuPDF finds')

        for index, (mine, theirs) in enumerate(zip(page['lines'], reference)):
            same(normalise(mine['text']), theirs['text'], f'line {index + 1} reads as MuPDF reads it')
            close(mine['x'], theirs['x'], f'line {index + 1} starts where MuPDF puts it')
            close(mine['width'], theirs['width'], f'line {index + 1} is as wide as MuPDF measures it')
            close(mine['size'], theirs['size'], f'line {index + 1} is the size MuPDF reports', 0.1)
            same(mine['unreadable'], 0, f'line {index + 1} has no unreadable characters')

        # --- The simple-font file -----------------------------------------
        print('--- simple TrueType subsets (written by reportlab) ---')
        read = ours('read', simple)
        page = read['pages'][0]
        reference = mupdf_lines(simple)

        for index, (mine, theirs) in enumerate(zip(page['lines'], reference)):
            same(normalise(mine['text']), theirs['text'], f'line {index + 1} reads as MuPDF reads it')
            close(mine['width'], theirs['width'], f'line {index + 1} is as wide as MuPDF measures it')

        # These are the characters that were coming back as U+0001 to U+0004:
        # reportlab puts them on its own codes, which match no standard
        # encoding, and only /ToUnicode says what they are.
        joined = ' '.join(line['text'] for line in page['lines'])
        for character in '“”•—':
            ok(character in joined, f'{character!r} survives a non-standard encoding')
        ok(not any(ord(c) < 9 for c in joined), 'and no character comes back as a control code')

        # --- An edit, read back by MuPDF ----------------------------------
        print('--- our edit, read by MuPDF ---')
        edited = workspace / 'edited.pdf'
        report = ours('edit', composite, 0, '2024', '2025', edited)
        # MuPDF's own /ToUnicode maps its space glyph to U+00A0, so that is
        # what our engine correctly reads — and what it had to write back.
        same(normalise(report['now']), 'Invoice total 2025 was 1,250.00', 'our engine reports the new wording')

        after = mupdf_lines(edited)
        same(after[0]['text'], 'Invoice total 2025 was 1,250.00', 'MuPDF reads the new wording back')
        same(
            after[1]['text'],
            reference[1]['text'] if len(reference) > 1 else after[1]['text'],
            'and the line that was not edited is unchanged',
        )
        close(after[0]['width'], 196.8, 'the edited line is still the width of its glyphs', 2.0)

        # A third reader, because a file can extract correctly and still be
        # broken in a way only a parser notices.
        import pypdf

        reader = pypdf.PdfReader(edited)
        same(len(reader.pages), 1, 'pypdf opens the edited file')
        ok('2025' in reader.pages[0].extract_text(), 'and finds the new wording too')

    print()
    for failure in failures:
        print(f'  x {failure}')
    if failures:
        print(f'\n{len(failures)} FAILED, {passed} passed')
        return 1
    print(f'All {passed} checks passed - read by MuPDF and pypdf, on files written by MuPDF and reportlab.')
    return 0


if __name__ == '__main__':
    sys.exit(main())

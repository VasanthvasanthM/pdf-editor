/**
 * A composite-font document, built by hand.
 *
 * There is no other way to get one: pdf-lib cannot embed a custom font without
 * fontkit, and a Type 0 font is the only kind whose codes are neither bytes nor
 * characters — which is exactly what the text engine has to get right. Shared
 * by `check.js` and the browser suite so that both drive the same file, and so
 * that the thing under test is never quietly different between them.
 *
 * `tests/text/verify.py` complements this with files written by MuPDF and
 * reportlab, which is the part a fixture of our own can never cover.
 */

import { Ref, PdfString, PdfStream, name, toBytes } from '../../assets/js/pdf-lex.js';
import { writeDocument } from '../../assets/js/pdf-write.js';

/** The subset's code for each character, as a producer would assign them. */
export const TYPE0_CODES = new Map([
  ['T', 0x01], ['o', 0x02], ['t', 0x03], ['a', 0x04], ['l', 0x05], [' ', 0x06],
  ['R', 0x07], ['e', 0x08], ['p', 0x09], ['r', 0x0a],
  ['0', 0x10], ['1', 0x11], ['2', 0x12], ['3', 0x13], ['4', 0x14],
  ['5', 0x15], ['6', 0x16], ['7', 0x17], ['8', 0x18], ['9', 0x19],
  ['“', 0x20], ['”', 0x21], ['—', 0x22],
]);

/** Text as this subset's codes, written the way a producer writes them. */
export function type0Hex(text) {
  let out = '';
  for (const character of text) {
    const code = TYPE0_CODES.get(character);
    if (code === undefined) throw new Error(`the fixture has no code for ${JSON.stringify(character)}`);
    out += code.toString(16).padStart(4, '0').toUpperCase();
  }
  return `<${out}>`;
}

/** The advance of one line of the fixture's text, in points, from its /W. */
export function type0Width(text, size = 12) {
  const widths = new Map([
    [0x01, 600], [0x02, 500], [0x03, 300], [0x04, 550], [0x05, 250], [0x06, 250],
    [0x07, 500], [0x08, 500], [0x09, 500], [0x0a, 500],
    [0x20, 1000], [0x21, 1000],
  ]);
  let total = 0;
  for (const character of text) {
    const code = TYPE0_CODES.get(character);
    // Digits are a /W span; CID 34 is deliberately absent, so it falls to /DW.
    const w = widths.get(code) ?? (code >= 0x10 && code <= 0x19 ? 500 : 777);
    total += (w / 1000) * size;
  }
  return total;
}

/**
 * A document with one Identity-H font, exercising every form a real
 * `/ToUnicode` map and `/W` array can take.
 */
export function makeType0({ mapped = true, lines = ['Total 2024', 'Report “a”—'] } = {}) {
  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    // Single codes: the commonest form.
    '10 beginbfchar',
    '<0001> <0054>',
    '<0002> <006F>',
    '<0003> <0074>',
    '<0004> <0061>',
    '<0005> <006C>',
    '<0006> <0020>',
    '<0007> <0052>',
    '<0008> <0065>',
    '<0009> <0070>',
    '<000A> <0072>',
    'endbfchar',
    // One destination for a whole range, incremented: '0' to '9'.
    '1 beginbfrange',
    '<0010> <0019> <0030>',
    'endbfrange',
    // A destination per code, which is how unrelated characters are written —
    // and the form a parser handling only the line above silently drops.
    '1 beginbfrange',
    '<0020> <0022> [<201C> <201D> <2014>]',
    'endbfrange',
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');

  const content = lines
    .map((line, index) => `BT /F1 12 Tf 20 ${160 - index * 40} Td ${type0Hex(line)} Tj ET`)
    .join('\n');

  const objects = new Map();
  objects.set(1, new Map([['Type', name('Catalog')], ['Pages', new Ref(2, 0)]]));
  objects.set(2, new Map([['Type', name('Pages')], ['Kids', [new Ref(3, 0)]], ['Count', 1]]));
  objects.set(
    3,
    new Map([
      ['Type', name('Page')],
      ['Parent', new Ref(2, 0)],
      ['MediaBox', [0, 0, 300, 200]],
      ['Resources', new Map([['Font', new Map([['F1', new Ref(4, 0)]])]])],
      ['Contents', new Ref(7, 0)],
    ]),
  );

  const font = new Map([
    ['Type', name('Font')],
    ['Subtype', name('Type0')],
    ['BaseFont', name('ABCDEF+Liberation')],
    ['Encoding', name('Identity-H')],
    ['DescendantFonts', [new Ref(5, 0)]],
  ]);
  if (mapped) font.set('ToUnicode', new Ref(6, 0));
  objects.set(4, font);

  objects.set(
    5,
    new Map([
      ['Type', name('Font')],
      ['Subtype', name('CIDFontType2')],
      ['BaseFont', name('ABCDEF+Liberation')],
      [
        'CIDSystemInfo',
        new Map([
          ['Registry', new PdfString(toBytes('Adobe'), false)],
          ['Ordering', new PdfString(toBytes('Identity'), false)],
          ['Supplement', 0],
        ]),
      ],
      ['FontDescriptor', new Ref(8, 0)],
      // Both forms in one array, which is normal rather than pathological: a
      // list for consecutive CIDs and a span for a run of them. CID 34 is
      // left out on purpose, so /DW has something to answer for.
      ['W', [1, [600, 500, 300, 550, 250], 6, 6, 250, 7, 10, 500, 16, 25, 500, 32, 33, 1000]],
      ['DW', 777],
    ]),
  );

  objects.set(6, new PdfStream(new Map(), toBytes(cmap)));
  objects.set(7, new PdfStream(new Map(), toBytes(content)));
  objects.set(
    8,
    new Map([
      ['Type', name('FontDescriptor')],
      ['FontName', name('ABCDEF+Liberation')],
      ['Flags', 4],
      ['FontBBox', [-200, -200, 1000, 900]],
      ['ItalicAngle', 0],
      ['Ascent', 900],
      ['Descent', -200],
      ['CapHeight', 700],
      ['StemV', 80],
      // A program has to be present for the explain-why analysis to call this
      // font embedded; nothing under test parses its contents.
      ['FontFile2', new Ref(9, 0)],
    ]),
  );
  objects.set(9, new PdfStream(new Map([['Length1', 4]]), toBytes('ttf!')));

  return writeDocument(objects, new Map([['Root', new Ref(1, 0)]]));
}

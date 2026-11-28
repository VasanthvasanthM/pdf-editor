/**
 * Correctness checks for the PDF engine and the content pipeline.
 *
 * ## Why the engine is tested against a different library
 *
 * The parser, writer, form filler and content generator are written from
 * scratch here, so verifying them against themselves would only prove they are
 * self-consistent. Instead every fixture is *built* with pdf-lib, and every
 * file this tool produces is *read back* with pdf-lib — so an unrelated
 * implementation has to agree about the page count, the geometry, and the form
 * values before a check passes.
 *
 * ## What is not tested here
 *
 * Anything needing a canvas: image re-encoding, the signature pad, the typed
 * signature renderer, and the viewer. Those are exercised in the browser. The
 * split is deliberate — the hard, defect-prone parts (coordinate mapping, font
 * metrics, appearance streams, object-graph rewriting) are all pure functions
 * of their input and therefore all testable in Node, which is why they live in
 * modules with no DOM dependency.
 *
 *   npm run check
 */

import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

import { PdfDocument } from '../assets/js/pdf-doc.js';
import { Lexer, parseObject, Name, Ref, PdfString, toBytes, latin1 } from '../assets/js/pdf-lex.js';
import { writeDocument, serialiseValue } from '../assets/js/pdf-write.js';
import { mergePdfs, inspect } from '../assets/js/pdf-merge.js';
import { inflate, deflate, applyPredictor, asciiHexDecode, ascii85Decode, runLengthDecode } from '../assets/js/pdf-filters.js';

import * as fonts from '../assets/js/pdf-fonts.js';
import * as geo from '../assets/js/pdf-geometry.js';
import { ContentBuilder, num, parseColor, strokePath } from '../assets/js/pdf-content.js';
import { DocumentRewriter } from '../assets/js/pdf-rewrite.js';
import { readForm, flattenForm, parseDefaultAppearance } from '../assets/js/pdf-form.js';
import { analyse, scanContent, canRetypeWith } from '../assets/js/pdf-explain.js';
import { EditSession, PLACEMENT_KINDS } from '../assets/js/pdf-edit.js';
import { SHAPE_KINDS, normaliseTracks } from '../assets/js/pdf-shapes.js';
import { readJpegSize, thresholdToAlpha, trimTransparent } from '../assets/js/pdf-image-embed.js';

import { LOCALES } from './site.config.js';
import { TOPICS, slugFor } from './landing-pages.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
const failures = [];

function is(actual, expected, label) {
  if (Object.is(actual, expected)) passed += 1;
  else failures.push(`${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
}

function ok(condition, label) {
  is(Boolean(condition), true, label);
}

function near(actual, expected, label, tolerance = 0.01) {
  if (Math.abs(actual - expected) <= tolerance) passed += 1;
  else failures.push(`${label}\n    expected: ~${expected}\n    actual:   ${actual}`);
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

function parse(text) {
  return parseObject(new Lexer(toBytes(text)));
}

is(parse('42'), 42, 'integer');
is(parse('-3.5'), -3.5, 'real');
is(parse('/Type').name, 'Type', 'name');
is(parse('/A#20B').name, 'A B', 'name with #20 escape');
is(latin1(parse('(a\\(b\\))').bytes), 'a(b)', 'literal string with escaped parens');
is(latin1(parse('(nested (parens) here)').bytes), 'nested (parens) here', 'nested parentheses');
is(latin1(parse('<48656C6C6F>').bytes), 'Hello', 'hex string');

{
  const ref = parse('12 0 R');
  ok(ref instanceof Ref && ref.num === 12, 'indirect reference');
  const dict = parse('<< /Type /Page /Count 3 >>');
  ok(dict instanceof Map, 'dictionary parses');
  is(dict.get('Count'), 3, 'dictionary value');

  const lying = parse('<< /Length 999 >>\nstream\nHELLO\nendstream');
  is(latin1(lying.raw), 'HELLO', 'stream recovers from a wrong /Length');
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

is(serialiseValue(new Name('A B')), '/A#20B', 'serialise name escapes spaces');
is(serialiseValue(new Ref(7, 0)), '7 0 R', 'serialise reference');
ok(!serialiseValue(0.0000001).includes('e'), 'writer never emits exponent notation');
is(serialiseValue(new PdfString(toBytes('a(b'), false)), '(a\\(b)', 'serialise string escapes parens');

{
  const objects = new Map();
  objects.set(1, new Map([['Type', new Name('Catalog')], ['Pages', new Ref(2, 0)]]));
  objects.set(2, new Map([['Type', new Name('Pages')], ['Kids', [new Ref(3, 0)]], ['Count', 1]]));
  objects.set(3, new Map([
    ['Type', new Name('Page')],
    ['Parent', new Ref(2, 0)],
    ['MediaBox', [0, 0, 200, 100]],
    ['Resources', new Map()],
  ]));
  const bytes = writeDocument(objects, new Map([['Root', new Ref(1, 0)]]));
  const reparsed = await inspect(bytes);
  is(reparsed.pageCount, 1, 'hand-built document round-trips');
  ok(!reparsed.recovered, 'hand-built document has a valid xref');
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

{
  const original = toBytes('the quick brown fox '.repeat(40));
  const packed = await deflate(original);
  ok(packed.length < original.length, 'deflate shrinks repetitive data');
  is(latin1(await inflate(packed)), latin1(original), 'inflate reverses deflate');

  is(latin1(asciiHexDecode(toBytes('48656C6C6F>'))), 'Hello', 'ASCIIHexDecode');
  is(latin1(runLengthDecode(new Uint8Array([2, 65, 66, 67, 128]))), 'ABC', 'RunLengthDecode literal run');
  is(latin1(runLengthDecode(new Uint8Array([254, 88, 128]))), 'XXX', 'RunLengthDecode repeat run');
  ok(ascii85Decode(toBytes('87cURD]i,"Ebo80~>')).length > 0, 'ASCII85Decode produces output');

  const predicted = new Uint8Array([2, 10, 20, 30, 2, 1, 2, 3]);
  const undone = applyPredictor(predicted, { Predictor: 12, Colors: 1, BitsPerComponent: 8, Columns: 3 });
  is([...undone].join(','), '10,20,30,11,22,33', 'PNG up-predictor');
}

// ---------------------------------------------------------------------------
// Font metrics
//
// These are the published AFM widths; getting one wrong shifts every centred
// or right-aligned string by a fraction that compounds along the line.
// ---------------------------------------------------------------------------

near(fonts.measure('Hello', 'helvetica', 12), (722 + 556 + 222 + 222 + 556) * 12 / 1000, 'Helvetica measures "Hello"');
near(fonts.measure('iii', 'courier', 10), 18, 'Courier is monospaced');
near(fonts.measure('A', 'times', 100), 72.2, 'Times-Roman A width');
near(fonts.measure('À', 'helvetica', 10), fonts.measure('A', 'helvetica', 10), 'Agrave derives the A width');
near(fonts.measure('ç', 'times', 10), fonts.measure('c', 'times', 10), 'ccedilla derives the c width');
// germandbls and the ligatures are NOT derivable, so they must be listed.
near(fonts.measure('ß', 'helvetica', 1000), 611, 'germandbls has its own width');
near(fonts.measure('æ', 'helvetica', 1000), 889, 'ae ligature has its own width');
near(fonts.measure('ø', 'helvetica', 1000), 611, 'oslash has its own width');
is(fonts.measure('', 'helvetica', 12), 0, 'empty string measures zero');

{
  // WinAnsi encoding: the 0x80..0x9F block is the part that is not Latin-1.
  is(fonts.encodeWinAnsi('A').bytes[0], 65, 'ASCII encodes to itself');
  is(fonts.encodeWinAnsi('’').bytes[0], 0x92, 'curly apostrophe maps to 0x92');
  is(fonts.encodeWinAnsi('€').bytes[0], 0x80, 'euro maps to 0x80');
  is(fonts.encodeWinAnsi('—').bytes[0], 0x97, 'em dash maps to 0x97');
  is(fonts.encodeWinAnsi('café').bytes[3], 0xe9, 'e-acute maps to 0xe9');
  is(fonts.encodeWinAnsi('a\nb').bytes.length, 2, 'newlines are dropped, not encoded');
  // A non-breaking space folds to a space: invisible to the reader.
  is(fonts.encodeWinAnsi('a b').missing.length, 0, 'non-breaking space is folded');

  ok(fonts.encodable('José — café “ok”').ok, 'Latin-1 plus smart punctuation is encodable');
  ok(!fonts.encodable('नमस्ते').ok, 'Devanagari is refused');
  is(fonts.encodable('नम').script, 'devanagari', 'Devanagari is identified');
  is(fonts.encodable('مرحبا').script, 'arabic', 'Arabic is identified');
  is(fonts.encodable('你好').script, 'han', 'Chinese is identified');
  // Accented Latin must NOT be silently folded to unaccented: that is a typo.
  ok(fonts.encodable('é').ok, 'e-acute is encodable rather than folded');
}

{
  const lines = fonts.wrap('the quick brown fox jumps over the lazy dog', 'helvetica', 12, 100);
  ok(lines.length > 1, 'wrap splits a long line');
  ok(lines.every((l) => fonts.measure(l, 'helvetica', 12) <= 100.5), 'every wrapped line fits the width');
  is(fonts.wrap('a\nb', 'helvetica', 12, 500).length, 2, 'wrap honours explicit newlines');
  is(fonts.wrap('', 'helvetica', 12, 100).length, 1, 'wrapping nothing yields one empty line');
  // A single word wider than the box must be broken rather than overflow.
  const long = fonts.wrap('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'helvetica', 12, 40);
  ok(long.length > 1, 'an over-wide word is broken mid-word');
  ok(long.every((l) => fonts.measure(l, 'helvetica', 12) <= 40.5), 'every broken piece fits');

  const fitted = fonts.fitSize('a much longer piece of text than fits', 'helvetica', 80, 20, 12, 4);
  ok(fitted <= 12 && fitted >= 4, 'fitSize stays within its bounds');
  ok(fonts.wrap('x', 'helvetica', fitted, 80).length === 1, 'the fitted size fits');
}

is(fonts.fontDict('helvetica-bold').get('BaseFont').name, 'Helvetica-Bold', 'font dictionary names the base font');
is(fonts.fontDict('helvetica').get('Encoding').name, 'WinAnsiEncoding', 'font dictionary declares WinAnsi');
is(fonts.resourceName('times-bold'), 'FTimesBold', 'resource name is derived from the base font');
// Oblique shares the upright face's metrics, which is true of these fonts.
near(fonts.measure('W', 'helvetica-oblique', 100), fonts.measure('W', 'helvetica', 100), 'oblique shares upright metrics');

// ---------------------------------------------------------------------------
// Geometry
//
// The single most defect-prone part of a PDF editor. Every case below is a
// real bug class: flipped y, an offset MediaBox, a CropBox, and page rotation.
// ---------------------------------------------------------------------------

{
  const g = geo.pageGeometry({ mediaBox: [0, 0, 600, 800] });
  is(g.displayWidth, 600, 'unrotated display width');
  is(g.displayHeight, 800, 'unrotated display height');

  // Canvas y grows downward, PDF y upward: the top of the canvas is y = height.
  near(geo.canvasToPdf(g, 1, 0, 0).y, 800, 'canvas top maps to the top of the page');
  near(geo.canvasToPdf(g, 1, 0, 800).y, 0, 'canvas bottom maps to y = 0');
  near(geo.canvasToPdf(g, 1, 600, 0).x, 600, 'canvas right maps to the right edge');
}

{
  // An offset MediaBox is the classic "signature in the wrong corner" bug.
  const g = geo.pageGeometry({ mediaBox: [20, 30, 620, 830] });
  near(geo.canvasToPdf(g, 1, 0, 0).x, 20, 'an offset box keeps its x origin');
  near(geo.canvasToPdf(g, 1, 0, 0).y, 830, 'an offset box keeps its y origin');
  is(g.displayWidth, 600, 'an offset box reports its own width');
}

{
  // CropBox is what the viewer shows, so clicks are relative to it.
  const g = geo.pageGeometry({ mediaBox: [0, 0, 600, 800], cropBox: [50, 50, 550, 750] });
  is(g.displayWidth, 500, 'the crop box sets the display width');
  is(g.displayHeight, 700, 'the crop box sets the display height');
  near(geo.canvasToPdf(g, 1, 0, 0).x, 50, 'the crop box sets the click origin');

  // A crop box outside the media box must be ignored, not produce an empty page.
  const bad = geo.pageGeometry({ mediaBox: [0, 0, 600, 800], cropBox: [900, 900, 1000, 1000] });
  is(bad.displayWidth, 600, 'a disjoint crop box is ignored');
}

{
  // Round-trip every rotation at a non-unit scale.
  for (const rotate of [0, 90, 180, 270]) {
    const g = geo.pageGeometry({ mediaBox: [10, 20, 610, 820], rotate });
    const quarter = rotate === 90 || rotate === 270;
    is(g.displayWidth, quarter ? 800 : 600, `rot${rotate} display width`);

    for (const [x, y] of [[10, 20], [610, 820], [123, 456]]) {
      const canvas = geo.pdfToCanvas(g, 1.7, x, y);
      const back = geo.canvasToPdf(g, 1.7, canvas.x, canvas.y);
      near(back.x, x, `rot${rotate} round trips x=${x}`);
      near(back.y, y, `rot${rotate} round trips y=${y}`);
    }

    // Every corner of the display must land inside the page box.
    const corners = [
      geo.canvasToPdf(g, 1, 0, 0),
      geo.canvasToPdf(g, 1, g.displayWidth, g.displayHeight),
    ];
    for (const c of corners) {
      ok(c.x >= 9.9 && c.x <= 610.1, `rot${rotate} corner x is inside the box`);
      ok(c.y >= 19.9 && c.y <= 820.1, `rot${rotate} corner y is inside the box`);
    }
  }
}

{
  // A rectangle must survive the trip in both directions on a rotated page,
  // which only works if corners are re-bounded rather than mapped pairwise.
  for (const rotate of [0, 90, 180, 270]) {
    const g = geo.pageGeometry({ mediaBox: [0, 0, 600, 800], rotate });
    const canvasRect = { x: 40, y: 60, width: 120, height: 30 };
    const pdfRect = geo.canvasRectToPdf(g, 1.25, canvasRect);
    ok(pdfRect.width > 0 && pdfRect.height > 0, `rot${rotate} rect has positive extent`);
    const back = geo.pdfRectToCanvas(g, 1.25, pdfRect);
    near(back.x, canvasRect.x, `rot${rotate} rect round trips x`);
    near(back.y, canvasRect.y, `rot${rotate} rect round trips y`);
    near(back.width, canvasRect.width, `rot${rotate} rect round trips width`);
    near(back.height, canvasRect.height, `rot${rotate} rect round trips height`);
  }
}

is(geo.normaliseRotation(-90), 270, 'negative rotation normalises');
is(geo.normaliseRotation(450), 90, 'over-360 rotation normalises');
is(geo.normaliseRotation(45), 90, 'a non-quarter rotation snaps');
is(geo.normaliseRotation('nonsense'), 0, 'an unparseable rotation becomes 0');
is(geo.normaliseBox([0, 0, 0, 0])[2], 612, 'a zero-area box falls back to Letter');
is(geo.normaliseBox([620, 830, 20, 30])[0], 20, 'a reversed box is reordered');
is(geo.normaliseBox(null)[3], 792, 'a missing box falls back to Letter');

{
  // The upright matrix must cancel the page rotation exactly.
  is(geo.uprightMatrix(0).join(','), '1,0,0,1,0,0', 'rot0 needs no correction');
  is(geo.uprightMatrix(90).join(','), '0,1,-1,0,0,0', 'rot90 is a quarter turn anticlockwise');
  is(geo.uprightMatrix(180).join(','), '-1,0,0,-1,0,0', 'rot180 is a half turn');

  // Placement must keep an upright box inside the target rectangle.
  for (const rotate of [0, 90, 180, 270]) {
    const g = geo.pageGeometry({ mediaBox: [0, 0, 600, 800], rotate });
    const rect = { x: 100, y: 200, width: 180, height: 40 };
    const size = geo.placementSize(g, rect);
    const m = geo.placementMatrix(g, rect);

    // Map the local box's four corners through the matrix.
    const pts = [[0, 0], [size.width, 0], [0, size.height], [size.width, size.height]]
      .map(([x, y]) => geo.applyMatrix(m, x, y));
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    near(Math.min(...xs), rect.x, `rot${rotate} placement starts at the rect x`);
    near(Math.min(...ys), rect.y, `rot${rotate} placement starts at the rect y`);
    near(Math.max(...xs) - Math.min(...xs), rect.width, `rot${rotate} placement spans the rect width`);
    near(Math.max(...ys) - Math.min(...ys), rect.height, `rot${rotate} placement spans the rect height`);
  }
}

ok(geo.invertMatrix([0, 0, 0, 0, 0, 0]) === null, 'a degenerate matrix inverts to null');

// ---------------------------------------------------------------------------
// Content generation
// ---------------------------------------------------------------------------

is(num(1), '1', 'integer operand');
is(num(0.5), '0.5', 'real operand');
is(num(1e-9), '0', 'a tiny number becomes 0, never exponent notation');
ok(!num(1e-9).includes('e'), 'no exponent notation in content streams');
ok(!num(1.23456789e21).includes('e'), 'no exponent notation for huge numbers');
is(num(Number.NaN), '0', 'NaN becomes 0');
is(num(-0.0000001), '0', 'negative zero is written as 0');

is(parseColor('#000000').gray, 0, 'black is emitted as greyscale');
is(parseColor('#ffffff').gray, 1, 'white is emitted as greyscale');
is(parseColor('#ff0000').r, 1, 'red parses its red channel');
is(parseColor('#f00').r, 1, 'three-digit hex expands');
is(parseColor('nonsense').gray, 0, 'an unparseable colour falls back to black');

{
  const builder = new ContentBuilder();
  builder.save().rect(0, 0, 10, 10).fill();
  // Deliberately leave the state unbalanced.
  const text = latin1(builder.bytes());
  is((text.match(/\bq\b/g) ?? []).length, 1, 'one q emitted');
  is((text.match(/\bQ\b/g) ?? []).length, 1, 'an unbalanced q is closed on output');

  const wrapped = latin1(new ContentBuilder().rect(0, 0, 1, 1).fill().wrappedBytes());
  ok(wrapped.startsWith('q\n') && wrapped.endsWith('\nQ'), 'an overlay is wrapped in its own state');

  // A Q with no matching q must never be emitted: it would pop the page's own
  // state and corrupt everything drawn after it.
  const underflow = new ContentBuilder();
  underflow.restore().restore();
  is(latin1(underflow.bytes()), '', 'an unmatched Q is never emitted');
}

{
  const builder = new ContentBuilder();
  builder.text(['Hello'], { x: 10, y: 20, face: 'helvetica', size: 12 });
  const text = latin1(builder.bytes());
  ok(text.includes('BT') && text.includes('ET'), 'text is bracketed by BT/ET');
  ok(text.includes('/FHelvetica 12 Tf'), 'the font and size are set');
  ok(text.includes('(Hello) Tj'), 'the string is shown');
  ok(builder.fonts.has('helvetica'), 'the builder records which face was used');

  // Parentheses in user text must be escaped or the stream ends early.
  const risky = new ContentBuilder();
  risky.text(['a(b)c\\d'], { x: 0, y: 0, face: 'helvetica', size: 10 });
  const out = latin1(risky.bytes());
  ok(out.includes('(a\\(b\\)c\\\\d) Tj'), 'parens and backslashes in text are escaped');

  // Alignment must shift the line, not the whole text object.
  const centred = new ContentBuilder();
  centred.text(['ab'], { x: 0, y: 0, face: 'helvetica', size: 10, align: 'center', width: 100 });
  const tm = /1 0 0 1 ([\d.]+) 0 Tm/.exec(latin1(centred.bytes()));
  ok(tm && Number(tm[1]) > 0, 'centred text is offset from the left edge');
}

{
  const builder = new ContentBuilder();
  strokePath(builder, [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 0 }, { x: 3, y: 1 }]);
  const text = latin1(builder.bytes());
  ok(text.includes(' m'), 'a path starts with a moveto');
  ok(text.includes(' c'), 'a multi-point path is smoothed into curves');

  // A single tap must still leave a mark.
  const dot = new ContentBuilder();
  strokePath(dot, [{ x: 5, y: 5 }]);
  ok(latin1(dot.bytes()).includes(' m'), 'a single point still produces a path');
  is(latin1(new ContentBuilder().bytes()), '', 'an empty builder produces nothing');
}

is(parseDefaultAppearance('/Helv 9 Tf 0 g').size, 9, '/DA font size is read');
is(parseDefaultAppearance('/Helv 9 Tf 0 g').color, '#000000', '/DA greyscale colour is read');
is(parseDefaultAppearance('/Helv 0 Tf 1 0 0 rg').color, '#ff0000', '/DA rgb colour is read');
is(parseDefaultAppearance('/Helv 0 Tf 0 g').size, 0, '/DA size 0 means auto');
is(parseDefaultAppearance('').size, 0, 'an empty /DA is handled');
is(parseDefaultAppearance(null).color, '#000000', 'a missing /DA falls back to black');

// ---------------------------------------------------------------------------
// Content-stream scanning
//
// A regular expression would be wrong here: `Tj` appears inside string
// operands constantly, and a page's text is full of parentheses.
// ---------------------------------------------------------------------------

{
  is(scanContent(toBytes('BT /F1 12 Tf (hello) Tj ET')).showText, 1, 'a shown string is counted');
  is(scanContent(toBytes('BT (this says Tj inside) Tj ET')).showText, 1, 'Tj inside a string is not counted');
  is(scanContent(toBytes('BT (a\\)b) Tj ET')).showText, 1, 'an escaped paren does not end the string early');
  is(scanContent(toBytes('BT (nested (x) y) Tj ET')).showText, 1, 'nested parens are balanced');
  is(scanContent(toBytes('% Tj in a comment\n')).showText, 0, 'a comment is skipped');
  is(scanContent(toBytes('<48656C6C6F> Tj')).showText, 1, 'a hex string operand is skipped');
  is(scanContent(toBytes('/Im1 Do')).drawXObject, 1, 'an XObject draw is counted');
  ok(scanContent(toBytes('BT /F7 10 Tf (x) Tj ET')).fonts.has('F7'), 'the font resource name is recorded');
  is(scanContent(toBytes('BI /W 2 ID   EI')).inlineImages, 1, 'an inline image is counted');
  is(scanContent(new Uint8Array(0)).operators, 0, 'an empty stream scans cleanly');
}

// ---------------------------------------------------------------------------
// JPEG header reading
// ---------------------------------------------------------------------------

{
  // A minimal SOF0: 0xFFD8, then a frame header declaring 3 x 2.
  const jpeg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03, 0x03, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1,
  ]);
  const size = readJpegSize(jpeg);
  is(size?.width, 3, 'JPEG width is read from the frame header');
  is(size?.height, 2, 'JPEG height is read from the frame header');
  is(readJpegSize(new Uint8Array([1, 2, 3, 4])), null, 'a non-JPEG is rejected');
}

{
  // Thresholding ink on paper: dark becomes opaque, light becomes transparent.
  const data = new Uint8ClampedArray([10, 10, 10, 255, 250, 250, 250, 255]);
  thresholdToAlpha(data);
  ok(data[3] > 200, 'dark ink stays opaque');
  is(data[7], 0, 'light paper becomes transparent');

  // Trimming must crop to the ink and report the smaller box.
  const w = 4;
  const h = 4;
  const sparse = new Uint8ClampedArray(w * h * 4);
  const at = (x, y) => (y * w + x) * 4;
  sparse[at(1, 1) + 3] = 255;
  sparse[at(2, 2) + 3] = 255;
  const trimmed = trimTransparent({ width: w, height: h, data: sparse }, 0);
  is(trimmed?.width, 2, 'trim crops the width to the ink');
  is(trimmed?.height, 2, 'trim crops the height to the ink');
  is(trimTransparent({ width: 2, height: 2, data: new Uint8ClampedArray(16) }), null, 'a blank bitmap trims to null');
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function makePdf(pageCount, { objectStreams = false, size = [595, 842], rotate = 0 } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i += 1) {
    const page = doc.addPage(size);
    if (rotate) page.setRotation({ type: 'degrees', angle: rotate });
    page.drawText(`Page ${i + 1}`, { x: 50, y: size[1] - 80, size: 24, font, color: rgb(0.1, 0.1, 0.4) });
  }
  return new Uint8Array(await doc.save({ useObjectStreams: objectStreams }));
}

/** A form with one of every field type, which is what real forms contain. */
async function makeForm({ rotate = 0 } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  if (rotate) page.setRotation({ type: 'degrees', angle: rotate });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Application form', { x: 50, y: 740, size: 18, font });

  const form = doc.getForm();
  form.createTextField('applicant.name').addToPage(page, { x: 50, y: 680, width: 300, height: 24 });

  const notes = form.createTextField('applicant.notes');
  notes.enableMultiline();
  notes.addToPage(page, { x: 50, y: 560, width: 300, height: 100 });

  const limited = form.createTextField('applicant.code');
  limited.setMaxLength(6);
  limited.addToPage(page, { x: 50, y: 520, width: 120, height: 22 });

  form.createCheckBox('agree').addToPage(page, { x: 50, y: 480, width: 16, height: 16 });

  const colour = form.createRadioGroup('colour');
  colour.addOptionToPage('red', page, { x: 50, y: 440, width: 16, height: 16 });
  colour.addOptionToPage('blue', page, { x: 120, y: 440, width: 16, height: 16 });

  const country = form.createDropdown('country');
  country.addOptions(['India', 'France', 'Brazil']);
  country.addToPage(page, { x: 50, y: 390, width: 200, height: 24 });

  const readOnly = form.createTextField('reference');
  readOnly.setText('FIXED-001');
  readOnly.enableReadOnly();
  readOnly.addToPage(page, { x: 50, y: 350, width: 200, height: 22 });

  return new Uint8Array(await doc.save());
}

/** An image-only page, standing in for a scan. */
async function makeScan() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAACBBdaHAAAADklEQVR42mP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
  );
  page.drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 600, height: 800 });
  return new Uint8Array(await doc.save());
}

const classic = await makePdf(3);
const modern = await makePdf(4, { objectStreams: true });
const formBytes = await makeForm();
const scanBytes = await makeScan();

ok(Buffer.from(modern).includes('ObjStm'), 'the fixture really uses object streams');

// ---------------------------------------------------------------------------
// Parsing and merging (inherited from the compress-and-merge engine)
// ---------------------------------------------------------------------------

{
  const a = await inspect(classic);
  is(a.pageCount, 3, 'classic xref: page count');
  is(a.width, 595, 'classic xref: page width');
  const b = await inspect(modern);
  is(b.pageCount, 4, 'object streams: page count');

  const merged = await mergePdfs([{ bytes: classic }, { bytes: modern }]);
  is((await PDFDocument.load(merged)).getPageCount(), 7, 'merge still works (pdf-lib agrees)');
}

{
  // Encrypted documents must be refused by name rather than mangled.
  const encrypted = Buffer.from(classic).toString('latin1').replace('/Root', '/Encrypt 99 0 R /Root');
  let code = null;
  try {
    await inspect(new Uint8Array(Buffer.from(encrypted, 'latin1')));
  } catch (err) {
    code = err.code;
  }
  is(code, 'encrypted', 'password-protected files report "encrypted"');
}

// ---------------------------------------------------------------------------
// Rewriting — the editor's save path
// ---------------------------------------------------------------------------

{
  // A plain copy must be byte-faithful in structure, not just openable.
  const rewriter = await DocumentRewriter.load(classic);
  const pages = await rewriter.copyAll();
  is(pages.length, 3, 'the rewriter indexes every page');
  const out = rewriter.write();
  const reloaded = await PDFDocument.load(out);
  is(reloaded.getPageCount(), 3, 'a round-trip rewrite keeps the page count');
  near(reloaded.getPage(0).getWidth(), 595, 'a round-trip rewrite keeps the page size');

  // Unlike the merger, the rewriter must NOT discard the form.
  const formRewriter = await DocumentRewriter.load(formBytes);
  await formRewriter.copyAll();
  ok(formRewriter.acroForm(), 'the rewriter preserves /AcroForm');
  const formOut = formRewriter.write();
  is((await PDFDocument.load(formOut)).getForm().getFields().length, 7, 'every field survives a rewrite');
}

{
  // Appending content must not disturb what the page already draws.
  const rewriter = await DocumentRewriter.load(classic);
  const pages = await rewriter.copyAll();
  rewriter.appendContent(pages[0], toBytes('q 1 0 0 RG 10 10 50 50 re S Q'));
  const contents = pages[0].dict.get('Contents');
  ok(Array.isArray(contents), '/Contents becomes an array when appending');
  ok(contents.length >= 4, 'the original content is bracketed before the overlay');
  const out = await PDFDocument.load(rewriter.write());
  is(out.getPageCount(), 3, 'appending content leaves a valid document');
}

{
  // A resource name must never collide with one the page already uses.
  const rewriter = await DocumentRewriter.load(classic);
  const pages = await rewriter.copyAll();
  const first = rewriter.addResource(pages[0], 'XObject', 'EdImg', new Map());
  const second = rewriter.addResource(pages[0], 'XObject', 'EdImg', new Map());
  is(first, 'EdImg', 'the first resource takes the preferred name');
  ok(second !== first, 'a colliding resource name is made unique');
}

// ---------------------------------------------------------------------------
// Form reading
// ---------------------------------------------------------------------------

{
  const rewriter = await DocumentRewriter.load(formBytes);
  await rewriter.copyAll();
  const form = readForm(rewriter);

  ok(form.hasForm, 'the form is detected');
  const byName = new Map(form.fields.map((f) => [f.name, f]));

  // Qualified names: reading only the leaf /T would give "name", not the path.
  ok(byName.has('applicant.name'), 'the fully qualified field name is built');
  is(byName.get('applicant.name').kind, 'text', 'a text field is identified');
  is(byName.get('applicant.notes').flags.multiline, true, 'the multiline flag is read');
  is(byName.get('applicant.code').maxLen, 6, '/MaxLen is read');
  is(byName.get('agree').kind, 'checkbox', 'a checkbox is identified');
  is(byName.get('colour').kind, 'radio', 'a radio group is identified');
  // /FT lives on the radio group's parent, not on its widgets.
  is(byName.get('colour').widgets.length, 2, 'a radio group collects both widgets');
  is(byName.get('country').kind, 'choice', 'a dropdown is identified');
  is(byName.get('country').options.length, 3, 'the dropdown options are read');
  is(byName.get('reference').flags.readOnly, true, 'the read-only flag is read');
  ok(form.fields.every((f) => f.id), 'every field is given an id');
  ok(form.fields.every((f) => f.widgets.every((w) => w.pageIndex === 0)), 'every widget is mapped to its page');
}

{
  const rewriter = await DocumentRewriter.load(classic);
  await rewriter.copyAll();
  const form = readForm(rewriter);
  is(form.hasForm, false, 'a document with no form reports none');
  is(form.fields.length, 0, 'a document with no form yields no fields');
}

// ---------------------------------------------------------------------------
// Form filling — verified by reading the result back with pdf-lib
// ---------------------------------------------------------------------------

{
  const session = await EditSession.open(formBytes);
  const byName = new Map(session.form.fields.map((f) => [f.name, f]));

  session.setField(byName.get('applicant.name').id, 'José Martínez');
  session.setField(byName.get('applicant.notes').id, 'A sentence long enough that it has to wrap inside the box.');
  session.setField(byName.get('agree').id, true);
  session.setField(byName.get('colour').id, 'blue');
  session.setField(byName.get('country').id, 'France');

  const { bytes, summary } = await session.save({ flatten: false });
  const reloaded = await PDFDocument.load(bytes);
  const form = reloaded.getForm();

  is(form.getTextField('applicant.name').getText(), 'José Martínez', 'pdf-lib reads the filled text field');
  is(form.getCheckBox('agree').isChecked(), true, 'pdf-lib reads the ticked checkbox');
  is(form.getRadioGroup('colour').getSelected(), 'blue', 'pdf-lib reads the radio selection');
  is(form.getDropdown('country').getSelected()[0], 'France', 'pdf-lib reads the dropdown selection');

  // The appearance stream is what viewers actually draw; /V alone is not enough.
  ok(
    form.getTextField('applicant.name').acroField.getWidgets()[0].getNormalAppearance(),
    'a filled text field has a normal appearance stream',
  );
  is(summary.fieldsFilled, 5, 'the summary counts the filled fields');

  // /NeedAppearances must be absent: leaving it true invites a viewer to throw
  // away the appearances just built and draw its own, worse, layout.
  ok(
    !Buffer.from(bytes).toString('latin1').includes('/NeedAppearances true'),
    '/NeedAppearances is not left set',
  );

  // A read-only field must be reported, not silently filled.
  const ro = await EditSession.open(formBytes);
  const roField = ro.form.fields.find((f) => f.name === 'reference');
  ro.setField(roField.id, 'CHANGED');
  const roOut = await ro.save({ flatten: false });
  is(roOut.summary.fieldsRejected[0]?.reason, 'read-only', 'a read-only field is refused');
  is(
    (await PDFDocument.load(roOut.bytes)).getForm().getTextField('reference').getText(),
    'FIXED-001',
    'a read-only field keeps its original value',
  );
}

{
  // A value over /MaxLen must be refused rather than silently truncated.
  const session = await EditSession.open(formBytes);
  const code = session.form.fields.find((f) => f.name === 'applicant.code');
  session.setField(code.id, 'TOOLONGVALUE');
  const out = await session.save({ flatten: false });
  is(out.summary.fieldsRejected[0]?.reason, 'too-long', 'an over-long value is refused');
  is(out.summary.fieldsRejected[0]?.limit, 6, 'the refusal names the limit');
}

{
  // A dropdown value that is not an option must be refused.
  const session = await EditSession.open(formBytes);
  const country = session.form.fields.find((f) => f.name === 'country');
  session.setField(country.id, 'Atlantis');
  const out = await session.save({ flatten: false });
  is(out.summary.fieldsRejected[0]?.reason, 'not-an-option', 'an invalid choice is refused');
}

{
  // Non-Latin text must be stored but reported as undrawable, never mangled.
  const session = await EditSession.open(formBytes);
  const name = session.form.fields.find((f) => f.name === 'applicant.name');
  session.setField(name.id, 'नमस्ते');
  const out = await session.save({ flatten: false });
  is(out.summary.fieldsRejected.length, 1, 'Devanagari in a field is reported');
  is(out.summary.fieldsRejected[0].reason, 'unsupported-script', 'the reason is named');
  is(out.summary.fieldsRejected[0].script, 'devanagari', 'the script is named');
  is(
    (await PDFDocument.load(out.bytes)).getForm().getTextField('applicant.name').getText(),
    'नमस्ते',
    'the real value is still stored, not replaced with question marks',
  );
}

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

{
  const session = await EditSession.open(formBytes);
  const byName = new Map(session.form.fields.map((f) => [f.name, f]));
  session.setField(byName.get('applicant.name').id, 'Flattened Name');
  session.setField(byName.get('agree').id, true);

  const { bytes, summary } = await session.save({ flatten: true });
  const reloaded = await PDFDocument.load(bytes);
  is(reloaded.getForm().getFields().length, 0, 'flattening removes every field');
  is(reloaded.getPageCount(), 1, 'flattening keeps the page');
  near(reloaded.getPage(0).getWidth(), 600, 'flattening keeps the page size');
  ok(summary.flattened > 0, 'the summary counts the flattened widgets');

  // The appearance has to actually be drawn into the page, not just dropped.
  const raw = Buffer.from(bytes).toString('latin1');
  ok(raw.includes('/FlatFld'), 'the flattened appearance is drawn as a page XObject');
}

{
  const rewriter = await DocumentRewriter.load(formBytes);
  await rewriter.copyAll();
  const form = readForm(rewriter);
  flattenForm(rewriter, form);
  is(rewriter.acroForm(), null, '/AcroForm is removed after flattening');
}

// ---------------------------------------------------------------------------
// Placements
// ---------------------------------------------------------------------------

{
  const session = await EditSession.open(classic);
  is(session.pageCount, 3, 'the session reports the page count');
  is(session.dirty, false, 'a fresh session is not dirty');

  session.place({ kind: 'text', pageIndex: 0, x: 50, y: 700, width: 200, height: 20, text: 'Added', size: 11 });
  session.place({ kind: 'whiteout', pageIndex: 1, x: 40, y: 400, width: 120, height: 24, color: '#ffffff' });
  session.place({ kind: 'check', pageIndex: 2, x: 60, y: 300, width: 16, height: 16 });
  session.place({
    kind: 'ink',
    pageIndex: 0,
    x: 60, y: 200, width: 180, height: 50,
    strokes: [[{ x: 0, y: 0 }, { x: 0.5, y: 1 }, { x: 1, y: 0.2 }]],
  });

  ok(session.dirty, 'placing something makes the session dirty');
  const { bytes, summary } = await session.save({ flatten: false });
  const reloaded = await PDFDocument.load(bytes);
  is(reloaded.getPageCount(), 3, 'placements leave the page count alone');
  is(summary.placements, 4, 'the summary counts the placements');
  is(summary.pagesTouched.length, 3, 'the summary reports every page touched');

  // Saving twice must not double anything.
  const again = await session.save({ flatten: false });
  ok(Math.abs(again.bytes.length - bytes.length) < 200, 'saving twice produces the same file');
}

{
  // Placing non-Latin text must throw at placement time, not at save time.
  const session = await EditSession.open(classic);
  let thrown = null;
  try {
    session.place({ kind: 'text', pageIndex: 0, x: 10, y: 10, width: 100, height: 20, text: 'مرحبا' });
  } catch (err) {
    thrown = err;
  }
  ok(thrown, 'placing Arabic text throws');
  is(thrown?.code, 'unsupported-script', 'the throw carries a code');
  is(thrown?.script, 'arabic', 'the throw names the script');
  is(session.placements.length, 0, 'nothing was placed');
}

{
  // A rotated page is the case where the upright matrix matters.
  const rotated = await makePdf(1, { rotate: 90 });
  const session = await EditSession.open(rotated);
  is(session.geometryFor(0).rotation, 90, 'the page rotation is read');
  session.place({ kind: 'text', pageIndex: 0, x: 100, y: 100, width: 200, height: 20, text: 'Upright' });
  const { bytes } = await session.save({ flatten: false });
  const reloaded = await PDFDocument.load(bytes);
  is(reloaded.getPage(0).getRotation().angle, 90, 'the rotation is preserved on save');
  // The content must carry the counter-rotation, or the text reads sideways.
  ok(Buffer.from(bytes).toString('latin1').includes('0 1 -1 0'), 'the overlay is counter-rotated');
}

{
  // Restoring stored work must not hand a later placement an id that one of
  // the restored ones already holds: `update` and `remove` match by id and
  // take the first hit, so a collision edits the wrong object.
  const source = await EditSession.open(classic);
  source.place({ kind: 'text', pageIndex: 0, x: 10, y: 700, width: 80, height: 14, text: 'first' });
  source.place({ kind: 'text', pageIndex: 0, x: 10, y: 680, width: 80, height: 14, text: 'second' });
  const snapshot = JSON.parse(JSON.stringify(source.snapshot()));

  const reopened = await EditSession.open(classic);
  reopened.restore(snapshot);
  const added = reopened.place({
    kind: 'text', pageIndex: 0, x: 10, y: 660, width: 80, height: 14, text: 'third',
  });

  const ids = reopened.placements.map((p) => p.id);
  is(new Set(ids).size, ids.length, 'a placement added after a restore gets a fresh id');

  reopened.update(added.id, { text: 'changed' });
  is(
    reopened.placements.find((p) => p.id === added.id).text,
    'changed',
    'updating the new placement changes the new placement',
  );
  is(reopened.placements[0].text, 'first', 'the restored placement is left alone');

  reopened.remove(added.id);
  is(reopened.placements.length, 2, 'removing the new placement removes only it');
  is(reopened.placements[1].text, 'second', 'the other restored placement survives');
}

// ---------------------------------------------------------------------------
// Page structure
// ---------------------------------------------------------------------------

{
  const session = await EditSession.open(classic);
  is(session.pageCount, 3, 'the fixture has three pages');

  // Rotating is the one operation that does not change which page is which.
  await session.pageCommand('rotate', 1, { degrees: 90 });
  is(session.pageCount, 3, 'rotating leaves the page count alone');
  is(session.geometryFor(1).rotation, 90, 'the rotation is recorded in the geometry');
  await session.pageCommand('rotate', 1, { degrees: 90 });
  is(session.geometryFor(1).rotation, 180, 'rotations accumulate');

  const { bytes } = await session.save({ flatten: false });
  const reloaded = await PDFDocument.load(bytes);
  is(reloaded.getPageCount(), 3, 'the saved file still has three pages');
  is(reloaded.getPage(1).getRotation().angle, 180, 'the saved page carries the rotation');
  is(reloaded.getPage(0).getRotation().angle, 0, 'other pages are untouched');
}

{
  // A mark must stay glued to the words under it when its page is turned.
  //
  // Drawing is uprighted for the reader, so the matrix depends on /Rotate.
  // Using the page's current rotation would spin every mark already on it the
  // moment the page is turned — the mark stays at the same spot on the paper
  // but no longer lines up with the content it was annotating.
  const session = await EditSession.open(classic);
  const before = session.place({
    kind: 'text', pageIndex: 0, x: 60, y: 700, width: 120, height: 14, text: 'Before',
  });
  is(before.rotation, 0, 'a mark records the rotation it was made under');

  await session.pageCommand('rotate', 0, { degrees: 90 });
  is(session.geometryFor(0).rotation, 90, 'the page turned');
  is(session.placements[0].rotation, 0, 'the existing mark keeps its own orientation');

  const after = session.place({
    kind: 'text', pageIndex: 0, x: 60, y: 300, width: 120, height: 14, text: 'After',
  });
  is(after.rotation, 90, 'a mark made after the turn takes the new orientation');

  const { bytes } = await session.save({ flatten: false });
  const text = Buffer.from(bytes).toString('latin1');
  // The mark made before the turn is written with the identity matrix; the
  // one made after carries the quarter-turn. Both must be in the file.
  ok(text.includes('0 1 -1 0'), 'the mark made after the turn is counter-rotated');
  ok(/1 0 0 1 [\d.]+ [\d.]+ cm/.test(text), 'the mark made before the turn is not');
  is((await PDFDocument.load(bytes)).getPage(0).getRotation().angle, 90, 'the page kept its rotation');
}

{
  // Deleting takes the page's placements with it and renumbers the rest.
  const session = await EditSession.open(classic);
  const onFirst = session.place({ kind: 'check', pageIndex: 0, x: 10, y: 10, width: 12, height: 12 });
  const onThird = session.place({ kind: 'check', pageIndex: 2, x: 10, y: 10, width: 12, height: 12 });

  await session.pageCommand('delete', 0);
  is(session.pageCount, 2, 'deleting removes a page');
  is(session.placements.length, 1, 'the deleted page takes its placements with it');
  is(session.placements[0].id, onThird.id, 'the surviving placement is the one from another page');
  is(session.placements[0].pageIndex, 1, 'the surviving placement is renumbered');
  ok(!session.placements.some((p) => p.id === onFirst.id), 'the placement on the deleted page is gone');

  const { bytes } = await session.save({ flatten: false });
  const reloaded = await PDFDocument.load(bytes);
  is(reloaded.getPageCount(), 2, 'the saved file has two pages');

  session.undo();
  is(session.pageCount, 3, 'undo brings the page back');
  is(session.placements.length, 2, 'undo brings its placements back too');
}

{
  // A document must never be left with no pages at all.
  const single = await makePdf(1);
  const session = await EditSession.open(single);
  let thrown = null;
  try {
    await session.pageCommand('delete', 0);
  } catch (err) {
    thrown = err;
  }
  ok(thrown, 'deleting the only page throws');
  is(thrown?.code, 'last-page', 'the refusal carries a code');
  is(session.pageCount, 1, 'the page is still there');
}

{
  // Inserting a blank page takes its size from its neighbour.
  const session = await EditSession.open(classic);
  const placement = session.place({ kind: 'check', pageIndex: 1, x: 10, y: 10, width: 12, height: 12 });
  const before = session.geometryFor(1);

  await session.pageCommand('insert', 1);
  is(session.pageCount, 4, 'inserting adds a page');
  is(session.placements[0].pageIndex, 2, 'placements after the insertion point move down');

  const inserted = session.geometryFor(1);
  is(inserted.width, before.width, 'the blank page is as wide as its neighbour');
  is(inserted.height, before.height, 'the blank page is as tall as its neighbour');

  const { bytes } = await session.save({ flatten: false });
  const reloaded = await PDFDocument.load(bytes);
  is(reloaded.getPageCount(), 4, 'the saved file has the inserted page');
  ok(placement.id, 'the placement kept its identity across the insertion');

  // One past the last page is a real position: it is how a page is added at
  // the end, and rejecting it makes the button do nothing on the last page.
  const atEnd = await session.pageCommand('insert', session.pageCount);
  ok(atEnd, 'a page can be inserted after the last one');
  is(session.pageCount, 5, 'the document grew');
  is(await session.pageCommand('insert', 99), null, 'a position beyond that is refused');
  is(await session.pageCommand('rotate', 5), null, 'rotating a page that is not there is refused');
}

{
  // Duplicating copies what was placed on the page, as the word implies.
  const session = await EditSession.open(classic);
  session.place({ kind: 'check', pageIndex: 0, x: 10, y: 10, width: 12, height: 12 });
  session.place({ kind: 'check', pageIndex: 2, x: 20, y: 20, width: 12, height: 12 });

  await session.pageCommand('duplicate', 0);
  is(session.pageCount, 4, 'duplicating adds a page');
  is(session.placements.filter((p) => p.pageIndex === 1).length, 1, 'the copy carries a copy of the marks');
  is(session.placements.filter((p) => p.pageIndex === 3).length, 1, 'the later page moved down');
  is(new Set(session.placements.map((p) => p.id)).size, 3, 'the copied mark has an id of its own');

  const { bytes } = await session.save({ flatten: false });
  is((await PDFDocument.load(bytes)).getPageCount(), 4, 'the saved file has the duplicate');
}

{
  // Reordering moves the marks with the pages they are on.
  const session = await EditSession.open(classic);
  const first = session.place({ kind: 'check', pageIndex: 0, x: 10, y: 10, width: 12, height: 12 });
  const third = session.place({ kind: 'check', pageIndex: 2, x: 20, y: 20, width: 12, height: 12 });

  // Put the last page first: order[newIndex] = oldIndex.
  const moved = await session.pageCommand('reorder', 0, { order: [2, 0, 1] });
  ok(moved, 'a valid reorder is accepted');
  is(session.pageCount, 3, 'reordering keeps every page');
  is(
    session.placements.find((p) => p.id === third.id).pageIndex,
    0,
    'a mark follows its page to the front',
  );
  is(
    session.placements.find((p) => p.id === first.id).pageIndex,
    1,
    'the mark on the old first page follows it too',
  );

  const { bytes } = await session.save({ flatten: false });
  is((await PDFDocument.load(bytes)).getPageCount(), 3, 'the saved file still has three pages');

  session.undo();
  is(session.placements.find((p) => p.id === third.id).pageIndex, 2, 'undo puts the marks back');
}

{
  // A malformed order would quietly drop or double pages, so it is refused.
  const session = await EditSession.open(classic);
  is(await session.pageCommand('reorder', 0, { order: [0, 1] }), null, 'a short order is refused');
  is(await session.pageCommand('reorder', 0, { order: [0, 1, 1] }), null, 'a repeated page is refused');
  is(await session.pageCommand('reorder', 0, { order: [0, 1, 9] }), null, 'an out-of-range page is refused');
  is(await session.pageCommand('reorder', 0, {}), null, 'a missing order is refused');
  is(await session.pageCommand('reorder', 0, { order: [0, 1, 2] }), null, 'an unchanged order is not recorded');
  is(session.pageOps.length, 0, 'none of those were recorded as operations');
  is(session.pageCount, 3, 'the document is untouched');
}

{
  // A reorder has to survive the snapshot like every other page operation.
  const session = await EditSession.open(classic);
  await session.pageCommand('reorder', 0, { order: [2, 1, 0] });
  const snapshot = JSON.parse(JSON.stringify(session.snapshot()));
  is(snapshot.pageOps[0].kind, 'reorder', 'the snapshot carries the reorder');

  const reopened = await EditSession.open(classic);
  reopened.restore(snapshot);
  await reopened.refreshStructure();
  is(reopened.pageCount, 3, 'the restored session has every page');
  is((await PDFDocument.load((await reopened.save({ flatten: false })).bytes)).getPageCount(), 3, 'and saves them');
}

{
  // Extracting keeps one page and the marks that were on it.
  const session = await EditSession.open(classic);
  session.place({ kind: 'check', pageIndex: 0, x: 10, y: 10, width: 12, height: 12 });
  const wanted = session.place({ kind: 'check', pageIndex: 1, x: 20, y: 20, width: 12, height: 12 });

  await session.pageCommand('extract', 1);
  is(session.pageCount, 1, 'extracting leaves one page');
  is(session.placements.length, 1, 'only that page’s marks are kept');
  is(session.placements[0].id, wanted.id, 'the right mark survived');
  is(session.placements[0].pageIndex, 0, 'it is renumbered onto the only page');

  const { bytes } = await session.save({ flatten: false });
  is((await PDFDocument.load(bytes)).getPageCount(), 1, 'the saved file has one page');
}

{
  // Page operations must survive the snapshot, or a refresh silently restores
  // the document with its original pages and the placements on the wrong ones.
  const session = await EditSession.open(classic);
  await session.pageCommand('delete', 1);
  session.place({ kind: 'check', pageIndex: 1, x: 10, y: 10, width: 12, height: 12 });

  const snapshot = JSON.parse(JSON.stringify(session.snapshot()));
  is(snapshot.pageOps.length, 1, 'the snapshot carries the page operation');

  const reopened = await EditSession.open(classic);
  reopened.restore(snapshot);
  await reopened.refreshStructure();
  is(reopened.pageCount, 2, 'the restored session has the deleted page gone');
  ok(reopened.geometryFor(1), 'the restored session can place on the surviving page');

  const { bytes } = await reopened.save({ flatten: false });
  is((await PDFDocument.load(bytes)).getPageCount(), 2, 'the restored session saves two pages');
}

{
  // Deleting a page must actually remove its content from the file, or the
  // one thing the reader is sure to check — the size — does not move.
  const heavy = await PDFDocument.create();
  const font = await heavy.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 3; i += 1) {
    const page = heavy.addPage([300, 300]);
    // Enough text to make each page's content stream clearly measurable.
    for (let line = 0; line < 60; line += 1) {
      page.drawText(`page ${i} line ${line} ${'x'.repeat(60)}`, { x: 5, y: 290 - line * 4, size: 3, font });
    }
  }
  const heavyBytes = new Uint8Array(await heavy.save());

  const keepAll = await EditSession.open(heavyBytes);
  const full = (await keepAll.save({ flatten: false })).bytes.length;

  const trimmed = await EditSession.open(heavyBytes);
  await trimmed.pageCommand('delete', 0);
  await trimmed.pageCommand('delete', 0);
  const small = (await trimmed.save({ flatten: false })).bytes.length;

  ok(small < full * 0.8, `deleting pages shrinks the file (${full} -> ${small})`);
  is((await PDFDocument.load((await trimmed.save({ flatten: false })).bytes)).getPageCount(), 1, 'one page left');
}

// ---------------------------------------------------------------------------
// Shapes, markup and the fill-and-sign palette
// ---------------------------------------------------------------------------

{
  // Every kind the shape module claims must be placeable, or the tool strip
  // offers a tool whose placements the session rejects.
  for (const kind of SHAPE_KINDS) {
    ok(PLACEMENT_KINDS.has(kind), `${kind} is a placeable kind`);
  }

  const session = await EditSession.open(classic);
  const square = { pageIndex: 0, x: 60, y: 300, width: 120, height: 80 };
  const run = { pageIndex: 0, x: 60, y: 500, width: 140, height: 12 };
  const points = [
    { x: 0, y: 0 },
    { x: 1, y: 0.2 },
    { x: 0.6, y: 1 },
  ];

  session.place({ kind: 'rect', ...square, color: '#d92b2b', strokeWidth: 2 });
  session.place({ kind: 'rect', ...square, radius: 6, fill: '#eef2ff' });
  session.place({ kind: 'ellipse', ...square, fill: '#ffffff' });
  session.place({ kind: 'line', ...square, from: { x: 0, y: 0 }, to: { x: 1, y: 1 } });
  session.place({ kind: 'arrow', ...square, from: { x: 0, y: 0 }, to: { x: 1, y: 1 } });
  session.place({ kind: 'polyline', ...square, points });
  session.place({ kind: 'polygon', ...square, points });
  session.place({ kind: 'cloud', ...square, points });
  session.place({ kind: 'callout', ...square, text: 'Check this', origin: { x: -0.4, y: 0.5 } });
  session.place({ kind: 'highlight', ...run, color: '#ffd400', opacity: 0.4 });
  session.place({ kind: 'underline', ...run });
  session.place({ kind: 'strike', ...run });
  session.place({ kind: 'cross', pageIndex: 1, x: 60, y: 300, width: 16, height: 16 });
  session.place({ kind: 'dot', pageIndex: 1, x: 90, y: 300, width: 16, height: 16 });
  session.place({ kind: 'circle-around', pageIndex: 1, x: 120, y: 290, width: 60, height: 24 });
  session.place({ kind: 'cross-out', pageIndex: 1, x: 200, y: 290, width: 60, height: 24 });
  session.place({ kind: 'caret', pageIndex: 1, x: 270, y: 290, width: 10, height: 12 });
  session.place({ kind: 'stamp', pageIndex: 2, x: 60, y: 600, width: 120, height: 36, text: 'APPROVED' });
  session.place({ kind: 'note', pageIndex: 2, x: 220, y: 600, width: 20, height: 20 });
  session.place({
    kind: 'table',
    pageIndex: 2,
    x: 60, y: 400, width: 300, height: 90,
    columns: 3,
    rows: 3,
    headerFill: '#eceef2',
    cells: ['Header', 'Qty', 'Price', 'Widget', '2', '4.00'],
  });

  is(session.placements.length, SHAPE_KINDS.size + 1, 'every shape kind placed, plus a second rect');

  const { bytes, summary } = await session.save({ flatten: false });
  const reloaded = await PDFDocument.load(bytes);
  is(reloaded.getPageCount(), 3, 'shapes leave the page count alone');
  is(summary.pagesTouched.length, 3, 'shapes are drawn on each page they were placed on');

  const text = Buffer.from(bytes).toString('latin1');
  ok(text.includes('/Multiply'), 'the highlight writes a Multiply blend state');
  ok(text.includes('Header'), 'table cell text reaches the content stream');
  ok(text.includes('APPROVED'), 'stamp wording reaches the content stream');
  ok(text.includes('Check this'), 'callout wording reaches the content stream');

  // Saving twice must stay idempotent for the new kinds too.
  const again = await session.save({ flatten: false });
  ok(Math.abs(again.bytes.length - bytes.length) < 200, 'saving shapes twice produces the same file');
}

{
  // Table cells carry wording, so they must be script-checked like a text box.
  const session = await EditSession.open(classic);
  let thrown = null;
  try {
    session.place({
      kind: 'table',
      pageIndex: 0,
      x: 10, y: 10, width: 100, height: 40,
      columns: 1, rows: 1,
      cells: ['नमस्ते'],
    });
  } catch (err) {
    thrown = err;
  }
  ok(thrown, 'a table cell in an unwritable script throws');
  is(thrown?.code, 'unsupported-script', 'the table throw carries a code');
  is(session.placements.length, 0, 'the table was not placed');

  // Retyping into an unwritable script must be refused the same way.
  const box = session.place({
    kind: 'text', pageIndex: 0, x: 10, y: 10, width: 100, height: 20, text: 'ok',
  });
  let patched = null;
  try {
    session.update(box.id, { text: 'नमस्ते' });
  } catch (err) {
    patched = err;
  }
  ok(patched, 'updating a text box to an unwritable script throws');
  is(session.placements[0].text, 'ok', 'the rejected update left the wording alone');
}

{
  // One gesture is one undo: highlighting a paragraph places one mark per
  // line, and undoing it must take all of them, not the last one.
  const session = await EditSession.open(classic);
  const run = { kind: 'highlight', pageIndex: 0, width: 120, height: 11 };
  session.batch(() => {
    session.place({ ...run, x: 60, y: 700 });
    session.place({ ...run, x: 60, y: 686 });
    session.place({ ...run, x: 60, y: 672 });
  });
  is(session.placements.length, 3, 'a batch places every mark');

  session.undo();
  is(session.placements.length, 0, 'one undo removes the whole batch');
  ok(session.canRedo, 'the batch can be redone');
  session.redo();
  is(session.placements.length, 3, 'redo restores the whole batch');

  // A batch of one must not become a nested step the user has to undo twice.
  session.batch(() => session.place({ ...run, x: 60, y: 658 }));
  session.undo();
  is(session.placements.length, 3, 'a single-item batch is one undo too');

  // A batch must reverse in the opposite order, or an update inside it that
  // depends on an earlier placement restores the wrong values.
  const target = session.placements[0];
  session.batch(() => {
    session.update(target.id, { color: '#111111' });
    session.update(target.id, { color: '#222222' });
  });
  is(session.placements[0].color, '#222222', 'the last write in a batch wins');
  session.undo();
  is(session.placements[0].color, undefined, 'undoing the batch restores the original value');
}

{
  // Track fractions must always sum to 1, whatever the caller passed.
  const sum = (list) => list.reduce((total, n) => total + n, 0);
  ok(Math.abs(sum(normaliseTracks(4)) - 1) < 1e-9, 'a column count normalises to 1');
  is(normaliseTracks(4).length, 4, 'a column count produces that many tracks');
  ok(Math.abs(sum(normaliseTracks([2, 1, 1])) - 1) < 1e-9, 'weights normalise to 1');
  is(normaliseTracks([2, 1, 1])[0], 0.5, 'the heaviest weight takes its share');
  is(normaliseTracks(undefined, 3).length, 3, 'a missing track list falls back to the default count');
  is(normaliseTracks([], 2).length, 2, 'an empty track list falls back too');
  is(normaliseTracks([0, -1], 2).length, 2, 'non-positive weights are discarded');
}

{
  // Undo and redo are a pointer into a list, so they must be exact.
  const session = await EditSession.open(classic);
  const placed = session.place({ kind: 'check', pageIndex: 0, x: 1, y: 1, width: 10, height: 10 });
  is(session.placements.length, 1, 'placement added');
  ok(session.canUndo, 'undo is available');
  session.undo();
  is(session.placements.length, 0, 'undo removes the placement');
  ok(session.canRedo, 'redo is available');
  session.redo();
  is(session.placements.length, 1, 'redo restores the placement');

  session.update(placed.id, { x: 99 });
  is(session.placements[0].x, 99, 'update changes the placement');
  session.undo();
  is(session.placements[0].x, 1, 'undo reverses an update');

  session.remove(placed.id);
  is(session.placements.length, 0, 'remove deletes the placement');
  session.undo();
  is(session.placements.length, 1, 'undo reverses a removal');

  // A snapshot has to survive a round trip through JSON, because that is how
  // it is stored in IndexedDB.
  const snapshot = JSON.parse(JSON.stringify(session.snapshot()));
  const fresh = await EditSession.open(classic);
  fresh.restore(snapshot);
  is(fresh.placements.length, 1, 'a JSON round-tripped snapshot restores');

  // A snapshot carrying an unknown kind must be filtered, not trusted.
  fresh.restore({ placements: [{ kind: 'evil', pageIndex: 0 }], fieldValues: {} });
  is(fresh.placements.length, 0, 'an unknown placement kind is dropped on restore');
}

// ---------------------------------------------------------------------------
// The explain-why analysis
// ---------------------------------------------------------------------------

{
  const report = await analyse(await PdfDocument.load(scanBytes));
  is(report.verdict, 'scanned', 'an image-only page is reported as a scan');
  is(report.pages[0].hasText, false, 'a scan has no text');
  is(report.pages[0].imageOnly, true, 'a scan is recognised as image-only');
  is(report.pages[0].tiers.inplace, false, 'in-place editing is refused on a scan');
  is(report.pages[0].tiers.add, true, 'adding text is still offered on a scan');
  is(report.pages[0].reason, 'scanned', 'the page reason is named');

  const textReport = await analyse(await PdfDocument.load(classic));
  is(textReport.pages[0].hasText, true, 'a text page is recognised');
  ok(textReport.textPages > 0, 'text pages are counted');
  // Helvetica is standard-14, so a missing font program is not a problem.
  is(textReport.verdict, 'editable', 'a standard-14 font without a program is still editable');

  const session = await EditSession.open(scanBytes);
  is(session.verdict, 'scanned', 'the session exposes the verdict');
  is(session.hasForm, false, 'a scan has no form');
}

{
  // Tier C: the glyph must already be in the font, or the edit is refused.
  const present = { embedded: true, codes: new Set([0x32, 0x30, 0x32, 0x35]) };
  is(canRetypeWith(present, '2025').ok, true, 'a retype using present glyphs is allowed');
  const missing = canRetypeWith(present, '2026');
  is(missing.ok, false, 'a retype needing an absent glyph is refused');
  is(missing.reason, 'glyph-not-in-subset', 'the refusal names the reason');
  ok(missing.missing.includes('6'), 'the refusal names the missing character');
  is(canRetypeWith({ embedded: false }, 'x').reason, 'font-not-embedded', 'an unembedded font is refused');
  is(canRetypeWith({ embedded: true, codes: null }, 'x').reason, 'composite-font', 'a composite font is declined');
}

// ---------------------------------------------------------------------------
// Content pipeline: dictionaries, slugs and the CSP
// ---------------------------------------------------------------------------

{
  const dictDir = path.join(ROOT, 'assets', 'i18n');
  const files = (await readdir(dictDir)).filter((f) => f.endsWith('.json'));
  is(files.length, LOCALES.length, 'one dictionary per configured locale');

  const english = JSON.parse(await readFile(path.join(dictDir, 'en.json'), 'utf8'));
  const baseKeys = Object.keys(english);
  ok(baseKeys.length > 200, 'the English dictionary is complete');

  const placeholders = (text) => [...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

  for (const locale of LOCALES) {
    const dict = JSON.parse(await readFile(path.join(dictDir, `${locale.code}.json`), 'utf8'));
    const missing = baseKeys.filter((k) => !Object.hasOwn(dict, k));
    const extra = Object.keys(dict).filter((k) => !baseKeys.includes(k));
    is(missing.length, 0, `${locale.code}: no missing keys (${missing.slice(0, 3).join(', ')})`);
    is(extra.length, 0, `${locale.code}: no stray keys (${extra.slice(0, 3).join(', ')})`);

    for (const key of baseKeys) {
      // A dropped {placeholder} shows the user a literal brace, and an added
      // one is never substituted. Both are only visible in that one locale.
      is(placeholders(dict[key]), placeholders(english[key]), `${locale.code}: ${key} keeps its placeholders`);
      ok(typeof dict[key] === 'string' && dict[key].length > 0, `${locale.code}: ${key} is a non-empty string`);
    }

    for (const topic of TOPICS) {
      ok(dict[topic.titleKey], `${locale.code}: ${topic.titleKey} is translated`);
      ok(dict[topic.lowerKey], `${locale.code}: ${topic.lowerKey} is translated`);
    }

    // Every topic kind needs its own expectation text and three tips, or the
    // landing-page builder throws on an undefined key.
    for (const kind of new Set(TOPICS.map((t) => t.kind))) {
      ok(dict[`expect.${kind}`], `${locale.code}: expect.${kind} exists`);
      const prefix = `lp.tip${kind[0].toUpperCase()}${kind.slice(1)}`;
      for (const n of [1, 2, 3]) ok(dict[`${prefix}${n}`], `${locale.code}: ${prefix}${n} exists`);
    }

    // Every verdict the analysis can return needs a sentence and a detail.
    for (const verdict of ['scanned', 'font-not-embedded', 'subset', 'editable']) {
      ok(dict[`explain.${verdict}`], `${locale.code}: explain.${verdict} exists`);
      ok(dict[`explain.${verdict}.detail`], `${locale.code}: explain.${verdict}.detail exists`);
    }
    for (const tool of ['sign', 'fill', 'text']) {
      ok(dict[`hint.${tool}`], `${locale.code}: hint.${tool} exists`);
      ok(dict[`tool.${tool}`], `${locale.code}: tool.${tool} exists`);
    }
    for (const kind of ['text', 'image', 'whiteout', 'ink', 'check']) {
      ok(dict[`placement.${kind}`], `${locale.code}: placement.${kind} exists`);
    }
    // Every script the detector can name must have a translation, or the
    // refusal message reads "undefined text cannot be added".
    for (const script of ['devanagari', 'arabic', 'hebrew', 'cyrillic', 'greek', 'thai', 'han', 'hiragana', 'katakana', 'hangul', 'other']) {
      ok(dict[`script.${script}`], `${locale.code}: script.${script} exists`);
    }
    for (const theme of ['system', 'light', 'dark']) {
      ok(dict[`theme.${theme}`], `${locale.code}: theme.${theme} exists`);
    }
  }

  // Every label the editor chrome asks for must be in the dictionary.
  //
  // `labelFor(['tool.highlight', 'Highlight'], t)` falls back to the English
  // beside the key when the dictionary has no entry, which keeps an
  // untranslated build usable — and hides the fact that it is untranslated.
  // Ninety-eight of these were missing for three weeks: every locale read
  // "Highlight" and nothing failed. The parity loop above cannot catch it,
  // because a key absent from *every* dictionary is consistent.
  //
  // The key may not itself carry a placeholder, or the miss test inside
  // `labelFor` — value === key — would compare an interpolated string against
  // a raw one and report a hit as a miss.
  const pairs = /\[\s*'([a-zA-Z0-9_.]+)'\s*,\s*(?:'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)\s*\]/g;
  const labelled = new Set();
  for (const file of ['editor-tools.js', 'editor-ui.js', 'app.js']) {
    const source = await readFile(path.join(ROOT, 'assets', 'js', file), 'utf8');
    for (const [, key] of source.matchAll(pairs)) {
      if (key.includes('.')) labelled.add(key);
    }
  }
  ok(labelled.size > 90, `the chrome asks for ${labelled.size} labels by key`);
  for (const key of labelled) {
    ok(Object.hasOwn(english, key), `en.json has the chrome's ${key}`);
    ok(!key.includes('{'), `${key} is a bare key, so a miss is still detectable`);
  }
}

{
  const slugs = new Set();
  for (const locale of LOCALES) {
    for (const topic of TOPICS) {
      const slug = slugFor(locale.code, topic);
      const full = locale.dir ? `${locale.dir}/${slug}` : slug;
      ok(!slugs.has(full), `slug ${full} is unique`);
      slugs.add(full);
      ok(/^[a-z0-9-]+$/.test(slug), `slug ${slug} is URL-safe`);
    }
  }
  is(slugs.size, TOPICS.length * LOCALES.length, 'every topic has a slug in every locale');
}

// Both templates' inline scripts must be covered by the CSP hash list, and the
// renderer's worker needs its own directive or it silently runs on the main
// thread and freezes the tab.
{
  const { inlineScriptHashes } = await import('./render-utils.js');
  const home = await readFile(path.join(ROOT, 'src', 'index.template.html'), 'utf8');
  const landing = await readFile(path.join(ROOT, 'src', 'landing.template.html'), 'utf8');
  const headers = await readFile(path.join(ROOT, '_headers'), 'utf8').catch(() => '');

  const needed = new Set([...inlineScriptHashes(home), ...inlineScriptHashes(landing)]);
  ok(needed.size > 0, 'the templates contain inline scripts to hash');
  for (const hash of needed) {
    ok(headers.includes(hash), `_headers allows inline script ${hash.slice(0, 20)}…`);
  }
  if (headers) {
    ok(headers.includes('worker-src'), '_headers declares worker-src for the renderer');
    ok(/worker-src[^;]*blob:/.test(headers), 'worker-src allows the blob worker pdf.js builds');
    ok(headers.includes("object-src 'none'"), '_headers forbids plugins');
    ok(headers.includes("frame-ancestors 'none'"), '_headers forbids framing');
  }

  // The theme script reads the storage key, and a mismatch means a flash of
  // the wrong palette on every visit — silent, and easy to introduce.
  const { STORAGE_KEY } = await import('./site.config.js');
  ok(home.includes(STORAGE_KEY), 'the theme script reads the configured storage key');
  const storeSource = await readFile(path.join(ROOT, 'assets', 'js', 'store.js'), 'utf8');
  ok(storeSource.includes(`'${STORAGE_KEY}'`), 'the store writes the configured storage key');
}

// The renderer must be vendored, since the CSP allows script from this origin
// only — a missing file here means a tool that cannot open anything.
{
  const vendor = path.join(ROOT, 'assets', 'vendor', 'pdfjs');
  for (const file of ['pdf.mjs', 'pdf.worker.mjs', 'LICENSE']) {
    const stat = await readFile(path.join(vendor, file)).then((b) => b.length).catch(() => 0);
    ok(stat > 0, `the vendored renderer ships ${file}`);
  }
}

// ---------------------------------------------------------------------------

if (failures.length) {
  console.error(`\n${failures.length} FAILED, ${passed} passed\n`);
  for (const failure of failures) console.error(`  x ${failure}\n`);
  process.exitCode = 1;
} else {
  console.log(`All ${passed} checks passed.`);
}

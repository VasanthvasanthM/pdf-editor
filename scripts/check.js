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
import { Lexer, parseObject, Name, Ref, PdfString, PdfStream, name, toBytes, latin1 } from '../assets/js/pdf-lex.js';
import { writeDocument, serialiseValue } from '../assets/js/pdf-write.js';
import { mergePdfs, inspect } from '../assets/js/pdf-merge.js';
import { inflate, deflate, applyPredictor, asciiHexDecode, ascii85Decode, runLengthDecode } from '../assets/js/pdf-filters.js';

import * as fonts from '../assets/js/pdf-fonts.js';
import * as geo from '../assets/js/pdf-geometry.js';
import { ContentBuilder, num, parseColor, strokePath } from '../assets/js/pdf-content.js';
import { DocumentRewriter } from '../assets/js/pdf-rewrite.js';
import {
  readForm,
  flattenForm,
  parseDefaultAppearance,
  addField,
  CREATABLE_KINDS,
} from '../assets/js/pdf-form.js';
import { analyse, scanContent, canRetypeWith } from '../assets/js/pdf-explain.js';
import { EditSession, PLACEMENT_KINDS } from '../assets/js/pdf-edit.js';
import { SHAPE_KINDS, normaliseTracks } from '../assets/js/pdf-shapes.js';
import { readJpegSize, thresholdToAlpha, trimTransparent } from '../assets/js/pdf-image-embed.js';
import {
  decorate,
  numberingPlan,
  fillPattern,
  formatNumber,
} from '../assets/js/pdf-decorate.js';
import { extractText, groupLines } from '../assets/js/pdf-text-extract.js';
import { parseCMap, identityCMap, parseCidWidths, codeBytes } from '../assets/js/pdf-cmap.js';
import { makeType0, type0Hex, type0Width } from '../tests/text/type0-fixture.mjs';
import { planLineEdit, applyEdits, describeRefusal } from '../assets/js/pdf-text-rewrite.js';
import { extractImages, orphanedImageNames, planImageRemovals } from '../assets/js/pdf-image-extract.js';
import { makeZip, makeCompressedZip, crc32, zipEntryName, zipLimitsExceeded } from '../assets/js/zip.js';
import { repairPdf } from '../assets/js/pdf-repair.js';
import { toPdfA, PDFA_PART, PDFA_CONFORMANCE } from '../assets/js/pdf-pdfa.js';
import { srgbProfile, SRGB_IDENTIFIER } from '../assets/js/icc-srgb.js';
import { substituteFor, truetypeMetrics, cffMetrics, programKind, descriptorFlags } from '../assets/js/pdf-fontfile.js';
import { addTextLayer, wordsOf, ocrSupported, OCR_DPI, OCR_PATHS, OCR_DOWNLOAD_MB } from '../assets/js/pdf-ocr.js';
import { encodePng } from '../assets/js/png-encode.js';
import { imageForExport } from '../assets/js/pdf-image-decode.js';
import { documentModel, pageModel } from '../assets/js/pdf-export-model.js';
import { pdfToDocx } from '../assets/js/pdf-to-docx.js';
import { pdfToPptx } from '../assets/js/pdf-to-pptx.js';
import { pdfToXlsx, asNumber, columnName, findTable } from '../assets/js/pdf-to-xlsx.js';
import { xml as xmlEscape, srgb } from '../assets/js/ooxml.js';
import {
  otsuThreshold,
  quadArea,
  isConvex,
  squareToQuad,
  orderCorners,
  warpToRectangle,
  enhanceScan,
  rotateImageData,
  findDocumentCorners,
  scanPageLayout,
  scanToPdf,
  SCAN_SIZES,
} from '../assets/js/pdf-scan.js';
import {
  compareText,
  diffTokens,
  describeComparison,
  tokenise as compareTokenise,
} from '../assets/js/pdf-compare.js';
import {
  applyPageRedactions,
  characterAdvances,
  charactersInside,
  runBox,
} from '../assets/js/pdf-redact.js';
import { md5, rc4 } from '../assets/js/crypto-legacy.js';
import { permissionBits, describePermissions } from '../assets/js/pdf-crypt.js';

// Node's own CRC-32, so the ZIP writer is checked against an unrelated
// implementation rather than against itself.
import { crc32 as nodeCrc32 } from 'node:zlib';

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

/**
 * Assert that a call fails, and fails for the reason meant.
 *
 * Matching on the message rather than merely "it threw": a function that
 * throws for an unrelated reason would otherwise pass the check that it
 * refuses the input.
 */
async function rejects(run, expected, label) {
  let message = '';
  try {
    await run();
  } catch (error) {
    message = String(error?.message ?? error);
  }
  ok(message.includes(expected), `${label} (threw: ${message || 'nothing'})`);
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

async function makePdf(pageCount, { objectStreams = false, size = [595, 842], rotate = 0, cropBox = null } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i += 1) {
    const page = doc.addPage(size);
    if (rotate) page.setRotation({ type: 'degrees', angle: rotate });
    // [x, y, width, height], as pdf-lib takes it.
    if (cropBox) page.setCropBox(cropBox[0], cropBox[1], cropBox[2], cropBox[3]);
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

// ---------------------------------------------------------------------------
// Encryption
//
// Decryption is checked against files **pypdf** wrote, not against our own
// encryptor. A key derivation that is wrong in the same way on both sides
// would pass a round-trip test while opening none of the user's real files,
// which is the one failure mode that matters here. See the README beside the
// fixtures.
//
// MD5 and RC4 are checked against published vectors for the same reason.
// ---------------------------------------------------------------------------

{
  const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  const utf8 = (s) => new TextEncoder().encode(s);

  // --- MD5, against RFC 1321's own test suite ----------------------------
  is(hex(md5(utf8(''))), 'd41d8cd98f00b204e9800998ecf8427e', 'md5 of the empty string');
  is(hex(md5(utf8('a'))), '0cc175b9c0f1b6a831c399e269772661', 'md5 of "a"');
  is(hex(md5(utf8('abc'))), '900150983cd24fb0d6963f7d28e17f72', 'md5 of "abc"');
  is(hex(md5(utf8('message digest'))), 'f96b697d7cb7938d525a2f31aaf161d0', 'md5 of "message digest"');
  is(
    hex(md5(utf8('abcdefghijklmnopqrstuvwxyz'))),
    'c3fcd3d76192e4007dfb496cca67e13b',
    'md5 of the alphabet',
  );
  is(
    hex(md5(utf8('12345678901234567890123456789012345678901234567890123456789012345678901234567890'))),
    '57edf4a22be3c955ac49da2e2107b67a',
    'md5 of eighty digits',
  );
  // The padding boundary. 55, 56 and 57 bytes need different numbers of
  // blocks, and a length field written with a signed shift is correct for
  // some of these and wrong for others — so each is pinned to the digest
  // Node's own crypto module produces.
  for (const [length, digest] of [
    [55, '04364420e25c512fd958a70738aa8f72'],
    [56, '668a72d5ba17f08e62dabcafad6db14b'],
    [57, '693037871c4a9d3d8685018905cb530a'],
    [63, '7dc2ca208106a2f703567bdff99d8981'],
    [64, 'c1bb4f81d892b2d57947682aeb252456'],
    [65, '1bc932052302d074bdec39795fe00cf6'],
  ]) {
    is(hex(md5(utf8('x'.repeat(length)))), digest, `md5 of ${length} bytes`);
  }

  // --- RC4, against RFC 6229 ---------------------------------------------
  const fromHex = (s) => Uint8Array.from(s.match(/../g).map((h) => parseInt(h, 16)));
  for (const [key, keystream] of [
    ['0102030405', 'b2396305f03dc027ccc3524a0a1118a8'],
    ['01020304050607', '293f02d47f37c9b633f2af5285feb46b'],
    ['0102030405060708', '97ab8a1bf0afb96132f2f67258da15a8'],
  ]) {
    is(hex(rc4(fromHex(key), new Uint8Array(16))), keystream, `rc4 keystream for ${key}`);
  }
  {
    // Symmetric, which is what makes it usable for both directions.
    const key = utf8('secret');
    const message = utf8('the quick brown fox');
    is(latin1(rc4(key, rc4(key, message))), 'the quick brown fox', 'rc4 round trips');
  }

  // --- Permission bits ---------------------------------------------------
  {
    // Bits 1 and 2 are reserved and must be zero; everything above 12 must be
    // one. A reader handed the wrong reserved bits may reject the file.
    const all = permissionBits({});
    is(all & 0b11, 0, 'the two reserved low bits are clear');
    ok((all & (1 << 2)) !== 0, 'printing is granted by default');

    const none = permissionBits({ print: false, modify: false, copy: false });
    is(none & (1 << 2), 0, 'printing can be withheld');
    is(none & (1 << 3), 0, 'modifying can be withheld');
    is(none & (1 << 4), 0, 'copying can be withheld');
    ok((none & (1 << 5)) !== 0, 'and withholding one does not withhold another');

    const summary = describePermissions(permissionBits({ print: false }));
    is(summary.print, false, 'the summary reports a withheld permission');
    is(summary.copy, true, 'and a granted one');
  }

  // --- Opening what pypdf encrypted --------------------------------------
  const fixtureDir = path.join(ROOT, 'tests', 'fixtures', 'encrypted');
  const MARKER = 'SecretMarkerText42';

  /** Both a stream and a string have to come back readable. */
  const openFixture = async (file, password) => {
    const bytes = new Uint8Array(await readFile(path.join(fixtureDir, file)));
    const doc = await PdfDocument.load(bytes, { password });
    const pages = await doc.pages();
    const { runs } = await extractText(doc, pages[0]);

    const info = await doc.resolve(doc.trailer.get('Info'));
    const title = info instanceof Map ? await doc.resolve(info.get('Title')) : null;

    return {
      doc,
      pageCount: pages.length,
      streamOk: runs.map((r) => r.text).join('').includes(MARKER),
      // The title is written as UTF-16, so the ASCII marker has a zero byte
      // between every character. The zero bytes are dropped numerically
      // rather than with a regex: writing a NUL escape into a source file
      // through a text tool leaves the character itself behind, invisibly.
      stringOk: title?.bytes
        ? latin1(Uint8Array.from([...title.bytes].filter((b) => b !== 0))).includes(MARKER)
        : false,
    };
  };

  for (const [file, expectRevision, expectMethod] of [
    ['rc4-40-r2.pdf', 2, 'rc4'],
    ['rc4-128-r3.pdf', 3, 'rc4'],
    ['aes-128-r4.pdf', 4, 'aes128'],
    ['aes-256-r5.pdf', 5, 'aes256'],
    ['aes-256-r6.pdf', 6, 'aes256'],
  ]) {
    const asUser = await openFixture(file, 'up');
    is(asUser.pageCount, 2, `${file}: both pages are found`);
    ok(asUser.streamOk, `${file}: the page's content stream decrypts`);
    ok(asUser.stringOk, `${file}: a string in /Info decrypts`);
    is(asUser.doc.crypt.revision, expectRevision, `${file}: revision ${expectRevision}`);
    is(asUser.doc.crypt.method, expectMethod, `${file}: cipher ${expectMethod}`);
    is(asUser.doc.crypt.asOwner, false, `${file}: recognised as the user password`);

    // The owner password has to work too, and be reported as such — it is the
    // one people are most often given without being told which it is.
    const asOwner = await openFixture(file, 'op');
    ok(asOwner.streamOk, `${file}: opens with the owner password as well`);
    is(asOwner.doc.crypt.asOwner, true, `${file}: and says it was the owner's`);
  }

  // An empty user password must open with no prompt at all. This is the
  // common shape of a "protected" PDF and the reason the empty password is
  // always tried before one is asked for.
  for (const file of ['owner-only-rc4-128.pdf', 'owner-only-aes-256.pdf']) {
    const opened = await openFixture(file, '');
    ok(opened.streamOk, `${file}: opens with no password`);
    is(opened.doc.crypt.asOwner, false, `${file}: as the (empty) user password`);
  }

  // --- Refusals ----------------------------------------------------------
  for (const [file, password, expected] of [
    ['aes-256-r6.pdf', 'nope', 'wrong-password'],
    ['aes-256-r6.pdf', '', 'needs-password'],
    ['rc4-128-r3.pdf', 'nope', 'wrong-password'],
    ['rc4-40-r2.pdf', '', 'needs-password'],
  ]) {
    const bytes = new Uint8Array(await readFile(path.join(fixtureDir, file)));
    let code = null;
    try {
      await PdfDocument.load(bytes, { password });
    } catch (err) {
      code = err.code;
    }
    is(code, expected, `${file} with ${password ? 'a wrong password' : 'no password'}: ${expected}`);
  }

  {
    // An /Encrypt entry pointing at an object that is not there is a
    // malformed file, which is a different problem from a locked one and is
    // worth saying so. This used to report "encrypted", which sent the user
    // looking for a password that does not exist.
    const broken = Buffer.from(classic).toString('latin1').replace('/Root', '/Encrypt 99 0 R /Root');
    let code = null;
    try {
      await PdfDocument.load(new Uint8Array(Buffer.from(broken, 'latin1')));
    } catch (err) {
      code = err.code;
    }
    is(code, 'malformed-encrypt', 'an /Encrypt pointing nowhere is reported as malformed');
  }

  // --- Permissions are read, not enforced --------------------------------
  {
    const opened = await openFixture('restricted-aes-256.pdf', '');
    const perms = opened.doc.crypt.permissionSummary();
    is(perms.extractForAccessibility, true, 'the one granted permission is reported');
    is(perms.print, false, 'and printing is reported as withheld');
    is(perms.modify, false, 'and modifying');
    // The point of the feature: the content is readable regardless. A
    // permissions password is a request to readers, not a lock.
    ok(opened.streamOk, 'a file that forbids copying is still readable');
  }

  // --- Writing -----------------------------------------------------------
  //
  // Round-tripped here; `pypdf` opening our output is checked separately,
  // because this suite cannot run Python.
  {
    const source = await makePdf(2);

    const protect = async (options) => {
      const rewriter = await DocumentRewriter.load(source);
      await rewriter.copyAll();
      return rewriter.writeEncrypted(options);
    };

    const encrypted = await protect({ userPassword: 'open-me', ownerPassword: 'owner' });
    ok(encrypted.length > 0, 'an encrypted file is produced');
    ok(latin1(encrypted.subarray(0, 9)).startsWith('%PDF-2.0'), 'declared as PDF 2.0, which R6 requires');
    ok(latin1(encrypted).includes('/AESV3'), 'with the AES-256 crypt filter');
    ok(latin1(encrypted).includes('/R 6'), 'and revision 6');

    // The content must no longer be findable in the bytes.
    ok(!latin1(encrypted).includes('Page 1'), "the page's text is not in the clear");

    const reopened = await PdfDocument.load(encrypted, { password: 'open-me' });
    is((await reopened.pages()).length, 2, 'it reopens with the user password');
    is(reopened.crypt.revision, 6, 'as revision 6');

    const asOwner = await PdfDocument.load(encrypted, { password: 'owner' });
    is(asOwner.crypt.asOwner, true, 'and with the owner password');

    let code = null;
    try {
      await PdfDocument.load(encrypted, { password: 'wrong' });
    } catch (err) {
      code = err.code;
    }
    is(code, 'wrong-password', 'and refuses anything else');

    // An owner password alone leaves the file openable by anyone, which is
    // what a permissions password means and what the panel has to say.
    const ownerOnly = await protect({ ownerPassword: 'owner' });
    const opened = await PdfDocument.load(ownerOnly, { password: '' });
    is((await opened.pages()).length, 2, 'an owner-only file opens with no password');

    // A password with characters outside Latin-1 has to survive, because the
    // revision 6 path encodes it as UTF-8 rather than byte by byte.
    const unicode = await protect({ userPassword: 'pässwörd-日本語' });
    const back = await PdfDocument.load(unicode, { password: 'pässwörd-日本語' });
    is((await back.pages()).length, 2, 'a non-Latin password works');

    // Every revision 6 file gets its own key, so two encryptions of the same
    // document with the same password must not produce the same bytes.
    const first = await protect({ userPassword: 'same' });
    const second = await protect({ userPassword: 'same' });
    ok(latin1(first) !== latin1(second), 'each encryption uses a fresh key and salts');
  }

  // --- Through the session ------------------------------------------------
  {
    const source = await makePdf(3);
    const session = await EditSession.open(source);
    is(session.sourceEncryption, null, 'an unprotected file reports no source encryption');

    is(session.setEncryption({ userPassword: 'hello' }), true, 'protection can be set');
    is(session.dirty, true, 'which makes the document worth saving');
    is(session.setEncryption({ userPassword: 'hello' }), false, 'setting the same twice does nothing');

    const { bytes, summary } = await session.save();
    is(summary.encrypted, true, 'the summary says the output is encrypted');
    is(summary.protectionRemoved, false, 'and that no protection was removed');
    const reopened = await PdfDocument.load(bytes, { password: 'hello' });
    is((await reopened.pages()).length, 3, 'and the file opens with that password');

    session.undo();
    is(session.encryption, null, 'protection can be undone');
    const plainAgain = await session.save();
    is(plainAgain.summary.encrypted, false, 'and the output is then unprotected');
  }

  {
    // Opening a protected file and saving it writes an unprotected copy, and
    // the summary has to say so — that is the whole of "unlock", and a user
    // who is not told would forward a file believing it still protected.
    const bytes = new Uint8Array(await readFile(path.join(fixtureDir, 'aes-256-r6.pdf')));
    const session = await EditSession.open(bytes, { password: 'up' });
    ok(session.sourceEncryption, 'the session knows the file arrived protected');
    is(session.sourceEncryption.revision, 6, 'and at which revision');
    is(session.sourceEncryption.method, 'aes256', 'and with which cipher');

    const { bytes: out, summary } = await session.save();
    is(summary.protectionRemoved, true, 'saving reports that protection was removed');
    is(summary.encrypted, false, 'and that the output is not encrypted');

    const reopened = await PdfDocument.load(out);
    is(reopened.encrypted, false, 'the output opens with no password at all');
    is((await reopened.pages()).length, 2, 'with both pages intact');

    // Re-protecting with a new password, which is the other half of the panel.
    session.setEncryption({ userPassword: 'fresh' });
    const reprotected = await session.save();
    is(reprotected.summary.encrypted, true, 'it can be protected again');
    const final = await PdfDocument.load(reprotected.bytes, { password: 'fresh' });
    is(final.crypt.revision, 6, 'as AES-256 whatever it arrived as');
  }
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


// ---------------------------------------------------------------------------
// Everything keyed by page index moves with its page
//
// Five things are keyed by page index — placements, text edits, redactions,
// pending form fields and picture removals — and three separate mistakes are
// possible for each: the remap can miss it, the undo can fail to restore it,
// and the save can look for it on the wrong page. All three happened. None of
// them throws: an edit on a stale index is silently applied to whichever page
// ends up holding that number, or silently not applied at all.
//
// The instrument matters here. A picture removal takes the drawing operator
// out of the content stream; the image XObject may stay in the page's
// /Resources (harmless, but it means counting resource entries proves
// nothing). So these count the pictures actually *drawn*, which is what the
// reader sees.
// ---------------------------------------------------------------------------

/** Three pages, each with a picture of its own size, so they can be told apart. */
async function makePagesWithPictures() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  // 2x2, 3x3 and 4x4 single-colour PNGs: the pixel width is the identity.
  const pngs = [
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAACBBdaHAAAADklEQVR42mP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAEElEQVR42mNk+M/AAIQwBgAVWgKMzrf9GQAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEUlEQVR42mNkYPjPAIMwBgAWQALM0nHCyAAAAABJRU5ErkJggg==',
  ];
  for (const [index, data] of pngs.entries()) {
    const page = doc.addPage([400, 400]);
    const image = await doc.embedPng(Buffer.from(data, 'base64'));
    page.drawImage(image, { x: 20, y: 20 + index, width: 100, height: 100 });
    page.drawText(`Sheet ${index + 1}`, { x: 20, y: 320, size: 18, font });
  }
  return new Uint8Array(await doc.save());
}

const picturePages = await makePagesWithPictures();

/** The pictures each page of a file actually draws, as their pixel widths. */
async function drawnPictures(bytes) {
  const doc = await PdfDocument.load(bytes);
  const out = [];
  for (const page of await doc.pages()) {
    const found = await extractImages(doc, page);
    out.push(found.map((image) => image.pixelWidth).sort((a, b) => a - b));
  }
  return out;
}

/** The words each page of a file draws. */
async function drawnText(bytes) {
  const doc = await PdfDocument.load(bytes);
  const out = [];
  for (const page of await doc.pages()) {
    const { runs } = await extractText(doc, page);
    out.push(runs.map((run) => run.text).join(' ').replace(/\s+/g, ' ').trim());
  }
  return out;
}

{
  // The fixture itself, before anything is asked of it.
  const drawn = await drawnPictures(picturePages);
  is(drawn.length, 3, 'the picture fixture has three pages');
  is(JSON.stringify(drawn), '[[2],[3],[4]]', 'one picture per page, each a different size');
  is(JSON.stringify(await drawnText(picturePages)), '["Sheet 1","Sheet 2","Sheet 3"]',
    'and a line of its own on each');
}

{
  // A removal with no page operation at all: the baseline.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(1);
  is(pictures.length, 1, 'the second page offers its picture');
  ok(session.removeImage(1, pictures[0].id), 'it can be marked for removal');
  is(session.removedImageCount, 1, 'one picture is marked');

  const { bytes, summary } = await session.save({ flatten: false });
  is(summary.imagesRemoved, 1, 'the save reports the removal it performed');
  is(JSON.stringify(await drawnPictures(bytes)), '[[2],[],[4]]', 'and only that picture goes');
}

{
  // Deleting a page in front of a marked picture.
  //
  // Two bugs met here. The removal stayed keyed to page 2 while the pages
  // moved up, and the save looked for the picture in `doc.pages()[1]` — a
  // different page from the one it was writing. Either alone is silent.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(2);
  session.removeImage(2, pictures[0].id);

  await session.pageCommand('delete', 0);
  is(session.pageCount, 2, 'the first page is gone');
  ok(session.imageRemoved(1, pictures[0].id), 'the removal moved up with its page');

  const { bytes, summary } = await session.save({ flatten: false });
  is(summary.imagesRemoved, 1, 'the save still performs it');
  is(JSON.stringify(await drawnPictures(bytes)), '[[3],[]]', 'on the right page');
}

{
  // Inserting a page shifts it the other way.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(1);
  session.removeImage(1, pictures[0].id);

  await session.pageCommand('insert', 0);
  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[],[2],[],[4]]',
    'the blank page lands first and the marked picture is still the right one');
}

{
  // A duplicate holds the same content, so it holds the same removal — the
  // rule redactions already follow. Otherwise the copy puts back exactly what
  // was just taken out.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(0);
  session.removeImage(0, pictures[0].id);

  await session.pageCommand('duplicate', 0);
  is(session.pageCount, 4, 'the page is duplicated');

  const { bytes, summary } = await session.save({ flatten: false });
  is(summary.imagesRemoved, 2, 'the removal is performed on the page and on its copy');
  is(JSON.stringify(await drawnPictures(bytes)), '[[],[],[3],[4]]', 'so neither draws it');
}

{
  // Extracting renumbers the kept page to zero.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(2);
  session.removeImage(2, pictures[0].id);

  await session.pageCommand('extract', 2);
  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[]]', 'the one kept page loses its picture');
}

{
  // Extracting a page that is *not* the marked one must carry nothing over.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(2);
  session.removeImage(2, pictures[0].id);

  await session.pageCommand('extract', 0);
  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[2]]',
    'the kept page keeps its own picture, because the removal left with page three');
}

{
  // Reordering follows the permutation.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(0);
  session.removeImage(0, pictures[0].id);

  // order[newIndex] = oldIndex: the first page goes last.
  await session.pageCommand('reorder', 0, { order: [1, 2, 0] });
  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[3],[4],[]]',
    'the removal follows its page to the back');
}

{
  // Keep-these-pages-only was the one case the remap already handled; it is
  // checked so a rewrite of the others cannot quietly break it.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(2);
  session.removeImage(2, pictures[0].id);

  await session.pageCommand('keep', 0, { pages: [1, 2] });
  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[3],[]]',
    'keeping two pages renumbers the removal onto the second');
}

{
  // The other half of the same bug: a *picture marked after* a page
  // operation. The editor asks for the pictures of the page on screen, which
  // is no longer `doc.pages()[index]` — so the id it handed back belonged to
  // another page and the save could not find it.
  const session = await EditSession.open(picturePages);
  await session.pageCommand('delete', 0);

  const pictures = await session.images(1);
  is(pictures.length, 1, 'the page on screen offers a picture');
  is(pictures[0].pixelWidth, 4, 'and it is the picture that page actually draws');
  session.removeImage(1, pictures[0].id);

  const { bytes, summary } = await session.save({ flatten: false });
  is(summary.imagesRemoved, 1, 'marking it after the delete still works');
  is(JSON.stringify(await drawnPictures(bytes)), '[[3],[]]', 'and takes the right one out');
}

{
  // Retyping a line is the same read-and-write path, so it had the same bug.
  const session = await EditSession.open(picturePages);
  await session.pageCommand('delete', 0);

  const lines = await session.textLines(1);
  is(lines.length, 1, 'the page on screen offers its line');
  is(lines[0].text, 'Sheet 3', 'and it is that page’s own words, not another page’s');

  session.editText(1, lines[0], 'Replaced');
  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnText(bytes)), '["Sheet 2","Replaced"]',
    'the retyped words land on the page that was edited');
}

{
  // An inserted blank page has no original content to read.
  const session = await EditSession.open(picturePages);
  await session.pageCommand('insert', 0);
  is((await session.images(0)).length, 0, 'a blank page offers no pictures');
  is((await session.textLines(0)).length, 0, 'and no lines');
  is((await session.images(1)).length, 1, 'while the page after it is unaffected');
}

{
  // Undoing a page operation has to put every collection back, not just the
  // placements. It restored two of five, so after an undo a redaction sat one
  // page early — deleting content from a page the user never marked.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(2);
  session.removeImage(2, pictures[0].id);
  const area = session.addRedaction({ pageIndex: 2, x: 10, y: 10, width: 50, height: 20 });
  const field = session.addFormField({ pageIndex: 2, kind: 'text', rect: [10, 60, 160, 84] });
  const mark = session.place({ kind: 'check', pageIndex: 2, x: 30, y: 30, width: 12, height: 12 });

  await session.pageCommand('delete', 0);
  is(session.redactions[0].pageIndex, 1, 'the redaction moves up with its page');
  is(session.newFields[0].pageIndex, 1, 'and so does the pending field');
  ok(session.imageRemoved(1, pictures[0].id), 'and the picture removal');

  session.undo();
  is(session.pageCount, 3, 'undo brings the page back');
  is(session.placements.find((p) => p.id === mark.id).pageIndex, 2, 'the mark is back on page three');
  is(session.redactions.find((r) => r.id === area.id).pageIndex, 2, 'the redaction too');
  is(session.newFields.find((f) => f.id === field.id).pageIndex, 2, 'and the pending field');
  ok(session.imageRemoved(2, pictures[0].id), 'and the picture removal');
  ok(!session.imageRemoved(1, pictures[0].id), 'with nothing left on the page it had moved to');

  // And again, which is where the shared-object version came apart: redo
  // remapped the very objects the undo had handed back.
  session.redo();
  is(session.redactions.find((r) => r.id === area.id).pageIndex, 1, 'redo shifts it once');
  session.undo();
  is(session.redactions.find((r) => r.id === area.id).pageIndex, 2,
    'and a second undo lands in the same place');
  ok(session.imageRemoved(2, pictures[0].id), 'with the picture removal where it started');
  is(session.newFields.find((f) => f.id === field.id).pageIndex, 2, 'and the field');
}

{
  // A deleted page takes its removals with it, so an undo must bring them
  // back rather than leave the picture marked on a page that no longer holds
  // it.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(0);
  session.removeImage(0, pictures[0].id);
  session.addRedaction({ pageIndex: 0, x: 10, y: 10, width: 50, height: 20 });

  await session.pageCommand('delete', 0);
  is(session.removedImageCount, 0, 'deleting the page drops its removal');
  is(session.redactions.length, 0, 'and its redactions');

  session.undo();
  is(session.removedImageCount, 1, 'undo brings the removal back');
  is(session.redactions.length, 1, 'and the redaction');
  ok(session.imageRemoved(0, pictures[0].id), 'on the page it was marked on');

  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[],[3],[4]]',
    'and saving after the undo removes it from the page it belongs to');
}

// ---------------------------------------------------------------------------
// Deleting a picture takes it out of the file, not just off the page
//
// Removing the drawing operator stops the page drawing the picture. It does
// not remove it: the page's /Resources still names the image XObject, a named
// object is a reachable object, and the image bytes stay in the file for
// anyone who parses it. That is the difference this project insists on
// everywhere else — white-out versus redaction — so it is asserted here, and
// the instrument is what the file *contains* rather than what it draws.
// ---------------------------------------------------------------------------

/**
 * Every image *object* a file still carries, by pixel width.
 *
 * Counted once per object rather than once per resource entry: pdf-lib gives
 * each `drawImage` its own name pointing at the same object, so counting
 * entries would report one picture twice and make "the object is gone" look
 * true when it is not.
 */
async function imagesInFile(bytes) {
  const doc = await PdfDocument.load(bytes);
  const seen = new Map();
  for (const page of await doc.pages()) {
    const resources = await doc.resolve(page.dict.get('Resources') ?? page.inherited.Resources);
    const xobjects = resources ? await doc.resolve(resources.get('XObject')) : null;
    if (!(xobjects instanceof Map)) continue;
    for (const [name, ref] of xobjects) {
      const value = await doc.resolve(ref);
      const subtype = value?.dict ? await doc.resolve(value.dict.get('Subtype')) : null;
      if (subtype?.name !== 'Image') continue;
      const key = ref?.key ?? `${page.ref?.key}/${name}`;
      if (!seen.has(key)) seen.set(key, Number(await doc.resolve(value.dict.get('Width'))));
    }
  }
  return [...seen.values()].sort((a, b) => a - b);
}

{
  // The baseline: three pictures in, one marked, two left in the file.
  const session = await EditSession.open(picturePages);
  const pictures = await session.images(1);
  session.removeImage(1, pictures[0].id);

  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[2],[],[4]]', 'the page stops drawing it');
  is(JSON.stringify(await imagesInFile(bytes)), '[2,4]',
    'and the image object is gone from the file, not merely unused');
  ok(bytes.length < picturePages.length + 2000, 'the file did not grow by keeping it');
}

{
  // The same picture drawn twice on one page, with one of the two removed.
  // The object has to stay: the other draw still needs it.
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const image = await doc.embedPng(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAACBBdaHAAAADklEQVR42mP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  page.drawImage(image, { x: 20, y: 20, width: 60, height: 60 });
  page.drawImage(image, { x: 200, y: 200, width: 60, height: 60 });
  const twice = new Uint8Array(await doc.save());

  const session = await EditSession.open(twice);
  const pictures = await session.images(0);
  is(pictures.length, 2, 'both draws are offered separately');
  // pdf-lib gives each draw its own resource name pointing at one object, so
  // the names differ while the picture does not. Both have to be gone before
  // the object can be.
  is(JSON.stringify(await imagesInFile(twice)), '[2]', 'and there is one object behind them');

  session.removeImage(0, pictures[0].id);
  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[2]]', 'one of the two draws goes');
  is(JSON.stringify(await imagesInFile(bytes)), '[2]',
    'and the object stays, because the other draw still needs it');

  // Remove the second one as well and the object may go.
  const both = await EditSession.open(twice);
  const two = await both.images(0);
  both.removeImage(0, two[0].id);
  both.removeImage(0, two[1].id);
  const after = await both.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(after.bytes)), '[[]]', 'both draws go');
  is(JSON.stringify(await imagesInFile(after.bytes)), '[]', 'and then so does the object');
}

{
  // One image shared by two pages, removed from one of them.
  //
  // A resource dictionary is routinely shared, so pruning the name in place
  // would take the picture off both pages — a worse bug than the one the
  // pruning fixes. The dictionary is copied before anything is cut.
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAYAAABWKLW/AAAAEElEQVR42mNk+M/AAIQwBgAVWgKMzrf9GQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  for (const offset of [0, 1]) {
    const page = doc.addPage([400, 400]);
    page.drawImage(image, { x: 20 + offset, y: 20, width: 60, height: 60 });
  }
  const shared = new Uint8Array(await doc.save());

  const session = await EditSession.open(shared);
  const pictures = await session.images(0);
  session.removeImage(0, pictures[0].id);

  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[],[3]]',
    'the picture goes from the page it was marked on and stays on the other');
  is(JSON.stringify(await imagesInFile(bytes)), '[3]',
    'and the object survives, because the second page still names it');
}

{
  // Duplicate a page, then delete the picture on the copy only.
  //
  // The copy shares the original’s resource dictionary until something
  // writes to it, so pruning in place here would take the picture off both
  // pages — worse than the bug the pruning fixes. (Marking it *before* the
  // duplicate is a different case, covered above: the copy inherits the
  // removal because it holds the same content.)
  const session = await EditSession.open(picturePages);
  await session.pageCommand('duplicate', 0);
  is(session.pageCount, 4, 'the page is duplicated');

  const pictures = await session.images(1);
  session.removeImage(1, pictures[0].id);

  const { bytes } = await session.save({ flatten: false });
  is(JSON.stringify(await drawnPictures(bytes)), '[[2],[],[3],[4]]',
    'the copy loses the picture and the page it was copied from keeps it');
  is(JSON.stringify(await imagesInFile(bytes)), '[2,3,4]',
    'and the object stays, because the original still draws it');
}

{
  // An inline image carries its own bytes in the content stream, so cutting
  // the span is the whole removal — there is no resource entry to prune.
  //
  // This never worked. The tokeniser cannot tokenise binary image data, so on
  // `BI` it consumes the whole inline image itself and emits no `EI`
  // operator — and the code waited for one. `extractImages` offers inline
  // images to the editor, so selecting one and pressing delete did nothing at
  // all, silently.
  const text = 'q 1 0 0 1 10 10 cm BI /W 2 /H 2 /CS /G /BPC 8 ID abcd EI Q 5 5 m 9 9 l S';
  const inline = toBytes(text);

  is(orphanedImageNames(inline, new Set(['img-inline-0'])).length, 0,
    'an inline image orphans no resource name');

  const cuts = planImageRemovals(inline, new Set(['img-inline-0']));
  is(cuts.length, 1, 'and its span is cut');
  is(text.slice(cuts[0].start, cuts[0].end), 'BI /W 2 /H 2 /CS /G /BPC 8 ID abcd EI',
    'from BI to EI, data included');

  // What is left has to still be a usable content stream: the q/Q around the
  // image and everything after it survive, and no two operators are joined.
  const left = text.slice(0, cuts[0].start) + text.slice(cuts[0].end);
  ok(left.includes('cm  Q'), 'the q/cm/Q around it is left alone');
  ok(left.endsWith('5 5 m 9 9 l S'), 'and so is everything after it');
  ok(!left.includes('BI') && !left.includes('abcd'), 'with none of the image left behind');

  is(planImageRemovals(inline, new Set(['img-inline-1'])).length, 0,
    'and an inline image that is not there is not cut');
}

{
  // A form XObject can never be pruned: nothing can mark one for removal, so
  // its removed count is zero and it is never orphaned.
  const content = toBytes('q /Fm0 Do Q q /Im0 Do Q');
  is(
    JSON.stringify(orphanedImageNames(content, new Set(['img-Im0-0']))),
    '["Im0"]',
    'only the marked image is orphaned, never the form beside it',
  );
  is(JSON.stringify(orphanedImageNames(content, new Set())), '[]',
    'and nothing is orphaned when nothing is marked');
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
  is(
    canRetypeWith({ embedded: true, codes: null }, 'x').reason,
    'no-character-map',
    'a font whose codes cannot be mapped is declined',
  );

  // A composite font is answered from its /ToUnicode inventory, not its code
  // range — the same test the rewriter applies, so that the explanation and
  // the editor cannot disagree about the same line.
  const composite = { embedded: true, subtype: 'Type0', characters: new Set([...'2045 Report']) };
  is(canRetypeWith(composite, '2045').ok, true, 'a composite font with a map can be retyped');
  const beyond = canRetypeWith(composite, '2046');
  is(beyond.ok, false, 'a character outside its subset is refused');
  ok(beyond.missing.includes('6'), 'and named');
  is(
    canRetypeWith({ embedded: true, subtype: 'Type0', characters: null }, 'x').reason,
    'no-character-map',
    'a composite font with no map is declined',
  );
}

// ---------------------------------------------------------------------------
// Titles and descriptions that fit the box they are shown in
// ---------------------------------------------------------------------------

{
  const { withinBudget, TITLE_BUDGET, DESCRIPTION_BUDGET } = await import('./render-utils.js');

  is(withinBudget(['short', 'shorter'], 10), 'short', 'the first candidate that fits is the one used');
  is(
    withinBudget(['a line that is far too long to fit', 'a short line'], 20),
    'a short line',
    'a long first candidate drops to the next',
  );
  // Over budget and used anyway: a topic name cannot be shortened here, and
  // cutting it would lose the words somebody searched for.
  is(
    withinBudget(['much too long for this', 'also too long for this'], 5),
    'also too long for this',
    'when nothing fits, the shortest form is used rather than a truncation',
  );
  is(withinBudget([], 60), '', 'no candidates is an empty string, not a crash');
  is(withinBudget(['', '   ', 'real'], 60), 'real', 'blank candidates are skipped');
  is(TITLE_BUDGET, 60, 'the title budget is the width of a result line');
  is(DESCRIPTION_BUDGET, 160, 'and the description budget is its two lines');

  // Every locale's hand-written home copy has to fit, because nothing
  // budgets it: the landing pages pick a shorter form when they must, the
  // home page has only the one line and it is the most valuable on the site.
  for (const locale of LOCALES) {
    const dict = JSON.parse(await readFile(path.join(ROOT, 'assets', 'i18n', `${locale.code}.json`), 'utf8'));
    ok(
      dict['meta.title'].length <= TITLE_BUDGET,
      `${locale.code}: the home title fits a result line (${dict['meta.title'].length})`,
    );
    ok(
      dict['meta.description'].length <= DESCRIPTION_BUDGET,
      `${locale.code}: the home description fits (${dict['meta.description'].length})`,
    );

    // And the short landing form has to leave room for a real topic name.
    //
    // Not measured as a suffix length: the budget is in characters and a
    // Devanagari or Arabic suffix spends more of them per word, so a limit
    // that suits English would fail a language whose titles do in fact fit.
    // What matters is the outcome — how many of this locale's pages keep the
    // value proposition rather than falling through to the bare topic. Some
    // fall-through is right and unavoidable: the troubleshooting topics are
    // whole questions, and "why can't I edit text in my PDF?" is 54
    // characters before anything is added to it.
    let kept = 0;
    for (const topic of TOPICS) {
      const name = dict[topic.titleKey];
      const full = dict['lp.title'].replace('{topic}', name);
      const short = dict['lp.titleShort'].replace('{topic}', name);
      if (full.length <= TITLE_BUDGET || short.length <= TITLE_BUDGET) kept += 1;
    }
    ok(
      kept >= Math.ceil(TOPICS.length / 2),
      `${locale.code}: most titles keep the value proposition (${kept} of ${TOPICS.length})`,
    );
  }
}

// ---------------------------------------------------------------------------
// Composite fonts: the half of the world the text engine could not read
//
// A Type 0 font's code is neither a byte nor a character: it is usually a
// glyph index into an embedded subset, two bytes wide. Three things therefore
// have to be right before one word can be read back, and each fails silently
// on its own — the string has to be cut into codes of the right width, the
// codes have to go through `/ToUnicode` to become text, and the widths have to
// be found by CID in `/W` rather than by code in `/Widths`.
//
// The documents below are written here byte by byte: pdf-lib cannot embed a
// custom font without fontkit, and nothing else in the suite writes a
// composite font at all. Files produced by two other programs are read in
// `tests/text/verify.py`, which checks the same answers against MuPDF.
// ---------------------------------------------------------------------------

// --- The CMap parser, on its own ------------------------------------------
{
  const map = parseCMap(
    toBytes(
      [
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
        '% a comment, which a CMap may carry anywhere',
        '2 begincodespacerange',
        '<00> <80>',
        '<8140> <9FFC>',
        'endcodespacerange',
        '1 beginbfchar',
        '<20> <0020>',
        'endbfchar',
        '2 beginbfrange',
        '<41> <5A> <0041>',
        '<8140> <8142> [<4E00> <4E8C> <4E09>]',
        'endbfrange',
      ].join('\n'),
    ),
  );

  is(map.hasText, true, 'a ToUnicode CMap reports that it maps text');
  is(map.hasCid, false, 'and that it says nothing about CIDs');
  is(map.textOf(0x20), ' ', 'a bfchar maps its one code');
  is(map.textOf(0x41), 'A', 'a bfrange maps its first code');
  is(map.textOf(0x43), 'C', 'and increments across the range');
  is(map.textOf(0x8141), '二', 'an array destination maps code by code');
  is(map.textOf(0x99), undefined, 'a code the map does not mention has no text');

  // The codespace is the only thing that says how wide a code is, and this
  // CMap deliberately mixes widths — one byte below 0x81, two above it.
  const split = map.codesOf(new Uint8Array([0x41, 0x81, 0x41, 0x20]));
  is(split.length, 3, 'a mixed-width string splits into the right number of codes');
  is(split[0].code, 0x41, 'the one-byte code is read as one byte');
  is(split[1].code, 0x8141, 'and the two-byte code as two');
  is(split[1].length, 2, 'with its width reported');
  is(map.fixedLength, null, 'a mixed CMap has no single code width');

  const inverse = map.inverse();
  is(inverse.get('A'), 0x41, 'the inverse finds a single character');
  is(inverse.get('C'), 0x43, 'including one inside a range');
  is(inverse.get('三'), 0x8142, 'and one from an array destination');

  // A ligature destination is readable but not writable: one code stands for
  // two characters, and nothing says which code an "f" on its own should use.
  const ligature = parseCMap(toBytes('1 beginbfchar\n<0003> <00660069>\nendbfchar'));
  is(ligature.textOf(3), 'fi', 'a ligature code reads as both its characters');
  is(ligature.inverse().size, 0, 'and is left out of the inverse rather than guessed at');

  // An encoding CMap, which answers a different question.
  const encoding = parseCMap(
    toBytes(['1 begincidrange', '<0000> <00FF> 17', 'endcidrange', '1 begincidchar', '<0400> 99', 'endcidchar'].join('\n')),
  );
  is(encoding.hasCid, true, 'a CID CMap reports that it maps CIDs');
  is(encoding.cidOf(0), 17, 'a cidrange maps its first code');
  is(encoding.cidOf(2), 19, 'and offsets across the range');
  is(encoding.cidOf(0x400), 99, 'a cidchar maps its one code');
  is(identityCMap().cidOf(0x1234), 0x1234, 'in Identity-H the code is the CID');
  is(identityCMap().fixedLength, 2, 'and every code is two bytes');

  // `usecmap` chains one CMap onto another. Following it wrongly would
  // produce confident nonsense, so it is reported instead.
  is(parseCMap(toBytes('/Adobe-Japan1-UCS2 usecmap')).usesOther, 'Adobe-Japan1-UCS2', 'usecmap is reported, not followed');

  // /W, both forms, and the array-of-references case a real file arrives in.
  const widths = parseCidWidths([3, [278], 36, 38, 667]);
  is(widths.get(3), 278, 'a /W list gives each CID its own width');
  is(widths.get(37), 667, 'a /W span gives every CID in it the same width');
  is(widths.get(39), undefined, 'and stops where the span stops');
  is(parseCidWidths(null).size, 0, 'a missing /W is no widths rather than a throw');

  is(latin1(codeBytes(0x1234, 2)), '4', 'a code is written big-endian');
}

// --- Reading a composite font's text --------------------------------------
{
  const doc = await PdfDocument.load(makeType0());
  const page = (await doc.pages())[0];
  const { runs, fonts: pageFonts } = await extractText(doc, page);
  const font = pageFonts.get('F1');

  is(font.composite, true, 'the font is recognised as composite');
  is(font.mapped, true, 'with a /ToUnicode map');
  is(font.cmapKnown, true, 'and an encoding this reads rather than assumes');
  is(font.codeLength, 2, 'so its codes are two bytes wide');

  is(runs.length, 2, 'both lines are found');
  is(runs[0].text, 'Total 2024', 'the first line reads back as its characters');
  is(runs[1].text, 'Report “a”—', 'and the second, including an array-mapped range');
  is(runs[0].codes.length, 10, 'ten characters, not twenty bytes');
  is(runs[0].unreadable, 0, 'nothing on the line was unreadable');

  // Width is the whole point of /W: with the CID lookup missing, every code
  // measures 1000 and the line comes out four times too wide.
  near(runs[0].width, type0Width('Total 2024'), 'the line is as wide as its CID widths say');
  near(runs[1].width, type0Width('Report “a”—'), 'including the one CID that falls through to /DW');

  const [line] = groupLines(runs);
  is(line.text, 'Total 2024', 'grouping sees the decoded text');
  is(line.editable, true, 'and offers the line for editing');
}

// --- A composite font with no map -----------------------------------------
{
  const doc = await PdfDocument.load(makeType0({ mapped: false }));
  const page = (await doc.pages())[0];
  const { runs, fonts: pageFonts } = await extractText(doc, page);
  const font = pageFonts.get('F1');

  is(font.mapped, false, 'a font with no /ToUnicode says so');
  is(font.editable, false, 'and cannot be written');
  is(runs[0].text, '�'.repeat(10), 'its glyph indices read as replacement characters');
  is(runs[0].unreadable, 10, 'all of which are counted');

  // The glyph indices are *not* turned into whatever Unicode happens to sit
  // at that code point, which is what the engine used to do: code 1 became
  // U+0001, and a page of them looked like a page of control characters.
  ok(!runs[0].text.includes(''), 'rather than being passed off as characters');

  const refusal = planLineEdit(groupLines(runs)[0], 'Total 2025');
  is(refusal.ok, false, 'an edit to it is refused');
  is(refusal.reason, 'no-character-map', 'and the refusal says why');
  is(describeRefusal(refusal.reason).key, 'edit.refuse.noMap', 'which the UI has a sentence for');

  // And a conversion says how much it could not read, rather than filling a
  // Word document with replacement characters and calling it a success. The
  // panel's own limits list has promised this count since it was written.
  const model = await documentModel(doc, { images: false });
  is(model.unreadable, 21, 'the model counts every character it could not read');
  const converted = await pdfToDocx(doc, { title: 'Unreadable' });
  is(converted.summary.unreadable, 21, 'and the conversion reports the same number');

  const readable = await documentModel(await PdfDocument.load(makeType0()), { images: false });
  is(readable.unreadable, 0, 'a document it can read reports none');
}

// --- Editing a composite font's text --------------------------------------
{
  const original = makeType0();
  const doc = await PdfDocument.load(original);
  const page = (await doc.pages())[0];
  const { runs, tokens, content } = await extractText(doc, page);
  const lines = groupLines(runs);

  const plan = planLineEdit(lines[0], 'Total 2025');
  is(plan.ok, true, 'a composite line can be retyped');
  is(plan.edits[0].hex, true, 'and is written as a hex string');

  const rewritten = applyEdits(content, tokens, plan.edits);
  const written = latin1(rewritten);
  ok(written.includes(type0Hex('Total 2025')), 'the new codes are in the stream');
  ok(!written.includes(type0Hex('Total 2024')), 'and the old ones are not');
  ok(!written.includes('(Total'), 'the text is not written as a literal string in a two-byte font');

  // The real test: read the page back with the same machinery the editor and
  // every conversion use, and see the new wording.
  const after = await PdfDocument.load(original);
  const afterPage = (await after.pages())[0];
  afterPage.dict.set('Contents', new PdfStream(new Map(), rewritten));
  const reread = await extractText(after, afterPage);
  is(reread.runs[0].text, 'Total 2025', 'the document now reads as the new wording');
  is(reread.runs[1].text, 'Report “a”—', 'and the line that was not edited is untouched');

  // A character the subset has no code for cannot be drawn, whatever it would
  // look like in a different font — the refusal names it.
  const beyond = planLineEdit(lines[0], 'Total 2025Z');
  is(beyond.ok, false, 'a character outside the subset is refused');
  is(beyond.reason, 'glyph-not-in-subset', 'as a subset problem, not a font-kind problem');
  ok(beyond.missing.includes('Z'), 'and is named');
}

// --- A session edits one, end to end --------------------------------------
{
  const session = await EditSession.open(makeType0());
  const lines = await session.textLines(0);
  is(lines.length, 2, 'the session offers both lines');

  session.editText(0, lines[0], 'Total 2025');
  const saved = await session.save();
  const reopened = await EditSession.open(saved.bytes);
  const after = await reopened.textLines(0);
  is(after[0].text, 'Total 2025', 'the saved file carries the edit');
  is(after[1].text, 'Report “a”—', 'and nothing else on the page changed');
}

// ---------------------------------------------------------------------------
// Page numbers and watermarks
//
// The thing worth testing here is not that a mark is drawn — it is *where*.
// A decoration positioned from the MediaBox instead of the visible page, or
// drawn without undoing /Rotate, looks perfect on the author's test file and
// wrong on half of real ones. So each case below writes a document, reads the
// run back out with the extractor, and maps it into display space — the page
// as the reader sees it — where the answer is the same whatever the page's
// own coordinates happen to be.
// ---------------------------------------------------------------------------

{
  /** Where a drawn run sits on the visible page, with y down from the top. */
  const displayPosition = async (bytes, needle) => {
    const doc = await PdfDocument.load(bytes);
    const pages = await doc.pages();
    const page = pages[0];

    const attr = async (key) => {
      const own = await doc.resolve(page.dict.get(key));
      return own ?? page.inherited[key];
    };
    const resolveAll = async (box) =>
      Array.isArray(box) ? Promise.all(box.map((v) => doc.resolve(v))) : null;

    const media = await resolveAll(await attr('MediaBox'));
    const crop = await resolveAll(await attr('CropBox'));
    const geometry = geo.pageGeometry({
      mediaBox: geo.normaliseBox(media),
      cropBox: crop ? geo.normaliseBox(crop) : null,
      rotate: geo.normaliseRotation(Number(await attr('Rotate')) || 0),
    });

    const { runs } = await extractText(doc, page);
    const hit = runs.find((run) => run.text.includes(needle));
    if (!hit) return { geometry, found: false };
    return {
      geometry,
      found: true,
      width: hit.width,
      size: hit.size,
      ...geo.applyMatrix(geo.displayMatrix(geometry, 1), hit.x, hit.y),
    };
  };

  const decorated = async (bytes, decorations) => {
    const rewriter = await DocumentRewriter.load(bytes);
    await rewriter.copyAll();
    const applied = await decorate(rewriter, decorations);
    return { bytes: rewriter.write(), applied };
  };

  // --- The pure numbering functions ---------------------------------------
  is(formatNumber(4, 'roman'), 'iv', 'roman 4');
  is(formatNumber(1999, 'roman-upper'), 'MCMXCIX', 'roman 1999 in capitals');
  is(formatNumber(3999, 'roman'), 'mmmcmxcix', 'roman at its ceiling');
  is(formatNumber(9999, 'roman'), 'mmmcmxcix', 'a number past the ceiling is clamped, not looped');
  is(formatNumber(1, 'alpha'), 'a', 'letters start at a');
  is(formatNumber(26, 'alpha'), 'z', 'letters reach z');
  is(formatNumber(27, 'alpha'), 'aa', 'letters carry into two digits');
  is(formatNumber(28, 'alpha-upper'), 'AB', 'capital letters carry too');
  is(formatNumber(7, 'decimal'), '7', 'decimal is the default');

  is(
    fillPattern('Page {n} of {total}', { number: 3, total: 10, style: 'decimal' }),
    'Page 3 of 10',
    'both placeholders are substituted',
  );
  is(
    fillPattern('{n}/{n}', { number: 2, total: 9, style: 'decimal' }),
    '2/2',
    'a repeated placeholder is substituted every time',
  );
  is(
    fillPattern('{nope}', { number: 1, total: 1, style: 'decimal' }),
    '{nope}',
    'an unknown placeholder is left alone rather than evaluated',
  );

  // --- The plan: which pages get which number -----------------------------
  {
    const plan = numberingPlan({ from: 3, startAt: 1 }, 5);
    is(plan.size, 3, 'a range from page 3 of 5 numbers three pages');
    is(plan.get(2)?.number, 1, 'the first page in range takes startAt');
    is(plan.get(4)?.number, 3, 'numbers run on from there');
    is(plan.get(2)?.total, 3, '{total} counts the numbered pages by default');
    ok(!plan.has(1), 'a page before the range is not numbered');

    const everyPage = numberingPlan({ totalIsNumbered: false, from: 3 }, 5);
    is(everyPage.get(2)?.total, 5, 'or the whole document, when asked');

    is(numberingPlan({ from: 9 }, 5).size, 0, 'a range past the end numbers nothing');
    is(numberingPlan({ from: 4, to: 2 }, 5).size, 0, 'a backwards range numbers nothing');
  }

  // --- Position, at every rotation ----------------------------------------
  //
  // This is the assertion the module exists for: the same spec puts the
  // number in the same place on the visible page whichever way the page is
  // stored. Before `pdf-geometry` was used here, 90 and 270 put it up the
  // side and 180 put it at the top.
  // The fixtures carry "Page 1" text of their own, so a page number of just
  // "1" cannot be told apart from it in the extracted runs — and the
  // position checks would then be measuring the fixture's own text. The
  // tilde appears nowhere else and is in WinAnsi, so it marks ours.
  const MARK = '~{n}';
  const MARK_NEEDLE = '~';

  const MARGIN = 28;
  for (const rotate of [0, 90, 180, 270]) {
    const base = await makePdf(1, { rotate });
    const { bytes, applied } = await decorated(base, {
      numbering: { pattern: MARK, position: 'bottom-center', margin: MARGIN, size: 11 },
    });
    is(applied.numbered, 1, `rotate ${rotate}: the page is numbered`);

    const at = await displayPosition(bytes, MARK_NEEDLE);
    ok(at.found, `rotate ${rotate}: the number is in the content stream`);
    // Within half the glyph's width of the centre, and the baseline sitting a
    // descender above the margin.
    // `at.x` is the run's left edge, so the mark's centre is half a width
    // along. Comparing the edge against the middle of the page is off by
    // half the text's width on a correctly centred mark.
    near(
      at.x + at.width / 2,
      at.geometry.displayWidth / 2,
      `rotate ${rotate}: horizontally centred`,
      1,
    );
    near(
      at.y,
      at.geometry.displayHeight - MARGIN,
      `rotate ${rotate}: a margin above the visible bottom`,
      4,
    );
  }

  // --- Position, each of the six ------------------------------------------
  {
    const base = await makePdf(1);
    const corners = {
      'top-left': [true, true],
      'top-center': [null, true],
      'top-right': [false, true],
      'bottom-left': [true, false],
      'bottom-center': [null, false],
      'bottom-right': [false, false],
    };

    for (const [position, [left, top]] of Object.entries(corners)) {
      const { bytes } = await decorated(base, {
        numbering: { pattern: MARK, position, margin: MARGIN, size: 11 },
      });
      const at = await displayPosition(bytes, MARK_NEEDLE);
      ok(at.found, `${position}: drawn`);

      const midX = at.geometry.displayWidth / 2;
      const midY = at.geometry.displayHeight / 2;
      if (left === true) ok(at.x < midX, `${position}: on the left`);
      if (left === false) ok(at.x > midX, `${position}: on the right`);
      if (left === null) near(at.x + at.width / 2, midX, `${position}: in the middle`, 1);
      ok(top ? at.y < midY : at.y > midY, `${position}: on the ${top ? 'top' : 'bottom'} half`);
    }
  }

  // --- The crop box decides where the visible page is ---------------------
  //
  // A number placed relative to the MediaBox on a cropped page is off the
  // sheet entirely, and the author of the feature never sees it because test
  // files are not cropped.
  {
    const cropped = await makePdf(1, { cropBox: [40, 60, 500, 700] });
    const { bytes } = await decorated(cropped, {
      numbering: { pattern: MARK, position: 'bottom-left', margin: 20, size: 11 },
    });
    const at = await displayPosition(bytes, MARK_NEEDLE);
    ok(at.found, 'a cropped page is numbered');
    ok(
      at.x > 0 && at.x < at.geometry.displayWidth,
      'the number is inside the crop box horizontally',
    );
    ok(
      at.y > 0 && at.y < at.geometry.displayHeight,
      'the number is inside the crop box vertically',
    );
    near(at.x, 20, 'and a 20pt margin in from the crop box, not the media box', 2);
  }

  // --- A range, and a start offset ----------------------------------------
  {
    const base = await makePdf(4);
    const { applied } = await decorated(base, {
      numbering: { pattern: '{n}', from: 2, to: 3 },
    });
    is(applied.numbered, 2, 'only the pages in range are numbered');
  }

  // --- Text that cannot be written is refused, not mangled ----------------
  {
    const base = await makePdf(1);
    const { applied } = await decorated(base, {
      numbering: { pattern: 'पृष्ठ {n}' },
    });
    is(
      applied.numbered,
      0,
      'a pattern needing an embedded font subset is refused rather than drawn as boxes',
    );
  }

  // --- Watermarks ---------------------------------------------------------
  for (const layout of ['diagonal', 'horizontal', 'tiled']) {
    const base = await makePdf(2);
    const { bytes, applied } = await decorated(base, {
      watermark: { text: 'CONFIDENTIAL', layout, opacity: 0.2 },
    });
    is(applied.watermarked, 2, `${layout}: every page is marked`);

    const back = await PDFDocument.load(bytes);
    is(back.getPageCount(), 2, `${layout}: the document still reads back`);

    const at = await displayPosition(bytes, 'CONFIDENTIAL');
    ok(at.found, `${layout}: the wording is in the content stream`);
  }

  {
    const base = await makePdf(1);
    const { bytes } = await decorated(base, {
      watermark: { text: 'DRAFT', layout: 'horizontal', opacity: 0.25 },
    });
    const at = await displayPosition(bytes, 'DRAFT');
    // The run reports its left edge and its baseline, so the mark's own
    // centre is half a width along and half a cap-height up. Comparing the
    // left edge against the middle of the page would fail on a correctly
    // centred mark purely because the mark is wide.
    near(
      at.x + at.width / 2,
      at.geometry.displayWidth / 2,
      'a horizontal watermark is centred across the page',
      6,
    );
    near(
      at.y - (at.size * fonts.CAP_HEIGHT_RATIO) / 2,
      at.geometry.displayHeight / 2,
      'and centred down it',
      6,
    );
    ok(at.width > at.geometry.displayWidth * 0.5, 'and spans most of the width');
  }

  {
    // A short word at the smallest size is the case that could tile a page
    // tens of thousands of times. The cap keeps the stream sane.
    const base = await makePdf(1);
    const { bytes } = await decorated(base, {
      watermark: { text: 'A', layout: 'tiled', size: 4 },
    });
    ok(bytes.length < 400_000, 'a tiled watermark is bounded rather than unrolled forever');
  }

  {
    const base = await makePdf(1);
    const { applied } = await decorated(base, { watermark: { text: '   ' } });
    is(applied.watermarked, 0, 'a blank watermark draws nothing');

    const devanagari = await decorated(base, { watermark: { text: 'गोपनीय' } });
    is(devanagari.applied.watermarked, 0, 'an unwritable script is refused here too');
  }

  {
    const base = await makePdf(3);
    const { applied } = await decorated(base, {
      watermark: { text: 'SAMPLE', from: 2, to: 2 },
    });
    is(applied.watermarked, 1, 'a watermark honours its page range');
  }

  // --- Both at once, on a document that has also been changed -------------
  {
    const base = await makePdf(1);
    const { bytes, applied } = await decorated(base, {
      numbering: { pattern: '{n}' },
      watermark: { text: 'DRAFT' },
    });
    is(applied.numbered, 1, 'numbering runs alongside a watermark');
    is(applied.watermarked, 1, 'and the watermark alongside the numbering');
    const back = await PDFDocument.load(bytes);
    is(back.getPageCount(), 1, 'the result is a document pdf-lib can read');
  }
}

// ---------------------------------------------------------------------------
// Crop
// ---------------------------------------------------------------------------

{
  const cropped = async (bytes, index, box, options) => {
    const rewriter = await DocumentRewriter.load(bytes);
    await rewriter.copyAll();
    const applied = rewriter.cropPage(index, box, options);
    return { applied, bytes: rewriter.write() };
  };

  const base = await makePdf(2);

  {
    const { applied, bytes } = await cropped(base, 0, [100, 150, 400, 600]);
    is(applied, true, 'a rectangle inside the page crops it');
    const back = await PDFDocument.load(bytes);
    const box = back.getPage(0).getCropBox();
    near(box.x, 100, 'the crop box starts where asked');
    near(box.width, 300, 'and is as wide as asked');
    near(box.height, 450, 'and as tall');
    near(back.getPage(1).getCropBox().width, 595, 'the other page is untouched');
    near(back.getPage(0).getMediaBox().width, 595, 'the paper size is left alone by default');
  }

  {
    const { bytes } = await cropped(base, 0, [100, 150, 400, 600], { media: true });
    const back = await PDFDocument.load(bytes);
    near(back.getPage(0).getMediaBox().width, 300, 'until the caller asks for the paper too');
  }

  {
    // The rectangle arrives in the coordinates of what the user could see,
    // so a second crop must not be able to re-expose what the first hid.
    const once = await cropped(base, 0, [100, 100, 400, 400]);
    const twice = await cropped(once.bytes, 0, [0, 0, 595, 842]);
    const box = (await PDFDocument.load(twice.bytes)).getPage(0).getCropBox();
    near(box.width, 300, 'a crop back out to the full page re-exposes nothing');
    near(box.x, 100, 'and leaves the first crop where it was');
  }

  is((await cropped(base, 0, [0, 0, 5, 5])).applied, false, 'a crop smaller than 18pt is refused');
  is((await cropped(base, 0, [9000, 9000, 9500, 9500])).applied, false, 'a crop off the page is refused');
  is((await cropped(base, 9, [10, 10, 100, 100])).applied, false, 'a crop of a page that is not there is refused');
  is((await cropped(base, 0, [10, 10])).applied, false, 'a rectangle of two numbers is refused');
  is((await cropped(base, 0, ['a', 'b', 'c', 'd'])).applied, false, 'a rectangle of non-numbers is refused');

  {
    // Given backwards, which a drag upwards produces.
    const { applied, bytes } = await cropped(base, 0, [400, 600, 100, 150]);
    is(applied, true, 'corners the wrong way round are normalised');
    const box = (await PDFDocument.load(bytes)).getPage(0).getCropBox();
    near(box.width, 300, 'and give the same box');
  }

  {
    // /TrimBox outside the new /CropBox makes prepress readers reject the file.
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    page.setTrimBox(0, 0, 595, 842);
    const withTrim = new Uint8Array(await doc.save({ useObjectStreams: false }));

    const { bytes } = await cropped(withTrim, 0, [100, 100, 400, 400]);
    const back = await PDFDocument.load(bytes);
    const trim = back.getPage(0).getTrimBox();
    ok(trim.width <= 300 + 0.01, 'the trim box is clipped into the crop box');
  }
}

// ---------------------------------------------------------------------------
// Keeping a subset of pages, and the session's page operations
// ---------------------------------------------------------------------------

{
  const base = await makePdf(6);

  {
    const session = await EditSession.open(base);
    const bytes = await session.pageCommand('keep', 0, { pages: [2, 3, 4] });
    ok(bytes, 'keeping a range rebuilds the document');
    is(session.pageCount, 3, 'the session knows how many pages are left');
    is((await PDFDocument.load(bytes)).getPageCount(), 3, 'and so does the file');

    session.undo();
    is(session.pageCount, 6, 'and it can be undone');
  }

  {
    // Work on a kept page comes with it; work on a dropped page does not.
    const session = await EditSession.open(base);
    session.place({
      kind: 'text',
      pageIndex: 3,
      x: 50,
      y: 50,
      width: 100,
      height: 20,
      text: 'kept',
      face: 'helvetica',
      size: 12,
      color: '#000000',
    });
    session.place({
      kind: 'text',
      pageIndex: 0,
      x: 50,
      y: 50,
      width: 100,
      height: 20,
      text: 'dropped',
      face: 'helvetica',
      size: 12,
      color: '#000000',
    });

    await session.pageCommand('keep', 0, { pages: [2, 3, 4] });
    is(session.placements.length, 1, 'a placement on a dropped page goes with it');
    is(session.placements[0].text, 'kept', 'and the one on a kept page stays');
    is(session.placements[0].pageIndex, 1, 'moved to the page it is now on');
  }

  {
    const session = await EditSession.open(base);
    is(await session.pageCommand('keep', 0, { pages: [] }), null, 'keeping nothing is refused');
    is(
      await session.pageCommand('keep', 0, { pages: [0, 1, 2, 3, 4, 5] }),
      null,
      'keeping everything is a no-op rather than a history entry',
    );
    is(await session.pageCommand('keep', 0, { pages: [99] }), null, 'keeping a page that is not there is refused');
    is(session.history.length, 0, 'none of which touched the undo stack');
  }

  {
    const session = await EditSession.open(base);
    const bytes = await session.pageCommand('crop', 0, { box: [100, 150, 400, 600], pages: [0, 1] });
    ok(bytes, 'cropping through the session rebuilds the document');
    near(session.geometryFor(0).width, 300, 'the session reports the new page size');
    near(session.geometryFor(2).width, 595, 'and leaves the pages it did not crop');

    let refused = null;
    try {
      await session.pageCommand('crop', 0, { box: [0, 0, 1, 1] });
    } catch (err) {
      refused = err.code;
    }
    is(refused, 'crop-empty', 'an impossible crop is explained rather than silently recorded');
    is(session.history.length, 1, 'and does not leave an undo step that undoes nothing');
  }
}

// ---------------------------------------------------------------------------
// Decorations on the session: undo, save and the stored snapshot
// ---------------------------------------------------------------------------

{
  const base = await makePdf(3);

  {
    const session = await EditSession.open(base);
    is(session.dirty, false, 'a fresh session is clean');
    is(session.setDecoration('numbering', { pattern: '{n}' }), true, 'a decoration is accepted');
    is(session.dirty, true, 'and makes the document worth saving');
    is(
      session.setDecoration('numbering', { pattern: '{n}' }),
      false,
      'setting the same spec again changes nothing',
    );
    is(session.history.length, 1, 'so it adds no second undo step');

    session.undo();
    is(session.decorations.numbering, null, 'undo removes it');
    session.redo();
    is(session.decorations.numbering?.pattern, '{n}', 'redo puts it back');

    is(session.setDecoration('nonsense', {}), false, 'an unknown decoration is refused');
  }

  {
    const session = await EditSession.open(base);
    session.setDecoration('numbering', { pattern: 'Page {n} of {total}' });
    session.setDecoration('watermark', { text: 'DRAFT' });

    const { bytes, summary } = await session.save();
    is(summary.pagesNumbered, 3, 'the save summary counts the numbered pages');
    is(summary.pagesWatermarked, 3, 'and the watermarked ones');
    is((await PDFDocument.load(bytes)).getPageCount(), 3, 'and the file reads back');

    // What the editor shows and what downloads must come from one place.
    const preview = await session.previewBytes();
    ok(preview.length > base.length, 'the preview carries the decorations too');
  }

  {
    const session = await EditSession.open(base);
    session.setDecoration('numbering', { pattern: '{n}', position: 'top-right' });
    session.setDecoration('watermark', { text: 'DRAFT' });

    const restored = await EditSession.open(base);
    restored.restore(session.snapshot());
    is(restored.decorations.numbering?.position, 'top-right', 'a numbering spec survives a refresh');
    is(restored.decorations.watermark?.text, 'DRAFT', 'and so does a text watermark');
  }

  {
    // A restored snapshot is the one input not written by this page's own
    // code, so anything that is not a scalar is dropped rather than handed to
    // the content builder.
    const session = await EditSession.open(base);
    session.restore({
      decorations: {
        numbering: { pattern: '{n}', nested: { evil: true }, fn: 'x'.repeat(3) },
        watermark: { image: { bitmap: 'not a bitmap' } },
      },
    });
    is(session.decorations.numbering?.pattern, '{n}', 'the scalars come back');
    is(session.decorations.numbering?.nested, undefined, 'a nested object is dropped');
    is(session.decorations.watermark, null, 'a watermark with only an image is dropped');
  }
}

// ---------------------------------------------------------------------------
// The ZIP writer
//
// Checked against Node's own CRC-32 rather than against itself, so an
// archive this agrees with is one an unrelated implementation agrees with.
// ---------------------------------------------------------------------------

{
  const encoder = new TextEncoder();
  for (const text of ['', 'a', 'hello world', 'The quick brown fox']) {
    is(crc32(encoder.encode(text)), nodeCrc32(Buffer.from(text)) >>> 0, `crc32 of ${JSON.stringify(text)}`);
  }

  is(zipEntryName('../../etc/passwd'), 'etc/passwd', 'a traversal payload is defanged');
  is(zipEntryName('/leading/slash.png'), 'leading/slash.png', 'a leading slash is removed');
  is(zipEntryName('a/b/../c.jpg'), 'a/b/c.jpg', 'an interior .. is removed');
  is(zipEntryName(''), 'file', 'an empty name gets one');
  is(zipEntryName('xy:z?.jpg'), 'x_y_z_.jpg', 'characters no file system allows are replaced');

  {
    const entries = [
      { name: 'one.txt', bytes: encoder.encode('first') },
      { name: 'one.txt', bytes: encoder.encode('second') },
      { name: 'empty.txt', bytes: new Uint8Array(0) },
    ];
    const zip = makeZip(entries, { date: new Date('2026-12-09T10:30:00Z') });

    // The end-of-central-directory record, which is what a reader looks for.
    const tail = zip.subarray(zip.length - 22);
    is(tail[0], 0x50, 'the archive ends with the central directory record');
    is(tail[1], 0x4b, 'and its signature is PK');
    const count = tail[10] | (tail[11] << 8);
    is(count, 3, 'which names every entry');

    const text = Buffer.from(zip).toString('latin1');
    ok(text.includes('one.txt'), 'the first entry is named');
    ok(text.includes('one-2.txt'), 'and a duplicate name is made unique');
    ok(text.includes('empty.txt'), 'an empty entry is still listed');

    // The offset the central directory gives for the first entry has to point
    // at a local header. An archive whose offsets are wrong opens as empty.
    const directoryOffset =
      tail[16] | (tail[17] << 8) | (tail[18] << 16) | (tail[19] << 24);
    is(zip[directoryOffset], 0x50, 'the directory offset points at a record');
    is(zip[directoryOffset + 2], 0x01, 'specifically a central directory header');
    is(zip[0], 0x50, 'and the archive opens with a local file header');
    is(zip[2], 0x03, 'with the local header signature');
  }

  is(zipLimitsExceeded([{ name: 'a', bytes: new Uint8Array(4) }]), null, 'a small archive is within the limits');
  is(
    zipLimitsExceeded(Array.from({ length: 70_000 }, () => ({ name: 'a', bytes: new Uint8Array(0) }))),
    'too-many-entries',
    'past 65 535 entries, Zip64 would be needed and is reported',
  );
}

// ---------------------------------------------------------------------------
// Repair
// ---------------------------------------------------------------------------

{
  const asText = (bytes) => Buffer.from(bytes).toString('latin1');
  const asBytes = (text) => new Uint8Array(Buffer.from(text, 'latin1'));
  const NL = String.fromCharCode(10);
  const codes = (report) => report.findings.map((finding) => finding.code);

  // Classic cross-reference tables, so the surgery below lands in the bytes
  // rather than inside a compressed object stream.
  const healthy = await makePdf(4);

  {
    const report = await repairPdf(healthy);
    is(report.repaired, false, 'a sound file is not reported as repaired');
    ok(codes(report).includes('nothing-wrong'), 'and says so plainly');
    ok(report.bytes?.length > 0, 'while still offering the rebuilt file');
    is(report.pageCount, 4, 'with every page');
  }

  {
    const text = asText(healthy);
    const at = text.lastIndexOf('startxref');
    const broken = asBytes(`${text.slice(0, at)}startxref${NL}999999999${NL}%%EOF${NL}`);
    const report = await repairPdf(broken);
    is(report.repaired, true, 'a startxref pointing nowhere is a repair');
    ok(codes(report).includes('xref-rebuilt'), 'reported as a rebuilt table');
    is(report.pageCount, 4, 'and every page is recovered');
  }

  {
    const report = await repairPdf(asBytes(asText(healthy).replace('/Count 4', '/Count 9')));
    ok(codes(report).includes('page-count-wrong'), 'a page count that disagrees with the tree is found');
    const finding = report.findings.find((f) => f.code === 'page-count-wrong');
    is(finding.detail.declared, 9, 'the finding names what the file claimed');
    is(finding.detail.actual, 4, 'and what it actually holds');
  }

  {
    const report = await repairPdf(
      asBytes(asText(healthy).replace(`/Type /Page${NL}`, `/Type /Pg${NL}`)),
    );
    ok(codes(report).includes('pages-mistyped'), 'a page that is not marked as one is found');
  }

  {
    // Junk after %%EOF is harmless and must not be reported as damage: a tool
    // that cries wolf about every file is one nobody believes about a real one.
    const report = await repairPdf(asBytes(`${asText(healthy)}${NL}% leftover junk${NL}`));
    is(report.repaired, false, 'junk after the end of file is not damage');
  }

  {
    // The case that matters most, and the one that did not work: a file using
    // cross-reference streams and object streams, which is what every modern
    // tool writes. Its catalogue lives inside a compressed stream, so a
    // recovery that only scans for `N G obj` finds a /Root it cannot resolve.
    const modern = await makePdf(4, { objectStreams: true });
    const text = asText(modern);
    const at = text.lastIndexOf('startxref');
    const broken = asBytes(`${text.slice(0, at)}startxref${NL}999999999${NL}%%EOF${NL}`);

    const doc = await PdfDocument.load(broken);
    ok(doc.recovered, 'the table is rebuilt by scanning');
    const root = await doc.resolve(doc.trailer.get('Root'));
    ok(root instanceof Map, 'and the catalogue it names actually resolves');

    const report = await repairPdf(broken);
    is(report.repaired, true, 'so the file can be repaired');
    is(report.pageCount, 4, 'with every page found');
  }

  {
    // A file with no catalogue at all cannot be rebuilt from anything, and
    // says so rather than producing a plausible-looking empty document.
    const text = asText(healthy);
    let thrown = null;
    try {
      await repairPdf(asBytes(text.slice(0, text.indexOf('obj'))));
    } catch (err) {
      thrown = err.code;
    }
    ok(thrown === 'no-catalog' || thrown === 'no-pages', 'a file past repair is refused, not faked');
  }
}

// ---------------------------------------------------------------------------
// Redaction
//
// The decisive question is never "does the page look right" — it is whether
// the words can still be found. So every check below reads the finished bytes
// back with the engine's own walker *and* searches the raw bytes in both
// encodings, because `pdf-lib` writes its strings as hex and a search for
// plain ASCII passes before anything has been done.
// ---------------------------------------------------------------------------

{
  const SECRET = 'SECRETVALUE';

  /** A page with the secret in the middle of a line, plus a line to keep. */
  const makeRedactFixture = async (pageCount = 1, { rotateText = 0 } = {}) => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let n = 1; n <= pageCount; n += 1) {
      const page = doc.addPage([595, 842]);
      page.drawText(`Page ${n} head ${SECRET}${n} tail`, {
        x: 60,
        y: 700,
        size: 14,
        font,
        ...(rotateText ? { rotate: { type: 'degrees', angle: rotateText } } : {}),
      });
      page.drawText('keep this line', { x: 60, y: 640, size: 14, font });
    }
    return new Uint8Array(await doc.save({ useObjectStreams: false }));
  };

  /** Everything the engine can still read, page by page. */
  const readPages = async (bytes) => {
    const doc = await PdfDocument.load(bytes);
    const pages = await doc.pages();
    const out = [];
    for (const page of pages) {
      out.push((await extractText(doc, page)).runs.map((r) => r.text).join(' '));
    }
    return out;
  };

  /**
   * Is the needle findable in the bytes at all?
   *
   * Both encodings, because pdf-lib writes hex strings: a check that only
   * searched for the ASCII form would pass on an untouched file.
   */
  const bytesHide = (bytes, needle) => {
    const raw = latin1(bytes);
    const hex = [...needle].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    return !raw.includes(needle) && !raw.toLowerCase().includes(hex);
  };

  /** The rectangle covering one word of a run, measured along its baseline. */
  const locate = async (bytes, pageIndex, needle) => {
    const doc = await PdfDocument.load(bytes);
    const pages = await doc.pages();
    const { runs } = await extractText(doc, pages[pageIndex]);
    const run = runs.find((r) => r.text.includes(needle));
    if (!run) return null;

    const index = run.text.indexOf(needle);
    const advances = characterAdvances(run);
    const total = advances.reduce((a, b) => a + b, 0);
    const scale = run.width > 0 && total > 0 ? run.width / total : 1;

    let before = 0;
    for (let i = 0; i < index; i += 1) before += advances[i] * scale;
    let width = 0;
    for (let i = index; i < index + needle.length; i += 1) width += advances[i] * scale;

    return {
      pageIndex,
      x: run.x + before,
      y: run.y - run.size * 0.22,
      width,
      height: run.size * 1.18,
      run,
    };
  };

  // --- The geometry helpers ----------------------------------------------
  {
    const bytes = await makeRedactFixture();
    const doc = await PdfDocument.load(bytes);
    const { runs } = await extractText(doc, (await doc.pages())[0]);
    const run = runs.find((r) => r.text.includes(SECRET));

    const advances = characterAdvances(run);
    is(advances.length, run.text.length, 'one advance per character');
    ok(
      advances.every((a) => a > 0),
      'and every advance is positive',
    );
    near(
      advances.reduce((a, b) => a + b, 0),
      run.width,
      'the advances add up to the width extractText measured',
      0.01,
    );

    const box = runBox(run);
    near(box.x, run.x, 'the run box starts at the run');
    near(box.width, run.width, 'and is as wide as it');
    ok(box.height > run.size, 'and taller than the type size, for the descenders');

    // A rectangle over the middle of the line selects only the middle of it.
    const needle = `${SECRET}1`;
    const spot = await locate(bytes, 0, needle);
    const inside = charactersInside(run, spot);
    const selected = inside.map((i) => run.text[i]).join('');

    // Every character of the word, and at most one more. A glyph whose box
    // merely touches the rectangle's edge is selected too, and that is the
    // right way round for this tool: taking one character too many is a
    // cosmetic problem, while leaving half a digit showing is a leak. So the
    // check pins the safety property rather than an exact boundary, which
    // would turn on floating-point rounding.
    ok(selected.includes(needle), 'a box over one word selects all of that word');
    ok(
      inside.length <= needle.length + 1,
      'and no more than one character beyond it',
    );
    is(
      inside[inside.length - 1] - inside[0] + 1,
      inside.length,
      'and the selection is one unbroken run',
    );
    is(charactersInside(run, { x: 0, y: 0, width: 10, height: 10 }).length, 0,
      'a box nowhere near the line selects nothing');
  }

  // --- Partial removal keeps the line in place ---------------------------
  {
    const bytes = await makeRedactFixture();
    const spot = await locate(bytes, 0, `${SECRET}1`);

    const doc = await PdfDocument.load(bytes);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    const plan = await applyPageRedactions(rewriter, doc, 0, [spot]);
    const out = rewriter.write();

    is(plan.textPartial, 1, 'one run is rewritten rather than deleted');
    is(plan.textRemoved, 0, 'and none is deleted outright');

    const pages = await readPages(out);
    ok(!pages.join(' ').includes(`${SECRET}1`), 'the secret cannot be read back');
    ok(bytesHide(out, `${SECRET}1`), 'and is not in the bytes in either encoding');
    ok(pages[0].includes('head'), 'the words before it survive');
    ok(pages[0].includes('tail'), 'and the words after it');
    ok(pages[0].includes('keep this line'), 'and the other line is untouched');

    // The whole point of the TJ rewrite: the survivors do not slide left.
    const after = await PdfDocument.load(out);
    const afterRun = (await extractText(after, (await after.pages())[0])).runs[0];
    const beforeRun = (await extractText(doc, (await doc.pages())[0])).runs[0];
    near(
      afterRun.width,
      beforeRun.width,
      "the line's total advance is unchanged, so nothing shifted",
      0.01,
    );
    ok(
      /\[\s*\([^)]*\)\s*-?[0-9.]+\s*\(/.test(latin1(out)),
      'which is done with a TJ array carrying a numeric adjustment',
    );
  }

  // --- Whole-run removal --------------------------------------------------
  {
    const bytes = await makeRedactFixture();
    const spot = await locate(bytes, 0, `${SECRET}1`);
    const doc = await PdfDocument.load(bytes);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    const plan = await applyPageRedactions(rewriter, doc, 0, [
      { x: 0, y: spot.y, width: 595, height: spot.height },
    ]);
    const out = rewriter.write();

    is(plan.textRemoved, 1, 'a box over the whole line deletes the run');
    const pages = await readPages(out);
    ok(!pages.join(' ').includes(SECRET), 'the secret is gone');
    ok(!pages[0].includes('head'), 'and so is the rest of that line');
    ok(pages[0].includes('keep this line'), 'while the next line survives');
  }

  // --- Rotated text falls back rather than guessing ----------------------
  {
    const bytes = await makeRedactFixture(1, { rotateText: 30 });
    const doc = await PdfDocument.load(bytes);
    const { runs } = await extractText(doc, (await doc.pages())[0]);
    const run = runs.find((r) => r.text.includes(SECRET));
    ok(Math.abs(run.matrix[1]) > 0.1, 'the fixture really is rotated text');

    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    const plan = await applyPageRedactions(rewriter, doc, 0, [
      { x: run.x - 10, y: run.y - 10, width: run.width + 20, height: run.size + 20 },
    ]);
    const out = rewriter.write();

    is(plan.textWholeFallback, 1, 'rotated text is removed whole, and says so');
    ok(!(await readPages(out)).join(' ').includes(SECRET), 'and the secret is still gone');
  }

  // --- Annotations are a second copy of the content ----------------------
  {
    const plain = await makeRedactFixture();
    // A link whose address carries the secret, sitting over the text.
    const asText = latin1(plain);
    const annot =
      `\n99 0 obj\n<< /Type /Annot /Subtype /Link /Rect [ 50 690 500 720 ] ` +
      `/A << /S /URI /URI (http://example.com/${SECRET}) >> >>\nendobj\n`;
    const at = asText.lastIndexOf('xref');
    const patched = (asText.slice(0, at) + annot + asText.slice(at)).replace(
      '/Contents',
      '/Annots [ 99 0 R ] /Contents',
    );
    const bytes = new Uint8Array(Buffer.from(patched, 'latin1'));

    const spot = await locate(bytes, 0, `${SECRET}1`);
    const doc = await PdfDocument.load(bytes);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    const plan = await applyPageRedactions(rewriter, doc, 0, [spot]);
    const out = rewriter.write();

    is(plan.annotationsRemoved, 1, 'an annotation over the area is removed');
    ok(bytesHide(out, SECRET), 'so the address it carried is gone from the bytes too');
  }

  // --- A box over nothing does nothing ------------------------------------
  {
    const bytes = await makeRedactFixture();
    const doc = await PdfDocument.load(bytes);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    const plan = await applyPageRedactions(rewriter, doc, 0, [
      { x: 10, y: 100, width: 40, height: 30 },
    ]);
    const out = rewriter.write();

    is(plan.textRemoved + plan.textPartial, 0, 'a box over blank paper removes no text');
    ok((await readPages(out)).join(' ').includes(SECRET), 'and nothing else changes');
  }

  // --- Through the session ------------------------------------------------
  {
    const bytes = await makeRedactFixture(3);
    const session = await EditSession.open(bytes);
    is(session.dirty, false, 'a fresh session is clean');

    const spot = await locate(bytes, 0, `${SECRET}1`);
    ok(session.addRedaction(spot), 'an area can be marked');
    is(session.dirty, true, 'which makes the document worth saving');
    is(session.redactions.length, 1, 'and is recorded');
    is(session.addRedaction({ pageIndex: 0, x: 1, y: 1, width: 0, height: 10 }), null,
      'a zero-width area is refused');

    const plan = await session.redactionPlan();
    is(plan.pages, 1, 'the plan counts the pages involved');
    is(plan.partial, 1, 'and what will be rewritten');

    const { bytes: out, summary } = await session.save();
    is(summary.redactedPages, 1, 'the save summary reports the page');
    is(summary.redactedPartial, 1, 'and the partial rewrite');
    ok(!(await readPages(out)).join(' ').includes(`${SECRET}1`), 'and the content is gone');

    // Marking is undoable; only saving removes anything.
    session.undo();
    is(session.redactions.length, 0, 'marking can be undone');
    const again = await session.save();
    ok(
      (await readPages(again.bytes)).join(' ').includes(`${SECRET}1`),
      'and then the content comes back',
    );
  }

  // --- The preview has to show the real removal --------------------------
  {
    const bytes = await makeRedactFixture();
    const session = await EditSession.open(bytes);
    session.addRedaction(await locate(bytes, 0, `${SECRET}1`));

    const preview = await session.previewBytes();
    ok(
      !(await readPages(preview)).join(' ').includes(`${SECRET}1`),
      'the previewed document has the content removed, not covered',
    );
  }

  // --- Metadata goes too, whatever the caller asked for ------------------
  {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([595, 842]).drawText(`head ${SECRET} tail`, { x: 60, y: 700, size: 14, font });
    doc.setTitle(`${SECRET} in the title`);
    const bytes = new Uint8Array(await doc.save({ useObjectStreams: false }));

    const session = await EditSession.open(bytes);
    session.addRedaction(await locate(bytes, 0, SECRET));
    const { bytes: out } = await session.save({ stripMetadata: false });

    ok(
      bytesHide(out, SECRET),
      'redacting strips /Info even when metadata was asked to be kept',
    );
  }

  // --- A redaction must follow its page through page operations ----------
  //
  // This is the defect that mattered most. A redaction is recorded against a
  // page index; deleting an earlier page moves it. Planning against the
  // original document's index while writing to the output's applied splice
  // offsets measured on one page's content stream to another page's — which
  // cut the wrong bytes out of the wrong page and left the marked content in
  // place. The streams are usually the same length, so nothing failed.
  {
    const bytes = await makeRedactFixture(3);
    const session = await EditSession.open(bytes);
    session.addRedaction(await locate(bytes, 2, `${SECRET}3`));
    is(session.redactions[0].pageIndex, 2, 'the area is marked on the third page');

    await session.pageCommand('delete', 0);
    is(session.redactions[0].pageIndex, 1, 'deleting the first page moves it to the second');

    const { bytes: out, summary } = await session.save();
    is(summary.redactedPages, 1, 'one page is redacted');

    const pages = await readPages(out);
    is(pages.length, 2, 'the document has two pages left');
    ok(!pages.join(' ').includes(`${SECRET}3`), 'the marked page lost its secret');
    ok(pages.join(' ').includes(`${SECRET}2`), 'and the unmarked page kept its own');
  }

  // --- A duplicated page carries its redaction -------------------------
  //
  // The copy holds the same content, so leaving it unredacted would put back
  // exactly what was asked to be removed.
  {
    const bytes = await makeRedactFixture(2);
    const session = await EditSession.open(bytes);
    session.addRedaction(await locate(bytes, 0, `${SECRET}1`));
    await session.pageCommand('duplicate', 0);
    is(session.redactions.length, 2, 'the duplicate gets a redaction of its own');

    const { bytes: out } = await session.save();
    const pages = await readPages(out);
    is(pages.length, 3, 'there are three pages');
    is(
      pages.filter((p) => p.includes(`${SECRET}1`)).length,
      0,
      'and neither copy of the redacted page still holds the secret',
    );
  }

  // --- Snapshots ----------------------------------------------------------
  {
    const bytes = await makeRedactFixture(2);
    const session = await EditSession.open(bytes);
    session.addRedaction(await locate(bytes, 1, `${SECRET}2`));

    const restored = await EditSession.open(bytes);
    restored.restore(session.snapshot());
    is(restored.redactions.length, 1, 'a redaction survives a refresh');
    is(restored.redactions[0].pageIndex, 1, 'on the page it was marked on');

    // A restored redaction drives content removal, so anything malformed in
    // storage has to be dropped rather than acted on.
    const hostile = await EditSession.open(bytes);
    hostile.restore({
      redactions: [
        { x: 'nonsense', y: 0, width: 10, height: 10 },
        { x: 0, y: 0, width: 0, height: 10 },
        { x: 10, y: 10, width: 20, height: 20, pageIndex: -5 },
      ],
    });
    is(hostile.redactions.length, 1, 'malformed restored areas are dropped');
    is(hostile.redactions[0].pageIndex, 0, 'and a negative page index is clamped');

    is(session.clearRedactions(), true, 'they can all be cleared');
    is(session.redactions.length, 0, 'leaving none');
    session.undo();
    is(session.redactions.length, 1, 'and clearing is undoable');
  }
}

// ---------------------------------------------------------------------------
// Preparing a form: creating fields
//
// The other direction from the form checks above. Every field created here is
// read back with `readForm` — the same code that reads fields other tools
// wrote — so a field this engine cannot itself discover fails the check.
// Whether an *unrelated* reader accepts them is verified separately against
// pypdf, which can both read and fill them.
// ---------------------------------------------------------------------------

{
  /** A page with no form on it at all, which is what this tool is for. */
  const printedForm = async (pageCount = 1) => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let n = 1; n <= pageCount; n += 1) {
      const page = doc.addPage([595, 842]);
      page.drawText(`Printed form ${n}`, { x: 60, y: 780, size: 16, font });
    }
    return new Uint8Array(await doc.save({ useObjectStreams: false }));
  };

  /** Build fields onto a document and hand back the bytes plus what was made. */
  const prepare = async (bytes, build) => {
    const doc = await PdfDocument.load(bytes);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    const made = build(rewriter);
    return { bytes: rewriter.write(), made };
  };

  /** Read a document's form back with the engine's own reader. */
  const formOf = async (bytes) => {
    const doc = await PdfDocument.load(bytes);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    return readForm(rewriter);
  };

  // --- A document with no form gets one ----------------------------------
  {
    const base = await printedForm();
    is((await formOf(base)).hasForm, false, 'the fixture starts with no form');

    const { bytes, made } = await prepare(base, (rw) => [
      addField(rw, rw.pages[0], { kind: 'text', rect: [110, 695, 400, 715], name: 'Full name' }),
      addField(rw, rw.pages[0], { kind: 'checkbox', rect: [110, 655, 126, 671], name: 'Agree' }),
    ]);

    is(made.filter(Boolean).length, 2, 'two fields are created');

    const form = await formOf(bytes);
    is(form.hasForm, true, 'the document now has a form');
    is(form.fields.length, 2, 'with both fields in it');

    const text = form.fields.find((f) => f.name === 'Full name');
    const tick = form.fields.find((f) => f.name === 'Agree');
    is(text?.kind, 'text', 'the text field reads back as text');
    is(tick?.kind, 'checkbox', 'and the tick box as a checkbox');
    is(text?.widgets.length, 1, 'each has one widget');
    is(text?.widgets[0].pageIndex, 0, 'on the page it was drawn on');

    // `/DR` with a font is the entry everyone forgets: without it a reader
    // asked to regenerate an appearance has no font to do it with.
    const latin = latin1(bytes);
    ok(latin.includes('/AcroForm'), 'an /AcroForm dictionary is written');
    ok(latin.includes('/DR'), 'with a default resources dictionary');
    ok(latin.includes('/Helv'), 'carrying the font its /DA names');
    ok(!latin.includes('/NeedAppearances'), 'and no /NeedAppearances, since appearances are drawn');

    // Every field needs an /AP /N or readers that do not regenerate draw
    // nothing — which looks exactly like the tool having failed.
    for (const field of form.fields) {
      ok(field.widgets[0]?.appearance !== undefined || latin.includes('/AP'), `${field.name} has an appearance`);
    }
  }

  // --- Every creatable kind ----------------------------------------------
  {
    const base = await printedForm();
    const kinds = Object.keys(CREATABLE_KINDS);
    ok(kinds.length >= 6, 'there are at least six kinds on offer');

    const { bytes, made } = await prepare(base, (rw) => {
      const out = [];
      let y = 740;
      for (const kind of kinds) {
        y -= 40;
        out.push(
          addField(rw, rw.pages[0], {
            kind,
            rect: [300, y, 480, y + 22],
            name: `F_${kind}`,
            options: kind === 'dropdown' || kind === 'list' ? ['One', 'Two'] : undefined,
          }),
        );
      }
      return out;
    });

    is(made.filter(Boolean).length, kinds.length, 'every kind can be created');

    const form = await formOf(bytes);
    // A radio goes into a group, so it is named for the group rather than the
    // field — which is why this counts fields rather than matching names.
    ok(form.fields.length >= kinds.length - 1, 'and all of them read back');

    const byName = new Map(form.fields.map((f) => [f.name, f]));
    is(byName.get('F_text')?.kind, 'text', 'text');
    is(byName.get('F_multiline')?.kind, 'text', 'a multiline field is a text field with a flag');
    ok(byName.get('F_multiline')?.flags.multiline, 'and carries the multiline flag');
    is(byName.get('F_checkbox')?.kind, 'checkbox', 'checkbox');
    is(byName.get('F_dropdown')?.kind, 'choice', 'dropdown reads as a choice');
    ok(byName.get('F_dropdown')?.flags.combo, 'with the combo flag that makes it a dropdown');
    is(byName.get('F_dropdown')?.options.length, 2, 'and its options');
    is(byName.get('F_signature')?.kind, 'signature', 'signature');
  }

  // --- A radio group is one field with several widgets -------------------
  {
    const base = await printedForm();
    const { bytes, made } = await prepare(base, (rw) => [
      addField(rw, rw.pages[0], { kind: 'radio', rect: [110, 600, 126, 616], group: 'Size', exportValue: 'Small' }),
      addField(rw, rw.pages[0], { kind: 'radio', rect: [110, 575, 126, 591], group: 'Size', exportValue: 'Large' }),
      addField(rw, rw.pages[0], { kind: 'radio', rect: [110, 550, 126, 566], group: 'Size' }),
    ]);

    is(made.filter(Boolean).length, 3, 'three buttons are created');

    const form = await formOf(bytes);
    const radios = form.fields.filter((f) => f.kind === 'radio');
    is(radios.length, 1, 'they are one field, not three');
    is(radios[0].widgets.length, 3, 'with three widgets');
    is(radios[0].name, 'Size', 'named for the group');

    // Export values must differ, or two buttons answer to the same state and
    // light up together.
    is(new Set(radios[0].options).size, 3, 'and three distinct export values');
    ok(radios[0].options.includes('Small'), 'the ones given are kept');
    ok(radios[0].options.includes('Large'), 'both of them');

    // A button with no export value given gets one rather than colliding.
    const generated = made[2].exportValue;
    ok(generated && generated !== 'Small' && generated !== 'Large', 'and one is invented for the third');
  }

  // --- Names are made unique ---------------------------------------------
  {
    const base = await printedForm();
    const { made } = await prepare(base, (rw) => [
      addField(rw, rw.pages[0], { kind: 'text', rect: [110, 700, 300, 720], name: 'Name' }),
      addField(rw, rw.pages[0], { kind: 'text', rect: [110, 670, 300, 690], name: 'Name' }),
      addField(rw, rw.pages[0], { kind: 'text', rect: [110, 640, 300, 660], name: 'Name' }),
    ]);

    const names = made.map((f) => f.name);
    is(new Set(names).size, 3, 'three fields asked for one name get three names');
    is(names[0], 'Name', 'the first keeps it');
    ok(names[1] !== 'Name' && names[2] !== 'Name', 'and the others are renamed');
  }

  // --- Refusals -----------------------------------------------------------
  {
    const base = await printedForm();
    await prepare(base, (rw) => {
      is(addField(rw, rw.pages[0], { kind: 'text', rect: [10, 10, 14, 14] }), null,
        'a field too small to click is refused');
      is(addField(rw, rw.pages[0], { kind: 'text', rect: [1, 2] }), null,
        'a rectangle of two numbers is refused');
      is(addField(rw, rw.pages[0], { kind: 'text', rect: ['a', 'b', 'c', 'd'] }), null,
        'a rectangle of non-numbers is refused');
      is(addField(rw, rw.pages[0], { kind: 'text', rect: null }), null,
        'a missing rectangle is refused');
      return [];
    });
  }

  // --- A created field can then be filled by the existing filler ---------
  //
  // The point of the whole feature: the output is a real form, so everything
  // above it in this file applies to it unchanged.
  {
    const base = await printedForm();
    const { bytes: prepared } = await prepare(base, (rw) => [
      addField(rw, rw.pages[0], { kind: 'text', rect: [110, 695, 400, 715], name: 'Full name' }),
      addField(rw, rw.pages[0], { kind: 'checkbox', rect: [110, 655, 126, 671], name: 'Agree' }),
    ]);

    const session = await EditSession.open(prepared);
    is(session.hasForm, true, 'a session opens it as a form');
    is(session.form.fields.length, 2, 'and finds both fields');

    const nameField = session.form.fields.find((f) => f.name === 'Full name');
    const tick = session.form.fields.find((f) => f.name === 'Agree');
    session.setField(nameField.id, 'Ada Lovelace');
    session.setField(tick.id, true);

    const { bytes: filled, summary } = await session.save({ flatten: false });
    is(summary.fieldsFilled, 2, 'both fields are filled');
    is(summary.fieldsRejected.length, 0, 'and neither is rejected');

    const form = await formOf(filled);
    is(form.fields.find((f) => f.name === 'Full name')?.value, 'Ada Lovelace',
      'the text value reads back');
    is(form.fields.find((f) => f.name === 'Agree')?.value, 'Yes',
      'and the tick box is on');
  }

  // --- Through the session ------------------------------------------------
  {
    const base = await printedForm(3);
    const session = await EditSession.open(base);
    is(session.dirty, false, 'a fresh session is clean');

    const field = session.addFormField({
      pageIndex: 1,
      kind: 'text',
      rect: [100, 500, 300, 522],
      name: 'Answer',
    });
    ok(field, 'a field can be added through the session');
    is(session.dirty, true, 'which makes the document worth saving');
    is(session.newFields.length, 1, 'and is recorded as pending');
    is(
      session.addFormField({ pageIndex: 0, kind: 'text', rect: [0, 0, 4, 4] }),
      null,
      'a field too small to click is refused here too',
    );

    const { bytes, summary } = await session.save({ flatten: false });
    is(summary.fieldsCreated, 1, 'the summary reports the field it created');

    const form = await formOf(bytes);
    is(form.fields.length, 1, 'and the saved document has it');
    is(form.fields[0].widgets[0].pageIndex, 1, 'on the page it was added to');

    // Saving twice must not produce two copies: every save rebuilds from the
    // original bytes, which is the whole reason the fields are a list.
    const again = await session.save({ flatten: false });
    is((await formOf(again.bytes)).fields.length, 1, 'saving twice makes one field, not two');

    ok(session.updateFormField(field.id, { name: 'Renamed' }), 'a pending field can be renamed');
    is(
      (await formOf((await session.save({ flatten: false })).bytes)).fields[0].name,
      'Renamed',
      'and the new name is what gets written',
    );

    session.undo();
    is(session.newFields[0].name, 'Answer', 'renaming can be undone');

    ok(session.removeFormField(field.id), 'a pending field can be removed');
    is(session.newFields.length, 0, 'leaving none');
    session.undo();
    is(session.newFields.length, 1, 'and removal can be undone');
  }

  // --- Pending fields follow their page ----------------------------------
  {
    const base = await printedForm(3);
    const session = await EditSession.open(base);
    session.addFormField({ pageIndex: 2, kind: 'text', rect: [100, 500, 300, 522], name: 'Answer' });
    is(session.newFields[0].pageIndex, 2, 'added to the third page');

    await session.pageCommand('delete', 0);
    is(session.newFields[0].pageIndex, 1, 'deleting the first page moves it to the second');

    const { bytes } = await session.save({ flatten: false });
    const form = await formOf(bytes);
    is(form.fields[0].widgets[0].pageIndex, 1, 'and it is written onto that page');

    // A deleted page takes its pending fields with it.
    const second = await EditSession.open(base);
    second.addFormField({ pageIndex: 0, kind: 'text', rect: [100, 500, 300, 522] });
    await second.pageCommand('delete', 0);
    is(second.newFields.length, 0, 'a field on a deleted page goes with it');
  }

  // --- Snapshots ----------------------------------------------------------
  {
    const base = await printedForm(2);
    const session = await EditSession.open(base);
    session.addFormField({
      pageIndex: 1,
      kind: 'dropdown',
      rect: [100, 500, 300, 522],
      name: 'Pick',
      options: ['One', 'Two'],
      required: true,
    });

    const restored = await EditSession.open(base);
    restored.restore(session.snapshot());
    is(restored.newFields.length, 1, 'a pending field survives a refresh');
    is(restored.newFields[0].kind, 'dropdown', 'with its kind');
    is(restored.newFields[0].pageIndex, 1, 'its page');
    is(restored.newFields[0].options?.length, 2, 'and its options');
    is(restored.newFields[0].required, true, 'and whether it is required');

    // A restored field becomes real structure, so anything malformed in
    // storage has to be dropped rather than written.
    const hostile = await EditSession.open(base);
    hostile.restore({
      newFields: [
        { kind: 'text', rect: [0, 0, 2, 2] },
        { kind: 'text', rect: 'nonsense' },
        { kind: 'nonsense-kind', rect: [10, 10, 200, 40], pageIndex: -3 },
      ],
    });
    is(hostile.newFields.length, 1, 'malformed pending fields are dropped');
    is(hostile.newFields[0].kind, 'text', 'an unknown kind falls back to text');
    is(hostile.newFields[0].pageIndex, 0, 'and a negative page index is clamped');
  }
}

// ---------------------------------------------------------------------------
// Comparing two documents
//
// The word diff is a pure function of two token lists, so it is all testable
// here. The pixel diff needs a canvas and is checked in the browser.
// ---------------------------------------------------------------------------

{
  /** A document from an array of pages, each an array of lines. */
  const makeTextDoc = async (pages) => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const lines of pages) {
      const page = doc.addPage([595, 842]);
      let y = 760;
      for (const line of lines) {
        page.drawText(line, { x: 60, y, size: 13, font });
        y -= 22;
      }
    }
    return new Uint8Array(await doc.save({ useObjectStreams: false }));
  };

  const wordsOf = (blocks, kind) =>
    blocks.filter((b) => b.kind === kind).flatMap((b) => b.tokens);

  // --- Tokenising ---------------------------------------------------------
  is(compareTokenise('  one   two \n three ').join('|'), 'one|two|three',
    'whitespace is collapsed, because a PDF breaks lines wherever it likes');
  is(compareTokenise('').length, 0, 'an empty string is no tokens');
  is(compareTokenise(null).length, 0, 'and neither is nothing');
  is(compareTokenise('fee 30.').join('|'), 'fee|30.',
    'punctuation stays attached, so "30." differs from "45." once rather than twice');

  // --- The diff itself ----------------------------------------------------
  {
    const same = diffTokens(['a', 'b', 'c'], ['a', 'b', 'c']);
    is(same.length, 1, 'identical input is one block');
    is(same[0].kind, 'same', 'and that block is unchanged');

    const changed = diffTokens(
      ['the', 'fee', 'is', '30', 'pounds'],
      ['the', 'fee', 'is', '45', 'pounds'],
    );
    is(wordsOf(changed, 'added').join(), '45', 'one changed word is one addition');
    is(wordsOf(changed, 'removed').join(), '30', 'and one removal');

    const inserted = diffTokens(['a', 'b'], ['a', 'x', 'y', 'b']);
    is(wordsOf(inserted, 'removed').length, 0, 'an insertion removes nothing');
    is(wordsOf(inserted, 'added').join(), 'x,y', 'and adds what was inserted');

    is(diffTokens([], ['a', 'b'])[0].kind, 'added', 'an empty before is all added');
    is(diffTokens(['a', 'b'], [])[0].kind, 'removed', 'an empty after is all removed');
    is(diffTokens([], []).length, 0, 'two empties produce nothing');

    // Runs are grouped, so a reviewer gets blocks rather than one entry per
    // word — which for a deleted paragraph is the difference between a report
    // and a wall.
    const run = diffTokens(['keep', 'a', 'b', 'c', 'keep'], ['keep', 'keep']);
    is(wordsOf(run, 'removed').length, 3, 'three consecutive words are removed');
    is(run.filter((b) => b.kind === 'removed').length, 1, 'as one block, not three');

    // The guard on the table. Past the limit it reports wholesale difference
    // rather than filling a 25-million-cell table and freezing the tab.
    const huge = Array.from({ length: 300 }, (_, i) => `w${i}`);
    const bailed = diffTokens(huge, huge.slice().reverse(), { limit: 100 });
    is(bailed.length, 2, 'past the limit the answer is two blocks');
    is(bailed[0].kind, 'removed', 'everything before');
    is(bailed[1].kind, 'added', 'and everything after');
  }

  // --- Two documents ------------------------------------------------------
  {
    const before = await makeTextDoc([['The fee is 30 pounds', 'Terms apply']]);
    const same = await makeTextDoc([['The fee is 30 pounds', 'Terms apply']]);
    const after = await makeTextDoc([['The fee is 45 pounds', 'Terms apply', 'New clause added']]);

    const identical = await compareText(before, same);
    is(identical.changedPages, 0, 'an unchanged document reports no changed pages');
    is(identical.addedWords, 0, 'no added words');
    is(identical.removedWords, 0, 'and none removed');
    is(identical.textless, false, 'and it is not mistaken for a scan');

    const changed = await compareText(before, after);
    is(changed.changedPages, 1, 'a changed page is found');
    ok(changed.addedWords >= 4, 'the new words are counted');
    is(changed.removedWords, 1, 'and the replaced one');

    const blocks = changed.pages[0].blocks;
    ok(wordsOf(blocks, 'added').includes('45'), 'the new figure is named');
    ok(wordsOf(blocks, 'removed').includes('30'), 'and so is the old one');
    ok(wordsOf(blocks, 'added').includes('clause'), 'and the inserted line');
  }

  // --- A reflow must not report the whole page as changed ----------------
  //
  // This is the reason the word diff exists alongside the pixel diff: an
  // inserted first line moves every later line down the page, which lights up
  // a pixel comparison from top to bottom and says nothing useful.
  {
    const before = await makeTextDoc([['Clause one', 'Clause two', 'Clause three']]);
    const after = await makeTextDoc([['Preamble', 'Clause one', 'Clause two', 'Clause three']]);

    const result = await compareText(before, after);
    is(result.removedWords, 0, 'a reflow removes nothing');
    is(wordsOf(result.pages[0].blocks, 'added').join(' '), 'Preamble',
      'and adds only what was actually inserted');
  }

  // --- Page counts --------------------------------------------------------
  {
    const two = await makeTextDoc([['page one'], ['page two']]);
    const three = await makeTextDoc([['page one'], ['page two'], ['page three']]);

    const grew = await compareText(two, three);
    is(grew.pagesAdded, 1, 'a page added is reported');
    is(grew.pagesRemoved, 0, 'and not as a removal');
    is(grew.pages.length, 2, 'only the pages that pair up are diffed');
    is(grew.pagesBefore, 2, 'the before count is reported');
    is(grew.pagesAfter, 3, 'and the after count');

    const shrank = await compareText(three, two);
    is(shrank.pagesRemoved, 1, 'a page removed is reported');
    is(shrank.pagesAdded, 0, 'and not as an addition');
  }

  // --- Two scans have nothing to say -------------------------------------
  {
    const blank = await PDFDocument.create();
    blank.addPage([595, 842]);
    const empty = new Uint8Array(await blank.save({ useObjectStreams: false }));

    const result = await compareText(empty, empty);
    is(result.textless, true, 'a pair with no text at all says so');
    is(result.pages[0].hasText, false, 'per page as well');
    // "Identical" would be a lie about a scan: the pictures may differ
    // completely and the word diff cannot see any of it.
    ok(
      describeComparison(result).includes('scan'),
      'and the summary points at the picture comparison instead',
    );
  }

  // --- The summary sentence ----------------------------------------------
  {
    const before = await makeTextDoc([['one two three']]);
    const after = await makeTextDoc([['one two four']]);
    const result = await compareText(before, after);

    const summary = describeComparison(result);
    ok(summary.length > 0, 'a changed document gets a summary');
    ok(/\d/.test(summary), 'with figures in it');

    const identical = await compareText(before, before);
    ok(
      describeComparison(identical).toLowerCase().includes('identical'),
      'and an unchanged one says so',
    );

    // The summary is translated through `t`, so every key it can reach has to
    // exist. These are built from values at runtime, so the chrome scan below
    // cannot see them.
    // Read here rather than relying on the dictionary section further down,
    // which has not run yet.
    const dict = JSON.parse(
      await readFile(path.join(ROOT, 'assets', 'i18n', 'en.json'), 'utf8'),
    );
    for (const key of [
      'compare.noText',
      'compare.identical',
      'compare.changedPages',
      'compare.addedWords',
      'compare.removedWords',
      'compare.pagesAdded',
      'compare.pagesRemoved',
    ]) {
      ok(Object.hasOwn(dict, key), `en.json has the comparison summary's ${key}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Scan to PDF: the corrections applied to a photograph of paper
//
// `ImageData` is a browser class, but a trivial one — three numbers and a
// Uint8ClampedArray — so it is shimmed here rather than pushing all of this
// into the browser suite. The arithmetic is where the defects live: a wrong
// corner or a mis-estimated background is a number, and asserting a number
// beats inspecting a screenshot. The camera itself is checked in the browser,
// which is the only place it exists.
// ---------------------------------------------------------------------------

{
  if (typeof globalThis.ImageData === 'undefined') {
    globalThis.ImageData = class ImageData {
      constructor(a, b, c) {
        if (a instanceof Uint8ClampedArray) {
          this.data = a;
          this.width = b;
          this.height = c === undefined ? a.length / 4 / b : c;
        } else {
          this.width = a;
          this.height = b;
          this.data = new Uint8ClampedArray(a * b * 4);
        }
      }
    };
  }

  /** A white image, with an optional painter run over it. */
  const blankImage = (width, height, paint) => {
    const image = new ImageData(width, height);
    image.data.fill(255);
    if (paint) paint(image);
    return image;
  };

  const setGrey = (image, x, y, value) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const i = (y * image.width + x) * 4;
    image.data[i] = value;
    image.data[i + 1] = value;
    image.data[i + 2] = value;
    image.data[i + 3] = 255;
  };

  const greyAt = (image, x, y) => image.data[(y * image.width + x) * 4];

  // --- Otsu's threshold ---------------------------------------------------
  {
    const grey = new Uint8ClampedArray(2000);
    grey.fill(30, 0, 1000);
    grey.fill(220, 1000);
    const threshold = otsuThreshold(grey);
    // The convention is that pixels <= t are background, so for populations
    // at 30 and 220 the answer is 30 — which is what the caller's
    // `grey[i] <= threshold` test expects.
    ok(threshold >= 30 && threshold < 220, 'Otsu separates two populations');

    ok(
      Number.isFinite(otsuThreshold(new Uint8ClampedArray(100).fill(128))),
      'and a flat image still produces a usable number',
    );
  }

  // --- Quadrilateral geometry --------------------------------------------
  {
    const square = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ];
    near(quadArea(square), 100, 'a 10x10 square has area 100');
    near(quadArea([...square].reverse()), 100, 'and winding does not change it');
    ok(isConvex(square), 'a square is convex');

    ok(
      !isConvex([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
        { x: 10, y: 0 },
        { x: 0, y: 10 },
      ]),
      'a crossed quadrilateral is not',
    );
    ok(
      !isConvex([
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
      ]),
      'and nor are four identical points',
    );
  }

  // --- The projective transform -------------------------------------------
  {
    const rectangle = squareToQuad([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 50 },
      { x: 0, y: 50 },
    ]);
    is(rectangle.g, 0, 'a rectangle needs no perspective term');
    is(rectangle.h, 0, 'in either direction');

    const corners = [
      { x: 20, y: 10 },
      { x: 180, y: 30 },
      { x: 160, y: 140 },
      { x: 10, y: 120 },
    ];
    const transform = squareToQuad(corners);
    ok(transform, 'a transform is found for a trapezoid');

    // The defining property: the unit square's corners must land exactly on
    // the four given points. Everything downstream is this plus sampling.
    const apply = (u, v) => {
      const d = transform.g * u + transform.h * v + 1;
      return {
        x: (transform.a * u + transform.b * v + transform.c) / d,
        y: (transform.d * u + transform.e * v + transform.f) / d,
      };
    };
    const mapped = [apply(0, 0), apply(1, 0), apply(1, 1), apply(0, 1)];
    let worst = 0;
    for (let i = 0; i < 4; i += 1) {
      worst = Math.max(worst, Math.hypot(mapped[i].x - corners[i].x, mapped[i].y - corners[i].y));
    }
    near(worst, 0, 'and maps each corner of the unit square onto its point', 0.0001);

    is(
      squareToQuad([
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
      ]),
      null,
      'a quadrilateral with no area is refused',
    );
    is(squareToQuad([{ x: 0, y: 0 }]), null, 'and so is the wrong number of points');
  }

  // --- Corner ordering ----------------------------------------------------
  {
    // Scrambled, because the detector and a user dragging handles both
    // produce them in no particular order.
    const ordered = orderCorners([
      { x: 160, y: 140 },
      { x: 20, y: 10 },
      { x: 10, y: 120 },
      { x: 180, y: 30 },
    ]);
    is(ordered[0].x, 20, 'the first corner is the top-left');
    is(ordered[1].x, 180, 'then the top-right');
    is(ordered[2].x, 160, 'then the bottom-right');
    is(ordered[3].x, 10, 'then the bottom-left');
    is(orderCorners([{ x: 0, y: 0 }]), null, 'the wrong number of points is refused');
  }

  // --- The warp -----------------------------------------------------------
  {
    const image = blankImage(200, 200, (img) => {
      for (let y = 40; y < 60; y += 1) {
        for (let x = 40; x < 60; x += 1) setGrey(img, x, y, 0);
      }
    });

    const whole = warpToRectangle(
      image,
      [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
        { x: 200, y: 200 },
        { x: 0, y: 200 },
      ],
      { width: 200, height: 200 },
    );
    ok(greyAt(whole, 50, 50) < 40, 'warping the whole frame leaves the mark where it was');
    ok(greyAt(whole, 150, 150) > 200, 'and the paper where it was');

    const region = warpToRectangle(
      image,
      [
        { x: 40, y: 40 },
        { x: 60, y: 40 },
        { x: 60, y: 60 },
        { x: 40, y: 60 },
      ],
      { width: 40, height: 40 },
    );
    ok(greyAt(region, 20, 20) < 40, 'warping one region fills the output with it');

    // Outside the source must come back white: the result is a sheet of
    // paper, and a black border would be printed.
    const outside = warpToRectangle(
      image,
      [
        { x: 300, y: 300 },
        { x: 400, y: 300 },
        { x: 400, y: 400 },
        { x: 300, y: 400 },
      ],
      { width: 20, height: 20 },
    );
    ok(greyAt(outside, 10, 10) > 240, 'a region off the image comes back white, not black');

    is(
      warpToRectangle(image, [
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0 },
      ]),
      null,
      'a degenerate quadrilateral warps to nothing',
    );
  }

  // --- Quarter turns ------------------------------------------------------
  {
    const image = blankImage(4, 2, (img) => setGrey(img, 0, 0, 0));
    is(rotateImageData(image, 0), image, 'no turn returns the same image');

    const once = rotateImageData(image, 1);
    is(once.width, 2, 'one turn swaps the width');
    is(once.height, 4, 'and the height');
    is(greyAt(once, 1, 0), 0, 'and the marked pixel moves to the top-right');

    const round = rotateImageData(
      rotateImageData(rotateImageData(rotateImageData(image, 1), 1), 1),
      1,
    );
    is(round.width, 4, 'four turns restore the width');
    is(greyAt(round, 0, 0), 0, 'and the mark');
  }

  // --- Finding the paper --------------------------------------------------
  {
    // A bright sheet on a dark desk, inset and slightly rotated — which is
    // every photograph anyone actually takes of a document.
    const photo = blankImage(300, 300, (img) => {
      for (let i = 0; i < img.data.length; i += 4) {
        img.data[i] = 40;
        img.data[i + 1] = 40;
        img.data[i + 2] = 40;
      }
      for (let y = 0; y < 300; y += 1) {
        for (let x = 0; x < 300; x += 1) {
          const u = x - 150;
          const v = y - 150;
          const rx = u * Math.cos(0.12) + v * Math.sin(0.12);
          const ry = -u * Math.sin(0.12) + v * Math.cos(0.12);
          if (Math.abs(rx) < 100 && Math.abs(ry) < 70) setGrey(img, x, y, 250);
        }
      }
    });

    const found = findDocumentCorners(photo);
    is(found.corners.length, 4, 'four corners are found');
    ok(isConvex(found.corners), 'and they are convex');
    ok(found.confidence > 0.4, 'with high confidence for a clear sheet');
    near(quadArea(found.corners) / (200 * 140), 1, 'and about the right area', 0.25);

    // An all-white frame has no sheet to find, and must say so rather than
    // inventing one — the caller then offers the full frame instead.
    const nothing = findDocumentCorners(blankImage(200, 200));
    ok(nothing.confidence < 0.4, 'an all-white frame reports low confidence');
    is(nothing.corners.length, 4, 'while still returning something usable');
  }

  // --- Enhancement --------------------------------------------------------
  {
    // Paper lit unevenly — bright on one side, dim on the other — with text
    // at the same contrast on both halves. A global contrast stretch loses
    // the dim half, which is the failure this is built to avoid.
    const photo = blankImage(200, 100, (img) => {
      for (let y = 0; y < 100; y += 1) {
        for (let x = 0; x < 200; x += 1) setGrey(img, x, y, x < 100 ? 250 : 150);
      }
      for (let y = 40; y < 60; y += 1) {
        for (let x = 20; x < 60; x += 1) setGrey(img, x, y, Math.round(250 * 0.4));
        for (let x = 120; x < 160; x += 1) setGrey(img, x, y, Math.round(150 * 0.4));
      }
    });

    is(enhanceScan(photo, { mode: 'photo' }), photo, 'photo mode leaves the image alone');

    const mono = enhanceScan(photo, { mode: 'mono' });
    ok(greyAt(mono, 90, 10) > 240, 'paper becomes white on the bright side');
    ok(greyAt(mono, 190, 10) > 240, 'and on the dim side');
    ok(greyAt(mono, 40, 50) < 60, 'text becomes dark on the bright side');
    // The one that matters: a cell filled entirely with text has no paper in
    // it, so its own percentile is the *ink*. Without spreading the estimate
    // from neighbouring cells the text is treated as background and the
    // paragraph comes out white — it vanishes.
    ok(greyAt(mono, 140, 50) < 60, 'and on the dim side, which a global stretch would lose');

    const grey = enhanceScan(photo, { mode: 'grey' });
    ok(greyAt(grey, 90, 10) > 230, 'grey mode also whitens the paper');
    ok(greyAt(grey, 40, 50) < 120, 'while keeping more of the tone in the ink');
  }

  // --- Page layout --------------------------------------------------------
  {
    const portrait = scanPageLayout({ width: 3000, height: 4000 }, { paper: 'a4', mode: 'fit' });
    near(portrait.pageWidth, 595.276, 'a portrait photo fits an upright A4 sheet', 0.01);
    near(portrait.pageHeight, 841.89, 'at full height', 0.01);
    ok(portrait.drawWidth <= portrait.pageWidth + 0.01, 'and the image fits inside it');
    ok(portrait.drawHeight <= portrait.pageHeight + 0.01, 'in both directions');

    // A landscape photograph turns the sheet rather than letterboxing itself
    // into half of an upright one.
    const landscape = scanPageLayout({ width: 4000, height: 3000 }, { paper: 'a4', mode: 'fit' });
    near(landscape.pageWidth, 841.89, 'a landscape photo turns the sheet', 0.01);
    near(landscape.pageHeight, 595.276, 'onto its side', 0.01);

    // Centred, so the white margins are even.
    near(portrait.drawX * 2 + portrait.drawWidth, portrait.pageWidth, 'the image is centred', 0.01);

    const own = scanPageLayout({ width: 1500, height: 2000 }, { mode: 'image', dpi: 150 });
    near(own.pageWidth, 720, 'image mode sizes the page from the photo at the chosen dpi', 0.01);
    near(own.pageHeight, 960, 'keeping its aspect ratio', 0.01);
    is(own.drawX, 0, 'with no margin');
    is(own.drawY, 0, 'on either axis');

    const letter = scanPageLayout({ width: 100, height: 130 }, { paper: 'letter', mode: 'fit' });
    near(letter.pageWidth, 612, 'Letter is offered as well');
    ok(SCAN_SIZES.a4 && SCAN_SIZES.letter && SCAN_SIZES.legal, 'three paper sizes are on offer');
  }

  // --- Writing the file ---------------------------------------------------
  //
  // The layout above decides the page size; this is the document it ends up
  // in. Checked by reading the result back with the engine's own parser,
  // because "it produced bytes" is not the same claim as "a reader can open
  // it and find the picture on the page".
  {
    /** A grey "scan": white paper with one dark bar across it. */
    const scanPage = (width, height) =>
      blankImage(width, height, (img) => {
        for (let y = Math.round(height * 0.4); y < Math.round(height * 0.5); y += 1) {
          for (let x = 0; x < width; x += 1) setGrey(img, x, y, 20);
        }
      });

    const mediaBoxOf = async (doc, page) => {
      const box = await doc.resolve(page.dict.get('MediaBox'));
      return Promise.all(box.map((value) => doc.resolve(value).then(Number)));
    };

    const imageOn = async (doc, page) => {
      const resources = await doc.resolve(page.dict.get('Resources'));
      const xobjects = await doc.resolve(resources.get('XObject'));
      return { xobjects, image: await doc.resolve(xobjects.get('Im0')) };
    };

    const bytes = await scanToPdf([{ image: scanPage(300, 420) }, { image: scanPage(300, 420) }], {
      paper: 'a4',
      fit: 'fit',
    });

    const doc = await PdfDocument.load(bytes);
    const pages = await doc.pages();
    is(pages.length, 2, 'two captures produce a two-page document');

    const box = await mediaBoxOf(doc, pages[0]);
    near(box[2], SCAN_SIZES.a4.width, 'the sheet is A4 wide');
    near(box[3], SCAN_SIZES.a4.height, 'and A4 tall');

    const { xobjects, image } = await imageOn(doc, pages[0]);
    ok(xobjects instanceof Map && xobjects.has('Im0'), 'the page names its image');
    is(Number(image.dict.get('Width')), 300, 'the image keeps its pixel width');
    is(Number(image.dict.get('Height')), 420, 'and its height');
    // One component per pixel rather than three: a cleaned-up page is grey,
    // and storing it as RGB would triple the stream before compression.
    is(String(image.dict.get('ColorSpace')?.name), 'DeviceGray', 'a grey page is stored as grey');
    is(String(image.dict.get('Filter')?.name), 'FlateDecode', 'and deflated, which is lossless');
    is((await doc.decodeStream(image)).length, 300 * 420, 'one sample per pixel survives');

    const content = new TextDecoder().decode(
      await doc.decodeStream(await doc.resolve(pages[0].dict.get('Contents'))),
    );
    // Wrapped in q/Q: the editing session appends to /Contents when it saves,
    // and a page left in a scaled coordinate system would place every later
    // stamp in the wrong spot.
    ok(content.startsWith('q\n') && content.trimEnd().endsWith('Q'), 'the draw is wrapped in q/Q');
    const matrix = content.match(/([\d.]+) 0 0 ([\d.]+) ([\d.-]+) ([\d.-]+) cm/);
    ok(matrix, 'a scaling matrix places the image');
    if (matrix) {
      near(Number(matrix[1]), SCAN_SIZES.a4.width, 'the image is drawn the width of the sheet', 0.5);
      near(Number(matrix[3]), 0, 'with no side margin, since the shapes agree', 0.5);
    }

    const second = await imageOn(doc, pages[1]);
    ok(
      second.xobjects.get('Im0').num !== xobjects.get('Im0').num,
      'each page carries its own image object',
    );

    // The photograph's own shape, rather than a sheet of paper.
    const own = await PdfDocument.load(
      await scanToPdf([{ image: scanPage(400, 300) }], { fit: 'image', dpi: 100 }),
    );
    const ownBox = await mediaBoxOf(own, (await own.pages())[0]);
    near(ownBox[2], 288, '400px at 100dpi is 288pt wide');
    near(ownBox[3], 216, 'and 216pt tall');

    const turned = await PdfDocument.load(
      await scanToPdf([{ image: scanPage(420, 300) }], { paper: 'a4', fit: 'fit' }),
    );
    const turnedBox = await mediaBoxOf(turned, (await turned.pages())[0]);
    near(turnedBox[2], SCAN_SIZES.a4.height, 'a landscape capture turns the sheet');

    // A colour photograph must not be flattened to grey on the way in.
    const colour = scanPage(200, 300);
    for (let i = 0; i < colour.data.length; i += 4) colour.data[i] = 10;
    const colourDoc = await PdfDocument.load(await scanToPdf([{ image: colour }]));
    const embedded = await imageOn(colourDoc, (await colourDoc.pages())[0]);
    is(
      String(embedded.image.dict.get('ColorSpace')?.name),
      'DeviceRGB',
      'a colour photograph keeps its three components',
    );

    // A JPEG is handed to /DCTDecode untouched: re-encoding a photograph that
    // arrived as a JPEG costs a generation of loss for nothing.
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x58, 0x03,
      0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
    ]);
    const photoDoc = await PdfDocument.load(await scanToPdf([{ jpeg }], { paper: 'letter' }));
    const passed = await imageOn(photoDoc, (await photoDoc.pages())[0]);
    is(String(passed.image.dict.get('Filter')?.name), 'DCTDecode', 'the JPEG is passed through');
    is(Number(passed.image.dict.get('Width')), 600, 'with its dimensions read from its own header');
    is(Number(passed.image.dict.get('Height')), 400, 'in both directions');
    is(passed.image.raw.length, jpeg.length, 'and the stream is exactly the original bytes');

    // A page may arrive as a function, which is how the capture dialog avoids
    // holding forty pages of samples at once: the engine resolves one, writes
    // it, and releases it before asking for the next.
    let asked = 0;
    const lazy = await PdfDocument.load(
      await scanToPdf([
        {
          image: () => {
            asked += 1;
            return scanPage(120, 160);
          },
        },
        {
          image: async () => {
            asked += 1;
            return scanPage(120, 160);
          },
        },
      ]),
    );
    is(asked, 2, 'each page given as a function is asked for exactly once');
    is((await lazy.pages()).length, 2, 'and both are written');

    let refused = '';
    try {
      await scanToPdf([]);
    } catch (err) {
      refused = err.message;
    }
    ok(refused.includes('no pages'), 'writing nothing is refused rather than written');

    refused = '';
    try {
      await scanToPdf([{ width: 0, height: 0 }]);
    } catch (err) {
      refused = err.message;
    }
    ok(refused.includes('dimensions'), 'a page with no dimensions is refused');
  }
}

// ---------------------------------------------------------------------------
// Office conversion: the archive, the picture, the model, the three writers
//
// What these can and cannot establish is worth being clear about. They check
// that the writers produce the parts, the relationships and the XML the
// formats require — which is **our reader agreeing with our writer**. A wrong
// namespace or a missing content-type override is consistent on both sides of
// our own code and still produces a file Word offers to repair.
//
// So the real check lives in `tests/office/verify.py`, which opens the three
// files with python-docx, python-pptx, openpyxl and Pillow. These are the fast
// ones that run on every commit; that one is the one that would catch a
// package nothing can open. Its README argues the case at length.
// ---------------------------------------------------------------------------

/**
 * Read a ZIP the way a reader does: from the central directory.
 *
 * Deliberately not from the local headers. `zip.js`'s own note explains that
 * an archive with perfect local headers and wrong central-directory offsets
 * opens as empty with no error, so the check has to use the record that
 * matters.
 */
async function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // The end-of-central-directory record, found by its signature from the back.
  let eocd = -1;
  for (let at = bytes.length - 22; at >= 0; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new Error('readZip: no end-of-central-directory record');

  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);

  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error('readZip: bad directory header');
    const method = view.getUint16(at + 10, true);
    const compressedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const offset = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));

    // The local header, whose own name length says where the data starts.
    const localNameLength = view.getUint16(offset + 26, true);
    const localExtraLength = view.getUint16(offset + 28, true);
    const start = offset + 30 + localNameLength + localExtraLength;
    const raw = bytes.subarray(start, start + compressedSize);

    const data = method === 8 ? await inflateRaw(raw) : raw;
    entries.set(name, { method, size, data, compressedSize });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function inflateRaw(bytes) {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const chunks = [];
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const partText = (entries, name) => new TextDecoder().decode(entries.get(name)?.data ?? new Uint8Array(0));

// --- The archive ---------------------------------------------------------
{
  const xmlish = new TextEncoder().encode(`<root>${'<item>value</item>'.repeat(300)}</root>`);

  const compressed = await makeCompressedZip([
    { name: 'big.xml', bytes: xmlish },
    { name: 'tiny.txt', bytes: new TextEncoder().encode('hi') },
    { name: 'photo.jpg', bytes: new Uint8Array(400).fill(9), store: true },
  ]);

  const entries = await readZip(compressed);
  is(entries.size, 3, 'a compressed archive holds its three entries');
  is(entries.get('big.xml').method, 8, 'XML is deflated');
  ok(entries.get('big.xml').compressedSize < xmlish.length / 4, 'to a fraction of its size');
  is(partText(entries, 'big.xml').startsWith('<root><item>'), true, 'and inflates to what went in');
  is(entries.get('big.xml').size, xmlish.length, 'with the original size recorded');

  // Below a block the deflate header costs more than it saves.
  is(entries.get('tiny.txt').method, 0, 'a tiny entry is stored instead');
  is(partText(entries, 'tiny.txt'), 'hi', 'and still reads back');

  // An entry that asks to be stored is stored, however compressible it is.
  is(entries.get('photo.jpg').method, 0, 'an entry marked store stays stored');
  is(entries.get('photo.jpg').data.length, 400, 'at its own length');

  // The stored writer is unchanged, which image export depends on.
  const stored = await readZip(makeZip([{ name: 'a.bin', bytes: new Uint8Array([1, 2, 3]) }]));
  is(stored.get('a.bin').method, 0, 'makeZip still stores');
  is(stored.get('a.bin').data.length, 3, 'and writes the bytes');
}

// --- The PNG writer -----------------------------------------------------
{
  const grey = new Uint8Array([0, 85, 170, 255]);
  const png = await encodePng({ width: 2, height: 2, data: grey, components: 1 });

  is([...png.subarray(0, 8)].join(','), '137,80,78,71,13,10,26,10', 'a PNG signature is written');
  const text = new TextDecoder('latin1').decode(png);
  ok(text.includes('IHDR'), 'with a header chunk');
  ok(text.includes('IDAT'), 'a data chunk');
  ok(text.includes('IEND'), 'and an end chunk');

  // IHDR carries the dimensions and the colour type, at a fixed offset.
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  is(view.getUint32(16), 2, 'the width is in the header');
  is(view.getUint32(20), 2, 'and the height');
  is(view.getUint8(24), 8, 'eight bits a sample');
  is(view.getUint8(25), 0, 'and colour type 0 for one component');

  const rgba = await encodePng({ width: 1, height: 1, data: new Uint8Array([1, 2, 3, 4]), components: 4 });
  is(new DataView(rgba.buffer, rgba.byteOffset).getUint8(25), 6, 'four components is colour type 6');

  const rgb = await encodePng({ width: 1, height: 1, data: new Uint8Array([1, 2, 3]), components: 3 });
  is(new DataView(rgb.buffer, rgb.byteOffset).getUint8(25), 2, 'three is colour type 2');

  await rejects(
    () => encodePng({ width: 2, height: 2, data: new Uint8Array(2), components: 1 }),
    'fewer samples',
    'too few samples is refused rather than written short',
  );
  await rejects(
    () => encodePng({ width: 1, height: 1, data: new Uint8Array(5), components: 5 }),
    'colour type',
    'five components is refused',
  );
}

// --- Reading a PDF image ------------------------------------------------
{
  /** A one-page document whose only image is the one given. */
  const withImage = async (dict, data) => {
    const objects = new Map();
    const catalog = new Ref(1, 0);
    const pages = new Ref(2, 0);
    const page = new Ref(3, 0);
    const contents = new Ref(4, 0);
    const image = new Ref(5, 0);

    objects.set(catalog.num, new Map([['Type', name('Catalog')], ['Pages', pages]]));
    objects.set(pages.num, new Map([['Type', name('Pages')], ['Kids', [page]], ['Count', 1]]));
    objects.set(page.num, new Map([
      ['Type', name('Page')],
      ['Parent', pages],
      ['MediaBox', [0, 0, 200, 200]],
      ['Resources', new Map([['XObject', new Map([['Im0', image]])]])],
      ['Contents', contents],
    ]));
    objects.set(contents.num, new PdfStream(new Map(), toBytes('q 100 0 0 100 10 10 cm /Im0 Do Q')));
    objects.set(image.num, new PdfStream(dict, data));
    return writeDocument(objects, new Map([['Root', catalog]]));
  };

  const convert = async (dict, data) => {
    const doc = await PdfDocument.load(await withImage(dict, data));
    const page = (await doc.pages())[0];
    const resources = await doc.resolve(page.dict.get('Resources'));
    const xobjects = await doc.resolve(resources.get('XObject'));
    return imageForExport(doc, await doc.resolve(xobjects.get('Im0')));
  };

  const imageDict = (extra) =>
    new Map([
      ['Type', name('XObject')],
      ['Subtype', name('Image')],
      ['BitsPerComponent', 8],
      ['Filter', name('FlateDecode')],
      ...extra,
    ]);

  const greyImage = await convert(
    imageDict([['Width', 2], ['Height', 2], ['ColorSpace', name('DeviceGray')]]),
    await deflate(new Uint8Array([0, 85, 170, 255])),
  );
  is(greyImage.kind, 'png', 'a deflated grey image becomes a PNG');
  is(greyImage.width, 2, 'at its own width');

  const rgbImage = await convert(
    imageDict([['Width', 2], ['Height', 1], ['ColorSpace', name('DeviceRGB')]]),
    await deflate(new Uint8Array([255, 0, 0, 0, 0, 255])),
  );
  is(rgbImage.kind, 'png', 'and so does an RGB one');

  // Four bits a sample, three samples a row: the row is padded to two bytes,
  // which is the detail that shears an image diagonally when it is missed.
  const narrow = await convert(
    imageDict([
      ['Width', 3], ['Height', 2], ['BitsPerComponent', 4], ['ColorSpace', name('DeviceGray')],
    ]),
    await deflate(new Uint8Array([0x0f, 0x00, 0xf0, 0xf0])),
  );
  is(narrow.kind, 'png', 'a four-bit image is expanded, padding and all');

  const indexed = await convert(
    imageDict([
      ['Width', 2], ['Height', 1], ['BitsPerComponent', 1],
      ['ColorSpace', [name('Indexed'), name('DeviceRGB'), 1, new PdfString(new Uint8Array([255, 0, 0, 0, 0, 255]), true)]],
    ]),
    await deflate(new Uint8Array([0b01000000])),
  );
  is(indexed.kind, 'png', 'an indexed palette is looked up');

  const cmyk = await convert(
    imageDict([['Width', 2], ['Height', 1], ['ColorSpace', name('DeviceCMYK')]]),
    await deflate(new Uint8Array([0, 255, 255, 0, 255, 0, 255, 0])),
  );
  is(cmyk.kind, 'png', 'CMYK is converted to RGB');

  const mask = await convert(
    new Map([
      ['Type', name('XObject')], ['Subtype', name('Image')], ['Width', 2], ['Height', 1],
      ['BitsPerComponent', 1], ['ImageMask', true], ['Filter', name('FlateDecode')],
    ]),
    await deflate(new Uint8Array([0b10000000])),
  );
  is(mask.kind, 'png', 'a stencil mask becomes black on white');

  // A JPEG is handed over untouched: re-encoding costs a generation of loss.
  const jpegBytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x02, 0x03,
    0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
  ]);
  const jpeg = await convert(
    new Map([
      ['Type', name('XObject')], ['Subtype', name('Image')], ['Width', 2], ['Height', 2],
      ['BitsPerComponent', 8], ['ColorSpace', name('DeviceRGB')], ['Filter', name('DCTDecode')],
    ]),
    jpegBytes,
  );
  is(jpeg.kind, 'jpeg', 'a JPEG stays a JPEG');
  is(jpeg.bytes.length, jpegBytes.length, 'with its own bytes');

  // The refusals, each with the reason the interface shows.
  for (const [filter, reason] of [
    ['JPXDecode', 'jpeg2000'],
    ['CCITTFaxDecode', 'fax'],
    ['JBIG2Decode', 'jbig2'],
  ]) {
    const refused = await convert(
      new Map([
        ['Type', name('XObject')], ['Subtype', name('Image')], ['Width', 2], ['Height', 2],
        ['BitsPerComponent', 8], ['ColorSpace', name('DeviceRGB')], ['Filter', name(filter)],
      ]),
      new Uint8Array([1, 2, 3, 4]),
    );
    is(refused.kind, 'unsupported', `${filter} is refused`);
    is(refused.reason, reason, 'with the reason named');
  }
}

// --- The page model -----------------------------------------------------
{
  /** A report page, with one of everything the model has to recognise. */
  const makeReport = async () => {
    const doc = await PDFDocument.create();
    const helv = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const times = await doc.embedFont(StandardFonts.TimesRomanItalic);

    const page = doc.addPage([595, 842]);
    page.drawText('Quarterly Report', { x: 72, y: 770, size: 24, font: bold });
    page.drawText('The quarter closed ahead of plan, with revenue', { x: 72, y: 700, size: 11, font: helv });
    page.drawText('up eleven per cent on the year.', { x: 72, y: 686, size: 11, font: helv });
    page.drawText('• First point', { x: 72, y: 650, size: 11, font: helv });
    page.drawText('1. Step one', { x: 72, y: 620, size: 11, font: helv });
    page.drawText('An aside', { x: 140, y: 580, size: 11, font: times, color: rgb(0.2, 0.2, 0.2) });

    const second = doc.addPage([595, 842]);
    second.drawText('A page that is only a title', { x: 72, y: 770, size: 24, font: bold });

    return new Uint8Array(await doc.save());
  };

  const doc = await PdfDocument.load(await makeReport());
  const model = await documentModel(doc);
  const first = model.pages[0];

  near(first.width, 595, 'the page keeps its width', 1);
  near(first.height, 842, 'and its height', 1);
  is(model.textless, false, 'a page with words is not called a scan');
  is(model.bodySize, 11, 'the body size is the size most of the text is set in');

  const heading = first.lines[0];
  is(heading.text, 'Quarterly Report', 'the first line is the heading');
  near(heading.x, 72, 'measured from the left', 1);
  // Top-left origin, which is the opposite of PDF user space on both counts.
  near(heading.y, 842 - 770 - 24 * 0.96, 'and from the top', 8);
  is(heading.bold, true, 'bold is recognised from the font name');
  is(heading.font, 'Arial', 'and Helvetica is named as a font a reader will have');

  const body = first.paragraphs.find((p) => p.text.startsWith('The quarter'));
  is(body.lines.length, 2, 'two lines of one sentence are one paragraph');
  ok(body.text.includes('eleven per cent'), 'holding both of them');
  is(body.style, 'Body', 'and it is body text');
  is(first.paragraphs[0].style, 'Heading1', 'while the big line is a heading');

  const bullet = first.paragraphs.find((p) => p.list === 'bullet');
  is(bullet.text, 'First point', 'a bullet is a list item without its marker');
  is(bullet.lines[0].runs[0].text, 'First point', 'and the marker is off the run as well');
  const numbered = first.paragraphs.find((p) => p.list === 'number');
  is(numbered.text, 'Step one', 'a numbered item likewise');

  const aside = first.lines.find((line) => line.text === 'An aside');
  is(aside.italic, true, 'italic is recognised');
  is(aside.font, 'Times New Roman', 'with its own family');
  is(aside.color, '#333333', 'and its colour');

  // The document-wide body size is what makes this a heading: measured on its
  // own page, a page holding one line compares that line against itself.
  is(model.pages[1].paragraphs[0].style, 'Heading1', 'a page that is only a title still has a heading');

  // Building paragraphs twice must not change them, because `documentModel`
  // does exactly that once it knows the body size.
  const again = await documentModel(await PdfDocument.load(await makeReport()));
  is(
    again.pages[0].paragraphs.filter((p) => p.list).length,
    2,
    'the lists survive being built a second time',
  );
}

// --- The three writers ---------------------------------------------------
{
  const makeDocument = async () => {
    const doc = await PDFDocument.create();
    const helv = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const page = doc.addPage([595, 842]);
    page.drawText('Title here', { x: 72, y: 770, size: 24, font: bold });
    page.drawText('Some body text on the page.', { x: 72, y: 700, size: 11, font: helv });
    page.drawText('• A list item', { x: 72, y: 660, size: 11, font: helv });
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAACBBdaHAAAADklEQVR42mP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    );
    page.drawImage(await doc.embedPng(png), { x: 72, y: 500, width: 100, height: 80 });
    doc.addPage([595, 842]).drawText('Second page', { x: 72, y: 770, size: 12, font: helv });
    return new Uint8Array(await doc.save());
  };

  const source = await makeDocument();

  // --- Word --------------------------------------------------------------
  {
    const { bytes, summary } = await pdfToDocx(await PdfDocument.load(source), { title: 'Report' });
    const entries = await readZip(bytes);

    for (const required of [
      '[Content_Types].xml',
      '_rels/.rels',
      'word/document.xml',
      'word/_rels/document.xml.rels',
      'word/styles.xml',
      'word/numbering.xml',
      'docProps/core.xml',
    ]) {
      ok(entries.has(required), `the .docx has ${required}`);
    }

    const types = partText(entries, '[Content_Types].xml');
    ok(types.includes('wordprocessingml.document.main+xml'), 'the document part declares its type');
    ok(types.includes('Extension="png"'), 'and the picture extension is declared');

    const document = partText(entries, 'word/document.xml');
    ok(document.includes('<w:pStyle w:val="Heading1"/>'), 'the title is a heading');
    ok(document.includes('Some body text on the page.'), 'the body text is there');
    ok(document.includes('<w:numPr>'), 'the list item is a list');
    ok(!document.includes('• A list item'), 'without the marker in the words');
    ok(document.includes('<w:br w:type="page"/>'), 'and the pages are separated by a break');
    ok(document.includes('<wp:inline'), 'the picture is inline');
    ok(document.includes('<w:pgSz w:w="11900"'), 'the page size is written in twips');

    const rels = partText(entries, 'word/_rels/document.xml.rels');
    ok(rels.includes('media/image1.png'), 'the picture is related by filename');
    ok(entries.has('word/media/image1.png'), 'and the file is in the package');

    is(summary.pages, 2, 'the summary counts the pages');
    is(summary.pictures, 1, 'and the picture');
    ok(summary.paragraphs >= 4, 'and the paragraphs');
  }

  // --- PowerPoint --------------------------------------------------------
  {
    const { bytes, summary } = await pdfToPptx(await PdfDocument.load(source), { title: 'Deck' });
    const entries = await readZip(bytes);

    for (const required of [
      '[Content_Types].xml',
      'ppt/presentation.xml',
      'ppt/_rels/presentation.xml.rels',
      'ppt/slideMasters/slideMaster1.xml',
      'ppt/slideLayouts/slideLayout1.xml',
      'ppt/theme/theme1.xml',
      'ppt/slides/slide1.xml',
      'ppt/slides/slide2.xml',
      'ppt/slides/_rels/slide1.xml.rels',
    ]) {
      ok(entries.has(required), `the .pptx has ${required}`);
    }

    const presentation = partText(entries, 'ppt/presentation.xml');
    // 595pt x 842pt in EMU, which is what a reader sizes the slide from.
    ok(presentation.includes('cx="7556500"'), 'the slide is the page’s width in EMU');
    ok(presentation.includes('<p:sldId id="256"'), 'slide ids start where PowerPoint starts them');

    const slide = partText(entries, 'ppt/slides/slide1.xml');
    ok(slide.includes('<p:sp>'), 'the slide has shapes');
    ok(slide.includes('Title here'), 'with the words on it');
    ok(slide.includes('b="1"'), 'bold is carried on the run');
    ok(slide.includes('<a:latin typeface="Arial"/>'), 'and so is the font');
    ok(slide.includes('<p:pic>'), 'the picture is a picture shape');
    ok(slide.includes('wrap="none"'), 'and the text boxes do not re-wrap');

    const masterRels = partText(entries, 'ppt/slideMasters/_rels/slideMaster1.xml.rels');
    ok(masterRels.includes('slideLayout1.xml'), 'the master points at its layout');
    ok(masterRels.includes('theme1.xml'), 'and at the theme, which it must have');

    is(summary.slides, 2, 'the summary counts the slides');
    is(summary.pictures, 1, 'and the picture');
  }

  // --- Excel -------------------------------------------------------------
  {
    const { bytes, summary } = await pdfToXlsx(await PdfDocument.load(source), { title: 'Sheet' });
    const entries = await readZip(bytes);

    for (const required of [
      '[Content_Types].xml',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/worksheets/sheet1.xml',
      'xl/worksheets/sheet2.xml',
    ]) {
      ok(entries.has(required), `the .xlsx has ${required}`);
    }

    const workbook = partText(entries, 'xl/workbook.xml');
    ok(workbook.includes('name="Page 1"'), 'the sheets are named after the pages');

    const sheet = partText(entries, 'xl/worksheets/sheet1.xml');
    ok(sheet.includes('t="inlineStr"'), 'text cells are inline strings');
    ok(sheet.includes('Some body text on the page.'), 'and hold the page’s words');

    is(summary.sheets, 2, 'the summary counts the sheets');
    ok(summary.pagesWithoutTable.includes(1), 'and reports that this page is not a table');
  }
}

// --- Reading a cell as a number -----------------------------------------
{
  const reads = (text) => {
    const result = asNumber(text);
    return result ? result.value : null;
  };

  is(reads('12'), 12, 'a plain integer');
  is(reads('4.50'), 4.5, 'a decimal');
  is(reads('1,234,567.89'), 1234567.89, 'thousands separators');
  is(reads('$4.50'), 4.5, 'a currency symbol');
  is(reads('£9.99'), 9.99, 'in any of the usual currencies');
  is(reads('USD 42'), 42, 'or as a code');
  is(reads('-7.5'), -7.5, 'a minus sign');
  is(reads('($5.00)'), -5, 'an accounting negative, symbol inside the brackets');
  is(reads('(1,234)'), -1234, 'and with separators');
  // A per-cent format multiplies by a hundred to display, so 20% is 0.2.
  is(reads('20%'), 0.2, 'a per cent is stored as its fraction');
  is(reads('(20%)'), -0.2, 'including a negative one');

  // The refusals, which matter more: each of these converted is data loss.
  is(reads('00123'), null, 'a leading zero is an identifier, not a number');
  is(reads('1234567890123456'), null, 'sixteen digits would be rounded, so it stays text');
  is(reads('3-4'), null, 'a range is not a number');
  is(reads('N/A'), null, 'and neither is a word');
  is(reads(''), null, 'nor nothing at all');

  is(asNumber('$4.50').style, 2, 'currency gets the currency format');
  is(asNumber('20%').style, 3, 'a per cent gets the per-cent format');
  is(asNumber('1,234').style, 1, 'and a grouped number keeps its separators');

  is(columnName(0), 'A', 'column A');
  is(columnName(25), 'Z', 'column Z');
  is(columnName(26), 'AA', 'and the one after it');
}

// --- Finding a table ----------------------------------------------------
{
  /** Lines laid out as a grid, as the model would report them. */
  const grid = [];
  const columns = [60, 200, 320, 440];
  for (let row = 0; row < 6; row += 1) {
    for (const [index, x] of columns.entries()) {
      grid.push({
        text: `r${row}c${index}`,
        x,
        y: 100 + row * 18,
        width: 60,
        height: 13,
        size: 11,
        runs: [],
      });
    }
  }

  const found = findTable(grid);
  is(found.columns, 4, 'four aligned columns are found');
  is(found.rows.length, 6, 'and six rows');
  ok(found.confidence > 0.9, `with high confidence (${found.confidence.toFixed(2)})`);
  is(found.rows[0][0], 'r0c0', 'the first cell is where it was');
  is(found.rows[5][3], 'r5c3', 'and so is the last');

  // Prose: one column, no row structure. Reported as not a table rather than
  // converted into a column of sentences.
  const prose = Array.from({ length: 8 }, (_, index) => ({
    text: `A sentence that runs across the page, number ${index}.`,
    x: 72,
    y: 100 + index * 16,
    width: 400,
    height: 13,
    size: 11,
    runs: [],
  }));
  ok(findTable(prose).confidence < 0.45, 'a page of prose is not called a table');

  is(findTable([]).confidence, 0, 'an empty page has no table');
  is(findTable(grid.slice(0, 2)).confidence, 0, 'and neither does a page with two lines on it');
}

// ---------------------------------------------------------------------------
// OCR: the text layer
//
// The recognising needs a browser — a worker, WebAssembly and a canvas — and
// is checked there. What is checked here is the half that decides whether the
// result is any good: **where the words go**. A text layer whose words are
// near the ink rather than on it makes selection and copying feel broken, and
// that is pure arithmetic over boxes, so it is tested here where a coordinate
// is a number rather than a screenshot.
// ---------------------------------------------------------------------------

{
  /** A blank page, standing in for a scan: a picture with no text of its own. */
  const blankPage = async (size = [595, 842], rotate = 0) => {
    const doc = await PDFDocument.create();
    const page = doc.addPage(size);
    if (rotate) page.setRotation({ type: 'degrees', angle: rotate });
    return new Uint8Array(await doc.save());
  };

  /** A word box as the engine reports it: pixels of the rendered bitmap. */
  const atPixels = (text, x0, y0, x1, y1, confidence = 90) => ({
    text,
    confidence,
    bbox: { x0, y0, x1, y1 },
  });

  /** One point is this many pixels at the resolution the pages are read at. */
  const px = OCR_DPI / 72;

  const runsOf = async (bytes, index = 0) => {
    const doc = await PdfDocument.load(bytes);
    const page = (await doc.pages())[index];
    return (await extractText(doc, page)).runs;
  };

  // --- One word, read back where it was put ------------------------------
  {
    const { bytes, summary } = await addTextLayer(await blankPage(), [
      { index: 0, words: [atPixels('Invoice', 72 * px, 36 * px, 172 * px, 54 * px)] },
    ]);

    is(summary.words, 1, 'the word is counted');
    is(summary.pagesWithText, 1, 'and the page it went on');
    is(summary.confidence, 90, 'with the confidence it came with');

    const runs = await runsOf(bytes);
    is(runs.length, 1, 'the word is in the file');
    is(runs[0].text, 'Invoice', 'as the word it was');

    // The box ran from 72pt across and 36pt to 54pt down an 842pt page.
    near(runs[0].x, 72, 'at the left edge of its box', 1.5);
    near(runs[0].y, 842 - 54 + 18 * 0.2, 'on the baseline the box implies', 2);
    // Stretched to the box: this is what makes a selection rectangle line up
    // with the letters instead of ending halfway along them.
    near(runs[0].width, 100, 'and stretched to the width of its box', 6);
  }

  // --- Invisible, and still selectable -----------------------------------
  {
    const { bytes } = await addTextLayer(await blankPage(), [
      { index: 0, words: [atPixels('Hidden', 100 * px, 100 * px, 200 * px, 120 * px)] },
    ]);
    const runs = await runsOf(bytes);
    is(runs[0].renderMode, 3, 'the layer is written in render mode 3');
    is(runs[0].visible, false, 'which draws nothing at all');
  }

  // --- A rotated page ----------------------------------------------------
  {
    // The boxes are measured on the *rendered* page, which is landscape once
    // the rotation is applied — so the conversion has to go through the
    // display frame rather than straight into user space.
    const { bytes, summary } = await addTextLayer(await blankPage([595, 842], 90), [
      { index: 0, words: [atPixels('Sideways', 100 * px, 50 * px, 220 * px, 70 * px)] },
    ]);
    is(summary.words, 1, 'a word is written on a rotated page');

    const runs = await runsOf(bytes);
    is(runs[0].text, 'Sideways', 'and comes back out of it');
    ok(
      runs[0].x >= 0 && runs[0].x <= 595 && runs[0].y >= 0 && runs[0].y <= 842,
      `on the page rather than off it (${runs[0].x.toFixed(0)}, ${runs[0].y.toFixed(0)})`,
    );
  }

  // --- What it will not write --------------------------------------------
  {
    const { summary } = await addTextLayer(await blankPage(), [
      {
        index: 0,
        words: [
          atPixels('plain', 10 * px, 10 * px, 60 * px, 24 * px),
          // Devanagari cannot be written with a standard-14 font in WinAnsi.
          atPixels('हिंदी', 10 * px, 30 * px, 60 * px, 44 * px),
          atPixels('', 10 * px, 50 * px, 60 * px, 64 * px),
          atPixels('   ', 10 * px, 70 * px, 60 * px, 84 * px),
        ],
      },
    ]);
    is(summary.words, 1, 'the writable word is written');
    // Counted rather than mangled: the same rule the text editor follows.
    is(summary.unwritable, 1, 'and the one in another script is counted, not written wrong');
  }

  // --- Only the pages that were read -------------------------------------
  {
    const doc = await PDFDocument.create();
    for (const _ of [1, 2, 3]) doc.addPage([595, 842]);
    const source = new Uint8Array(await doc.save());

    const { bytes, summary } = await addTextLayer(source, [
      { index: 0, words: [atPixels('first', 20 * px, 20 * px, 80 * px, 34 * px)] },
      { index: 2, words: [atPixels('third', 20 * px, 20 * px, 80 * px, 34 * px)] },
    ]);
    is(summary.pagesWithText, 2, 'two pages get a layer');

    const reopened = await PdfDocument.load(bytes);
    is((await reopened.pages()).length, 3, 'and the document keeps all three');
    is((await runsOf(bytes, 1)).length, 0, 'the page nobody read has no text');
    is((await runsOf(bytes, 2))[0].text, 'third', 'while the third has its own');
  }

  // --- Reading whichever shape the engine reports -------------------------
  //
  // tesseract.js has moved the word list between releases, and in the version
  // vendored here `data.words` does not exist at all — the boxes are nested
  // inside `data.blocks`. Reading both shapes is four lines and removes a
  // whole class of upgrade breakage.
  {
    is(wordsOf({ words: [{ text: 'a' }] }).length, 1, 'a flat word list is read');
    is(
      wordsOf({
        blocks: [{ paragraphs: [{ lines: [{ words: [{ text: 'a' }, { text: 'b' }] }] }] }],
      }).length,
      2,
      'and a nested one',
    );
    is(wordsOf(null).length, 0, 'nothing at all is no words');
    is(wordsOf({}).length, 0, 'and an empty result likewise');
    is(wordsOf({ blocks: [] }).length, 0, 'as is a result with no blocks');
  }

  // --- The engine's own requirements -------------------------------------
  {
    is(typeof ocrSupported(), 'boolean', 'support is a question with a yes-or-no answer');
    // Node has no Worker, so this is the refusing branch — which is the one
    // that matters: the interface has to be able to say "not in this browser"
    // rather than download seven megabytes and fail.
    is(ocrSupported(), false, 'and in Node the answer is no, because there is no Worker');

    ok(OCR_PATHS.library.includes('/assets/vendor/tesseract/'), 'the engine is served from this origin');
    ok(!OCR_PATHS.core.includes('cdn'), 'and so is its WebAssembly, which a CDN could not provide');
    ok(!/\/$/.test(OCR_PATHS.language), 'the language path has no trailing slash, which would double it');
    ok(OCR_DOWNLOAD_MB > 1, 'the download size is stated so the interface can quote it');
  }
}

// ---------------------------------------------------------------------------
// PDF/A: the archive copy
//
// Three things are checked here and one is not. The colour profile, the font
// programs and the conversion's own arithmetic are all pure functions of
// bytes, so they are checked properly. Whether the **result passes a
// validator** is not something this suite can answer: that needs veraPDF, and
// the panel says so rather than implying otherwise.
// ---------------------------------------------------------------------------

{
  /** In Node the vendored font programs come off the disk. */
  const loadProgram = async (file) =>
    new Uint8Array(await readFile(path.join(ROOT, 'assets', 'vendor', 'pdfjs', 'standard_fonts', file)));

  // --- The colour profile -------------------------------------------------
  //
  // Written by hand rather than shipped as somebody else's file, so the
  // structure is ours to get wrong. `tests/office/verify.py` opens it with
  // LittleCMS, which is the check that matters; these are the ones that can
  // run on every commit.
  {
    const profile = srgbProfile();
    const view = new DataView(profile.buffer, profile.byteOffset, profile.byteLength);
    const signature = (at) => latin1(profile.subarray(at, at + 4));

    is(view.getUint32(0), profile.length, 'the profile declares its own length');
    is(signature(36), 'acsp', 'and carries the ICC signature a reader looks for');
    is(signature(12), 'mntr', 'it is a display profile');
    is(signature(16), 'RGB ', 'in RGB');
    is(signature(20), 'XYZ ', 'connecting through XYZ');
    // Version 2 rather than 4: part 2 of PDF/A accepts both, part 1 only 2,
    // and there is nothing in here that needs 4.
    is(view.getUint32(8) >>> 16, 0x0210, 'at version 2.1');

    const tagCount = view.getUint32(128);
    is(tagCount, 9, 'nine tags are written');
    const tags = [];
    for (let i = 0; i < tagCount; i += 1) tags.push(signature(132 + i * 12));
    for (const required of ['desc', 'cprt', 'wtpt', 'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC']) {
      ok(tags.includes(required), `including ${required}, which is required`);
    }

    // All three tone curves point at one copy of the data: the format allows
    // it and it saves four kilobytes of identical numbers.
    const offsetOf = (tag) => view.getUint32(132 + tags.indexOf(tag) * 12 + 4);
    is(offsetOf('gTRC'), offsetOf('rTRC'), 'the three curves share their data');
    is(offsetOf('bTRC'), offsetOf('rTRC'), 'all of them');

    // The curve is sRGB's own transfer function, not a plain gamma. At the
    // second sample the two differ by a factor of three, which is the part
    // that shows as banding in dark areas.
    const curveAt = offsetOf('rTRC');
    is(latin1(profile.subarray(curveAt, curveAt + 4)), 'curv', 'the curve tag is a curve');
    is(view.getUint32(curveAt + 8), 1024, 'sampled at 1024 points');
    is(view.getUint16(curveAt + 12), 0, 'starting at black');
    is(view.getUint16(curveAt + 12 + 2 * 1023), 65535, 'ending at white');
    near(view.getUint16(curveAt + 14), 5, 'with the linear segment near black', 1);

    ok(SRGB_IDENTIFIER.includes('61966'), 'the identifier names the standard');
  }

  // --- Choosing a substitute ---------------------------------------------
  {
    is(substituteFor('Helvetica').name, 'LiberationSans', 'Helvetica is substituted by Liberation Sans');
    is(substituteFor('Helvetica-Bold').name, 'LiberationSans-Bold', 'and the bold by the bold');
    is(substituteFor('Arial,BoldItalic').name, 'LiberationSans-BoldItalic', 'however the name is spelt');
    is(substituteFor('Times-Roman').name, 'FoxitSerif', 'Times is substituted by a serif');
    is(substituteFor('Times-BoldItalic').name, 'FoxitSerif-BoldItalic', 'in the matching style');
    is(substituteFor('Courier').name, 'FoxitFixed', 'Courier by a fixed-pitch face');
    is(substituteFor('Symbol').name, 'FoxitSymbol', 'Symbol by Symbol');
    is(substituteFor('ZapfDingbats').name, 'FoxitDingbats', 'and Dingbats by Dingbats');
    is(substituteFor('ABCDEF+Arial').name, 'LiberationSans', 'a subset tag is ignored');
    is(substituteFor('').name, 'LiberationSans', 'and an unnamed font gets the sans default');

    is(substituteFor('Courier').kind, 'cff', 'the Foxit faces are CFF programs');
    is(substituteFor('Helvetica').kind, 'truetype', 'and Liberation Sans is TrueType');

    // Style asked for explicitly, which is what a descriptor's flags do.
    is(substituteFor('Helvetica', { bold: true }).name, 'LiberationSans-Bold', 'the flags are honoured');
    is(substituteFor('Helvetica', { italic: true }).name, 'LiberationSans-Italic', 'for slope as well');
  }

  // --- Reading a font program's own metrics -------------------------------
  {
    const sans = await loadProgram('LiberationSans-Regular.ttf');
    const metrics = truetypeMetrics(sans);

    // Taken from the font rather than assumed: every one of these numbers
    // goes into a descriptor a validator compares against the program.
    is(metrics.unitsPerEm, 2048, 'the units per em are read');
    ok(metrics.ascent > 700 && metrics.ascent < 1100, `the ascent is sane (${metrics.ascent})`);
    ok(metrics.descent < 0, `the descent is negative (${metrics.descent})`);
    ok(metrics.capHeight > 500 && metrics.capHeight < 900, `the cap height is sane (${metrics.capHeight})`);
    is(metrics.bbox.length, 4, 'the bounding box has four numbers');
    ok(metrics.bbox[0] < 0 && metrics.bbox[2] > 0, 'spanning the origin');
    is(metrics.italicAngle, 0, 'and the upright face has no slope');

    const italic = truetypeMetrics(await loadProgram('LiberationSans-Italic.ttf'));
    ok(italic.italicAngle < 0, `while the italic does (${italic.italicAngle})`);

    const bold = truetypeMetrics(await loadProgram('LiberationSans-Bold.ttf'));
    ok(bold.stemV > metrics.stemV, 'the bold face reports a heavier stem');
  }

  // --- Recognising what a font program actually is ------------------------
  //
  // By its first bytes, not its name. Every Foxit substitute pdf.js ships is
  // called `.pfb` — the extension for a wrapped Type 1 program — and every
  // one of them is a bare CFF. Embedded as Type 1, a CFF draws nothing at
  // all, with no error anywhere: exactly the kind of failure a file extension
  // talks you into.
  {
    is(programKind(await loadProgram('FoxitSerif.pfb')), 'cff', 'a .pfb that is really CFF is read as CFF');
    is(programKind(await loadProgram('FoxitSymbol.pfb')), 'cff', 'all of them are');
    is(
      programKind(await loadProgram('LiberationSans-Regular.ttf')),
      'truetype',
      'and a TrueType program as TrueType',
    );
    is(programKind(toBytes('%!PS-AdobeFont')), 'type1', 'a real PostScript program is Type 1');
    is(programKind(new Uint8Array([0x80, 1, 0, 0, 0, 0])), 'type1', 'as is a PFB-wrapped one');
    is(programKind(toBytes('OTTO')), 'opentype-cff', 'an OpenType/CFF wrapper is recognised');
    is(programKind(new Uint8Array([1, 2, 3])), 'unknown', 'and nonsense is refused rather than guessed');
  }

  // --- Reading a CFF program's metrics -----------------------------------
  {
    const serif = cffMetrics(await loadProgram('FoxitSerif.pfb'));
    is(serif.bbox.length, 4, 'the bounding box is read from the program');
    ok(serif.bbox[0] < 0 && serif.bbox[2] > 500, `spanning the origin (${serif.bbox})`);
    is(serif.italicAngle, 0, 'the upright face has no slope');
    ok(serif.ascent > 0 && serif.descent < 0, 'the ascent is up and the descent down');

    // The italic face has to report its slope, or every reader that
    // synthesises an oblique will double it.
    const italic = cffMetrics(await loadProgram('FoxitSerifItalic.pfb'));
    ok(italic.italicAngle < 0, `the italic face reports its slope (${italic.italicAngle})`);

    const symbol = cffMetrics(await loadProgram('FoxitSymbol.pfb'));
    ok(symbol.bbox[3] > 900, `a symbol face has its own taller box (${symbol.bbox})`);

    // A program it cannot parse still yields a usable descriptor: refusing to
    // embed a font that would have rendered is the worse failure.
    const nonsense = cffMetrics(new Uint8Array([1, 0, 4, 2, 9, 9, 9]));
    is(nonsense.bbox.length, 4, 'an unreadable program still gets a sane box');
  }

  // --- The flags ----------------------------------------------------------
  {
    // Bit 3 (symbolic) and bit 6 (non-symbolic) are mutually exclusive, and a
    // font claiming both is rejected outright.
    is(descriptorFlags({}) & 32, 32, 'a text font is marked non-symbolic');
    is(descriptorFlags({}) & 4, 0, 'and not symbolic');
    is(descriptorFlags({ symbolic: true }) & 4, 4, 'a symbol font is marked symbolic');
    is(descriptorFlags({ symbolic: true }) & 32, 0, 'and not non-symbolic');
    is(descriptorFlags({ fixedPitch: true }) & 1, 1, 'fixed pitch is bit one');
    is(descriptorFlags({ serif: true }) & 2, 2, 'serif is bit two');
    is(descriptorFlags({ italic: true }) & 64, 64, 'and italic is bit seven');
  }

  // --- The conversion -----------------------------------------------------
  {
    const doc = await PDFDocument.create();
    const helv = await doc.embedFont(StandardFonts.Helvetica);
    const times = await doc.embedFont(StandardFonts.TimesRoman);
    const page = doc.addPage([595, 842]);
    page.drawText('Sans', { x: 60, y: 760, size: 18, font: helv });
    page.drawText('Serif', { x: 60, y: 730, size: 18, font: times });
    doc.setTitle('Annual report');
    doc.setAuthor('A Person');
    const source = new Uint8Array(await doc.save());

    const { bytes, report } = await toPdfA(source, { load: loadProgram });

    is(report.part, 2, 'it writes part 2');
    is(report.conformance, 'B', 'at level B');
    is(report.fontsEmbedded.length, 2, 'both named fonts were embedded');
    is(report.fontsUnfixable.length, 0, 'and nothing was left unfixable');
    is(report.conformant, true, 'so it claims conformance');

    const out = await PdfDocument.load(bytes);
    const outPage = (await out.pages())[0];
    const fonts = await out.resolve((await out.resolve(outPage.dict.get('Resources'))).get('Font'));

    let embedded = 0;
    for (const ref of fonts.values()) {
      const font = await out.resolve(ref);
      const descriptor = await out.resolve(font.get('FontDescriptor'));
      // All three keys: a TrueType program goes in /FontFile2 and a CFF in
      // /FontFile3, so looking at one of them finds half the fonts.
      let program = null;
      for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
        const value = await out.resolve(descriptor?.get(key));
        if (value instanceof PdfStream) program = value;
      }
      if (program) embedded += 1;

      // The dictionary has to describe the program that is in it: a /Type1
      // dictionary holding a TrueType program is not a thing, and a name that
      // disagrees with the embedded font is what a validator looks for.
      const subtype = String((await out.resolve(font.get('Subtype')))?.name);
      const hasTrueType = Boolean(await out.resolve(descriptor?.get('FontFile2')));
      is(subtype, hasTrueType ? 'TrueType' : 'Type1', 'the subtype matches the program');

      // A CFF has to say which flavour it is, or a reader cannot tell a bare
      // one from an OpenType wrapper.
      const cff = await out.resolve(descriptor?.get('FontFile3'));
      if (cff instanceof PdfStream) {
        is(String((await out.resolve(cff.dict.get('Subtype')))?.name), 'Type1C',
          'a bare CFF is marked Type1C');
      }
      is(
        String((await out.resolve(font.get('BaseFont')))?.name),
        String((await out.resolve(descriptor?.get('FontName')))?.name),
        'and the name matches the descriptor',
      );
      ok(font.has('Widths'), 'the widths the document relied on are written out');
      is(Number(await out.resolve(font.get('FirstChar'))), 32, 'from the first printable code');
    }
    is(embedded, 2, 'every font in the output carries a program');

    const catalog = await out.catalog();

    // --- The output intent -----------------------------------------------
    const intents = await out.resolve(catalog.get('OutputIntents'));
    ok(Array.isArray(intents) && intents.length === 1, 'one output intent is written');
    const intent = await out.resolve(intents[0]);
    is(String((await out.resolve(intent.get('S')))?.name), 'GTS_PDFA1',
      'with the subtype every part of PDF/A uses, historical name and all');
    const profile = await out.resolve(intent.get('DestOutputProfile'));
    ok(profile instanceof PdfStream, 'carrying an embedded profile');
    is(Number(await out.resolve(profile.dict.get('N'))), 3, 'of three components');
    is(latin1((await out.decodeStream(profile)).subarray(36, 40)), 'acsp',
      'which really is an ICC profile');

    // --- The metadata -----------------------------------------------------
    const metadata = await out.resolve(catalog.get('Metadata'));
    ok(metadata instanceof PdfStream, 'an XMP packet is attached');
    ok(!metadata.dict.has('Filter'), 'uncompressed, as the format requires');
    const xmp = latin1(await out.decodeStream(metadata));
    ok(xmp.includes('<pdfaid:part>2</pdfaid:part>'), 'declaring the part');
    ok(xmp.includes('<pdfaid:conformance>B</pdfaid:conformance>'), 'and the level');
    // The packet and /Info have to agree; a title in one and another in the
    // other is a conformance failure.
    ok(xmp.includes('Annual report'), 'with the title the document carries');
    ok(xmp.includes('A Person'), 'and its author');
    ok(xmp.includes('xpacket'), 'wrapped as a packet');

    // --- The trailer ------------------------------------------------------
    const id = out.trailer.get('ID');
    ok(Array.isArray(id) && id.length === 2, 'a document identifier is written');
    is(id[0].bytes.length, 16, 'as sixteen bytes');
    is(latin1(id[0].bytes), latin1(id[1].bytes),
      'both halves the same, which is what a first save means');
  }

  // --- What it takes out --------------------------------------------------
  //
  // Built by hand: pdf-lib will not write a script or a launch action, and
  // these removals are the ones that matter most — an archive cannot depend
  // on code running.
  {
    const objects = new Map();
    const catalogRef = new Ref(1, 0);
    const pagesRef = new Ref(2, 0);
    const pageRef = new Ref(3, 0);
    const contentsRef = new Ref(4, 0);
    const scriptRef = new Ref(5, 0);
    const annotRef = new Ref(6, 0);

    objects.set(
      catalogRef.num,
      new Map([
        ['Type', name('Catalog')],
        ['Pages', pagesRef],
        ['OpenAction', new Map([['S', name('JavaScript')], ['JS', new PdfString(toBytes('app.alert(1)'))]])],
        ['AA', new Map([['WC', new Map([['S', name('JavaScript')]])]])],
        [
          'Names',
          new Map([
            ['JavaScript', scriptRef],
            ['EmbeddedFiles', scriptRef],
          ]),
        ],
      ]),
    );
    objects.set(pagesRef.num, new Map([['Type', name('Pages')], ['Kids', [pageRef]], ['Count', 1]]));
    objects.set(
      pageRef.num,
      new Map([
        ['Type', name('Page')],
        ['Parent', pagesRef],
        ['MediaBox', [0, 0, 300, 300]],
        ['Resources', new Map()],
        ['Contents', contentsRef],
        ['AA', new Map([['O', new Map([['S', name('JavaScript')]])]])],
        ['Annots', [annotRef]],
      ]),
    );
    objects.set(contentsRef.num, new PdfStream(new Map(), toBytes('')));
    objects.set(scriptRef.num, new Map([['Names', []]]));
    objects.set(
      annotRef.num,
      new Map([
        ['Type', name('Annot')],
        ['Subtype', name('Link')],
        ['Rect', [10, 10, 100, 40]],
        ['F', 2], // hidden, which an archive must not be
        ['A', new Map([['S', name('Launch')], ['F', new PdfString(toBytes('C:/run.exe'))]])],
      ]),
    );

    const source = writeDocument(objects, new Map([['Root', catalogRef]]));
    const { bytes, report } = await toPdfA(source, { load: loadProgram });

    for (const kind of ['open-action', 'document-actions', 'javascript', 'attachments', 'page-actions', 'annotation-action']) {
      ok(report.removed.includes(kind), `${kind} is reported as removed`);
    }
    // Reported once each, not once per place it was found.
    is(new Set(report.removed).size, report.removed.length, 'and each kind is reported once');

    const out = await PdfDocument.load(bytes);
    const catalog = await out.catalog();
    is(catalog.has('OpenAction'), false, 'the scripted open action is gone');
    is(catalog.has('AA'), false, 'and the document actions');
    const names = await out.resolve(catalog.get('Names'));
    is(names?.has('JavaScript') ?? false, false, 'the script name tree is gone');
    is(names?.has('EmbeddedFiles') ?? false, false, 'and the attachments');

    const page = (await out.pages())[0];
    is(page.dict.has('AA'), false, 'the page actions are gone');

    const annots = await out.resolve(page.dict.get('Annots'));
    const annot = await out.resolve(annots[0]);
    is(annot.has('A'), false, 'the launch action is gone');
    is(Number(await out.resolve(annot.get('F'))) & 4, 4, 'the annotation is printable');
    is(Number(await out.resolve(annot.get('F'))) & 2, 0, 'and not hidden');
  }

  // --- A font it cannot fix ----------------------------------------------
  {
    // A composite font with no embedded program: its glyphs cannot be
    // invented, and the honest answer is to say the result is not conformant.
    const objects = new Map();
    const catalogRef = new Ref(1, 0);
    const pagesRef = new Ref(2, 0);
    const pageRef = new Ref(3, 0);
    const contentsRef = new Ref(4, 0);
    const fontRef = new Ref(5, 0);
    const descendantRef = new Ref(6, 0);

    objects.set(catalogRef.num, new Map([['Type', name('Catalog')], ['Pages', pagesRef]]));
    objects.set(pagesRef.num, new Map([['Type', name('Pages')], ['Kids', [pageRef]], ['Count', 1]]));
    objects.set(
      pageRef.num,
      new Map([
        ['Type', name('Page')],
        ['Parent', pagesRef],
        ['MediaBox', [0, 0, 300, 300]],
        ['Resources', new Map([['Font', new Map([['F1', fontRef]])]])],
        ['Contents', contentsRef],
      ]),
    );
    objects.set(contentsRef.num, new PdfStream(new Map(), toBytes('')));
    objects.set(
      fontRef.num,
      new Map([
        ['Type', name('Font')],
        ['Subtype', name('Type0')],
        ['BaseFont', name('MysteryGothic')],
        ['DescendantFonts', [descendantRef]],
      ]),
    );
    objects.set(
      descendantRef.num,
      new Map([
        ['Type', name('Font')],
        ['Subtype', name('CIDFontType2')],
        ['BaseFont', name('MysteryGothic')],
        ['FontDescriptor', new Map([['Type', name('FontDescriptor')], ['FontName', name('MysteryGothic')]])],
      ]),
    );

    const { report } = await toPdfA(writeDocument(objects, new Map([['Root', catalogRef]])), {
      load: loadProgram,
    });

    is(report.fontsUnfixable.length, 1, 'the font that cannot be fixed is reported');
    is(report.fontsUnfixable[0].reason, 'composite-font', 'with the reason');
    is(report.fontsUnfixable[0].baseFont, 'MysteryGothic', 'and its name');
    // The claim is the thing that matters: a file nobody can archive must not
    // be labelled as one that can be.
    is(report.conformant, false, 'and the result does not claim to be conformant');
  }

  // --- A font that is already embedded is left alone ----------------------
  //
  // Built by hand: pdf-lib needs fontkit to embed a program, and the branch
  // under test only asks whether a descriptor has one.
  {
    const program = await loadProgram('LiberationSans-Regular.ttf');

    const objects = new Map();
    const catalogRef = new Ref(1, 0);
    const pagesRef = new Ref(2, 0);
    const pageRef = new Ref(3, 0);
    const contentsRef = new Ref(4, 0);
    const fontRef = new Ref(5, 0);
    const descriptorRef = new Ref(6, 0);
    const programRef = new Ref(7, 0);

    objects.set(catalogRef.num, new Map([['Type', name('Catalog')], ['Pages', pagesRef]]));
    objects.set(pagesRef.num, new Map([['Type', name('Pages')], ['Kids', [pageRef]], ['Count', 1]]));
    objects.set(
      pageRef.num,
      new Map([
        ['Type', name('Page')],
        ['Parent', pagesRef],
        ['MediaBox', [0, 0, 300, 300]],
        ['Resources', new Map([['Font', new Map([['F1', fontRef]])]])],
        ['Contents', contentsRef],
      ]),
    );
    objects.set(contentsRef.num, new PdfStream(new Map(), toBytes('')));
    objects.set(
      fontRef.num,
      new Map([
        ['Type', name('Font')],
        ['Subtype', name('TrueType')],
        ['BaseFont', name('LiberationSans')],
        ['FirstChar', 32],
        ['LastChar', 33],
        ['Widths', [500, 500]],
        ['FontDescriptor', descriptorRef],
      ]),
    );
    objects.set(
      descriptorRef.num,
      new Map([
        ['Type', name('FontDescriptor')],
        ['FontName', name('LiberationSans')],
        ['Flags', 32],
        ['FontFile2', programRef],
      ]),
    );
    objects.set(programRef.num, new PdfStream(new Map([['Length1', program.length]]), program));

    const { report } = await toPdfA(writeDocument(objects, new Map([['Root', catalogRef]])), {
      load: loadProgram,
    });
    is(report.fontsAlreadyEmbedded, 1, 'a font that already has a program is counted as done');
    is(report.fontsEmbedded.length, 0, 'and is not substituted for no reason');
    is(report.conformant, true, 'the result claims conformance');
  }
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

    // Every topic kind needs its own expectation text and three tips. The
    // builder refuses to write a page without them — see `required()` there —
    // and this says the same thing about all seven dictionaries at once.
    for (const kind of new Set(TOPICS.map((t) => t.kind))) {
      ok(dict[`expect.${kind}`], `${locale.code}: expect.${kind} exists`);
      const prefix = `lp.tip${kind[0].toUpperCase()}${kind.slice(1)}`;
      for (const n of [1, 2, 3]) ok(dict[`${prefix}${n}`], `${locale.code}: ${prefix}${n} exists`);
    }

    // Every refusal the rewriter can return needs a sentence.
    //
    // These keys are built from a template string at the call site, so the
    // scan that catches a missing `labelFor` key cannot see them: the only
    // way to know they exist is to ask the function that returns them. This
    // is how a renamed key reached the one message a user would ever see
    // about a font nothing can read.
    for (const reason of [
      'no-character-map',
      'glyph-not-in-subset',
      'unsupported-script',
      'no-font',
      'no-runs',
      undefined,
    ]) {
      const { key } = describeRefusal(reason, ['x']);
      ok(dict[key], `${locale.code}: ${key} exists for ${reason ?? 'an unknown reason'}`);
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
  // Matched as "an open bracket, a dotted key, a comma" rather than by
  // spelling out the English beside it. The stricter pattern this replaces
  // required the whole pair on one line, so a label array wrapped by the
  // formatter — which every long sentence is — slipped past unchecked.
  // That is the same hole as the one described above, one level up.
  const pairs = /\[\s*'([a-zA-Z0-9_.-]*\.[a-zA-Z0-9_.-]+)'\s*,/g;
  const labelled = new Set();
  for (const file of ['editor-tools.js', 'editor-ui.js', 'app.js', 'editor-panels.js', 'scan-ui.js']) {
    const source = await readFile(path.join(ROOT, 'assets', 'js', file), 'utf8');
    for (const [, key] of source.matchAll(pairs)) {
      if (key.includes('.')) labelled.add(key);
    }
  }
  ok(labelled.size > 90, `the chrome asks for ${labelled.size} labels by key`);

  // The reverse direction, for the tool catalogue only: a `cat.*` string that
  // nothing asks for is a row that was deleted and a translation left behind
  // in seven files. Scoped to this one prefix because it is the only one that
  // comes solely from the chrome — template and landing-page keys are reached
  // through markup this scan cannot see.
  for (const key of Object.keys(english).filter((k) => k.startsWith('cat.'))) {
    ok(labelled.has(key), `${key} is still asked for by the chrome`);
  }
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

    // The OCR engine is WebAssembly, which needs its own grant. Asserted as
    // two separate tokens on purpose: `/script-src[^;]*'unsafe-eval'/` does
    // **not** match `'wasm-unsafe-eval'` — the character before it is a
    // hyphen — so a "there is no unsafe-eval" check keeps passing while this
    // one confirms the narrower permission is present.
    ok(
      /script-src[^;]*'wasm-unsafe-eval'/.test(headers),
      "_headers allows WebAssembly compilation, which the OCR engine needs",
    );
    ok(
      !/script-src[^;]*[^-]'unsafe-eval'/.test(headers),
      'and still refuses eval itself',
    );

    // Scan to PDF photographs a page, and a Permissions-Policy of `camera=()`
    // makes getUserMedia reject with NotAllowedError before any prompt — no
    // console warning the user sees, no way to permit it, and a feature that
    // simply does nothing. It shipped that way until the browser suite caught
    // it, so the policy is asserted here as well.
    ok(/Permissions-Policy:[^\n]*camera=\(self\)/.test(headers),
      '_headers allows this origin its own camera, which the scan tool needs');
    ok(/Permissions-Policy:[^\n]*microphone=\(\)/.test(headers),
      'and still denies the microphone, which nothing here has any use for');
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

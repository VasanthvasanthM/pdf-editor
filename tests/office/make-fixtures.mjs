/**
 * Build one PDF and convert it to all three Office formats.
 *
 * Used by `verify.py`, which reads the results with python-docx, python-pptx
 * and openpyxl — implementations that know nothing about this project. Our own
 * reader agreeing with our own writer proves nothing; see
 * `tests/fixtures/encrypted/README.md` for the same argument about encryption.
 *
 * Usage: node tests/office/make-fixtures.mjs <output directory>
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';

import { PdfDocument } from '../../assets/js/pdf-doc.js';
import { pdfToDocx } from '../../assets/js/pdf-to-docx.js';
import { pdfToPptx } from '../../assets/js/pdf-to-pptx.js';
import { pdfToXlsx } from '../../assets/js/pdf-to-xlsx.js';

const out = process.argv[2];
if (!out) {
  console.error('usage: node tests/office/make-fixtures.mjs <output directory>');
  process.exit(2);
}
await mkdir(out, { recursive: true });

/** A 2x2 red PNG, small enough to write inline. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAACBBdaHAAAADklEQVR42mP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * A document with one of everything the conversions claim to handle.
 *
 * Deliberately not pretty: a heading, a wrapped paragraph, both kinds of
 * list, a styled run, a picture, a four-column table of the number formats a
 * finance document uses, a page of prose that is *not* a table, and a page
 * turned on its side.
 */
async function fixture() {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const italic = await doc.embedFont(StandardFonts.TimesRomanItalic);

  const first = doc.addPage([595, 842]);
  first.drawText('Quarterly Report', { x: 72, y: 760, size: 24, font: bold });
  first.drawText('Summary', { x: 72, y: 712, size: 16, font: bold });
  first.drawText('The quarter closed ahead of plan, with revenue', { x: 72, y: 684, size: 11, font: helv });
  first.drawText('up eleven per cent on the same quarter last year.', { x: 72, y: 670, size: 11, font: helv });
  first.drawText('• Margin improved by two points', { x: 72, y: 638, size: 11, font: helv });
  first.drawText('• Headcount unchanged', { x: 72, y: 622, size: 11, font: helv });
  first.drawText('1. Review the pricing', { x: 72, y: 590, size: 11, font: helv });
  first.drawText('An aside, in italics', { x: 140, y: 556, size: 11, font: italic, color: rgb(0.3, 0.3, 0.3) });
  first.drawImage(await doc.embedPng(PNG), { x: 72, y: 430, width: 120, height: 90 });

  const table = doc.addPage([595, 842]);
  const columns = [60, 230, 350, 460];
  ['Item', 'Quantity', 'Unit price', 'Total'].forEach((text, i) =>
    table.drawText(text, { x: columns[i], y: 760, size: 11, font: bold }),
  );
  const rows = [
    ['Widget, large', '12', '$4.50', '$54.00'],
    ['Gasket', '340', '$0.12', '$40.80'],
    ['Discount', '1', '($5.00)', '($5.00)'],
    ['VAT', '20%', '', '$20.36'],
    ['Account', '00123', '', '1234567890123456'],
  ];
  rows.forEach((row, r) =>
    row.forEach((text, i) => {
      if (text) table.drawText(text, { x: columns[i], y: 736 - r * 18, size: 11, font: helv });
    }),
  );

  const prose = doc.addPage([595, 842]);
  const sentence =
    'This page is ordinary prose and is not a table. It has one column and no row structure, ' +
    'so the Excel conversion should say it found no table rather than invent one.';
  sentence.match(/.{1,58}(\s|$)/g).forEach((chunk, i) =>
    prose.drawText(chunk.trim(), { x: 72, y: 700 - i * 16, size: 11, font: helv }),
  );

  const turned = doc.addPage([842, 595]);
  turned.setRotation(degrees(90));
  turned.drawText('A page on its side', { x: 72, y: 500, size: 18, font: helv });

  return new Uint8Array(await doc.save());
}

const pdf = await fixture();
await writeFile(path.join(out, 'source.pdf'), pdf);

const summaries = {};
for (const [name, convert] of [
  ['docx', pdfToDocx],
  ['pptx', pdfToPptx],
  ['xlsx', pdfToXlsx],
]) {
  // A fresh document per conversion: each one reads the whole file, and
  // sharing a parsed document between them would hide a reader that depends
  // on another's caches.
  const doc = await PdfDocument.load(pdf);
  const { bytes, summary } = await convert(doc, { title: 'Quarterly Report' });
  await writeFile(path.join(out, `converted.${name}`), bytes);
  summaries[name] = summary;
}

await writeFile(path.join(out, 'summaries.json'), `${JSON.stringify(summaries, null, 2)}\n`);
console.log(`wrote source.pdf and three conversions to ${out}`);

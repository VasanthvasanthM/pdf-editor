/**
 * Our text engine, driven from the command line so another language can check
 * its answers.
 *
 * Used by `verify.py`, which writes the input files with MuPDF and reportlab —
 * two producers whose output this project has never seen — and then reads the
 * results back with MuPDF. Our own reader agreeing with our own writer says
 * nothing about whether a composite font's codes were cut, mapped and
 * measured the way every other reader will cut, map and measure them.
 *
 * Usage:
 *   node tests/text/harness.mjs read <in.pdf>
 *   node tests/text/harness.mjs edit <in.pdf> <page> <old text> <new text> <out.pdf>
 */

import { readFile, writeFile } from 'node:fs/promises';

import { EditSession } from '../../assets/js/pdf-edit.js';
import { PdfDocument } from '../../assets/js/pdf-doc.js';
import { extractText, groupLines } from '../../assets/js/pdf-text-extract.js';

const [mode, file, ...rest] = process.argv.slice(2);

if (!mode || !file) {
  console.error('usage: node tests/text/harness.mjs read|edit <in.pdf> …');
  process.exit(2);
}

const bytes = new Uint8Array(await readFile(file));

if (mode === 'read') {
  const doc = await PdfDocument.load(bytes);
  const pages = await doc.pages();
  const out = { pages: [] };

  for (const page of pages) {
    const { runs, fonts } = await extractText(doc, page);
    out.pages.push({
      fonts: [...fonts].map(([resource, font]) => ({
        resource,
        subtype: font.subtype,
        baseFont: font.baseFont,
        composite: font.composite,
        mapped: font.mapped,
        cmapKnown: font.cmapKnown,
        codeLength: font.codeLength,
        editable: font.editable,
      })),
      lines: groupLines(runs).map((line) => ({
        text: line.text,
        x: line.x,
        y: line.y,
        width: line.width,
        size: line.size,
        runs: line.runs.length,
        editable: line.editable,
        unreadable: line.runs.reduce((sum, run) => sum + (run.unreadable ?? 0), 0),
      })),
    });
  }

  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

if (mode === 'edit') {
  const [pageArg, oldText, newText, outPath] = rest;
  const pageIndex = Number(pageArg);
  if (!outPath) {
    console.error('usage: node tests/text/harness.mjs edit <in.pdf> <page> <old> <new> <out.pdf>');
    process.exit(2);
  }

  const session = await EditSession.open(bytes);
  const lines = await session.textLines(pageIndex);
  const line = lines.find((candidate) => candidate.text.includes(oldText));
  if (!line) {
    console.error(`no line containing ${JSON.stringify(oldText)}; lines were:`);
    for (const candidate of lines) console.error(`  ${JSON.stringify(candidate.text)}`);
    process.exit(3);
  }

  const replaced = line.text.replace(oldText, newText);
  try {
    session.editText(pageIndex, line, replaced);
  } catch (error) {
    console.error(`refused: ${error.message} ${JSON.stringify(error.characters ?? [])}`);
    process.exit(4);
  }

  const saved = await session.save();
  await writeFile(outPath, saved.bytes);
  console.log(JSON.stringify({ was: line.text, now: replaced, bytes: saved.bytes.length }));
  process.exit(0);
}

console.error(`unknown mode ${JSON.stringify(mode)}`);
process.exit(2);

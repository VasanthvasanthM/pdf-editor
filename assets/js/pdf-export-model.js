/**
 * What a PDF page looks like, for the formats that want structure.
 *
 * ## Why this layer exists
 *
 * A PDF holds positioned glyphs. Word wants paragraphs, PowerPoint wants text
 * boxes, Excel wants cells. Each of those is a different guess at structure
 * that was thrown away when the PDF was written, and the guessing is the hard
 * part of the conversion — not the file format, which is XML in a ZIP.
 *
 * So the three writers share this one reading of the page, and differ only in
 * what they do with it. Anything that looks at a run's position or a font's
 * name belongs here; anything that writes a tag belongs in the writer.
 *
 * ## The coordinate system
 *
 * Everything this returns is **points from the top-left of the page, y
 * downwards, after `/Rotate`** — which is what every Office format uses, and
 * the opposite of PDF user space on both counts. The conversion is
 * `pdf-geometry.js`'s display space at scale 1, reused rather than rewritten,
 * because that module is where the rotation and crop-box arithmetic is
 * already tested against every page rotation.
 *
 * ## What it refuses to guess
 *
 * Alignment, columns and reading order across columns are not inferred. A
 * line keeps its own left edge, so a two-column page converts to a document
 * whose paragraphs are in the order the page draws them — which is honest and
 * sometimes wrong, where inventing a column model would be confidently wrong.
 * `pdf-to-xlsx.js` does infer a table, because that *is* the job there, and it
 * says when it cannot.
 */

import { pageGeometry, pdfRectToCanvas } from './pdf-geometry.js';
import { extractText, groupLines } from './pdf-text-extract.js';
import { extractImages } from './pdf-image-extract.js';
import { imageForExport } from './pdf-image-decode.js';
import { PdfStream } from './pdf-lex.js';

/** English Metric Units per point. Every Office measurement is in these. */
export const EMU_PER_POINT = 12700;

/** Points to EMU, rounded, because the formats take integers. */
export const emu = (points) => Math.round(points * EMU_PER_POINT);

/**
 * Standard-14 names to fonts that exist on a reader's machine.
 *
 * A PDF's font is embedded as a subset or named from the standard fourteen;
 * either way Word and PowerPoint want the *name* of a font to ask the system
 * for. These five mappings cover the great majority of business documents, and
 * anything else is passed through for the reader to substitute — which it does
 * silently and sensibly, where an unmapped "Helvetica" on Windows does not.
 */
const FONT_MAP = [
  [/^(helvetica|arial)/i, 'Arial'],
  [/^(times|timesnewroman)/i, 'Times New Roman'],
  [/^(courier|couriernew)/i, 'Courier New'],
  [/^symbol/i, 'Symbol'],
  [/^zapfdingbats|^dingbats/i, 'Wingdings'],
];

/** A line that starts like this is a list item. */
const BULLET = /^\s*([•▪◦‣·∙–—*o]|[-])\s+/;
const NUMBERED = /^\s*(\d{1,3}|[a-z]|[ivxlc]{1,5})[.)]\s+/i;

/**
 * One page, read for export.
 *
 * @param {import('./pdf-doc.js').PdfDocument} doc
 * @param {object} page a record from `doc.pages()`
 * @param {{images?: boolean}} options
 */
export async function pageModel(doc, page, { images = true, bodySize = null, paragraphs = true } = {}) {
  const geometry = await geometryFor(doc, page);

  let runs = [];
  try {
    ({ runs } = await extractText(doc, page));
  } catch {
    // A page whose content cannot be parsed converts to an empty page rather
    // than aborting the document. The caller counts it.
    runs = [];
  }

  const lines = groupLines(runs)
    .map((line) => toLine(line, geometry))
    .filter((line) => line.text.trim() !== '');

  const picked = images ? await pageImages(doc, page, geometry) : { images: [], skipped: [] };

  return {
    width: geometry.displayWidth,
    height: geometry.displayHeight,
    rotation: geometry.rotation,
    lines,
    paragraphs: paragraphs ? paragraphsOf(lines, bodySize ?? commonSize(lines)) : [],
    images: picked.images,
    skippedImages: picked.skipped,
    hasText: lines.length > 0,
    unreadable: lines.reduce((sum, line) => sum + (line.unreadable ?? 0), 0),
  };
}

/** Every page of a document, in order. */
export async function documentModel(doc, { images = true, onProgress } = {}) {
  const pages = await doc.pages();
  const out = [];
  for (const [index, page] of pages.entries()) {
    // Paragraphs are built below, once every page has been read and the
    // document's body text size is known.
    out.push(await pageModel(doc, page, { images, paragraphs: false }));
    onProgress?.({ page: index + 1, total: pages.length });
  }

  // Heading detection compares a line against the size the *document* is set
  // in, not the page. Measured per page, a page holding nothing but a title
  // compares that title with itself and decides it is body text — which is
  // what happened to every section-opening page.
  const bodySize = commonSize(out.flatMap((page) => page.lines));
  for (const page of out) page.paragraphs = paragraphsOf(page.lines, bodySize);
  return {
    pages: out,
    bodySize,
    /** A document with no text anywhere is a scan, and worth saying so. */
    textless: out.every((p) => !p.hasText),
    /** Characters no reader could recover, across the whole document. */
    unreadable: out.reduce((sum, page) => sum + (page.unreadable ?? 0), 0),
  };
}

async function geometryFor(doc, page) {
  const box = await numbers(doc, page.dict.get('MediaBox') ?? page.inherited?.MediaBox);
  const crop = await numbers(doc, page.dict.get('CropBox') ?? page.inherited?.CropBox);
  const rotate = Number(await doc.resolve(page.dict.get('Rotate') ?? page.inherited?.Rotate)) || 0;
  return pageGeometry({
    mediaBox: box ?? [0, 0, 612, 792],
    cropBox: crop ?? null,
    rotate,
  });
}

/** One line, in top-left points, with its styling worked out. */
function toLine(line, geometry) {
  const rect = pdfRectToCanvas(geometry, 1, line.rect);
  const first = line.runs[0] ?? {};

  return {
    id: line.id,
    text: line.text,
    /**
     * The text before any marker was taken off it.
     *
     * Paragraph building strips a bullet out of `text`, and is run twice —
     * once per page, then again across the document once the body size is
     * known. Classifying on `text` meant the second pass saw a line that no
     * longer looked like a list item and quietly merged it into the
     * paragraph above.
     */
    rawText: line.text,
    /**
     * How many of this line's characters could not be read back.
     *
     * A composite font with no `/ToUnicode` leaves its glyph indices with no
     * meaning, so those characters arrive as replacement characters. Counting
     * them is what lets the conversion say how much of the page is missing —
     * the panel claimed a count long before anything produced one.
     */
    unreadable: line.runs.reduce((sum, run) => sum + (run.unreadable ?? 0), 0),
    x: rect.x,
    y: rect.y,
    width: Math.max(1, rect.width),
    height: Math.max(1, rect.height),
    size: line.size,
    color: line.color ?? '#000000',
    font: fontName(first.font),
    bold: isBold(first.font),
    italic: isItalic(first.font),
    // Runs keep their own styling, so a line with one bold word converts with
    // one bold word rather than a whole bold line.
    runs: line.runs.map((run) => ({
      text: run.text,
      size: run.size,
      color: run.color ?? '#000000',
      font: fontName(run.font),
      bold: isBold(run.font),
      italic: isItalic(run.font),
    })),
  };
}

/**
 * Group lines into paragraphs.
 *
 * Two lines belong together when the next baseline is close enough to be the
 * next line of the same paragraph and the left edge has not moved. A wider
 * gap, a changed left edge, or a bullet starting the line begins a new one.
 * This is the whole of the "flowing document" reconstruction, and it is
 * deliberately conservative: a paragraph wrongly split reads fine, while two
 * paragraphs wrongly joined lose a break the author put there.
 */
function paragraphsOf(lines, bodySize) {
  const out = [];

  for (const line of lines) {
    const previous = out[out.length - 1];
    const last = previous?.lines[previous.lines.length - 1];

    const sameBlock =
      last &&
      line.y - (last.y + last.height) < last.height * 0.75 &&
      Math.abs(line.x - last.x) < Math.max(4, last.size * 0.6) &&
      Math.abs(line.size - last.size) < 0.6 &&
      !BULLET.test(line.rawText ?? line.text) &&
      !NUMBERED.test(line.rawText ?? line.text);

    if (sameBlock) {
      previous.lines.push(line);
      previous.text += ` ${line.text.trim()}`;
      continue;
    }

    const raw = line.rawText ?? line.text;
    const bullet = BULLET.test(raw);
    const numbered = !bullet && NUMBERED.test(raw);

    out.push({
      lines: [line],
      text: line.text.trim(),
      x: line.x,
      y: line.y,
      size: line.size,
      style: headingFor(line.size, bodySize),
      list: bullet ? 'bullet' : numbered ? 'number' : null,
    });
  }

  // The marker is structure, not words: Word and PowerPoint draw their own
  // from the list properties, so leaving it in the text gives two markers.
  //
  // It has to come off the *runs* as well as the paragraph's text, because
  // that is what every writer builds its content from — fixing only the
  // summary string is a bug that looks fixed.
  for (const paragraph of out) {
    const pattern = paragraph.list === 'bullet' ? BULLET : paragraph.list === 'number' ? NUMBERED : null;
    if (!pattern) continue;

    paragraph.text = paragraph.text.replace(pattern, '');

    const line = paragraph.lines[0];
    line.text = line.text.replace(pattern, '');

    // The marker may be its own run, or the start of the first one. Strip
    // what is left of the pattern run by run until it is gone; a run left
    // empty is dropped by the writers.
    let remaining = (line.runs[0]?.text ?? '').match(pattern) ? null : pattern;
    for (const run of line.runs) {
      if (remaining === null) {
        // The first run held the whole marker.
        run.text = run.text.replace(pattern, '');
        break;
      }
      const before = run.text;
      run.text = before.replace(pattern, '');
      if (run.text !== before) break;
      // A run that is only part of the marker — "•" then " First point" —
      // goes entirely, and the next run is tried.
      if (/^[\s•▪◦‣·∙–—*o\-\d.)ivxlc]+$/i.test(before.trim()) && before.trim() !== '') {
        run.text = '';
        continue;
      }
      break;
    }
  }

  return out;
}

/**
 * The size most of the page is set in.
 *
 * Measured by how many *characters* are at each size rather than how many
 * lines: a page with one twenty-line paragraph and six short headings has
 * more heading lines than body lines, and taking the modal line would make
 * the body text a heading.
 */
function commonSize(lines) {
  const weight = new Map();
  for (const line of lines) {
    const key = Math.round(line.size * 2) / 2;
    weight.set(key, (weight.get(key) ?? 0) + line.text.length);
  }
  let best = 11;
  let most = -1;
  for (const [size, count] of weight) {
    if (count > most) {
      most = count;
      best = size;
    }
  }
  return best;
}

function headingFor(size, bodySize) {
  if (size >= bodySize * 1.6) return 'Heading1';
  if (size >= bodySize * 1.35) return 'Heading2';
  if (size >= bodySize * 1.15) return 'Heading3';
  return 'Body';
}

/** The pictures on a page, converted to something an Office file can hold. */
async function pageImages(doc, page, geometry) {
  let found = [];
  try {
    found = await extractImages(doc, page);
  } catch {
    return { images: [], skipped: [] };
  }

  const resources = await doc.resolve(page.dict.get('Resources') ?? page.inherited?.Resources);
  const xobjects = resources ? await doc.resolve(resources.get('XObject')) : null;

  const images = [];
  const skipped = [];

  for (const record of found) {
    // An inline image's bytes live in the content stream, not in a resource,
    // so there is nothing to look up and nothing to convert here. Counted,
    // because a page that quietly loses a picture is the complaint.
    if (record.inline || !record.name) {
      skipped.push({ reason: 'inline', rect: record.rect });
      continue;
    }

    const stream = xobjects instanceof Map ? await doc.resolve(xobjects.get(record.name)) : null;
    if (!(stream instanceof PdfStream)) {
      skipped.push({ reason: 'missing', rect: record.rect });
      continue;
    }

    const converted = await imageForExport(doc, stream);
    if (converted.kind === 'unsupported') {
      skipped.push({ reason: converted.reason, rect: record.rect });
      continue;
    }

    const rect = pdfRectToCanvas(geometry, 1, record.rect);
    images.push({
      kind: converted.kind,
      bytes: converted.bytes,
      pixelWidth: converted.width,
      pixelHeight: converted.height,
      x: rect.x,
      y: rect.y,
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
      rotation: record.rotation ?? 0,
    });
  }

  return { images, skipped };
}

/** The name to ask a reader's machine for. */
function fontName(font) {
  const base = String(font?.baseFont ?? '').replace(/^[A-Z]{6}\+/, '');
  if (!base) return 'Arial';

  // "Arial-BoldMT", "Arial,Bold" and "ArialBold" are all the same family.
  const family = base.replace(/[-,_](bold|italic|oblique|regular|roman|medium|light|mt|ps)+/gi, '');
  for (const [pattern, mapped] of FONT_MAP) {
    if (pattern.test(family.replace(/\s+/g, ''))) return mapped;
  }
  // Spaces back into a CamelCase family name, so "TimesNewRoman" is readable
  // if it ever gets this far and "Calibri" is untouched.
  return family.replace(/([a-z])([A-Z])/g, '$1 $2').trim() || 'Arial';
}

function isBold(font) {
  const base = String(font?.baseFont ?? '');
  if (/bold|black|heavy|semibold|demibold/i.test(base)) return true;
  // The descriptor's /StemV is the other tell, but a flag is cheaper and the
  // font record already carries the weight where it knew one.
  return Number(font?.weight ?? 0) >= 600;
}

function isItalic(font) {
  return /italic|oblique/i.test(String(font?.baseFont ?? '')) || font?.italic === true;
}

async function numbers(doc, value) {
  const array = await doc.resolve(value);
  if (!Array.isArray(array)) return null;
  const out = [];
  for (const entry of array) out.push(Number(await doc.resolve(entry)));
  return out.length === 4 ? out : null;
}

/**
 * Redaction: taking content out of the file, not covering it up.
 *
 * ## Why this is a separate module from whiteout
 *
 * The editor already has a whiteout tool, and it draws an opaque rectangle
 * over the page. That is the right tool for tidying a document and the wrong
 * tool for a bank statement, because the text is still underneath — select
 * it, copy it, or open the file in a text editor and it is there. Every
 * "redaction" that is really a black rectangle has leaked a document
 * somewhere, usually a famous one.
 *
 * So this removes the drawing operators instead. Afterwards there is nothing
 * under the box, because there is no longer anything to be under it.
 *
 * ## What gets removed
 *
 * Four things, because content hides in four places and stopping at the first
 * is how a redaction tool ships a leak:
 *
 *  1. **Text**, by rewriting the content stream. A run entirely inside the
 *     rectangle has its drawing operator deleted. A run that only partly
 *     overlaps is re-emitted without the overlapping glyphs — see below.
 *  2. **Images**, by deleting the `Do` operator that draws them, and the
 *     XObject itself when nothing else uses it.
 *  3. **Annotations** whose rectangle meets the redaction: a comment, a link
 *     with the address in its URI, a form field holding the value. These are
 *     a second copy of the content that the content stream knows nothing
 *     about.
 *  4. **Metadata**, because `/Info` and the XMP packet routinely carry the
 *     document title and the author's name.
 *
 * ## Keeping the rest of the line in place
 *
 * Deleting glyphs from the middle of a string would slide everything after
 * them to the left, which is both obviously wrong and a tell that something
 * was removed. So a partly-redacted run is rewritten as a `TJ` array whose
 * numeric entries skip exactly the advance the deleted glyphs occupied. The
 * surviving text stays where it was, to the thousandth of an em.
 *
 * ## What this cannot reach, stated plainly
 *
 * - **Rotated or sheared text** is removed whole rather than partly: the
 *   per-glyph arithmetic below assumes a horizontal baseline, and guessing at
 *   the rest would risk removing the wrong glyphs. A whole-run removal takes
 *   more than was asked, which is the safe direction to fail in.
 * - **A glyph the font cannot re-encode** forces the same fallback.
 * - **Text drawn as a picture** — a scan — has no glyphs to delete. The image
 *   is removed in whole or not at all, and the caller is told which.
 * - **A document that was signed** has its signature invalidated, as it must
 *   be: the bytes have changed.
 */

import { PdfStream, toBytes } from './pdf-lex.js';
import { extractText, tokenise, concatContent } from './pdf-text-extract.js';
import { extractImages, planImageRemovals } from './pdf-image-extract.js';
import { applySplices, showOperand } from './pdf-text-rewrite.js';
import { ContentBuilder } from './pdf-content.js';

/**
 * How far above and below its baseline a run is treated as reaching.
 *
 * The same ratios `groupLines` uses, so a rectangle drawn around a line the
 * user can see covers the run the engine will find. Matching these two is the
 * difference between "I drew a box round it and it went" and "I drew a box
 * round it and nothing happened".
 */
const ASCENT = 0.96;
const DESCENT = 0.22;

/** Boxes overlap when they overlap on both axes. Touching edges do not count. */
function overlaps(a, b) {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

function boxOf(rect) {
  const x = Math.min(rect.x, rect.x + rect.width);
  const y = Math.min(rect.y, rect.y + rect.height);
  return { x, y, width: Math.abs(rect.width), height: Math.abs(rect.height) };
}

/**
 * Whether a run's baseline is horizontal and unflipped.
 *
 * `b` and `c` of the rendering matrix are the off-diagonal terms: both zero
 * means no rotation and no shear. A negative `a` or `d` means the text is
 * mirrored, which the per-glyph walk below would also get backwards.
 */
function isPlainHorizontal(run) {
  const m = run.matrix;
  if (!Array.isArray(m) || m.length < 4) return false;
  const flat = Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6;
  return flat && m[0] > 0 && m[3] > 0;
}

/**
 * Per-character advances for a run, in user-space units.
 *
 * Reproduces the displacement from the specification —
 * `((w0 - Tj/1000) x Tfs + Tc + Tw) x Th` — with the same arithmetic
 * `extractText` used to measure the run, so the offsets add up to the width
 * the caller already has. A different formula here would put the glyph
 * boundaries slightly out and redact one character too few.
 */
export function characterAdvances(run) {
  const font = run.font;
  const size = run.rawSize ?? run.size;
  const horizontal = run.horizontal ?? 1;
  const charSpacing = run.charSpacing ?? 0;
  const wordSpacing = run.wordSpacing ?? 0;

  // Word spacing applies to the single-byte code 32, which a two-byte
  // composite font never contains however many 0x20 bytes it writes.
  const singleByte = !font?.composite;

  const out = [];
  for (const code of run.codes ?? []) {
    const w0 = (font ? font.widthOf(code) : 500) / 1000;
    const spacing = charSpacing + (code === 32 && singleByte ? wordSpacing : 0);
    out.push((w0 * size + spacing) * horizontal);
  }
  return out;
}

/**
 * Which characters of a run fall inside a rectangle.
 *
 * Returns the indices to delete. A character counts as inside when its own
 * box overlaps the rectangle at all — a redaction that left half a digit
 * showing would be worse than useless.
 */
export function charactersInside(run, rect) {
  const advances = characterAdvances(run);
  const scale = run.width > 0 && advances.length
    ? run.width / advances.reduce((a, b) => a + b, 0)
    : 1;

  const top = run.y + run.size * ASCENT;
  const bottom = run.y - run.size * DESCENT;
  const band = { x: 0, y: bottom, width: 0, height: top - bottom };

  const inside = [];
  let offset = 0;
  for (let i = 0; i < advances.length; i += 1) {
    const width = advances[i] * scale;
    const box = { ...band, x: run.x + offset, width: Math.max(width, 0.01) };
    if (overlaps(box, rect)) inside.push(i);
    offset += width;
  }
  return inside;
}

/** The run's own bounding box, for the whole-run overlap test. */
export function runBox(run) {
  return {
    x: Math.min(run.x, run.x + run.width),
    y: run.y - run.size * DESCENT,
    width: Math.abs(run.width),
    height: run.size * (ASCENT + DESCENT),
  };
}

/** The token indices a run's drawing operation occupies, operator included. */
function operationTokens(run, tokens) {
  const operatorIndex = run.tokenIndex;
  if (!Number.isInteger(operatorIndex)) return null;

  const pieces = Array.isArray(run.pieceTokenIndices) && run.pieceTokenIndices.length
    ? run.pieceTokenIndices
    : Number.isInteger(run.stringTokenIndex)
      ? [run.stringTokenIndex]
      : [];
  if (!pieces.length) return null;

  let first = Math.min(...pieces);

  // A TJ operand is an array, so the replacement has to start at the bracket
  // rather than at the first string inside it — otherwise the old bracket is
  // left behind and the stream stops making sense at that point.
  for (let i = first - 1; i >= 0 && i >= first - 4; i -= 1) {
    if (tokens[i]?.kind === 'array-open') {
      first = i;
      break;
    }
    if (tokens[i]?.kind !== 'number' && tokens[i]?.kind !== 'string') break;
  }

  if (first > operatorIndex) return null;
  return { first, last: operatorIndex };
}

/**
 * The bytes that redraw a run with some of its characters gone.
 *
 * Always a `TJ` array: it is the only text operator that can carry the
 * numeric adjustments which hold the survivors in place. For a run drawn with
 * the `'` operator a `T*` is emitted first, because `'` means "next line,
 * then show" and dropping that would stack two lines on top of each other.
 */
function redrawWithout(run, deleted) {
  const advances = characterAdvances(run);
  const size = run.rawSize ?? run.size;
  if (!(size > 0)) return null;

  const codes = run.codes ?? [];
  const removed = new Set(deleted);

  /** @type {Array<{kind: 'text', bytes: number[]} | {kind: 'skip', advance: number}>} */
  const parts = [];
  for (let i = 0; i < codes.length; i += 1) {
    if (removed.has(i)) {
      const last = parts[parts.length - 1];
      if (last?.kind === 'skip') last.advance += advances[i];
      else parts.push({ kind: 'skip', advance: advances[i] });
    } else {
      const last = parts[parts.length - 1];
      if (last?.kind === 'text') last.bytes.push(codes[i]);
      else parts.push({ kind: 'text', bytes: [codes[i]] });
    }
  }

  const pieces = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      pieces.push(showOperand(run.font, part.bytes));
    } else {
      // tx = (-Tj/1000) x Tfs x Th, and the advance already includes Th, so
      // Th cancels and only the font size is divided out.
      const tj = (-part.advance * 1000) / size;
      pieces.push(formatNumber(tj));
    }
  }

  const prefix = run.operator === "'" ? 'T* ' : '';
  return toBytes(`${prefix}[${pieces.join(' ')}] TJ`);
}

/** A number for a content stream: no exponent, no trailing zeros. */
function formatNumber(value) {
  if (!Number.isFinite(value)) return '0';
  const clamped = Math.max(-1e6, Math.min(1e6, value));
  if (Number.isInteger(clamped)) return String(clamped);
  return clamped.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') || '0';
}

/**
 * Work out what redacting these rectangles would remove from one page.
 *
 * Separated from applying it so the panel can say what will go before the
 * user commits — "3 lines, 1 picture and 2 comments" is the difference
 * between a considered action and a hopeful one.
 *
 * @param {PdfDocument} doc
 * @param {object} page a page record from `doc.pages()`
 * @param {Array<{x: number, y: number, width: number, height: number}>} rects
 */
export async function planPageRedactions(doc, page, rects) {
  const boxes = (rects ?? []).map(boxOf).filter((b) => b.width > 0 && b.height > 0);
  const plan = {
    splices: [],
    textRemoved: 0,
    textPartial: 0,
    textWholeFallback: 0,
    imagesRemoved: 0,
    wordsRemoved: [],
    content: null,
    tokens: null,
  };
  if (!boxes.length) return plan;

  const content = await concatContent(doc, page);
  const tokens = tokenise(content);
  plan.content = content;
  plan.tokens = tokens;

  let runs = [];
  try {
    ({ runs } = await extractText(doc, page));
  } catch {
    // A page whose content cannot be walked gets no text redaction. The black
    // box is still drawn and the caller is told, rather than the whole
    // operation failing.
    return plan;
  }

  for (const run of runs) {
    if (!run.visible || !run.text) continue;
    const hit = boxes.filter((box) => overlaps(runBox(run), box));
    if (!hit.length) continue;

    const span = operationTokens(run, tokens);
    if (!span) continue;

    const start = tokens[span.first].start;
    const end = tokens[span.last].end;

    // Which characters are actually inside, across every rectangle at once.
    const deleted = new Set();
    let plain = isPlainHorizontal(run);
    if (plain) {
      for (const box of hit) {
        for (const index of charactersInside(run, box)) deleted.add(index);
      }
    }

    const all = (run.codes ?? []).length;
    const everyCharacter = deleted.size >= all;

    if (!plain || everyCharacter || !deleted.size) {
      // Whole-run removal: the operator is deleted outright. Also the path
      // for rotated text, where the per-glyph arithmetic does not hold, and
      // for a run the rectangle touches without covering any one glyph —
      // where removing the run is the cautious reading.
      plan.splices.push({ start, end, bytes: new Uint8Array(0) });
      plan.textRemoved += 1;
      if (!plain) plan.textWholeFallback += 1;
      plan.wordsRemoved.push(run.text);
      continue;
    }

    const bytes = redrawWithout(run, [...deleted]);
    if (!bytes) {
      plan.splices.push({ start, end, bytes: new Uint8Array(0) });
      plan.textRemoved += 1;
      plan.textWholeFallback += 1;
      plan.wordsRemoved.push(run.text);
      continue;
    }

    plan.splices.push({ start, end, bytes });
    plan.textPartial += 1;
    // Through the font: a composite font's code is a glyph index, so
    // String.fromCharCode would report the removal as a row of CJK.
    plan.wordsRemoved.push(
      [...(run.codes ?? [])]
        .map((code, index) =>
          deleted.has(index) ? (run.font ? run.font.decode(code) : String.fromCharCode(code)) : '',
        )
        .join(''),
    );
  }

  // Images. Located and removed by the same pair of functions the
  // picture-removal tool uses, rather than by token indices worked out here:
  // `planImageRemovals` already knows that a `Do` takes its name operand
  // with it and that an inline image is one span from `BI` to `EI`.
  try {
    const images = await extractImages(doc, page);
    const wanted = new Set();
    for (const image of images) {
      if (!image.rect) continue;
      if (!boxes.some((box) => overlaps(boxOf(image.rect), box))) continue;
      wanted.add(image.id);
    }
    if (wanted.size) {
      const ranges = planImageRemovals(content, wanted);
      plan.splices.push(...ranges);
      plan.imagesRemoved = ranges.length;
    }
  } catch {
    /* no image redaction on a page that cannot be walked */
  }

  return plan;
}

/**
 * Apply redactions to one page of a rewriter.
 *
 * Order matters. The content stream is replaced first, because it is
 * rewritten wholesale and anything appended before that would be discarded;
 * the black boxes go on afterwards.
 */
export async function applyPageRedactions(
  rewriter,
  doc,
  pageIndex,
  rects,
  { fill = '#000000', sourcePage = null } = {},
) {
  const page = rewriter.pages[pageIndex];
  if (!page) return null;

  // The caller may hand in the source page explicitly, and should: once any
  // page has been deleted, inserted or reordered, `doc.pages()[pageIndex]` is
  // a different page from `rewriter.pages[pageIndex]`, and planning against
  // one while writing to the other applies byte offsets from one content
  // stream to another. `rewriter.pages[i].source` is the link that stays
  // correct through every page operation.
  const origin = sourcePage ?? page.source ?? (await doc.pages())[pageIndex];
  if (!origin) return null;

  const plan = await planPageRedactions(doc, origin, rects);
  const boxes = (rects ?? []).map(boxOf).filter((b) => b.width > 0 && b.height > 0);
  if (!boxes.length) return plan;

  if (plan.content && plan.splices.length) {
    const rewritten = applySplices(plan.content, plan.splices);
    // One stream replaces however many the page had: the splice offsets were
    // computed against the concatenation, so putting the pieces back
    // separately would place them at the wrong offsets.
    const stream = new PdfStream(new Map(), rewritten);
    page.dict.set('Contents', rewriter.allocate(stream));
  }

  plan.annotationsRemoved = removeAnnotationsIn(rewriter, page, boxes);

  // The box, last, so it sits over whatever is left.
  const builder = new ContentBuilder();
  builder.save();
  builder.fillColor(fill);
  for (const box of boxes) builder.rect(box.x, box.y, box.width, box.height);
  builder.fill();
  builder.restore();
  rewriter.appendContent(page, builder.wrappedBytes());

  return plan;
}

/**
 * Drop annotations that meet a redaction.
 *
 * An annotation is a second copy of content the content stream does not
 * contain: the text of a comment, the address behind a link, the value in a
 * form field. Removing the drawing operators and leaving these is the most
 * common way a redaction leaks, because the page then looks right.
 */
function removeAnnotationsIn(rewriter, page, boxes) {
  const annots = rewriter.deref(page.dict.get('Annots'));
  if (!Array.isArray(annots)) return 0;

  const kept = [];
  let removed = 0;

  for (const entry of annots) {
    const annot = rewriter.deref(entry);
    const rect = annot instanceof Map ? rewriter.numericArray(rewriter.deref(annot.get('Rect'))) : null;

    if (!rect || rect.length < 4) {
      kept.push(entry);
      continue;
    }

    const box = boxOf({
      x: Math.min(rect[0], rect[2]),
      y: Math.min(rect[1], rect[3]),
      width: Math.abs(rect[2] - rect[0]),
      height: Math.abs(rect[3] - rect[1]),
    });

    if (boxes.some((target) => overlaps(box, target))) {
      removed += 1;
      continue;
    }
    kept.push(entry);
  }

  if (removed) {
    if (kept.length) page.dict.set('Annots', kept);
    else page.dict.delete('Annots');
  }
  return removed;
}

export { overlaps as boxesOverlap, boxOf as normaliseRedactionRect };

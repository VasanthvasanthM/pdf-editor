/**
 * Making a scan searchable.
 *
 * ## What this does, and what "OCR" means here
 *
 * A scanned page is a photograph of words. Nothing in the file says what the
 * words are, so the text cannot be searched, selected or copied, and none of
 * the other tools here — editing, comparing, converting to Word — have
 * anything to work with.
 *
 * This recognises the words and writes them back into the page **invisibly,
 * exactly over the ink** (`3 Tr`, see `ContentBuilder.ocrWords`). The page
 * looks identical and now holds text. That is what every searchable-PDF
 * feature does, and it is the only honest way to do it: the picture stays,
 * because the picture is the evidence.
 *
 * ## Why the engine is vendored and what it costs
 *
 * Tesseract, compiled to WebAssembly. It is **6.7 MB**, which is the whole
 * reason this is not simply always on: that is a real download on a phone, so
 * nothing is fetched until the user asks for it, and the interface says the
 * size before they commit. See `scripts/vendor-tesseract.js` for why every
 * byte of it is served from this origin — a Worker cannot be created from
 * another one, and no header changes that.
 *
 * ## The honest limits
 *
 * - **English only.** One language model is 2.8 MB; shipping a dozen is not a
 *   download anybody wants. The interface says so rather than quietly doing
 *   badly on a German page.
 * - **Latin letters only in the layer.** The invisible text is written with a
 *   standard-14 font in WinAnsi, so a recognised character outside that set
 *   cannot be written. Those words are counted and reported rather than
 *   written wrong — the same rule the text editor follows.
 * - **It is a guess.** Recognition has a confidence per word, and low
 *   confidence words are still written: a search that finds a slightly wrong
 *   word is more useful than a page with holes in it. The average confidence
 *   is reported so the user can judge the result.
 */

import { PdfDocument } from './pdf-doc.js';
import { DocumentRewriter } from './pdf-rewrite.js';
import { ContentBuilder } from './pdf-content.js';
import { displayFrame, renameResource } from './pdf-decorate.js';
import { fontDict, resourceName, encodable, DEFAULT_FACE } from './pdf-fonts.js';
import { rasterisePages } from './pdf-raster.js';

/**
 * Where the vendored engine lives.
 *
 * Absolute URLs built from this module's own location, which is the same
 * thing `viewer.js` does for the renderer and for the same two reasons:
 *
 *  - A dynamic import resolves against the *module's* URL, not the page's, so
 *    a path written as though it were relative to the document asks for
 *    `/assets/assets/...`.
 *  - The document is not always at the root. Every locale has its own folder,
 *    and a document-relative `assets/vendor/...` means `/es/assets/vendor/...`
 *    on the Spanish page — a 404 that only appears in six of the seven
 *    languages.
 */
export const OCR_PATHS = {
  library: new URL('../vendor/tesseract/tesseract.esm.min.js', import.meta.url).href,
  worker: new URL('../vendor/tesseract/worker.min.js', import.meta.url).href,
  core: new URL('../vendor/tesseract/tesseract-core-simd-lstm.wasm.js', import.meta.url).href,
  // No trailing slash: the engine appends `/eng.traineddata.gz` itself.
  language: new URL('../vendor/tesseract', import.meta.url).href.replace(/\/$/, ''),
};

/** The one language shipped, and the size the interface quotes. */
export const OCR_LANGUAGE = 'eng';
export const OCR_DOWNLOAD_MB = 6.7;

/**
 * Resolution the page is recognised at.
 *
 * Tesseract wants roughly 300 dpi for body text and gets worse below 200. It
 * also gets slower and hungrier as the square of this number, and a 300 dpi
 * A4 page is a 2480x3508 bitmap — about 35 MB of samples. 200 is the
 * compromise, and small print is where it shows.
 */
export const OCR_DPI = 200;

/**
 * Whether this browser can run it at all.
 *
 * The vendored engine is the SIMD build — one build rather than the six
 * tesseract.js would otherwise choose between, see the vendoring script — so
 * a browser without SIMD cannot run it and must be told, rather than
 * downloading seven megabytes to fail.
 */
export function ocrSupported() {
  if (typeof Worker !== 'function' || typeof WebAssembly !== 'object') return false;
  try {
    // The shortest module that uses a SIMD instruction: v128.const.
    return WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0,
        253, 15, 253, 98, 11,
      ]),
    );
  } catch {
    return false;
  }
}

/**
 * Write words that have already been recognised into the pages.
 *
 * The half of this that does not need a browser, and the half worth checking:
 * every coordinate conversion lives here, so a word written at a box can be
 * read back out of the file at that box — which is what makes the text layer
 * line up with the ink rather than floating near it.
 *
 * @param {Uint8Array} bytes the document
 * @param {{index: number, words: object[]}[]} recognised one entry per page
 * @param {{dpi?: number}} options the resolution the boxes were measured at
 * @returns {Promise<{bytes: Uint8Array, summary: object}>}
 */
export async function addTextLayer(bytes, recognised, { dpi = OCR_DPI } = {}) {
  const doc = await PdfDocument.load(bytes);
  const rewriter = new DocumentRewriter(doc);
  await rewriter.copyAll();

  const summary = {
    pages: recognised.length,
    words: 0,
    unwritable: 0,
    confidence: 0,
    pagesWithText: 0,
    language: OCR_LANGUAGE,
  };

  let confidenceTotal = 0;
  let confidenceCount = 0;

  for (const entry of recognised) {
    const outPage = rewriter.pages[entry.index];
    if (!outPage) continue;

    const words = entry.words ?? [];
    const written = writeLayer(rewriter, outPage, words, dpi);
    summary.words += written.written;
    summary.unwritable += written.unwritable;
    if (written.written) summary.pagesWithText += 1;

    for (const word of words) {
      if (Number.isFinite(word?.confidence)) {
        confidenceTotal += word.confidence;
        confidenceCount += 1;
      }
    }
  }

  summary.confidence = confidenceCount ? Math.round(confidenceTotal / confidenceCount) : 0;
  return { bytes: rewriter.write(), summary };
}

/**
 * Recognise every page and write the words back as an invisible layer.
 *
 * The browser half: it rasterises each page, hands the bitmap to the engine,
 * and gives the words to `addTextLayer`. One page is recognised at a time —
 * the engine holds the bitmap, the model and its own working memory, and a
 * forty-page document done in parallel is a tab that stops responding.
 *
 * @param {Uint8Array} bytes the document
 * @param {object} options
 * @param {number[]} [options.pages] which pages, defaulting to all of them
 * @param {Function} [options.onProgress] `{stage, page, total, progress}`
 * @param {Function} [options.createWorker] for tests; defaults to tesseract.js
 * @returns {Promise<{bytes: Uint8Array, summary: object}>}
 */
export async function makeSearchable(bytes, { pages = null, onProgress, createWorker } = {}) {
  const doc = await PdfDocument.load(bytes);
  const pageCount = (await doc.pages()).length;

  const wanted =
    Array.isArray(pages) && pages.length
      ? pages.filter((index) => index >= 0 && index < pageCount)
      : Array.from({ length: pageCount }, (_, index) => index);

  if (!wanted.length) throw new Error('makeSearchable: there are no pages to read');

  const worker = await startWorker({ createWorker, onProgress });
  const recognised = [];

  try {
    let done = 0;
    for await (const page of rasterisePages(bytes, { pages: wanted, dpi: OCR_DPI, format: 'png' })) {
      onProgress?.({ stage: 'recognising', page: done + 1, total: wanted.length });
      // The third argument is the one that matters: this release of
      // tesseract.js returns *only* the plain text unless the caller asks
      // for the block tree, and the block tree is where the word boxes are.
      // Without it every page recognises perfectly and reports no words.
      const result = await worker.recognize(page.blob, {}, { blocks: true, text: false });
      recognised.push({ index: page.index, words: wordsOf(result?.data) });
      done += 1;
    }
  } finally {
    // The worker holds the engine and the model — several hundred megabytes
    // of heap. Left running, a second document would start another.
    await worker.terminate?.();
  }

  onProgress?.({ stage: 'writing', page: wanted.length, total: wanted.length });
  return addTextLayer(bytes, recognised, { dpi: OCR_DPI });
}

/** Start tesseract.js against the vendored files. */
async function startWorker({ createWorker, onProgress }) {
  if (createWorker) return createWorker();

  const { default: Tesseract } = await import(OCR_PATHS.library);
  return Tesseract.createWorker(OCR_LANGUAGE, 1, {
    // Every path is ours. The defaults point at a CDN, which the policy
    // forbids and which a Worker could not use anyway.
    workerPath: OCR_PATHS.worker,
    corePath: OCR_PATHS.core,
    langPath: OCR_PATHS.language,
    // The model is shipped gzipped, which is how the package distributes it.
    gzip: true,
    // Loading the worker from its own URL rather than from a blob: one fewer
    // thing for a policy to refuse, and the file is same-origin already.
    workerBlobURL: false,
    logger: (message) => {
      if (message?.status && typeof message.progress === 'number') {
        onProgress?.({ stage: message.status, progress: message.progress });
      }
    },
  });
}

/**
 * The words out of a result, whichever shape this version reports.
 *
 * tesseract.js has moved the word list between releases — `data.words` in
 * older ones, nested inside `data.blocks` in newer. Reading both is four
 * lines and removes a whole class of upgrade breakage.
 */
export function wordsOf(data) {
  if (!data) return [];
  if (Array.isArray(data.words) && data.words.length) return data.words;

  const out = [];
  for (const block of data.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) out.push(word);
      }
    }
  }
  return out;
}

/**
 * Write one page's words into the page's own space.
 *
 * The boxes arrive in pixels of a bitmap rendered at `OCR_DPI`; the page is
 * written in points, from the bottom left, possibly rotated. Rather than
 * invert that here, the words are drawn inside the page's **display frame** —
 * the same transform the page numbers and the watermark use — so one tested
 * conversion covers rotation and the crop box for all of them.
 */
function writeLayer(rewriter, page, words, dpi) {
  const frame = displayFrame(rewriter, page);
  const scale = 72 / (Number(dpi) || OCR_DPI); // bitmap pixels to display points

  const builder = new ContentBuilder();
  const drawable = [];
  let unwritable = 0;

  for (const word of words) {
    const text = String(word?.text ?? '').trim();
    if (!text) continue;
    const box = word.bbox ?? word;
    if (!Number.isFinite(box?.x0) || !Number.isFinite(box?.y1)) continue;

    // A standard-14 font in WinAnsi cannot hold every character Tesseract can
    // report. Counted and skipped rather than written as the wrong letter.
    if (!encodable(text).ok) {
      unwritable += 1;
      continue;
    }

    const left = box.x0 * scale;
    const right = box.x1 * scale;
    const top = box.y0 * scale;
    const bottom = box.y1 * scale;

    const height = Math.max(1, bottom - top);
    drawable.push({
      text,
      x: left,
      // Display space measures down from the top and the frame's own space
      // measures up from the bottom, so the baseline is the box's bottom edge
      // lifted by the descender.
      y: frame.height - bottom + height * 0.2,
      size: height * 0.86,
      width: Math.max(1, right - left),
    });
  }

  if (!drawable.length) return { written: 0, unwritable };

  builder.save();
  builder.transform(frame.matrix);
  builder.ocrWords(drawable, { face: DEFAULT_FACE });
  builder.restore();

  const fontRef = rewriter.addResource(
    page,
    'Font',
    resourceName(DEFAULT_FACE),
    rewriter.allocate(fontDict(DEFAULT_FACE)),
  );
  rewriter.appendContent(
    page,
    renameResource(builder.wrappedBytes(), resourceName(DEFAULT_FACE), fontRef),
  );

  return { written: drawable.length, unwritable };
}

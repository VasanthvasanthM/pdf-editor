/**
 * Pages as pictures: the PDF-to-JPEG path.
 *
 * ## Why this does not use the on-screen viewer
 *
 * `viewer.js` already renders pages, and reusing its canvases would be the
 * obvious shortcut. It would also be wrong twice over. Those canvases are
 * sized for the current zoom, so the export would silently change resolution
 * when the user happened to be zoomed out; and they render the *preview*
 * document, which deliberately excludes the overlay the user has been
 * placing. An export that omits the signature someone just added is worse
 * than no export.
 *
 * So this opens its own pdf.js document on the bytes the Download button
 * would have produced, and renders at a resolution the user asked for in
 * dots per inch rather than in zoom levels.
 *
 * ## Why it is a generator
 *
 * One page of A4 at 300 dpi is 2480 x 3508 x 4 bytes — 35 MB of canvas. A
 * forty-page document rendered before any of it is handed back is 1.4 GB and
 * the tab is killed with no message, which is the worst failure mode
 * available: the user loses the work and is told nothing. Yielding each page
 * and releasing its canvas keeps the peak at one page regardless of the
 * document's length, and lets the caller show progress through a long job.
 *
 * ## Resolution, and why it is capped
 *
 * `scale = dpi / 72`, because PDF user space is 72 units to the inch. The
 * largest page PDF allows is 14 400 points — 200 inches — and at 300 dpi that
 * is 60 000 pixels on a side. Every browser refuses a canvas that big, some
 * by throwing and some by handing back a blank one, so the scale is reduced
 * per page until it fits and the result says it happened. A quietly blank
 * image is not an acceptable answer to "export this page".
 */

import { loadPdfjs } from './viewer.js';

/** Resolutions offered, in dots per inch. 150 is the screen-reading default. */
export const RASTER_DPI = [72, 96, 150, 200, 300, 600];

export const RASTER_FORMATS = {
  jpeg: { mime: 'image/jpeg', extension: 'jpg', lossy: true },
  png: { mime: 'image/png', extension: 'png', lossy: false },
  webp: { mime: 'image/webp', extension: 'webp', lossy: true },
};

/**
 * Hard ceilings on one rendered page.
 *
 * `MAX_SIDE` is below Chrome's 16 384 and well below the 65 535 the spec
 * allows, because the real limit is the GPU's texture size and it is lower on
 * phones. `MAX_AREA` is the one that actually bites: Safari on iOS has
 * historically refused anything past about 16.7 million pixels, and a canvas
 * over the limit comes back transparent rather than throwing — so the cap has
 * to be ours rather than discovered.
 */
const MAX_SIDE = 8192;
const MAX_AREA = 40_000_000;

/**
 * Render pages to image blobs, one at a time.
 *
 * @param {Uint8Array} bytes the document to render
 * @param {{
 *   pages?: number[],
 *   dpi?: number,
 *   format?: 'jpeg'|'png'|'webp',
 *   quality?: number,
 *   signal?: AbortSignal,
 * }} options
 * @yields {{index: number, blob: Blob, width: number, height: number,
 *           dpi: number, requestedDpi: number, reduced: boolean}}
 */
export async function* rasterisePages(bytes, options = {}) {
  const {
    pages = null,
    dpi = 150,
    format = 'jpeg',
    quality = 0.9,
    signal = null,
  } = options;

  const spec = RASTER_FORMATS[format] ?? RASTER_FORMATS.jpeg;
  const requestedDpi = clamp(Number(dpi) || 150, 36, 1200);

  const lib = await loadPdfjs();
  const task = lib.getDocument({
    // Copied, because pdf.js transfers the buffer to its worker and neuters
    // the original — and the caller still needs those bytes to save from.
    data: bytes.slice(),
    standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
    isEvalSupported: false,
    enableXfa: false,
  });

  const doc = await task.promise;
  try {
    const wanted =
      Array.isArray(pages) && pages.length
        ? pages.filter((n) => Number.isInteger(n) && n >= 0 && n < doc.numPages)
        : Array.from({ length: doc.numPages }, (_, i) => i);

    for (const index of wanted) {
      if (signal?.aborted) return;

      const proxy = await doc.getPage(index + 1);
      // `getViewport` already applies /Rotate and /CropBox, so a rotated scan
      // exports the way up it is read rather than the way up it is stored.
      const base = proxy.getViewport({ scale: 1 });
      const { scale, reduced } = fitScale(base.width, base.height, requestedDpi / 72);
      const viewport = proxy.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      // `alpha: false` for a lossy format, because JPEG has no transparency
      // and a transparent background becomes black in most encoders — the
      // single most-reported bug in every PDF-to-image tool.
      const context = canvas.getContext('2d', { alpha: !spec.lossy });
      if (!context) {
        release(canvas);
        continue;
      }

      // Paper is white. A PDF's background is "whatever the paper is" and is
      // not drawn, so without this a PNG export comes out with transparent
      // gaps wherever the page was blank.
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);

      try {
        await proxy.render({ canvasContext: context, viewport }).promise;
        if (signal?.aborted) return;

        const blob = await toBlob(canvas, spec.mime, quality);
        if (!blob) continue;

        yield {
          index,
          blob,
          width: canvas.width,
          height: canvas.height,
          dpi: Math.round(scale * 72),
          requestedDpi,
          reduced,
          extension: spec.extension,
        };
      } finally {
        // Before the next page, not after the loop: the whole point is that
        // only one page's canvas is alive at a time.
        release(canvas);
        proxy.cleanup?.();
      }
    }
  } finally {
    try {
      await doc.destroy();
    } catch {
      /* already gone */
    }
  }
}

/**
 * Render one page to `ImageData`, for comparing it with another.
 *
 * Separate from `rasterisePages` because the shapes wanted are different: an
 * export wants encoded blobs one at a time and the smallest possible peak
 * memory, while a comparison wants raw samples for two pages at once and
 * needs them at *identical* dimensions or every pixel reads as changed.
 *
 * `width` and `height` force the output size. Passing the larger of the two
 * pages' natural sizes means neither is scaled up and blurred into a
 * difference that is not there.
 *
 * @param {Uint8Array} bytes
 * @param {number} pageIndex
 * @param {{dpi?: number, width?: number, height?: number}} options
 * @returns {Promise<{data: ImageData, width: number, height: number}|null>}
 */
export async function renderPageImageData(bytes, pageIndex, options = {}) {
  const { dpi = 96, width = 0, height = 0 } = options;

  const lib = await loadPdfjs();
  const task = lib.getDocument({
    data: bytes.slice(),
    standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
    isEvalSupported: false,
    enableXfa: false,
  });

  const doc = await task.promise;
  try {
    if (pageIndex < 0 || pageIndex >= doc.numPages) return null;
    const proxy = await doc.getPage(pageIndex + 1);
    const base = proxy.getViewport({ scale: 1 });

    // An explicit size wins, and is fitted rather than stretched so the page
    // keeps its shape; otherwise the requested resolution decides.
    const natural = fitScale(base.width, base.height, clamp(Number(dpi) || 96, 36, 600) / 72);
    const scale =
      width > 0 && height > 0
        ? Math.min(width / base.width, height / base.height)
        : natural.scale;

    const viewport = proxy.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, width || Math.floor(viewport.width));
    canvas.height = Math.max(1, height || Math.floor(viewport.height));

    const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    if (!context) return null;

    // White behind the page. Without it a blank area is transparent, which
    // reads as black once the samples are compared and makes two identical
    // blank pages differ everywhere.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);

    await proxy.render({ canvasContext: context, viewport }).promise;
    const data = context.getImageData(0, 0, canvas.width, canvas.height);

    const out = { data, width: canvas.width, height: canvas.height };
    release(canvas);
    proxy.cleanup?.();
    return out;
  } finally {
    try {
      await doc.destroy();
    } catch {
      /* already gone */
    }
  }
}

/**
 * The natural pixel size of a page at a given resolution.
 *
 * Needed before rendering either page of a comparison, so the larger of the
 * two can be chosen as the size both are drawn at.
 */
export async function pageSizes(bytes, { dpi = 96 } = {}) {
  const lib = await loadPdfjs();
  const task = lib.getDocument({
    data: bytes.slice(),
    standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
    isEvalSupported: false,
    enableXfa: false,
  });

  const doc = await task.promise;
  try {
    const scale = clamp(Number(dpi) || 96, 36, 600) / 72;
    const out = [];
    for (let index = 0; index < doc.numPages; index += 1) {
      const proxy = await doc.getPage(index + 1);
      const base = proxy.getViewport({ scale: 1 });
      const fitted = fitScale(base.width, base.height, scale);
      out.push({
        width: Math.max(1, Math.floor(base.width * fitted.scale)),
        height: Math.max(1, Math.floor(base.height * fitted.scale)),
      });
      proxy.cleanup?.();
    }
    return out;
  } finally {
    try {
      await doc.destroy();
    } catch {
      /* already gone */
    }
  }
}

/**
 * Reduce a scale until the canvas is within both limits.
 *
 * Returns the scale actually usable and whether it had to be lowered, so the
 * caller can tell the user the export is 180 dpi rather than the 600 they
 * asked for instead of leaving them to measure it.
 */
export function fitScale(width, height, scale) {
  let used = scale;
  let reduced = false;

  const bySide = Math.min(MAX_SIDE / (width * used), MAX_SIDE / (height * used));
  if (bySide < 1) {
    used *= bySide;
    reduced = true;
  }

  const byArea = Math.sqrt(MAX_AREA / (width * used * height * used));
  if (byArea < 1) {
    used *= byArea;
    reduced = true;
  }

  return { scale: Math.max(0.01, used), reduced };
}

/** `canvas.toBlob` as a promise, since the callback form is the only one. */
function toBlob(canvas, mime, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, quality);
  });
}

/**
 * Free a canvas's backing store.
 *
 * Zeroing the dimensions is what actually releases the memory; dropping the
 * reference leaves it allocated until the collector runs, which on iOS is
 * routinely several pages too late. `viewer.js` does the same thing for the
 * same reason.
 */
function release(canvas) {
  canvas.width = 0;
  canvas.height = 0;
}

function clamp(value, low, high) {
  return value < low ? low : value > high ? high : value;
}

/**
 * An estimate of what an export will weigh, for a warning before it starts.
 *
 * Deliberately rough and deliberately pessimistic: being told "this may take
 * a moment" and having it be quick is a far better outcome than a tab that
 * stops responding for ninety seconds with no explanation.
 */
export function rasterEstimate(pageCount, widthPt, heightPt, dpi) {
  const scale = dpi / 72;
  const perPagePixels = widthPt * scale * heightPt * scale;
  return {
    perPagePixels,
    perPageCanvasBytes: perPagePixels * 4,
    // JPEG at quality 0.9 on text-and-line-art pages lands near a tenth of a
    // byte per pixel; photographs run several times that.
    totalFileBytes: perPagePixels * 0.12 * pageCount,
  };
}

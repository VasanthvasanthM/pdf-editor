/**
 * Turning browser bitmaps into PDF image XObjects.
 *
 * ## Why PNG bytes cannot simply be dropped in
 *
 * PDF has a filter for JPEG (`/DCTDecode`) and one for JPEG 2000, and none for
 * PNG. A PNG's bytes are not a valid image stream no matter which filter is
 * declared, so the file either fails to render the image or fails to open. The
 * image has to be decoded to raw samples and recompressed with `/FlateDecode`,
 * which is the same algorithm PNG uses internally — so nothing is lost, and
 * the result is usually within a few percent of the PNG's own size.
 *
 * ## Why transparency needs a second stream
 *
 * A PDF image has no alpha channel. Transparency is a separate greyscale image
 * in `/SMask`, the same size, where each sample is one pixel's opacity. This
 * matters more than it sounds for a signature: a signature drawn on an opaque
 * white background covers the line it is supposed to sit on, and a signature
 * placed over a form's boxes blanks them out. With an `/SMask`, only the ink
 * marks the page.
 *
 * ## Why the colour space is chosen rather than always RGB
 *
 * Ink is almost always a single colour, and storing one grey sample per pixel
 * instead of three cuts the stream to a third before compression even starts.
 * A drawn signature at a usable resolution is the largest thing this tool adds
 * to a page, so it is worth the check.
 */

import { PdfStream, name } from './pdf-lex.js';
import { deflate } from './pdf-filters.js';

/** Below this alpha a pixel is treated as fully transparent. */
const ALPHA_FLOOR = 2;

/**
 * Build an image XObject from RGBA samples.
 *
 * @param {{width: number, height: number, data: Uint8ClampedArray|Uint8Array}} bitmap
 *        `data` is RGBA, 8 bits per component, row-major — exactly what
 *        `CanvasRenderingContext2D.getImageData()` returns.
 * @returns {Promise<{image: PdfStream, smask: PdfStream|null, empty: boolean}>}
 */
export async function embedRgba({ width, height, data }) {
  const pixels = width * height;
  if (!(pixels > 0) || data.length < pixels * 4) {
    throw new Error('embedRgba: bitmap dimensions do not match the sample data');
  }

  let hasAlpha = false;
  let grayscale = true;
  let anyInk = false;

  for (let i = 0; i < pixels; i += 1) {
    const offset = i * 4;
    const r = data[offset];
    const g = data[offset + 1];
    const b = data[offset + 2];
    const a = data[offset + 3];

    if (a < 255) hasAlpha = true;
    if (a >= ALPHA_FLOOR) anyInk = true;
    if (r !== g || g !== b) grayscale = false;

    // Both answers are known as soon as one opaque colour pixel is seen.
    if (hasAlpha && !grayscale && anyInk) break;
  }

  if (!anyInk) return { image: null, smask: null, empty: true };

  const components = grayscale ? 1 : 3;
  const colour = new Uint8Array(pixels * components);
  const alpha = hasAlpha ? new Uint8Array(pixels) : null;

  for (let i = 0; i < pixels; i += 1) {
    const from = i * 4;
    if (grayscale) {
      colour[i] = data[from];
    } else {
      const to = i * 3;
      colour[to] = data[from];
      colour[to + 1] = data[from + 1];
      colour[to + 2] = data[from + 2];
    }
    if (alpha) alpha[i] = data[from + 3];
  }

  const image = new PdfStream(
    new Map([
      ['Type', name('XObject')],
      ['Subtype', name('Image')],
      ['Width', width],
      ['Height', height],
      ['ColorSpace', name(grayscale ? 'DeviceGray' : 'DeviceRGB')],
      ['BitsPerComponent', 8],
      ['Filter', name('FlateDecode')],
    ]),
    await deflate(colour),
  );

  let smask = null;
  if (alpha) {
    smask = new PdfStream(
      new Map([
        ['Type', name('XObject')],
        ['Subtype', name('Image')],
        ['Width', width],
        ['Height', height],
        ['ColorSpace', name('DeviceGray')],
        ['BitsPerComponent', 8],
        ['Filter', name('FlateDecode')],
      ]),
      await deflate(alpha),
    );
  }

  return { image, smask, empty: false };
}

/**
 * Build an image XObject from JPEG bytes, without re-encoding them.
 *
 * A photographed signature or a scanned page is already JPEG, and decoding it
 * to samples only to deflate them would both inflate the file and add a
 * generation of loss for nothing. `/DCTDecode` hands the original bytes
 * straight to the reader's own decoder.
 *
 * JPEG carries no alpha, so a photographed signature arrives on whatever paper
 * it was written on. `thresholdToAlpha` exists for that case.
 */
export function embedJpeg(bytes, { width, height, grayscale = false } = {}) {
  const dimensions = width && height ? { width, height } : readJpegSize(bytes);
  if (!dimensions) throw new Error('embedJpeg: could not read the JPEG dimensions');

  return new PdfStream(
    new Map([
      ['Type', name('XObject')],
      ['Subtype', name('Image')],
      ['Width', dimensions.width],
      ['Height', dimensions.height],
      ['ColorSpace', name(grayscale ? 'DeviceGray' : 'DeviceRGB')],
      ['BitsPerComponent', 8],
      ['Filter', name('DCTDecode')],
    ]),
    bytes,
  );
}

/**
 * Read a JPEG's dimensions from its own markers.
 *
 * Needed because `/Width` and `/Height` must match the compressed data
 * exactly; a mismatch produces a smeared or blank image rather than an error.
 */
export function readJpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1; // resynchronise over padding
      continue;
    }
    const marker = bytes[offset + 1];

    // Standalone markers carry no length field.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // image data reached

    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;

    // Any SOF marker but the arithmetic-coded and hierarchical ones.
    const isFrameHeader =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);

    if (isFrameHeader) {
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    offset += 2 + length;
  }
  return null;
}

/**
 * Make the paper behind a photographed signature transparent.
 *
 * People photograph a signature on white paper, and placing that as-is drops a
 * white rectangle over the document. Removing the background properly is a
 * segmentation problem; for ink on paper a luminance threshold is genuinely
 * enough, because the only two things in the frame are dark ink and light
 * paper.
 *
 * The threshold is applied with a soft edge rather than a hard cut, so the
 * antialiased edge of each stroke keeps its shading instead of turning into a
 * jagged one-bit mask. Operates in place on the RGBA data.
 *
 * @param {Uint8ClampedArray|Uint8Array} data RGBA samples, modified in place.
 * @param {{threshold?: number, softness?: number, ink?: string}} options
 *        `threshold` is the luminance above which a pixel counts as paper.
 */
export function thresholdToAlpha(data, { threshold = 190, softness = 60 } = {}) {
  const span = Math.max(1, softness);

  for (let i = 0; i < data.length; i += 4) {
    // Rec. 601 luma: matches how dark the pixel looks, which is what the
    // threshold is really about.
    const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];

    // 0 at the threshold, 1 once a full `softness` below it.
    const opacity = Math.min(1, Math.max(0, (threshold - luma) / span));
    data[i + 3] = Math.round(opacity * 255);

    // Push the surviving ink toward its own darkest value so a grey scan
    // reads as ink rather than as a smudge.
    if (opacity > 0) {
      const ink = Math.min(255, Math.round(luma * (1 - opacity * 0.65)));
      data[i] = ink;
      data[i + 1] = ink;
      data[i + 2] = ink;
    }
  }
  return data;
}

/**
 * Crop fully transparent margins from an RGBA bitmap.
 *
 * A signature drawn on a large canvas is mostly empty space, and placing the
 * untrimmed bitmap means the visible ink is a fraction of the box the user
 * dragged — so it looks wrong and small, and the user compensates by making it
 * huge. Trimming first makes the placed box and the ink agree.
 *
 * Returns null when the bitmap is entirely transparent.
 */
export function trimTransparent({ width, height, data }, padding = 2) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] < ALPHA_FLOOR) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0) return null;

  minX = Math.max(0, minX - padding);
  minY = Math.max(0, minY - padding);
  maxX = Math.min(width - 1, maxX + padding);
  maxY = Math.min(height - 1, maxY + padding);

  const outWidth = maxX - minX + 1;
  const outHeight = maxY - minY + 1;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);

  for (let y = 0; y < outHeight; y += 1) {
    const from = ((minY + y) * width + minX) * 4;
    out.set(data.subarray(from, from + outWidth * 4), y * outWidth * 4);
  }

  return { width: outWidth, height: outHeight, data: out };
}

/** Attach an /SMask to an image, allocating it through the rewriter. */
export function attachSmask(rewriter, image, smask) {
  if (!smask) return image;
  image.dict.set('SMask', rewriter.allocate(smask));
  return image;
}

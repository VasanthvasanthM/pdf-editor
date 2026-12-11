/**
 * Writing PNG, for the formats that will not take a PDF image stream.
 *
 * ## Why this is needed
 *
 * A PDF image is raw samples plus a dictionary saying how to read them. Word,
 * PowerPoint and Excel take pictures as PNG or JPEG and nothing else, so an
 * image that arrived in a PDF as deflated samples has to be wrapped in a
 * container before it can be handed over. JPEG passes through untouched —
 * `/DCTDecode` data *is* a JPEG — and everything else becomes a PNG here.
 *
 * ## Why not a canvas
 *
 * `canvas.toBlob('image/png')` would do this in one line, and it is the
 * obvious answer. It also costs a decode, an upload to the GPU, a read back,
 * and a dependency on a DOM — which means the conversion could only be tested
 * in a browser. This is forty lines of arithmetic over the samples, runs in
 * Node, and is checked there against PIL.
 *
 * ## The format, in one paragraph
 *
 * A PNG is an eight-byte signature then a sequence of length-tagged chunks,
 * each with a CRC-32 of its type and data. Three are required: `IHDR` (size,
 * bit depth, colour type), `IDAT` (the zlib-compressed pixel data) and
 * `IEND`. Inside `IDAT` every row is prefixed with a filter byte saying how
 * it was predicted from the row above; filter 0 means "not predicted", which
 * costs a few percent of size and removes a whole class of bug. The pixel
 * data is **zlib**, not raw deflate — the opposite of ZIP, which is why
 * `pdf-filters.js` exports both.
 */

import { deflate } from './pdf-filters.js';

/** Colour type by component count: grey, grey+alpha, RGB, RGBA. */
const COLOUR_TYPES = { 1: 0, 2: 4, 3: 2, 4: 6 };

/**
 * Wrap 8-bit samples in a PNG.
 *
 * @param {object} image
 * @param {number} image.width
 * @param {number} image.height
 * @param {Uint8Array|Uint8ClampedArray} image.data row-major samples
 * @param {number} image.components 1, 2, 3 or 4
 * @returns {Promise<Uint8Array>}
 */
export async function encodePng({ width, height, data, components = 4 }) {
  const colourType = COLOUR_TYPES[components];
  if (colourType === undefined) {
    throw new Error(`encodePng: ${components} components is not a PNG colour type`);
  }
  if (!(width > 0 && height > 0)) throw new Error('encodePng: the image has no size');

  const stride = width * components;
  if (data.length < stride * height) {
    throw new Error('encodePng: there are fewer samples than the dimensions claim');
  }

  // One extra byte per row for the filter type. Written as a single buffer
  // rather than per-row chunks because the compressor wants one pass.
  const rows = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const at = y * (stride + 1);
    rows[at] = 0; // filter: none
    rows.set(data.subarray(y * stride, (y + 1) * stride), at + 1);
  }

  const header = new Uint8Array(13);
  writeU32(header, 0, width);
  writeU32(header, 4, height);
  header[8] = 8; // bit depth
  header[9] = colourType;
  header[10] = 0; // compression: deflate, the only value
  header[11] = 0; // filter method: adaptive, the only value
  header[12] = 0; // interlace: none

  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', await deflate(rows)),
    chunk('IEND', new Uint8Array(0)),
  ]);
}

/** One length-tagged, CRC-checked chunk. */
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  writeU32(out, 0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  // The CRC covers the type and the data, and not the length — a detail that
  // produces a file every viewer rejects if it is got wrong.
  writeU32(out, 8 + data.length, pngCrc(out.subarray(4, 8 + data.length)));
  return out;
}

function writeU32(target, at, value) {
  target[at] = (value >>> 24) & 0xff;
  target[at + 1] = (value >>> 16) & 0xff;
  target[at + 2] = (value >>> 8) & 0xff;
  target[at + 3] = value & 0xff;
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * PNG's CRC-32 — the same polynomial ZIP uses.
 *
 * Duplicated rather than imported from `zip.js` so that neither file has to
 * know about the other: an image encoder that depends on an archive writer is
 * a surprise waiting for whoever deletes the archive writer.
 */
let table = null;

function pngCrc(bytes) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

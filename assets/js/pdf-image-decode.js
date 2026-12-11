/**
 * Turning a PDF image into a picture Word, PowerPoint and Excel will take.
 *
 * ## The shape of the problem
 *
 * A PDF image is a stream of samples plus a dictionary saying how to read
 * them: how many bits each sample has, what colour space they are in, whether
 * a separate stream carries their transparency. The Office formats take a PNG
 * or a JPEG and nothing else. So this is the translation layer, and it has
 * exactly two happy paths:
 *
 *  - **`/DCTDecode` passes straight through.** Those bytes already *are* a
 *    JPEG. Decoding and re-encoding would cost a generation of loss to
 *    produce the same picture.
 *  - **Everything else becomes a PNG**, which means expanding the samples to
 *    eight bits per component in a colour space PNG has — grey or RGB — and
 *    handing them to `png-encode.js`.
 *
 * ## What it refuses, and why that is the right answer
 *
 * JPEG 2000 (`/JPXDecode`), fax (`/CCITTFaxDecode`) and `/JBIG2Decode` need
 * their own decoders: between one and three megabytes of WebAssembly for
 * formats that appear in a small minority of files. They are reported as
 * unsupported with the reason, so the export can say "three pictures on this
 * page could not be converted" rather than silently dropping them or writing
 * a broken file. The same goes for `/Lab` and a `/DeviceN` with no
 * approximation worth making.
 *
 * Over-reporting is deliberate: a missing picture the user is told about is a
 * decision they can act on, and a corrupt one is not.
 */

import { Name, PdfStream } from './pdf-lex.js';
import { encodePng } from './png-encode.js';

/** Codecs this cannot undo, with the reason the caller shows. */
const UNDECODABLE = {
  JPXDecode: 'jpeg2000',
  JBIG2Decode: 'jbig2',
  CCITTFaxDecode: 'fax',
};

/**
 * One image, as bytes an Office document can embed.
 *
 * @param {import('./pdf-doc.js').PdfDocument} doc
 * @param {PdfStream} stream the image XObject
 * @returns {Promise<{kind: 'jpeg'|'png', bytes: Uint8Array, width: number,
 *                    height: number}|{kind: 'unsupported', reason: string}>}
 */
export async function imageForExport(doc, stream) {
  if (!(stream instanceof PdfStream)) return { kind: 'unsupported', reason: 'not-an-image' };

  const width = Math.round(Number(await doc.resolve(stream.dict.get('Width'))) || 0);
  const height = Math.round(Number(await doc.resolve(stream.dict.get('Height'))) || 0);
  if (!(width > 0 && height > 0)) return { kind: 'unsupported', reason: 'no-size' };

  let data;
  try {
    data = await doc.decodeStream(stream);
  } catch {
    return { kind: 'unsupported', reason: 'undecodable-stream' };
  }

  // `decodeStream` stops at an image codec and records which one.
  const codec = stream.imageFilter ?? null;
  if (codec === 'DCTDecode') {
    // JPEG cannot carry transparency, so an /SMask on one cannot be honoured
    // without decoding the JPEG — which is the whole reason this path exists.
    // The picture goes in opaque, which is what every other converter does.
    return { kind: 'jpeg', bytes: data, width, height };
  }
  if (codec && UNDECODABLE[codec]) {
    return { kind: 'unsupported', reason: UNDECODABLE[codec] };
  }

  const bits = Math.round(Number(await doc.resolve(stream.dict.get('BitsPerComponent'))) || 8);
  const isMask = Boolean(await doc.resolve(stream.dict.get('ImageMask')));
  const decode = await numbers(doc, stream.dict.get('Decode'));

  let samples = null;
  let components = 0;

  if (isMask) {
    // A stencil mask is one bit per pixel: 0 paints, 1 leaves the page alone,
    // unless /Decode says the opposite. Rendered as black on white, because
    // that is what it looks like on a white page — the colour it is actually
    // painted with lives in the content stream, not here.
    const flip = decode && decode[0] === 1;
    samples = expandBits(data, width, height, 1, 1);
    for (let i = 0; i < samples.length; i += 1) {
      const on = flip ? samples[i] !== 0 : samples[i] === 0;
      samples[i] = on ? 0 : 255;
    }
    components = 1;
  } else {
    const space = await colourSpace(doc, stream.dict.get('ColorSpace'));
    if (!space) return { kind: 'unsupported', reason: 'colour-space' };

    if (space.kind === 'indexed') {
      const indices = expandBits(data, width, height, 1, bits);
      samples = new Uint8Array(width * height * 3);
      const max = space.lookup.length / space.base - 1;
      for (let i = 0; i < width * height; i += 1) {
        const index = Math.min(Math.max(indices[i], 0), Math.max(0, max));
        const at = index * space.base;
        const to = i * 3;
        if (space.base === 3) {
          samples[to] = space.lookup[at] ?? 0;
          samples[to + 1] = space.lookup[at + 1] ?? 0;
          samples[to + 2] = space.lookup[at + 2] ?? 0;
        } else if (space.base === 4) {
          const [r, g, b] = cmykToRgb(
            space.lookup[at] ?? 0,
            space.lookup[at + 1] ?? 0,
            space.lookup[at + 2] ?? 0,
            space.lookup[at + 3] ?? 0,
          );
          samples[to] = r;
          samples[to + 1] = g;
          samples[to + 2] = b;
        } else {
          const grey = space.lookup[at] ?? 0;
          samples[to] = grey;
          samples[to + 1] = grey;
          samples[to + 2] = grey;
        }
      }
      components = 3;
    } else if (space.kind === 'cmyk') {
      const raw = expandBits(data, width, height, 4, bits);
      samples = new Uint8Array(width * height * 3);
      for (let i = 0; i < width * height; i += 1) {
        const [r, g, b] = cmykToRgb(raw[i * 4], raw[i * 4 + 1], raw[i * 4 + 2], raw[i * 4 + 3]);
        samples[i * 3] = r;
        samples[i * 3 + 1] = g;
        samples[i * 3 + 2] = b;
      }
      components = 3;
    } else if (space.kind === 'rgb') {
      samples = expandBits(data, width, height, 3, bits);
      components = 3;
    } else if (space.kind === 'grey') {
      samples = expandBits(data, width, height, 1, bits);
      components = 1;
    } else if (space.kind === 'tint') {
      // A separation's sample is how much ink, so full tint is dark.
      const raw = expandBits(data, width, height, 1, bits);
      samples = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) samples[i] = 255 - raw[i];
      components = 1;
    } else {
      return { kind: 'unsupported', reason: space.kind };
    }
  }

  if (!samples) return { kind: 'unsupported', reason: 'no-samples' };

  // Transparency, when there is a soft mask the same size. A different size
  // would have to be resampled, and a wrongly-scaled alpha channel is worse
  // than none: the picture goes in opaque instead.
  const alpha = await softMask(doc, stream, width, height);
  if (alpha) {
    const withAlpha = new Uint8Array(width * height * (components === 1 ? 2 : 4));
    const span = components === 1 ? 2 : 4;
    for (let i = 0; i < width * height; i += 1) {
      for (let c = 0; c < components; c += 1) withAlpha[i * span + c] = samples[i * components + c];
      withAlpha[i * span + span - 1] = alpha[i];
    }
    samples = withAlpha;
    components = span;
  }

  try {
    return {
      kind: 'png',
      bytes: await encodePng({ width, height, data: samples, components }),
      width,
      height,
    };
  } catch {
    return { kind: 'unsupported', reason: 'encode-failed' };
  }
}

/** The alpha channel from an /SMask, if there is a usable one. */
async function softMask(doc, stream, width, height) {
  const mask = await doc.resolve(stream.dict.get('SMask'));
  if (!(mask instanceof PdfStream)) return null;

  const maskWidth = Math.round(Number(await doc.resolve(mask.dict.get('Width'))) || 0);
  const maskHeight = Math.round(Number(await doc.resolve(mask.dict.get('Height'))) || 0);
  if (maskWidth !== width || maskHeight !== height) return null;

  let data;
  try {
    data = await doc.decodeStream(mask);
  } catch {
    return null;
  }
  if (mask.imageFilter) return null; // a JPEG-coded mask would need decoding

  const bits = Math.round(Number(await doc.resolve(mask.dict.get('BitsPerComponent'))) || 8);
  const expanded = expandBits(data, width, height, 1, bits);
  return expanded.length >= width * height ? expanded : null;
}

/**
 * What colour space this is, reduced to the handful PNG can hold.
 *
 * `/ICCBased` is read for its component count and otherwise ignored: honouring
 * an embedded profile would mean a colour-management engine, and treating a
 * three-component ICC space as sRGB is what every viewer does in practice.
 */
async function colourSpace(doc, value) {
  const space = await doc.resolve(value);

  if (space instanceof Name) {
    switch (space.name) {
      case 'DeviceGray':
      case 'CalGray':
      case 'G':
        return { kind: 'grey' };
      case 'DeviceRGB':
      case 'CalRGB':
      case 'RGB':
        return { kind: 'rgb' };
      case 'DeviceCMYK':
      case 'CMYK':
        return { kind: 'cmyk' };
      case 'Pattern':
        return { kind: 'pattern' };
      default:
        return null;
    }
  }

  if (!Array.isArray(space) || !space.length) return null;
  const family = await doc.resolve(space[0]);
  const name = family instanceof Name ? family.name : '';

  if (name === 'ICCBased') {
    const profile = await doc.resolve(space[1]);
    const n = Math.round(Number(await doc.resolve(profile?.dict?.get('N'))) || 3);
    if (n === 1) return { kind: 'grey' };
    if (n === 4) return { kind: 'cmyk' };
    return { kind: 'rgb' };
  }

  if (name === 'Indexed' || name === 'I') {
    const base = await colourSpace(doc, space[1]);
    if (!base) return null;
    const lookup = await palette(doc, space[3]);
    if (!lookup) return null;
    const componentsPerEntry = base.kind === 'cmyk' ? 4 : base.kind === 'grey' ? 1 : 3;
    return { kind: 'indexed', base: componentsPerEntry, lookup };
  }

  if (name === 'Separation') return { kind: 'tint' };
  if (name === 'DeviceN') {
    // One colourant can be approximated as ink coverage; several cannot be
    // without evaluating the tint transform function.
    const names = await doc.resolve(space[1]);
    return Array.isArray(names) && names.length === 1 ? { kind: 'tint' } : { kind: 'devicen' };
  }
  if (name === 'CalGray') return { kind: 'grey' };
  if (name === 'CalRGB') return { kind: 'rgb' };
  if (name === 'Lab') return { kind: 'lab' };
  if (name === 'DeviceGray') return { kind: 'grey' };
  if (name === 'DeviceRGB') return { kind: 'rgb' };
  if (name === 'DeviceCMYK') return { kind: 'cmyk' };

  return null;
}

/** An indexed space's lookup table, from a string or a stream. */
async function palette(doc, value) {
  const lookup = await doc.resolve(value);
  if (lookup instanceof PdfStream) {
    try {
      return await doc.decodeStream(lookup);
    } catch {
      return null;
    }
  }
  if (lookup?.bytes instanceof Uint8Array) return lookup.bytes;
  return null;
}

/**
 * Samples at any bit depth, as one byte each.
 *
 * Rows are padded to a byte boundary in a PDF image, which is the detail that
 * shears an image diagonally when it is missed: a 3-pixel-wide 1-bit image has
 * one byte per row, not three bits.
 */
function expandBits(data, width, height, components, bits) {
  const count = width * height * components;
  if (bits === 8) {
    const out = new Uint8Array(count);
    out.set(data.subarray(0, Math.min(count, data.length)));
    return out;
  }

  if (bits === 16) {
    // Take the high byte of each sample; PNG could hold 16 bits, but nothing
    // downstream benefits and it would double every picture.
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i += 1) out[i] = data[i * 2] ?? 0;
    return out;
  }

  if (bits !== 1 && bits !== 2 && bits !== 4) return new Uint8Array(count);

  const out = new Uint8Array(count);
  const perRow = width * components;
  const rowBytes = Math.ceil((perRow * bits) / 8);
  const max = (1 << bits) - 1;

  for (let y = 0; y < height; y += 1) {
    for (let i = 0; i < perRow; i += 1) {
      const bitAt = i * bits;
      const byte = data[y * rowBytes + (bitAt >> 3)] ?? 0;
      const shift = 8 - bits - (bitAt & 7);
      const value = (byte >> shift) & max;
      // Scaled so the full range maps onto 0..255: a 4-bit 15 is white, not
      // a dark grey.
      out[y * perRow + i] = Math.round((value * 255) / max);
    }
  }
  return out;
}

/** The naive conversion, which is what a viewer without a profile does. */
function cmykToRgb(c, m, y, k) {
  const ci = c / 255;
  const mi = m / 255;
  const yi = y / 255;
  const ki = k / 255;
  return [
    Math.round(255 * (1 - Math.min(1, ci + ki))),
    Math.round(255 * (1 - Math.min(1, mi + ki))),
    Math.round(255 * (1 - Math.min(1, yi + ki))),
  ];
}

async function numbers(doc, value) {
  const array = await doc.resolve(value);
  if (!Array.isArray(array)) return null;
  const out = [];
  for (const entry of array) out.push(Number(await doc.resolve(entry)));
  return out;
}

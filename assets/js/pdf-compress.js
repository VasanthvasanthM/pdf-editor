/**
 * Compress a PDF.
 *
 * Honest about what it can do. Real savings come from three places:
 *
 *  1. Embedded images. In a scanned document or an image-heavy deck this is
 *     95% of the file, and re-encoding at a sane resolution and quality is the
 *     only thing that moves the number. The actual pixel work is injected by
 *     the caller (`recodeImage`) because it needs a canvas.
 *  2. Uncompressed streams. Plenty of generators emit content streams raw;
 *     deflating them is free and lossless.
 *  3. Unreferenced objects. Files edited incrementally accumulate dead
 *     revisions. Writing only what the catalog can reach drops them.
 *
 * What it deliberately does not do: font subsetting. Doing that correctly
 * means parsing and rewriting CFF and TrueType tables, and doing it
 * incorrectly means a document that renders as blank boxes.
 */

import { PdfDocument, PdfError } from './pdf-doc.js';
import { Ref, Name, PdfStream, name } from './pdf-lex.js';
import { writeDocument } from './pdf-write.js';
import { deflate } from './pdf-filters.js';

/** Dropped outright: large, optional, and never needed to render. */
const STRIPPABLE = ['Metadata', 'PieceInfo', 'LastModified', 'StructTreeRoot', 'MarkInfo', 'SpiderInfo'];

/** Only these can be re-encoded as JPEG without losing information we can't recover. */
const RECODABLE_FILTERS = new Set(['DCTDecode', undefined, 'FlateDecode']);

export const DEFAULTS = {
  imageQuality: 0.65,
  maxImageDimension: 1600,
  recompressStreams: true,
  stripMetadata: true,
  recodeImages: true,
};

const asName = (value) => (value instanceof Name ? value.name : undefined);

/**
 * Work out how to interpret an image's samples.
 *
 * Most real PDFs do not say /DeviceRGB — they say [/ICCBased <stream>], and the
 * component count lives in the profile stream's /N. Treating that as unknown
 * means refusing to compress the majority of documents people actually have.
 * CMYK is recognised but declined: converting it without the profile shifts
 * colours visibly.
 */
async function colorKind(doc, colorSpace) {
  const direct = asName(colorSpace);
  if (direct === 'DeviceRGB') return 'rgb';
  if (direct === 'DeviceGray') return 'gray';
  if (direct === 'DeviceCMYK') return 'cmyk';

  if (Array.isArray(colorSpace)) {
    const head = asName(await doc.resolve(colorSpace[0]));
    if (head === 'ICCBased') {
      const profile = await doc.resolve(colorSpace[1]);
      const n = Number(await doc.resolve(profile?.dict?.get('N')) ?? 0);
      if (n === 3) return 'rgb';
      if (n === 1) return 'gray';
      if (n === 4) return 'cmyk';
      return null;
    }
    if (head === 'CalRGB') return 'rgb';
    if (head === 'CalGray') return 'gray';
    // Indexed, Separation, DeviceN, Lab: the sample layout is not plain pixels.
    return null;
  }
  return null;
}

/**
 * @param {Uint8Array} bytes
 * @param {object} options
 * @param {{recodeImage?: Function, onProgress?: Function}} hooks
 */
export async function compressPdf(bytes, options = {}, hooks = {}) {
  const settings = { ...DEFAULTS, ...options };
  const doc = await PdfDocument.load(bytes);

  const objects = new Map();
  const mapping = new Map(); // source key -> new Ref
  let next = 1;

  const allocate = (value = null) => {
    const ref = new Ref(next, 0);
    objects.set(next, value);
    next += 1;
    return ref;
  };

  const stats = {
    originalBytes: bytes.length,
    images: 0,
    imagesRecoded: 0,
    imageBytesBefore: 0,
    imageBytesAfter: 0,
    streamsRecompressed: 0,
    objectsKept: 0,
  };

  // A rough total for progress reporting.
  let visited = 0;
  const report = () => {
    visited += 1;
    if (visited % 24 === 0) hooks.onProgress?.(visited);
  };

  /** Copy reachable objects, re-encoding images and compressing streams. */
  const copy = async (value, depth = 0) => {
    if (depth > 160) return null;

    if (value instanceof Ref) {
      const existing = mapping.get(value.key);
      if (existing) return existing;

      const ref = allocate(null);
      mapping.set(value.key, ref);
      const resolved = await doc.get(value);
      objects.set(ref.num, await copy(resolved, depth + 1));
      report();
      return ref;
    }

    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) out.push(await copy(item, depth + 1));
      return out;
    }

    if (value instanceof PdfStream) return copyStream(value, depth);

    if (value instanceof Map) {
      const out = new Map();
      for (const [key, entry] of value) {
        if (settings.stripMetadata && STRIPPABLE.includes(key)) continue;
        out.set(key, await copy(entry, depth + 1));
      }
      return out;
    }

    return value;
  };

  const copyStream = async (stream, depth) => {
    const dict = new Map();
    for (const [key, entry] of stream.dict) {
      if (settings.stripMetadata && STRIPPABLE.includes(key)) continue;
      dict.set(key, await copy(entry, depth + 1));
    }

    const subtype = asName(await doc.resolve(stream.dict.get('Subtype')));
    if (subtype === 'Image') {
      stats.images += 1;
      stats.imageBytesBefore += stream.raw.length;
      const recoded = await tryRecodeImage(stream, dict);
      if (recoded) {
        stats.imagesRecoded += 1;
        stats.imageBytesAfter += recoded.raw.length;
        return recoded;
      }
      stats.imageBytesAfter += stream.raw.length;
      return new PdfStream(dict, stream.raw);
    }

    // Non-image stream: compress it if it is currently raw.
    if (settings.recompressStreams && !dict.has('Filter')) {
      try {
        const packed = await deflate(stream.raw);
        if (packed.length < stream.raw.length) {
          dict.set('Filter', name('FlateDecode'));
          stats.streamsRecompressed += 1;
          return new PdfStream(dict, packed);
        }
      } catch {
        /* keep it raw */
      }
    }

    return new PdfStream(dict, stream.raw);
  };

  const tryRecodeImage = async (stream, newDict) => {
    if (!settings.recodeImages || !hooks.recodeImage) return null;

    const filterValue = await doc.resolve(stream.dict.get('Filter'));
    const filters = filterValue instanceof Name
      ? [filterValue.name]
      : Array.isArray(filterValue)
        ? filterValue.map((f) => asName(f))
        : [];

    // Only single-filter images we can actually decode.
    if (filters.length > 1) return null;
    if (filters.length === 1 && !RECODABLE_FILTERS.has(filters[0])) return null;

    const width = Number(await doc.resolve(stream.dict.get('Width')) ?? 0);
    const height = Number(await doc.resolve(stream.dict.get('Height')) ?? 0);
    if (!width || !height) return null;

    // Tiny images cost more in overhead than they save.
    if (width * height < 10000) return null;

    const bpc = Number(await doc.resolve(stream.dict.get('BitsPerComponent')) ?? 8);
    const colorSpace = await doc.resolve(stream.dict.get('ColorSpace'));
    const kind = await colorKind(doc, colorSpace);

    // An image mask is 1-bit stencil data; JPEG cannot represent it.
    if (await doc.resolve(stream.dict.get('ImageMask'))) return null;

    // Raw samples have to be laid out as 8-bit RGB or grey for us to read them.
    // A JPEG carries its own colour information, so it only needs decoding.
    if (filters[0] !== 'DCTDecode' && (bpc !== 8 || (kind !== 'rgb' && kind !== 'gray'))) {
      return null;
    }

    let result;
    try {
      result = await hooks.recodeImage(
        {
          raw: stream.raw,
          filter: filters[0] ?? null,
          width,
          height,
          colorKind: kind,
          bitsPerComponent: bpc,
          quality: settings.imageQuality,
          maxDimension: settings.maxImageDimension,
        },
        // Flate images still need inflating before they are pixels.
        () => doc.decodeStream(stream),
      );
    } catch {
      return null;
    }

    if (!result || !result.bytes || result.bytes.length >= stream.raw.length) return null;

    newDict.set('Filter', name('DCTDecode'));
    newDict.set('Width', result.width);
    newDict.set('Height', result.height);
    newDict.set('ColorSpace', name('DeviceRGB'));
    newDict.set('BitsPerComponent', 8);
    newDict.delete('DecodeParms');
    newDict.delete('DP');
    newDict.delete('Decode');
    return new PdfStream(newDict, result.bytes);
  };

  // Rebuild from the catalog so unreachable objects are simply never written.
  const catalog = await doc.catalog();
  const outCatalog = new Map();
  for (const [key, value] of catalog) {
    if (settings.stripMetadata && STRIPPABLE.includes(key)) continue;
    outCatalog.set(key, await copy(value));
  }
  if (!outCatalog.has('Type')) outCatalog.set('Type', name('Catalog'));

  const catalogRef = allocate(outCatalog);
  stats.objectsKept = objects.size;

  const trailer = new Map([['Root', catalogRef]]);
  if (!settings.stripMetadata && doc.trailer.has('Info')) {
    trailer.set('Info', await copy(doc.trailer.get('Info')));
  }

  const out = writeDocument(objects, trailer);
  stats.outputBytes = out.length;
  stats.saved = bytes.length - out.length;
  stats.ratio = bytes.length ? out.length / bytes.length : 1;

  return { bytes: out, stats };
}

export { PdfError };

/**
 * Stream filters.
 *
 * Flate is the only compression PDF really needs, and browsers ship it:
 * DecompressionStream('deflate') is zlib, ('deflate-raw') is bare deflate.
 * No library required.
 *
 * Predictors are not optional — cross-reference streams in essentially every
 * modern PDF use PNG predictor 12, so a parser that skips them cannot read
 * files produced since about 2005.
 */

export class PdfFilterError extends Error {}

const hasCompressionStreams =
  typeof DecompressionStream === 'function' && typeof CompressionStream === 'function';

export function compressionSupported() {
  return hasCompressionStreams;
}

async function runStream(bytes, stream) {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});

  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Inflate a Flate stream.
 *
 * Some writers emit raw deflate without the zlib header, so a failure on
 * 'deflate' is retried as 'deflate-raw' before giving up.
 */
export async function inflate(bytes) {
  if (!hasCompressionStreams) throw new PdfFilterError('no-compression-streams');
  try {
    return await runStream(bytes, new DecompressionStream('deflate'));
  } catch {
    try {
      return await runStream(bytes, new DecompressionStream('deflate-raw'));
    } catch {
      throw new PdfFilterError('inflate-failed');
    }
  }
}

export async function deflate(bytes) {
  if (!hasCompressionStreams) throw new PdfFilterError('no-compression-streams');
  return runStream(bytes, new CompressionStream('deflate'));
}

/**
 * Deflate without the zlib wrapper.
 *
 * PDF's /FlateDecode is zlib: a two-byte header, the deflate data, an
 * Adler-32 checksum — which is what `deflate` above produces. **ZIP's method
 * 8 is the deflate data on its own.** Hand a ZIP reader a zlib stream and it
 * reads the header bytes as a block header and reports "invalid stored block
 * lengths", so the Office exports need this one and the PDF writer needs the
 * other. They are kept two lines apart on purpose.
 */
export async function deflateRaw(bytes) {
  if (!hasCompressionStreams) throw new PdfFilterError('no-compression-streams');
  return runStream(bytes, new CompressionStream('deflate-raw'));
}

/**
 * Undo a PNG predictor (predictor >= 10).
 *
 * Each row is prefixed with a filter-type byte and encoded relative to the row
 * above and the pixel to the left, exactly as in the PNG spec.
 */
function undoPngPredictor(data, colors, bitsPerComponent, columns) {
  const bpp = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
  const rowLength = Math.ceil((colors * bitsPerComponent * columns) / 8);
  const rows = Math.floor(data.length / (rowLength + 1));

  const out = new Uint8Array(rows * rowLength);
  let previous = new Uint8Array(rowLength);

  for (let r = 0; r < rows; r += 1) {
    const type = data[r * (rowLength + 1)];
    const row = data.subarray(r * (rowLength + 1) + 1, (r + 1) * (rowLength + 1));
    const current = new Uint8Array(rowLength);

    for (let i = 0; i < rowLength; i += 1) {
      const raw = row[i] ?? 0;
      const left = i >= bpp ? current[i - bpp] : 0;
      const up = previous[i];
      const upLeft = i >= bpp ? previous[i - bpp] : 0;

      switch (type) {
        case 0: current[i] = raw; break;
        case 1: current[i] = (raw + left) & 0xff; break;
        case 2: current[i] = (raw + up) & 0xff; break;
        case 3: current[i] = (raw + ((left + up) >> 1)) & 0xff; break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          current[i] = (raw + predicted) & 0xff;
          break;
        }
        default:
          throw new PdfFilterError(`bad-png-filter-${type}`);
      }
    }

    out.set(current, r * rowLength);
    previous = current;
  }
  return out;
}

/** Undo a TIFF predictor (predictor 2), which only differs horizontally. */
function undoTiffPredictor(data, colors, bitsPerComponent, columns) {
  if (bitsPerComponent !== 8) return data; // sub-byte TIFF prediction is vanishingly rare
  const rowLength = colors * columns;
  const rows = Math.floor(data.length / rowLength);
  const out = new Uint8Array(data);
  for (let r = 0; r < rows; r += 1) {
    const base = r * rowLength;
    for (let i = colors; i < rowLength; i += 1) {
      out[base + i] = (out[base + i] + out[base + i - colors]) & 0xff;
    }
  }
  return out;
}

export function applyPredictor(data, parms) {
  const predictor = parms?.Predictor ?? 1;
  if (predictor <= 1) return data;

  const colors = parms.Colors ?? 1;
  const bits = parms.BitsPerComponent ?? 8;
  const columns = parms.Columns ?? 1;

  if (predictor === 2) return undoTiffPredictor(data, colors, bits, columns);
  return undoPngPredictor(data, colors, bits, columns);
}

/** ASCIIHexDecode, occasionally found in hand-written PDFs. */
export function asciiHexDecode(bytes) {
  const out = [];
  let digits = '';
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    if (ch === '>') break;
    if (/\s/.test(ch)) continue;
    digits += ch;
    if (digits.length === 2) {
      out.push(Number.parseInt(digits, 16));
      digits = '';
    }
  }
  if (digits.length === 1) out.push(Number.parseInt(`${digits}0`, 16));
  return new Uint8Array(out);
}

/** ASCII85Decode. */
export function ascii85Decode(bytes) {
  const out = [];
  let tuple = [];
  let i = 0;
  if (bytes[0] === 0x3c && bytes[1] === 0x7e) i = 2; // leading <~

  for (; i < bytes.length; i += 1) {
    const c = bytes[i];
    if (c === 0x7e) break; // ~>
    if (c <= 0x20 || c === 0x0a || c === 0x0d) continue;
    if (c === 0x7a && tuple.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c < 0x21 || c > 0x75) continue;
    tuple.push(c - 0x21);
    if (tuple.length === 5) {
      let value = 0;
      for (const digit of tuple) value = value * 85 + digit;
      out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
      tuple = [];
    }
  }

  if (tuple.length > 1) {
    const count = tuple.length;
    for (let k = count; k < 5; k += 1) tuple.push(84);
    let value = 0;
    for (const digit of tuple) value = value * 85 + digit;
    const full = [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    out.push(...full.slice(0, count - 1));
  }
  return new Uint8Array(out);
}

/** RunLengthDecode. */
export function runLengthDecode(bytes) {
  const out = [];
  let i = 0;
  while (i < bytes.length) {
    const length = bytes[i];
    i += 1;
    if (length === 128) break;
    if (length < 128) {
      for (let k = 0; k <= length; k += 1) out.push(bytes[i + k]);
      i += length + 1;
    } else {
      const byte = bytes[i];
      i += 1;
      for (let k = 0; k < 257 - length; k += 1) out.push(byte);
    }
  }
  return new Uint8Array(out);
}

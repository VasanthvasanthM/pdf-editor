/**
 * PDF serialiser.
 *
 * Writes a classic cross-reference table rather than an xref stream: it is a
 * few bytes larger and understood by every reader ever shipped, which matters
 * more than the saving for a tool whose output people print and archive.
 */

import { Ref, Name, PdfStream, PdfString, latin1, toBytes } from './pdf-lex.js';

const NEWLINE = 0x0a;

export class PdfWriter {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  push(data) {
    const bytes = typeof data === 'string' ? toBytes(data) : data;
    this.chunks.push(bytes);
    this.length += bytes.length;
    return this;
  }

  bytes() {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

/** Escape a name for output: everything irregular becomes #xx. */
function serialiseName(value) {
  let out = '/';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    const regular = code > 0x20 && code < 0x7f && !'()<>[]{}/%#'.includes(ch);
    out += regular ? ch : `#${code.toString(16).padStart(2, '0')}`;
  }
  return out;
}

function serialiseString(value) {
  if (value.hex) {
    let hex = '';
    for (const byte of value.bytes) hex += byte.toString(16).padStart(2, '0');
    return `<${hex}>`;
  }
  // Literal strings only need \ ( ) escaped; keep bytes otherwise intact.
  let out = '(';
  for (const byte of value.bytes) {
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) out += `\\${String.fromCharCode(byte)}`;
    else if (byte === 0x0d) out += '\\r';
    else out += String.fromCharCode(byte);
  }
  return `${out})`;
}

function serialiseNumber(value) {
  if (Number.isInteger(value)) return String(value);
  // Avoid exponent notation, which no PDF reader accepts.
  const fixed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return fixed === '-0' ? '0' : fixed;
}

/** Serialise any value except a stream's body. */
export function serialiseValue(value) {
  if (value === null || value === undefined) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number') return serialiseNumber(value);
  if (value instanceof Ref) return `${value.num} ${value.gen} R`;
  if (value instanceof Name) return serialiseName(value.name);
  if (value instanceof PdfString) return serialiseString(value);
  if (Array.isArray(value)) return `[${value.map(serialiseValue).join(' ')}]`;
  if (value instanceof PdfStream) return serialiseValue(value.dict);
  if (value instanceof Map) {
    let out = '<<';
    for (const [key, entry] of value) {
      if (entry === undefined) continue;
      out += `${serialiseName(key)} ${serialiseValue(entry)}`;
    }
    return `${out}>>`;
  }
  if (typeof value === 'string') return serialiseName(value);
  return 'null';
}

/**
 * Write a document.
 *
 * `objects` is a Map of object number -> value, numbered from 1 with no gaps
 * expected (gaps are emitted as free entries).
 */
export function writeDocument(objects, trailerExtras = new Map(), { version = '1.7' } = {}) {
  const writer = new PdfWriter();

  writer.push(`%PDF-${version}\n`);
  // A binary comment marks the file as binary for transfer tools.
  writer.push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, NEWLINE]));

  const maxNum = Math.max(0, ...objects.keys());
  const offsets = new Array(maxNum + 1).fill(-1);

  for (let num = 1; num <= maxNum; num += 1) {
    if (!objects.has(num)) continue;
    const value = objects.get(num);
    offsets[num] = writer.length;

    writer.push(`${num} 0 obj\n`);

    if (value instanceof PdfStream) {
      const dict = new Map(value.dict);
      dict.set('Length', value.raw.length);
      writer.push(serialiseValue(dict));
      writer.push('\nstream\n');
      writer.push(value.raw);
      writer.push('\nendstream');
    } else {
      writer.push(serialiseValue(value));
    }

    writer.push('\nendobj\n');
  }

  const xrefOffset = writer.length;
  writer.push(`xref\n0 ${maxNum + 1}\n`);
  writer.push('0000000000 65535 f \n');
  for (let num = 1; num <= maxNum; num += 1) {
    if (offsets[num] < 0) {
      writer.push('0000000000 65535 f \n');
    } else {
      writer.push(`${String(offsets[num]).padStart(10, '0')} 00000 n \n`);
    }
  }

  const trailer = new Map(trailerExtras);
  trailer.set('Size', maxNum + 1);
  writer.push('trailer\n');
  writer.push(serialiseValue(trailer));
  writer.push(`\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return writer.bytes();
}

export { latin1, toBytes };

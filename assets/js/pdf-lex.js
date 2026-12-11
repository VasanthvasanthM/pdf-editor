/**
 * PDF object model and tokenizer.
 *
 * PDF syntax is small but fiddly: names escape bytes as #xx, strings nest
 * parentheses and carry their own escapes, and numbers can appear in a
 * three-token sequence that means "indirect reference" rather than three
 * numbers. Everything downstream depends on getting this layer exactly right.
 */

export class PdfSyntaxError extends Error {}

/** An indirect reference: `12 0 R`. */
export class Ref {
  constructor(num, gen = 0) {
    this.num = num;
    this.gen = gen;
  }

  get key() {
    return `${this.num}:${this.gen}`;
  }
}

/** A name object: `/Type`. Stored without the slash. */
export class Name {
  constructor(value) {
    this.name = value;
  }
}

const nameCache = new Map();

export function name(value) {
  let cached = nameCache.get(value);
  if (!cached) {
    cached = new Name(value);
    nameCache.set(value, cached);
  }
  return cached;
}

/** A string object. Kept as bytes, because PDF strings are not text. */
export class PdfString {
  constructor(bytes, hex = false) {
    this.bytes = bytes;
    this.hex = hex;
  }
}

/** A stream: a dictionary plus raw (still encoded) bytes. */
export class PdfStream {
  constructor(dict, raw) {
    this.dict = dict;
    this.raw = raw;
    this.decoded = null;
  }
}

/**
 * A PDF text string as text.
 *
 * Two encodings are legal and both are common: PDFDocEncoding, which is
 * Latin-1 for everything a Western document contains, and UTF-16BE marked by
 * a byte-order mark. Reading the second as the first gives a string with a
 * NUL between every letter — which looks like a bug in whatever displays it
 * rather than in whatever read it, so it is worth having one function for
 * this and no copies.
 */
export function textString(value) {
  if (!(value instanceof PdfString)) {
    if (value instanceof Name) return value.name;
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    return '';
  }

  const bytes = value.bytes;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  return latin1(bytes);
}

export const isWhite = (c) => c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;
export const isDelim = (c) =>
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d ||
  c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
const isRegular = (c) => !isWhite(c) && !isDelim(c);

export class Lexer {
  constructor(bytes, pos = 0) {
    this.bytes = bytes;
    this.pos = pos;
  }

  get atEnd() {
    return this.pos >= this.bytes.length;
  }

  skipWhitespace() {
    while (this.pos < this.bytes.length) {
      const c = this.bytes[this.pos];
      if (isWhite(c)) {
        this.pos += 1;
        continue;
      }
      if (c === 0x25) {
        // comment to end of line
        while (this.pos < this.bytes.length && this.bytes[this.pos] !== 0x0a && this.bytes[this.pos] !== 0x0d) {
          this.pos += 1;
        }
        continue;
      }
      break;
    }
  }

  /** Read a bare token: a keyword, number, or operator run. */
  readToken() {
    this.skipWhitespace();
    if (this.atEnd) return null;

    const start = this.pos;
    const c = this.bytes[this.pos];

    if (isDelim(c)) {
      // Two-character delimiters.
      const next = this.bytes[this.pos + 1];
      if ((c === 0x3c && next === 0x3c) || (c === 0x3e && next === 0x3e)) {
        this.pos += 2;
        return String.fromCharCode(c, next);
      }
      this.pos += 1;
      return String.fromCharCode(c);
    }

    while (this.pos < this.bytes.length && isRegular(this.bytes[this.pos])) this.pos += 1;
    if (this.pos === start) {
      this.pos += 1;
      return String.fromCharCode(c);
    }
    return latin1(this.bytes.subarray(start, this.pos));
  }

  peekToken() {
    const saved = this.pos;
    const token = this.readToken();
    this.pos = saved;
    return token;
  }

  readName() {
    // The '/' has already been consumed.
    const start = this.pos;
    while (this.pos < this.bytes.length && isRegular(this.bytes[this.pos])) this.pos += 1;
    const raw = this.bytes.subarray(start, this.pos);

    // #xx escapes
    let text = '';
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] === 0x23 && i + 2 < raw.length) {
        const hex = latin1(raw.subarray(i + 1, i + 3));
        const value = Number.parseInt(hex, 16);
        if (!Number.isNaN(value)) {
          text += String.fromCharCode(value);
          i += 2;
          continue;
        }
      }
      text += String.fromCharCode(raw[i]);
    }
    return name(text);
  }

  readLiteralString() {
    // The '(' has already been consumed.
    const out = [];
    let depth = 1;

    while (this.pos < this.bytes.length) {
      let c = this.bytes[this.pos];
      this.pos += 1;

      if (c === 0x5c) {
        // backslash escape
        c = this.bytes[this.pos];
        this.pos += 1;
        switch (c) {
          case 0x6e: out.push(0x0a); break; // n
          case 0x72: out.push(0x0d); break; // r
          case 0x74: out.push(0x09); break; // t
          case 0x62: out.push(0x08); break; // b
          case 0x66: out.push(0x0c); break; // f
          case 0x0a: break;                  // line continuation
          case 0x0d: if (this.bytes[this.pos] === 0x0a) this.pos += 1; break;
          default:
            if (c >= 0x30 && c <= 0x37) {
              let octal = c - 0x30;
              for (let k = 0; k < 2; k += 1) {
                const d = this.bytes[this.pos];
                if (d >= 0x30 && d <= 0x37) {
                  octal = octal * 8 + (d - 0x30);
                  this.pos += 1;
                } else break;
              }
              out.push(octal & 0xff);
            } else {
              out.push(c);
            }
        }
        continue;
      }

      if (c === 0x28) depth += 1;
      if (c === 0x29) {
        depth -= 1;
        if (depth === 0) break;
      }
      out.push(c);
    }
    return new PdfString(new Uint8Array(out), false);
  }

  readHexString() {
    // The '<' has already been consumed.
    const out = [];
    let digits = '';
    while (this.pos < this.bytes.length) {
      const c = this.bytes[this.pos];
      this.pos += 1;
      if (c === 0x3e) break;
      const ch = String.fromCharCode(c);
      if (!/[0-9a-fA-F]/.test(ch)) continue;
      digits += ch;
      if (digits.length === 2) {
        out.push(Number.parseInt(digits, 16));
        digits = '';
      }
    }
    if (digits.length === 1) out.push(Number.parseInt(`${digits}0`, 16));
    return new PdfString(new Uint8Array(out), true);
  }
}

export function latin1(bytes) {
  let out = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return out;
}

export function toBytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)$/;
const INTEGER_RE = /^[+-]?\d+$/;

/**
 * Parse one object at the lexer's position.
 *
 * `resolveStreamLength` lets the document layer resolve a /Length that is
 * itself an indirect reference, which is common in linearised files.
 */
export function parseObject(lexer, resolveStreamLength = null) {
  lexer.skipWhitespace();
  if (lexer.atEnd) return null;

  const c = lexer.bytes[lexer.pos];

  if (c === 0x2f) {
    lexer.pos += 1;
    return lexer.readName();
  }
  if (c === 0x28) {
    lexer.pos += 1;
    return lexer.readLiteralString();
  }
  if (c === 0x3c) {
    if (lexer.bytes[lexer.pos + 1] === 0x3c) {
      lexer.pos += 2;
      return parseDictOrStream(lexer, resolveStreamLength);
    }
    lexer.pos += 1;
    return lexer.readHexString();
  }
  if (c === 0x5b) {
    lexer.pos += 1;
    const array = [];
    for (;;) {
      lexer.skipWhitespace();
      if (lexer.atEnd) throw new PdfSyntaxError('unterminated-array');
      if (lexer.bytes[lexer.pos] === 0x5d) {
        lexer.pos += 1;
        break;
      }
      array.push(parseObject(lexer, resolveStreamLength));
    }
    return array;
  }
  if (c === 0x5d || c === 0x3e || c === 0x29) {
    // Stray closer; let the caller deal with it.
    lexer.pos += 1;
    return null;
  }

  const token = lexer.readToken();
  if (token === null) return null;
  if (token === 'true') return true;
  if (token === 'false') return false;
  if (token === 'null') return null;

  if (NUMBER_RE.test(token)) {
    // Possible indirect reference: `num gen R`
    if (INTEGER_RE.test(token)) {
      const saved = lexer.pos;
      const second = lexer.readToken();
      if (second !== null && INTEGER_RE.test(second)) {
        const third = lexer.readToken();
        if (third === 'R') return new Ref(Number(token), Number(second));
      }
      lexer.pos = saved;
    }
    return Number(token);
  }

  // An unknown keyword: surface it so callers can detect `endobj`, `stream`…
  return { keyword: token };
}

function parseDictOrStream(lexer, resolveStreamLength) {
  const dict = new Map();

  for (;;) {
    lexer.skipWhitespace();
    if (lexer.atEnd) throw new PdfSyntaxError('unterminated-dict');

    if (lexer.bytes[lexer.pos] === 0x3e && lexer.bytes[lexer.pos + 1] === 0x3e) {
      lexer.pos += 2;
      break;
    }
    if (lexer.bytes[lexer.pos] !== 0x2f) {
      // Malformed key; skip a token and keep going rather than abandoning the file.
      const skipped = parseObject(lexer, resolveStreamLength);
      if (skipped === null && lexer.atEnd) throw new PdfSyntaxError('unterminated-dict');
      continue;
    }

    lexer.pos += 1;
    const key = lexer.readName();
    const value = parseObject(lexer, resolveStreamLength);
    dict.set(key.name, value);
  }

  // Is a stream attached?
  const saved = lexer.pos;
  lexer.skipWhitespace();
  const keyword = lexer.peekToken();
  if (keyword !== 'stream') {
    lexer.pos = saved;
    return dict;
  }

  lexer.readToken();
  // Exactly one CRLF or LF follows the keyword.
  if (lexer.bytes[lexer.pos] === 0x0d) lexer.pos += 1;
  if (lexer.bytes[lexer.pos] === 0x0a) lexer.pos += 1;

  const start = lexer.pos;
  let length = dict.get('Length');
  if (length instanceof Ref && resolveStreamLength) length = resolveStreamLength(length);

  let end;
  if (typeof length === 'number' && length >= 0 && start + length <= lexer.bytes.length) {
    end = start + length;
    // Verify: `endstream` should follow, allowing for stray whitespace.
    const probe = new Lexer(lexer.bytes, end);
    probe.skipWhitespace();
    if (probe.peekToken() !== 'endstream') end = findEndstream(lexer.bytes, start);
  } else {
    end = findEndstream(lexer.bytes, start);
  }

  const raw = lexer.bytes.subarray(start, end);
  lexer.pos = end;
  lexer.skipWhitespace();
  if (lexer.peekToken() === 'endstream') lexer.readToken();

  return new PdfStream(dict, raw);
}

const ENDSTREAM = toBytes('endstream');

/** Scan for the literal `endstream`, for files whose /Length lies. */
function findEndstream(bytes, start) {
  outer: for (let i = start; i <= bytes.length - ENDSTREAM.length; i += 1) {
    for (let k = 0; k < ENDSTREAM.length; k += 1) {
      if (bytes[i + k] !== ENDSTREAM[k]) continue outer;
    }
    let end = i;
    // Trim the EOL that precedes the keyword.
    if (end > start && bytes[end - 1] === 0x0a) end -= 1;
    if (end > start && bytes[end - 1] === 0x0d) end -= 1;
    return end;
  }
  return bytes.length;
}

/** Find the last occurrence of a byte pattern — used for `startxref`. */
export function lastIndexOfBytes(haystack, needleText, from = haystack.length) {
  const needle = toBytes(needleText);
  outer: for (let i = Math.min(from, haystack.length - needle.length); i >= 0; i -= 1) {
    for (let k = 0; k < needle.length; k += 1) {
      if (haystack[i + k] !== needle[k]) continue outer;
    }
    return i;
  }
  return -1;
}

export function indexOfBytes(haystack, needleText, from = 0) {
  const needle = toBytes(needleText);
  outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
    for (let k = 0; k < needle.length; k += 1) {
      if (haystack[i + k] !== needle[k]) continue outer;
    }
    return i;
  }
  return -1;
}

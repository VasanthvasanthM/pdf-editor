/**
 * CMaps: the tables that say what a character code in a PDF actually means.
 *
 * ## Why a PDF needs one at all
 *
 * A show-text operand is a string of **codes**, and a code is not a character.
 * For a simple font a code is one byte that the font's encoding turns into a
 * glyph; for a composite (Type 0) font a code may be one to four bytes, and it
 * runs through an encoding CMap to a **CID**, which selects the glyph. Neither
 * is Unicode, and neither has to resemble it: the overwhelmingly common case
 * in a modern file is `Identity-H`, where the code *is* the glyph index inside
 * a subset font, so `(A)` may be code 36 in one file and code 7 in the next.
 *
 * That is why `/ToUnicode` exists. It is a CMap whose destinations are UTF-16BE
 * strings, written by the producer precisely so that a reader can recover text
 * it has no other way of knowing. Without it, a page drawn with a subset font
 * can be shown perfectly and read by nobody.
 *
 * ## The two shapes this parses
 *
 * - **`/ToUnicode`** — `beginbfchar` and `beginbfrange`, destinations being hex
 *   strings (`<0041>`, or `<00660069>` for an "fi" ligature) or, in a range, an
 *   array of them.
 * - **An encoding CMap stream** — `begincidchar` and `begincidrange`, whose
 *   destinations are CID numbers. `Identity-H` and `Identity-V` are not streams
 *   at all and are built here instead, since they are by far the most common.
 *
 * `begincodespacerange` matters more than it looks: it is the only thing that
 * says **how many bytes a code is**, and it is per-range, so one CMap can mix
 * one- and two-byte codes. Splitting the string wrongly does not fail loudly —
 * it silently halves or doubles the number of characters on the line.
 *
 * ## What it is not
 *
 * Not a PostScript interpreter. A CMap is PostScript, and `usecmap` can chain
 * one onto another; that is reported rather than followed, because a chain that
 * is followed wrongly produces confident nonsense.
 */

/** Byte-level scan of a CMap: hex strings, numbers, names, arrays, keywords. */
function scan(bytes) {
  const tokens = [];
  const length = bytes.length;
  let i = 0;

  const isWhite = (b) => b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
  const isDelim = (b) =>
    b === 0x28 || b === 0x29 || b === 0x3c || b === 0x3e || b === 0x5b || b === 0x5d ||
    b === 0x7b || b === 0x7d || b === 0x2f || b === 0x25;

  while (i < length) {
    const byte = bytes[i];

    if (isWhite(byte)) {
      i += 1;
      continue;
    }

    // A comment runs to the end of the line.
    if (byte === 0x25) {
      while (i < length && bytes[i] !== 10 && bytes[i] !== 13) i += 1;
      continue;
    }

    // `<<` is a dictionary, not a hex string — /CIDSystemInfo is written with
    // one, and reading it as hex would swallow the rest of the header.
    if (byte === 0x3c && bytes[i + 1] === 0x3c) {
      tokens.push({ kind: 'punct', text: '<<' });
      i += 2;
      continue;
    }
    if (byte === 0x3e && bytes[i + 1] === 0x3e) {
      tokens.push({ kind: 'punct', text: '>>' });
      i += 2;
      continue;
    }

    if (byte === 0x3c) {
      let digits = '';
      i += 1;
      while (i < length && bytes[i] !== 0x3e) {
        const c = bytes[i];
        if (!isWhite(c)) digits += String.fromCharCode(c);
        i += 1;
      }
      i += 1; // past '>'
      tokens.push({ kind: 'hex', digits });
      continue;
    }

    if (byte === 0x5b || byte === 0x5d) {
      tokens.push({ kind: 'punct', text: String.fromCharCode(byte) });
      i += 1;
      continue;
    }

    // A literal string, which only ever appears in the header; skipped whole,
    // with nesting, so a `(Registry (odd))` cannot end it early.
    if (byte === 0x28) {
      let depth = 1;
      i += 1;
      while (i < length && depth > 0) {
        if (bytes[i] === 0x5c) i += 1;
        else if (bytes[i] === 0x28) depth += 1;
        else if (bytes[i] === 0x29) depth -= 1;
        i += 1;
      }
      tokens.push({ kind: 'string' });
      continue;
    }

    if (byte === 0x2f) {
      let name = '';
      i += 1;
      while (i < length && !isWhite(bytes[i]) && !isDelim(bytes[i])) {
        name += String.fromCharCode(bytes[i]);
        i += 1;
      }
      tokens.push({ kind: 'name', text: name });
      continue;
    }

    let word = '';
    while (i < length && !isWhite(bytes[i]) && !isDelim(bytes[i])) {
      word += String.fromCharCode(bytes[i]);
      i += 1;
    }
    if (!word.length) {
      i += 1;
      continue;
    }
    if (/^[+-]?[\d.]+$/.test(word)) tokens.push({ kind: 'num', value: Number(word) });
    else tokens.push({ kind: 'keyword', text: word });
  }

  return tokens;
}

/** A hex token as an integer code, and as the byte length it was written in. */
function codeOf(token) {
  const digits = token.digits ?? '';
  // Hex strings pad to an even number of digits, per the string syntax.
  const padded = digits.length % 2 ? `${digits}0` : digits;
  return { value: padded.length ? Number.parseInt(padded, 16) : 0, bytes: padded.length / 2 };
}

/** A hex token as text: its bytes are UTF-16BE, which is what bf destinations are. */
function textOf(token) {
  const digits = token.digits ?? '';
  let out = '';
  for (let i = 0; i + 3 < digits.length + 1; i += 4) {
    const unit = Number.parseInt(digits.slice(i, i + 4).padEnd(4, '0'), 16);
    if (Number.isFinite(unit)) out += String.fromCharCode(unit);
  }
  return out;
}

const MAX_RANGE_EXPANSION = 65536;

/**
 * Parse a CMap stream.
 *
 * Returns both mappings it may carry — codes to text (`/ToUnicode`) and codes
 * to CIDs (an encoding CMap) — because nothing in the syntax prevents one file
 * from using either set of operators, and the caller knows which it asked for.
 */
export function parseCMap(bytes) {
  const tokens = scan(bytes ?? new Uint8Array(0));

  const codespace = [];
  const toText = new Map();
  const textRanges = [];
  const toCid = new Map();
  const cidRanges = [];
  let usesOther = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind === 'keyword' && token.text === 'usecmap') {
      // The name sits before the operator: `/Adobe-Japan1-UCS2 usecmap`.
      for (let back = i - 1; back >= 0 && back > i - 4; back -= 1) {
        if (tokens[back].kind === 'name') {
          usesOther = tokens[back].text;
          break;
        }
      }
      continue;
    }
    if (token.kind !== 'keyword') continue;

    switch (token.text) {
      case 'begincodespacerange': {
        let j = i + 1;
        while (j < tokens.length && !(tokens[j].kind === 'keyword' && tokens[j].text === 'endcodespacerange')) {
          const low = tokens[j];
          const high = tokens[j + 1];
          if (low?.kind === 'hex' && high?.kind === 'hex') {
            const a = codeOf(low);
            const b = codeOf(high);
            codespace.push({ length: a.bytes || b.bytes || 1, low: a.value, high: b.value });
            j += 2;
          } else j += 1;
        }
        i = j;
        break;
      }

      case 'beginbfchar': {
        let j = i + 1;
        while (j < tokens.length && !(tokens[j].kind === 'keyword' && tokens[j].text === 'endbfchar')) {
          const code = tokens[j];
          const dst = tokens[j + 1];
          if (code?.kind === 'hex' && dst?.kind === 'hex') {
            toText.set(codeOf(code).value, textOf(dst));
            j += 2;
          } else if (code?.kind === 'hex' && dst?.kind === 'name') {
            // A glyph name as a destination: only the /uniXXXX form can be
            // read without the Adobe glyph list, and that is left to the
            // caller's own name handling rather than guessed at here.
            j += 2;
          } else j += 1;
        }
        i = j;
        break;
      }

      case 'beginbfrange': {
        let j = i + 1;
        while (j < tokens.length && !(tokens[j].kind === 'keyword' && tokens[j].text === 'endbfrange')) {
          const low = tokens[j];
          const high = tokens[j + 1];
          const dst = tokens[j + 2];
          if (low?.kind !== 'hex' || high?.kind !== 'hex') {
            j += 1;
            continue;
          }
          const from = codeOf(low).value;
          const to = codeOf(high).value;

          if (dst?.kind === 'hex') {
            textRanges.push({ low: from, high: to, text: textOf(dst) });
            j += 3;
          } else if (dst?.kind === 'punct' && dst.text === '[') {
            // `<low> <high> [ <d1> <d2> … ]`: one destination per code.
            let k = j + 3;
            let code = from;
            while (k < tokens.length && !(tokens[k].kind === 'punct' && tokens[k].text === ']')) {
              if (tokens[k].kind === 'hex') {
                toText.set(code, textOf(tokens[k]));
                code += 1;
              }
              k += 1;
            }
            j = k + 1;
          } else j += 1;
        }
        i = j;
        break;
      }

      case 'begincidchar': {
        let j = i + 1;
        while (j < tokens.length && !(tokens[j].kind === 'keyword' && tokens[j].text === 'endcidchar')) {
          const code = tokens[j];
          const cid = tokens[j + 1];
          if (code?.kind === 'hex' && cid?.kind === 'num') {
            toCid.set(codeOf(code).value, cid.value);
            j += 2;
          } else j += 1;
        }
        i = j;
        break;
      }

      case 'begincidrange': {
        let j = i + 1;
        while (j < tokens.length && !(tokens[j].kind === 'keyword' && tokens[j].text === 'endcidrange')) {
          const low = tokens[j];
          const high = tokens[j + 1];
          const cid = tokens[j + 2];
          if (low?.kind === 'hex' && high?.kind === 'hex' && cid?.kind === 'num') {
            cidRanges.push({ low: codeOf(low).value, high: codeOf(high).value, cid: cid.value });
            j += 3;
          } else j += 1;
        }
        i = j;
        break;
      }

      default:
        break;
    }
  }

  return makeCMap({ codespace, toText, textRanges, toCid, cidRanges, usesOther });
}

/**
 * The CMap every file that embeds a subset font uses: two-byte codes, and the
 * code is the CID.
 */
export function identityCMap() {
  return makeCMap({
    codespace: [{ length: 2, low: 0, high: 0xffff }],
    identityCid: true,
  });
}

/** A CMap for a simple font: one byte per code, and no mapping of its own. */
export function singleByteCMap() {
  return makeCMap({ codespace: [{ length: 1, low: 0, high: 0xff }] });
}

function makeCMap({
  codespace = [],
  toText = new Map(),
  textRanges = [],
  toCid = new Map(),
  cidRanges = [],
  identityCid = false,
  usesOther = null,
}) {
  // A CMap with no codespace of its own still has to split strings. One byte
  // is right for a simple font and two for Identity, and the caller supplies
  // the fallback it knows applies.
  const lengths = [...new Set(codespace.map((r) => r.length))].sort((a, b) => a - b);

  /** Where a code's bytes end, by the spec's byte-wise range test. */
  const lengthAt = (bytes, offset, fallback) => {
    for (const length of lengths) {
      if (offset + length > bytes.length) continue;
      for (const range of codespace) {
        if (range.length !== length) continue;
        let inside = true;
        for (let b = 0; b < length; b += 1) {
          const shift = 8 * (length - 1 - b);
          const lowByte = (range.low >>> shift) & 0xff;
          const highByte = (range.high >>> shift) & 0xff;
          const value = bytes[offset + b];
          if (value < lowByte || value > highByte) {
            inside = false;
            break;
          }
        }
        if (inside) return length;
      }
    }
    // Outside every range: the spec says to consume the length of the range it
    // most nearly matched. The shortest declared length is the safe choice —
    // it cannot run past the end of the string.
    return lengths[0] ?? fallback;
  };

  return {
    codespace,
    usesOther,
    get empty() {
      return toText.size === 0 && textRanges.length === 0 && toCid.size === 0 && cidRanges.length === 0 && !identityCid;
    },
    get hasText() {
      return toText.size > 0 || textRanges.length > 0;
    },
    get hasCid() {
      return identityCid || toCid.size > 0 || cidRanges.length > 0;
    },

    /** Split a show-text operand into codes, using the declared code lengths. */
    codesOf(bytes, fallbackLength = 1) {
      const out = [];
      let offset = 0;
      while (offset < bytes.length) {
        const length = Math.max(1, Math.min(lengthAt(bytes, offset, fallbackLength), bytes.length - offset));
        let value = 0;
        for (let b = 0; b < length; b += 1) value = (value << 8) | bytes[offset + b];
        out.push({ code: value, length });
        offset += length;
      }
      return out;
    },

    /** What a code means as text, or undefined if this CMap does not say. */
    textOf(code) {
      const single = toText.get(code);
      if (single !== undefined) return single;
      for (const range of textRanges) {
        if (code < range.low || code > range.high) continue;
        // The destination of a range is its first code's text, incremented in
        // its last UTF-16 unit — which is how a range of letters is written.
        const text = range.text;
        if (!text.length) return text;
        const head = text.slice(0, -1);
        const last = text.charCodeAt(text.length - 1) + (code - range.low);
        return `${head}${String.fromCharCode(last & 0xffff)}`;
      }
      return undefined;
    },

    /** The CID a code selects. */
    cidOf(code) {
      if (identityCid) return code;
      const single = toCid.get(code);
      if (single !== undefined) return single;
      for (const range of cidRanges) {
        if (code >= range.low && code <= range.high) return range.cid + (code - range.low);
      }
      return undefined;
    },

    /**
     * Text to code, for writing.
     *
     * Only destinations of a single code point are inverted. A ligature maps
     * one code to two characters, and there is no sound way to decide which
     * code to use when someone types an "f" — so those stay readable and are
     * not writable, which is reported rather than guessed.
     */
    inverse() {
      const out = new Map();
      const put = (text, code) => {
        if (text.length === 0) return;
        if ([...text].length !== 1) return;
        if (!out.has(text)) out.set(text, code);
      };

      for (const [code, text] of toText) put(text, code);
      for (const range of textRanges) {
        const span = range.high - range.low;
        if (span < 0 || span > MAX_RANGE_EXPANSION) continue;
        const text = range.text;
        if (!text.length) continue;
        const head = text.slice(0, -1);
        const base = text.charCodeAt(text.length - 1);
        for (let i = 0; i <= span; i += 1) {
          put(`${head}${String.fromCharCode((base + i) & 0xffff)}`, range.low + i);
        }
      }
      return out;
    },

    /** How many bytes a code occupies, where every code is the same size. */
    get fixedLength() {
      return lengths.length === 1 ? lengths[0] : null;
    },
  };
}

/**
 * The `/W` array of a CID font as a map of CID to width.
 *
 * Two forms, both in one array: `c [w1 w2 …]` lists consecutive CIDs, and
 * `cFirst cLast w` gives one width to a whole span. Mixing them in a single
 * array is normal, not pathological.
 */
export function parseCidWidths(array) {
  const widths = new Map();
  if (!Array.isArray(array)) return widths;

  let i = 0;
  while (i < array.length) {
    const first = Number(array[i]);
    const next = array[i + 1];
    if (!Number.isFinite(first)) {
      i += 1;
      continue;
    }
    if (Array.isArray(next)) {
      for (let k = 0; k < next.length; k += 1) {
        const w = Number(next[k]);
        if (Number.isFinite(w)) widths.set(first + k, w);
      }
      i += 2;
      continue;
    }
    const last = Number(next);
    const width = Number(array[i + 2]);
    if (Number.isFinite(last) && Number.isFinite(width) && last >= first) {
      // A span of every CID in a subset font is legitimate and small; one that
      // claims the whole two-byte space is a producer being lazy, and holding
      // 65k identical numbers would cost more than it buys.
      if (last - first <= MAX_RANGE_EXPANSION) {
        for (let cid = first; cid <= last; cid += 1) widths.set(cid, width);
      }
    }
    i += 3;
  }

  return widths;
}

/** Big-endian bytes of a code, in the width the CMap writes it. */
export function codeBytes(code, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[length - 1 - i] = (code >>> (8 * i)) & 0xff;
  return out;
}

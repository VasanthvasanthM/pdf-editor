/**
 * Recovering real, editable text runs from a page's content stream.
 *
 * ## Why this is the hard part
 *
 * A PDF page has no words, no lines and no paragraphs. It has a stream of
 * positioning and glyph-showing operators:
 *
 *     BT /F1 12 Tf 72 720 Td (Hello) Tj ET
 *
 * and "Hello" may arrive as five separate operators with per-glyph kerning
 * offsets in a `TJ` array. To let someone click a sentence and retype it, the
 * glyphs have to be put back together into something a person recognises —
 * which means running the text state machine the specification describes and
 * tracking where every showing operator actually lands on the page.
 *
 * ## What is tracked, and why each one matters
 *
 * The text rendering matrix is
 *
 *     Trm = [Tfs·Th, 0, 0, Tfs, 0, Ts] × Tm × CTM
 *
 * so the position and the *visual* size of a run depend on three things at
 * once: the text matrix, the current transformation matrix, and the font size.
 * A document that sets `Tf 1` and scales by 12 in the `cm` is drawing 12-point
 * text, and software that reads only the `Tf` operand reports size 1 and
 * re-renders the edit at the wrong size. Both forms are common.
 *
 * After each shown string the text matrix advances by
 *
 *     tx = ((w0 − Tj/1000)·Tfs + Tc + Tw) · Th
 *
 * which is why the glyph widths have to be known even just to find where the
 * *next* run starts.
 *
 * ## Scope
 *
 * This reads. It does not write — `pdf-text-rewrite.js` does that, against the
 * same token list, so that what was clicked and what gets edited cannot drift
 * apart.
 */

import { Lexer, Name, PdfStream, isWhite, isDelim, latin1 } from './pdf-lex.js';
import { measure as measureStandard, FACES, winAnsiToUnicode } from './pdf-fonts.js';
import { parseCMap, identityCMap, singleByteCMap, parseCidWidths, codeBytes } from './pdf-cmap.js';

const asName = (value) => (value instanceof Name ? value.name : undefined);

/** Multiply two PDF matrices: apply `m` first, then `n`. */
function mul(m, n) {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

const IDENTITY = [1, 0, 0, 1, 0, 0];

// ---------------------------------------------------------------------------
// Tokenising
// ---------------------------------------------------------------------------

/**
 * A content stream as a flat list of tokens.
 *
 * Strings keep their raw byte offsets as well as their decoded bytes, which is
 * what lets the rewriter replace one show-text operand without re-serialising
 * — and therefore without risking a change to any part of the page the user
 * did not touch.
 */
export function tokenise(bytes) {
  const tokens = [];
  let pos = 0;

  const readRegular = (skip) => {
    pos += skip;
    const start = pos;
    while (pos < bytes.length && !isWhite(bytes[pos]) && !isDelim(bytes[pos])) pos += 1;
    return latin1(bytes.subarray(start, pos));
  };

  while (pos < bytes.length) {
    const ch = bytes[pos];
    const start = pos;

    if (isWhite(ch)) {
      pos += 1;
      continue;
    }

    if (ch === 0x25) {
      while (pos < bytes.length && bytes[pos] !== 0x0a && bytes[pos] !== 0x0d) pos += 1;
      continue;
    }

    // Literal string.
    if (ch === 0x28) {
      pos += 1;
      let depth = 1;
      const out = [];
      while (pos < bytes.length && depth > 0) {
        const c = bytes[pos];
        if (c === 0x5c) {
          const next = bytes[pos + 1];
          pos += 2;
          switch (next) {
            case 0x6e: out.push(0x0a); break;
            case 0x72: out.push(0x0d); break;
            case 0x74: out.push(0x09); break;
            case 0x62: out.push(0x08); break;
            case 0x66: out.push(0x0c); break;
            case 0x0a: break;                     // line continuation
            case 0x0d: if (bytes[pos] === 0x0a) pos += 1; break;
            default:
              if (next >= 0x30 && next <= 0x37) { // octal escape
                let code = next - 0x30;
                for (let i = 0; i < 2; i += 1) {
                  const d = bytes[pos];
                  if (d >= 0x30 && d <= 0x37) { code = code * 8 + (d - 0x30); pos += 1; }
                  else break;
                }
                out.push(code & 0xff);
              } else {
                out.push(next);
              }
          }
          continue;
        }
        if (c === 0x28) depth += 1;
        else if (c === 0x29) { depth -= 1; if (depth === 0) { pos += 1; break; } }
        out.push(c);
        pos += 1;
      }
      tokens.push({ kind: 'string', bytes: Uint8Array.from(out), hex: false, start, end: pos });
      continue;
    }

    // Hex string, or a dictionary delimiter.
    if (ch === 0x3c) {
      if (bytes[pos + 1] === 0x3c) {
        pos += 2;
        tokens.push({ kind: 'dict-open', start, end: pos });
        continue;
      }
      pos += 1;
      const digits = [];
      while (pos < bytes.length && bytes[pos] !== 0x3e) {
        const c = bytes[pos];
        if (!isWhite(c)) digits.push(String.fromCharCode(c));
        pos += 1;
      }
      pos += 1;
      if (digits.length % 2) digits.push('0');
      const out = new Uint8Array(digits.length / 2);
      for (let i = 0; i < out.length; i += 1) out[i] = parseInt(digits[i * 2] + digits[i * 2 + 1], 16) || 0;
      tokens.push({ kind: 'string', bytes: out, hex: true, start, end: pos });
      continue;
    }

    if (ch === 0x3e) {
      pos += bytes[pos + 1] === 0x3e ? 2 : 1;
      tokens.push({ kind: 'dict-close', start, end: pos });
      continue;
    }

    if (ch === 0x5b) { pos += 1; tokens.push({ kind: 'array-open', start, end: pos }); continue; }
    if (ch === 0x5d) { pos += 1; tokens.push({ kind: 'array-close', start, end: pos }); continue; }

    if (ch === 0x2f) {
      const value = readRegular(1);
      tokens.push({ kind: 'name', value, start, end: pos });
      continue;
    }

    if (isDelim(ch)) { pos += 1; continue; }

    const text = readRegular(0);
    if (!text) { pos += 1; continue; }

    if (/^[-+.\d]/.test(text) && Number.isFinite(Number(text))) {
      tokens.push({ kind: 'number', value: Number(text), start, end: pos });
    } else {
      tokens.push({ kind: 'op', value: text, start, end: pos });
      // Inline image data is not content-stream syntax; skip to EI.
      if (text === 'BI') {
        while (pos < bytes.length - 1) {
          if (bytes[pos] === 0x49 && bytes[pos + 1] === 0x44) { pos += 2; break; }
          pos += 1;
        }
        while (pos < bytes.length - 1) {
          if (
            bytes[pos] === 0x45 && bytes[pos + 1] === 0x49 &&
            (pos + 2 >= bytes.length || isWhite(bytes[pos + 2]) || isDelim(bytes[pos + 2]))
          ) { pos += 2; break; }
          pos += 1;
        }
      }
    }
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

/** Map a document font's BaseFont name onto one of our standard-14 faces. */
function faceForBaseFont(baseFont, flags = 0) {
  const clean = String(baseFont || '').replace(/^[A-Z]{6}\+/, '');
  const lower = clean.toLowerCase();

  const bold = /bold|black|heavy|semibold|demibold/.test(lower) || Boolean(flags & (1 << 18));
  const italic = /italic|oblique/.test(lower) || Boolean(flags & (1 << 6));
  const serif = /times|serif|roman|georgia|garamond|book|minion|cambria/.test(lower) || Boolean(flags & (1 << 1));
  const fixed = /courier|mono|consol/.test(lower) || Boolean(flags & (1 << 0));

  if (fixed) return bold ? 'courier-bold' : 'courier';
  if (serif) {
    if (bold && italic) return 'times-bold-italic';
    if (bold) return 'times-bold';
    if (italic) return 'times-italic';
    return 'times';
  }
  if (bold && italic) return 'helvetica-bold-oblique';
  if (bold) return 'helvetica-bold';
  if (italic) return 'helvetica-oblique';
  return 'helvetica';
}

/** The replacement character: "something was drawn here that cannot be read". */
const UNREADABLE = '�';

/**
 * An array of numbers that may itself be a reference, and whose elements and
 * nested arrays may be too. `/W` is written this way often enough to matter.
 */
async function resolveNumbers(doc, value) {
  const array = await doc.resolve(value);
  if (!Array.isArray(array)) return [];
  const out = [];
  for (const entry of array) {
    const resolved = await doc.resolve(entry);
    if (Array.isArray(resolved)) {
      const inner = [];
      for (const item of resolved) inner.push(Number(await doc.resolve(item)));
      out.push(inner);
    } else out.push(Number(resolved));
  }
  return out;
}

/**
 * Everything needed to measure and re-encode text in one of a page's fonts.
 *
 * `widthOf` returns the advance of a character code in 1/1000 em. The font's
 * own `/Widths` array is preferred, because it is what the reader will use;
 * the standard-14 metrics are the fallback for the very common case of a
 * document that names Helvetica and supplies no widths at all.
 *
 * **`/ToUnicode` outranks everything else.** It is written by the producer for
 * exactly this purpose, and it is the only source that is right for a subset
 * font, a symbolic font, or any composite font — three cases that between them
 * cover most files anyone makes today. The encoding tables are the fallback
 * for the older files that carry no such map.
 */
async function resolveFont(doc, resourceName, fontRef) {
  const dict = await doc.resolve(fontRef);
  if (!(dict instanceof Map)) return null;

  const subtype = asName(await doc.resolve(dict.get('Subtype')));
  const baseFont = asName(await doc.resolve(dict.get('BaseFont'))) ?? '';
  const composite = subtype === 'Type0';

  let descriptorHolder = dict;
  if (composite) {
    const descendants = await doc.resolve(dict.get('DescendantFonts'));
    const first = Array.isArray(descendants) ? await doc.resolve(descendants[0]) : null;
    if (first instanceof Map) descriptorHolder = first;
  }

  const descriptor = await doc.resolve(descriptorHolder.get('FontDescriptor'));
  const flags = Number(descriptor instanceof Map ? await doc.resolve(descriptor.get('Flags')) : 0) || 0;
  const embedded =
    descriptor instanceof Map && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => descriptor.has(k));

  const face = faceForBaseFont(baseFont, flags);

  // Which single-byte encoding the codes are in. A simple font with no
  // /Encoding uses the font's built-in one, which for every non-symbolic
  // Latin font in practice is WinAnsi or close enough that the 0x80..0x9F
  // block is still WinAnsi's. A *symbolic* font (flag 3) is the exception:
  // its codes mean whatever its own glyph table says, so they are left alone
  // rather than mapped to the wrong punctuation.
  const encodingValue = await doc.resolve(dict.get('Encoding'));
  const encodingName =
    asName(encodingValue) ??
    (encodingValue instanceof Map ? asName(await doc.resolve(encodingValue.get('BaseEncoding'))) : null);
  const symbolic = Boolean(flags & 4) && !(flags & 32);
  const winAnsi = !composite && !symbolic && encodingName !== 'MacRomanEncoding';

  // The producer's own code-to-text map, when it supplied one.
  let unicodeMap = null;
  const toUnicode = await doc.resolve(dict.get('ToUnicode'));
  if (toUnicode instanceof PdfStream) {
    try {
      const parsed = parseCMap(await doc.decodeStream(toUnicode));
      if (parsed.hasText) unicodeMap = parsed;
    } catch {
      // A /ToUnicode that cannot be parsed leaves the font exactly as well off
      // as a font that never had one; it must not fail the page.
    }
  }

  // How the codes in a show-text operand are to be cut up, and what CID each
  // one selects. For a simple font this is settled: one byte, no CID.
  let encodingMap = singleByteCMap();
  let cmapKnown = true;
  if (composite) {
    if (encodingValue instanceof PdfStream) {
      try {
        const parsed = parseCMap(await doc.decodeStream(encodingValue));
        if (parsed.hasCid) encodingMap = parsed;
        else {
          encodingMap = identityCMap();
          cmapKnown = false;
        }
      } catch {
        encodingMap = identityCMap();
        cmapKnown = false;
      }
    } else if (encodingName === 'Identity-H' || encodingName === 'Identity-V') {
      encodingMap = identityCMap();
    } else {
      // A predefined CJK CMap: two-byte codes is right for all of them, so
      // the *text* still comes back when there is a /ToUnicode. Only the CID
      // is unknown, which costs width accuracy rather than wording.
      encodingMap = identityCMap();
      cmapKnown = false;
    }
  }

  // Composite fonts: /W on the descendant, keyed by CID, with /DW as default.
  let cidWidths = new Map();
  let defaultWidth = 1000;
  if (composite) {
    cidWidths = parseCidWidths(await resolveNumbers(doc, descriptorHolder.get('W')));
    const dw = Number(await doc.resolve(descriptorHolder.get('DW')));
    if (Number.isFinite(dw) && dw > 0) defaultWidth = dw;
  }

  // Simple fonts: /Widths from /FirstChar to /LastChar, in 1/1000 em.
  const widths = new Map();
  if (!composite) {
    const first = Number(await doc.resolve(dict.get('FirstChar')));
    const array = await doc.resolve(dict.get('Widths'));
    if (Array.isArray(array) && Number.isFinite(first)) {
      for (let i = 0; i < array.length; i += 1) {
        const w = Number(await doc.resolve(array[i]));
        if (Number.isFinite(w)) widths.set(first + i, w);
      }
    }
  }

  const missingWidth = Number(
    descriptor instanceof Map ? await doc.resolve(descriptor.get('MissingWidth')) : 0,
  ) || 0;

  /** Advance of one character code, in 1/1000 em. */
  const widthOf = (code) => {
    if (composite) {
      // Keyed by CID, which is what the code selects — not by the code.
      const cid = encodingMap.cidOf(code);
      const w = cid === undefined ? undefined : cidWidths.get(cid);
      return Number.isFinite(w) ? w : defaultWidth;
    }
    if (widths.has(code)) return widths.get(code);
    // Fall back to the metrics of the standard-14 face this font resembles.
    const ch = String.fromCodePoint(winAnsi ? winAnsiToUnicode(code) : code);
    const w = measureStandard(ch, face, 1000);
    return w || missingWidth || 500;
  };

  /** Text for a code, and whether that text is known or a stand-in. */
  const read = (code) => {
    const mapped = unicodeMap?.textOf(code);
    if (mapped !== undefined && mapped !== '') return { text: mapped, known: true };
    // Without a map, a composite font's code is a glyph index into a subset:
    // there is no table anywhere in the file that turns it into a character,
    // and inventing one would put confident nonsense in front of the user.
    if (composite) return { text: UNREADABLE, known: false };
    return { text: String.fromCodePoint(winAnsi ? winAnsiToUnicode(code) : code), known: true };
  };

  // Writing needs the map the other way round. Built once per font, not per
  // keystroke: a document can carry a hundred of them.
  let reverse = null;
  const inverse = () => {
    if (!reverse) reverse = unicodeMap ? unicodeMap.inverse() : new Map();
    return reverse;
  };

  const codeLength = composite ? (encodingMap.fixedLength ?? 2) : 1;

  return {
    resourceName,
    baseFont,
    subtype,
    composite,
    encodingName,
    symbolic,
    /** Whether the producer supplied a `/ToUnicode` map. */
    mapped: Boolean(unicodeMap),
    /** Whether the encoding CMap is one this reads rather than assumes. */
    cmapKnown,
    /** One character code as text, in this font's encoding. */
    decode(code) {
      return read(code).text;
    },
    /** Whether a code's text is known, rather than a replacement character. */
    readable(code) {
      return read(code).known;
    },
    /** Split a show-text operand into the codes it actually contains. */
    codesOf(bytes) {
      return composite ? encodingMap.codesOf(bytes, 2) : encodingMap.codesOf(bytes, 1);
    },
    /** How many bytes one code occupies, where they are all the same size. */
    codeLength,
    embedded,
    subset: /^[A-Z]{6}\+/.test(baseFont),
    face,
    hasWidths: widths.size > 0,
    widthOf,
    /**
     * Turn text into this font's own codes.
     *
     * For a simple font that is its encoding table, handled by the rewriter.
     * For a composite font it is the `/ToUnicode` map read backwards, which
     * also answers the subset question: that map lists what the producer put
     * in the file, so a character missing from it is a character the embedded
     * font cannot draw. Writing a code for it would draw nothing at all.
     */
    encodeComposite(text) {
      const map = inverse();
      const missing = [];
      const out = [];
      for (const character of text) {
        const code = map.get(character);
        if (code === undefined) {
          if (!missing.includes(character)) missing.push(character);
          continue;
        }
        out.push(...codeBytes(code, codeLength));
      }
      if (missing.length) return { ok: false, missing, bytes: null };
      return { ok: true, missing: [], bytes: new Uint8Array(out) };
    },
    /**
     * Whether text drawn with this font can be re-encoded by this editor.
     *
     * A simple font's codes come from its encoding table. A composite font's
     * come from its `/ToUnicode` map read backwards, so one without a map
     * cannot be written — and neither can one whose map holds no single
     * characters, which is what an all-ligature map amounts to.
     */
    get editable() {
      if (!composite) return true;
      return Boolean(unicodeMap) && inverse().size > 0;
    },
  };
}

/** Resolve every font in a resource dictionary, once per page. */
async function pageFonts(doc, resources) {
  const out = new Map();
  const fontDict = resources instanceof Map ? await doc.resolve(resources.get('Font')) : null;
  if (!(fontDict instanceof Map)) return out;

  for (const [key, ref] of fontDict) {
    const info = await resolveFont(doc, key, ref);
    if (info) out.set(key, info);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The text state machine
// ---------------------------------------------------------------------------

/**
 * Walk a page's content stream and return every run of shown text.
 *
 * A "run" is one show-text operator: its characters, where it starts in PDF
 * user space, how wide it is, and which font and size it used. Runs are then
 * grouped into lines, because a line is what a person thinks they are
 * clicking on.
 */
export async function extractText(doc, page, { maxRuns = 20000 } = {}) {
  const resources = (await doc.resolve(page.dict.get('Resources'))) ?? page.inherited.Resources;
  const resolvedResources = await doc.resolve(resources);
  const fonts = await pageFonts(doc, resolvedResources);

  const content = await concatContent(doc, page);
  const tokens = tokenise(content);

  const runs = [];
  const stack = [];

  let ctm = IDENTITY;
  let tm = IDENTITY;
  let tlm = IDENTITY;

  const state = {
    font: null,
    fontKey: null,
    size: 0,
    charSpacing: 0,
    wordSpacing: 0,
    horizontal: 1,
    leading: 0,
    rise: 0,
    renderMode: 0,
    fill: '#000000',
  };

  let operands = [];
  let arrayDepth = 0;
  let arrayItems = null;

  const snapshot = () => ({ ...state, ctm });

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (token.kind === 'array-open') {
      arrayDepth += 1;
      if (arrayDepth === 1) arrayItems = [];
      continue;
    }
    if (token.kind === 'array-close') {
      arrayDepth -= 1;
      if (arrayDepth === 0) {
        operands.push({ kind: 'array', items: arrayItems });
        arrayItems = null;
      }
      continue;
    }
    if (arrayDepth > 0) {
      if (arrayItems) arrayItems.push(token);
      continue;
    }

    if (token.kind !== 'op') {
      operands.push(token);
      continue;
    }

    const op = token.value;
    const n = (i) => {
      const t = operands[operands.length + i];
      return t && t.kind === 'number' ? t.value : 0;
    };

    switch (op) {
      case 'q':
        stack.push({ ctm, state: { ...state } });
        break;
      case 'Q': {
        const saved = stack.pop();
        if (saved) {
          ctm = saved.ctm;
          Object.assign(state, saved.state);
        }
        break;
      }
      case 'cm':
        ctm = mul([n(-6), n(-5), n(-4), n(-3), n(-2), n(-1)], ctm);
        break;

      case 'BT':
        tm = IDENTITY;
        tlm = IDENTITY;
        break;
      case 'ET':
        break;

      case 'Tf': {
        const sizeToken = operands[operands.length - 1];
        const nameToken = operands[operands.length - 2];
        state.size = sizeToken && sizeToken.kind === 'number' ? sizeToken.value : 0;
        state.fontKey = nameToken && nameToken.kind === 'name' ? nameToken.value : null;
        state.font = state.fontKey ? fonts.get(state.fontKey) ?? null : null;
        break;
      }
      case 'Tc': state.charSpacing = n(-1); break;
      case 'Tw': state.wordSpacing = n(-1); break;
      case 'Tz': state.horizontal = n(-1) / 100; break;
      case 'TL': state.leading = n(-1); break;
      case 'Ts': state.rise = n(-1); break;
      case 'Tr': state.renderMode = n(-1); break;

      case 'Td':
        tlm = mul([1, 0, 0, 1, n(-2), n(-1)], tlm);
        tm = tlm;
        break;
      case 'TD':
        state.leading = -n(-1);
        tlm = mul([1, 0, 0, 1, n(-2), n(-1)], tlm);
        tm = tlm;
        break;
      case 'Tm':
        tlm = [n(-6), n(-5), n(-4), n(-3), n(-2), n(-1)];
        tm = tlm;
        break;
      case 'T*':
        tlm = mul([1, 0, 0, 1, 0, -state.leading], tlm);
        tm = tlm;
        break;

      case 'g': state.fill = grey(n(-1)); break;
      case 'rg': state.fill = rgb(n(-3), n(-2), n(-1)); break;
      case 'k': state.fill = cmyk(n(-4), n(-3), n(-2), n(-1)); break;

      case 'Tj':
      case "'":
      case '"': {
        if (op !== 'Tj') {
          if (op === '"') {
            state.wordSpacing = n(-3);
            state.charSpacing = n(-2);
          }
          tlm = mul([1, 0, 0, 1, 0, -state.leading], tlm);
          tm = tlm;
        }
        const stringToken = operands[operands.length - 1];
        if (stringToken && stringToken.kind === 'string') {
          const result = showText(stringToken.bytes, state, tm, snapshot());
          if (runs.length < maxRuns) {
            runs.push({
              ...result.run,
              tokenIndex: index,
              stringTokenIndex: tokens.indexOf(stringToken),
              operator: op,
            });
          }
          tm = result.tm;
        }
        break;
      }

      case 'TJ': {
        const arrayToken = operands[operands.length - 1];
        if (arrayToken && arrayToken.kind === 'array') {
          const pieces = [];
          let cursor = tm;
          let startMatrix = tm;
          let text = '';
          let codes = [];

          for (const item of arrayToken.items) {
            if (item.kind === 'string') {
              const result = showText(item.bytes, state, cursor, snapshot());
              pieces.push({ tokenIndex: tokens.indexOf(item), run: result.run });
              text += result.run.text;
              codes = codes.concat(result.run.codes);
              cursor = result.tm;
            } else if (item.kind === 'number') {
              // A positive adjustment moves left: this is kerning.
              const shift = (-item.value / 1000) * state.size * state.horizontal;
              cursor = mul([1, 0, 0, 1, shift, 0], cursor);
            }
          }

          if (pieces.length && runs.length < maxRuns) {
            const first = pieces[0].run;
            const last = pieces[pieces.length - 1].run;
            runs.push({
              ...first,
              text,
              codes,
              width: last.x + last.width - first.x,
              tokenIndex: index,
              stringTokenIndex: pieces[0].tokenIndex,
              pieceTokenIndices: pieces.map((p) => p.tokenIndex),
              operator: 'TJ',
            });
          }
          tm = cursor;
          void startMatrix;
        }
        break;
      }

      default:
        break;
    }

    operands = [];
  }

  return { runs, fonts, tokens, content };
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const hex2 = (v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');
const grey = (v) => `#${hex2(v).repeat(3)}`;
const rgb = (r, g, b) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;
const cmyk = (c, m, y, k) => rgb((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k));

/**
 * Show one string: work out where it lands and how far it advances the matrix.
 *
 * The run's reported size is taken from the *rendering* matrix, not from the
 * `Tf` operand, so text drawn at `Tf 1` inside a `12 0 0 12 … cm` is reported
 * as 12-point — which is what it looks like, and what an edit has to match.
 */
function showText(bytes, state, tm, snap) {
  const font = state.font;
  let advance = 0;
  let text = '';
  const codes = [];
  let unreadable = 0;

  // One code is not one byte. A composite font's codes are usually two bytes
  // wide, and reading them singly doubles the character count, halves every
  // advance and turns the line into glyph indices — so the font decides where
  // each code ends.
  const pieces = font ? font.codesOf(bytes) : Array.from(bytes, (code) => ({ code, length: 1 }));

  for (const { code, length } of pieces) {
    const w0 = (font ? font.widthOf(code) : 500) / 1000;
    // Word spacing applies to the single-byte code 32 and nothing else — so
    // never inside a two-byte composite string, however many 0x20s it holds.
    const isSpace = code === 32 && length === 1;
    advance += (w0 * state.size + state.charSpacing + (isSpace ? state.wordSpacing : 0)) * state.horizontal;
    codes.push(code);
    // Through the font, which knows its own encoding. Latin-1 here is what
    // turned every bullet and curly quote into a control character.
    if (font) {
      text += font.decode(code);
      if (!font.readable(code)) unreadable += 1;
    } else text += String.fromCharCode(code);
  }

  // Trm = [Tfs·Th, 0, 0, Tfs, 0, Ts] × Tm × CTM
  const trm = mul(mul([state.size * state.horizontal, 0, 0, state.size, 0, state.rise], tm), snap.ctm);

  // The visual size is the vertical scale of the rendering matrix.
  const visualSize = Math.hypot(trm[2], trm[3]);
  const scaleX = Math.hypot(trm[0], trm[1]) / (state.size * state.horizontal || 1);

  return {
    run: {
      text,
      codes,
      x: trm[4],
      y: trm[5],
      width: advance * (Number.isFinite(scaleX) ? scaleX : 1),
      height: visualSize,
      size: visualSize,
      rawSize: state.size,
      font,
      fontKey: state.fontKey,
      color: state.fill,
      charSpacing: state.charSpacing,
      wordSpacing: state.wordSpacing,
      horizontal: state.horizontal,
      renderMode: state.renderMode,
      matrix: trm,
      /**
       * How many of this run's characters could not be read back.
       *
       * A composite font with no `/ToUnicode` leaves nothing to decode its
       * glyph indices with, so those characters are counted rather than
       * guessed — which is what lets a conversion say how much of the page it
       * could not recover instead of filling it with plausible rubbish.
       */
      unreadable,
      /** True when the glyphs are drawn rather than used only as a clip. */
      visible: state.renderMode !== 3 && state.renderMode !== 7,
    },
    tm: mul([1, 0, 0, 1, advance, 0], tm),
  };
}

/** Every content stream of a page, decoded and concatenated. */
async function concatContent(doc, page) {
  const contents = await doc.resolve(page.dict.get('Contents'));
  const list = Array.isArray(contents) ? contents : [contents];
  const chunks = [];

  for (const entry of list) {
    const stream = await doc.resolve(entry);
    if (!(stream instanceof PdfStream)) continue;
    try {
      chunks.push(await doc.decodeStream(stream));
    } catch {
      // A filter the engine cannot undo tells us nothing about the text, and
      // must not abort the rest of the page.
    }
  }

  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((sum, c) => sum + c.length + 1, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
    out[offset] = 0x0a;
    offset += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Grouping into something a person can click
// ---------------------------------------------------------------------------

/**
 * Group runs into visual lines.
 *
 * Two runs belong to the same line when they share a baseline (within a
 * fraction of the font size) and follow each other horizontally with no more
 * than a plausible word gap. Justified text and kerned headings arrive as many
 * separate operators, and presenting those as thirty clickable fragments would
 * make the editor unusable.
 */
export function groupLines(runs, { baselineTolerance = 0.3, gapFactor = 1.6 } = {}) {
  const visible = runs.filter((r) => r.visible && r.text.trim() !== '');
  const lines = [];

  for (const run of visible) {
    const tolerance = Math.max(1, run.size * baselineTolerance);

    const line = lines.find((candidate) => {
      if (Math.abs(candidate.y - run.y) > tolerance) return false;
      // Same visual row, and close enough horizontally to read as continuous.
      const gap = run.x - (candidate.x + candidate.width);
      return gap > -candidate.size * 2 && gap < run.size * gapFactor;
    });

    if (line) {
      // Insert a space when the gap is wide enough to be one but no space
      // character was emitted — common in justified and kerned text.
      const gap = run.x - (line.x + line.width);
      const needsSpace =
        gap > run.size * 0.18 && !line.text.endsWith(' ') && !run.text.startsWith(' ');

      line.runs.push(run);
      line.text += (needsSpace ? ' ' : '') + run.text;
      line.width = run.x + run.width - line.x;
      line.size = Math.max(line.size, run.size);
    } else {
      lines.push({
        runs: [run],
        text: run.text,
        x: run.x,
        y: run.y,
        width: run.width,
        size: run.size,
        color: run.color,
        font: run.font,
        fontKey: run.fontKey,
      });
    }
  }

  // Reading order: top of the page down, then left to right.
  lines.sort((a, b) => (Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x));

  return lines.map((line, index) => ({
    id: `t${index}`,
    ...line,
    /** The box to draw over the page, in PDF user space. */
    rect: {
      x: line.x,
      // A baseline is not the bottom of the box: descenders hang below it.
      y: line.y - line.size * 0.22,
      width: line.width,
      height: line.size * 1.18,
    },
    /** Whether every run in the line can be re-encoded by this editor. */
    editable: line.runs.every((r) => r.font?.editable !== false),
    /**
     * Why not, where it is not — carried on the line so the interface can say
     * so without working it out again from the font.
     */
    reason: line.runs.every((r) => r.font?.editable !== false)
      ? null
      : line.runs.some((r) => r.font && !r.font.mapped)
        ? 'no-character-map'
        : 'other',
  }));
}

export { faceForBaseFont, mul as multiplyMatrix, concatContent };

/**
 * Standard-14 font metrics and WinAnsi encoding.
 *
 * ## Why only the standard 14
 *
 * The 14 base fonts are the ones every PDF reader is required to have, so a
 * text object using them needs no embedded font program at all. That removes
 * the single largest piece of work from adding text to a page — font
 * subsetting — and it removes a whole class of defect, because there is no
 * subset to be missing a glyph from.
 *
 * The cost is coverage: the standard 14 reach Latin-1 and no further. Hindi and
 * Arabic text cannot be placed with them, and faking it by drawing the text to
 * a canvas and embedding a picture of it would produce a page whose text
 * cannot be searched, selected or read by a screen reader. The honest
 * behaviour is to detect the unsupported script and say so, which `encodable()`
 * below exists for.
 *
 * ## Why the widths are here rather than measured on a canvas
 *
 * Canvas measures the *browser's* font, not the reader's. A text box positioned
 * from canvas metrics drifts from where the glyphs actually land once the file
 * is opened in Acrobat, and the drift compounds across a line — this is the
 * usual cause of text that overflows a form field by a character or two. These
 * are the published AFM widths, in 1/1000 em, which is what the PDF reader
 * itself will use.
 *
 * Accented Latin letters are derived from their base letter rather than listed:
 * in all 14 fonts `Agrave` is exactly as wide as `A`. Ligatures, symbols and
 * `germandbls` are *not* derivable that way, so those are listed explicitly.
 */

import { name } from './pdf-lex.js';

/** Widths for codes 32..126, in 1/1000 em. */
const ASCII_WIDTHS = {
  Helvetica: [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
  ],
  'Helvetica-Bold': [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
    975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
    333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
    611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
  ],
  'Times-Roman': [
    250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
    500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
    921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
    556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
    333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
    500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
  ],
  'Times-Bold': [
    250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278,
    500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500,
    930, 722, 667, 722, 722, 667, 611, 778, 778, 389, 500, 778, 667, 944, 722, 778,
    611, 778, 722, 556, 667, 722, 722, 1000, 722, 722, 667, 333, 278, 333, 581, 500,
    333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556, 278, 833, 556, 500,
    556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520,
  ],
  'Times-Italic': [
    250, 333, 420, 500, 500, 833, 778, 214, 333, 333, 500, 675, 250, 333, 250, 278,
    500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 333, 333, 675, 675, 675, 500,
    920, 611, 611, 667, 722, 611, 611, 722, 722, 333, 444, 667, 556, 833, 667, 722,
    611, 722, 611, 500, 556, 722, 611, 833, 611, 556, 556, 389, 278, 389, 422, 500,
    333, 500, 500, 444, 500, 444, 278, 500, 500, 278, 278, 444, 278, 722, 500, 500,
    500, 500, 389, 389, 278, 500, 444, 667, 444, 444, 389, 400, 275, 400, 541,
  ],
};

/**
 * WinAnsi code -> the ASCII character whose width it shares.
 *
 * Accented forms are the same advance as the unaccented letter in every one of
 * these fonts, so listing 60 duplicate numbers per face would be noise.
 */
const DERIVED_FROM = {
  192: 'A', 193: 'A', 194: 'A', 195: 'A', 196: 'A', 197: 'A',
  199: 'C',
  200: 'E', 201: 'E', 202: 'E', 203: 'E',
  204: 'I', 205: 'I', 206: 'I', 207: 'I',
  208: 'D', 209: 'N',
  210: 'O', 211: 'O', 212: 'O', 213: 'O', 214: 'O', 216: 'O',
  217: 'U', 218: 'U', 219: 'U', 220: 'U',
  221: 'Y', 222: 'P',
  224: 'a', 225: 'a', 226: 'a', 227: 'a', 228: 'a', 229: 'a',
  231: 'c',
  232: 'e', 233: 'e', 234: 'e', 235: 'e',
  236: 'i', 237: 'i', 238: 'i', 239: 'i',
  240: 'o', 241: 'n',
  242: 'o', 243: 'o', 244: 'o', 245: 'o', 246: 'o',
  249: 'u', 250: 'u', 251: 'u', 252: 'u',
  253: 'y', 254: 'p', 255: 'y',
  // Accent marks on their own, and the space-like codes.
  160: ' ', 173: '-',
};

/** Widths that cannot be derived: symbols, ligatures, quotes, fractions. */
const HIGH_WIDTHS = {
  Helvetica: {
    128: 556, 130: 222, 131: 556, 132: 333, 133: 1000, 134: 556, 135: 556, 136: 333,
    137: 1000, 138: 667, 139: 333, 140: 1000, 142: 611, 145: 222, 146: 222, 147: 333,
    148: 333, 149: 350, 150: 556, 151: 1000, 152: 333, 153: 1000, 154: 500, 155: 333,
    156: 944, 158: 500, 159: 667, 161: 333, 162: 556, 163: 556, 164: 556, 165: 556,
    166: 260, 167: 556, 168: 333, 169: 737, 170: 370, 171: 556, 172: 584, 174: 737,
    175: 333, 176: 400, 177: 584, 178: 333, 179: 333, 180: 333, 181: 556, 182: 537,
    183: 278, 184: 333, 185: 333, 186: 365, 187: 556, 188: 834, 189: 834, 190: 834,
    191: 611, 198: 1000, 215: 584, 223: 611, 230: 889, 247: 584, 248: 611,
  },
  'Helvetica-Bold': {
    128: 556, 130: 278, 131: 556, 132: 500, 133: 1000, 134: 556, 135: 556, 136: 333,
    137: 1000, 138: 667, 139: 333, 140: 1000, 142: 611, 145: 278, 146: 278, 147: 500,
    148: 500, 149: 350, 150: 556, 151: 1000, 152: 333, 153: 1000, 154: 556, 155: 333,
    156: 944, 158: 556, 159: 667, 161: 333, 162: 556, 163: 556, 164: 556, 165: 556,
    166: 280, 167: 556, 168: 333, 169: 737, 170: 370, 171: 556, 172: 584, 174: 737,
    175: 333, 176: 400, 177: 584, 178: 333, 179: 333, 180: 333, 181: 611, 182: 556,
    183: 278, 184: 333, 185: 333, 186: 365, 187: 556, 188: 834, 189: 834, 190: 834,
    191: 611, 198: 1000, 215: 584, 223: 611, 230: 889, 247: 584, 248: 611,
  },
  'Times-Roman': {
    128: 500, 130: 333, 131: 500, 132: 444, 133: 1000, 134: 500, 135: 500, 136: 333,
    137: 1000, 138: 556, 139: 333, 140: 889, 142: 611, 145: 333, 146: 333, 147: 444,
    148: 444, 149: 350, 150: 500, 151: 1000, 152: 333, 153: 980, 154: 389, 155: 333,
    156: 722, 158: 444, 159: 722, 161: 333, 162: 500, 163: 500, 164: 500, 165: 500,
    166: 200, 167: 500, 168: 333, 169: 760, 170: 276, 171: 500, 172: 564, 174: 760,
    175: 333, 176: 400, 177: 564, 178: 300, 179: 300, 180: 333, 181: 500, 182: 453,
    183: 250, 184: 333, 185: 300, 186: 310, 187: 500, 188: 750, 189: 750, 190: 750,
    191: 444, 198: 889, 215: 564, 223: 500, 230: 667, 247: 564, 248: 500,
  },
  'Times-Bold': {
    128: 500, 130: 333, 131: 500, 132: 500, 133: 1000, 134: 500, 135: 500, 136: 333,
    137: 1000, 138: 556, 139: 333, 140: 1000, 142: 667, 145: 333, 146: 333, 147: 500,
    148: 500, 149: 350, 150: 500, 151: 1000, 152: 333, 153: 1000, 154: 389, 155: 333,
    156: 722, 158: 444, 159: 722, 161: 333, 162: 500, 163: 500, 164: 500, 165: 500,
    166: 220, 167: 500, 168: 333, 169: 747, 170: 300, 171: 500, 172: 570, 174: 747,
    175: 333, 176: 400, 177: 570, 178: 300, 179: 300, 180: 333, 181: 556, 182: 540,
    183: 250, 184: 333, 185: 300, 186: 330, 187: 500, 188: 750, 189: 750, 190: 750,
    191: 500, 198: 1000, 215: 570, 223: 556, 230: 722, 247: 570, 248: 500,
  },
  'Times-Italic': {
    128: 500, 130: 333, 131: 500, 132: 556, 133: 889, 134: 500, 135: 500, 136: 333,
    137: 1000, 138: 500, 139: 333, 140: 944, 142: 556, 145: 333, 146: 333, 147: 556,
    148: 556, 149: 350, 150: 500, 151: 889, 152: 333, 153: 980, 154: 389, 155: 333,
    156: 667, 158: 389, 159: 556, 161: 389, 162: 500, 163: 500, 164: 500, 165: 500,
    166: 275, 167: 500, 168: 333, 169: 760, 170: 276, 171: 500, 172: 675, 174: 760,
    175: 333, 176: 400, 177: 675, 178: 300, 179: 300, 180: 333, 181: 500, 182: 523,
    183: 250, 184: 333, 185: 300, 186: 310, 187: 500, 188: 750, 189: 750, 190: 750,
    191: 500, 198: 889, 215: 675, 223: 500, 230: 667, 247: 675, 248: 500,
  },
};

/**
 * The faces offered in the UI.
 *
 * Oblique and italic variants share their upright face's widths, which is true
 * of these specific fonts — Helvetica-Oblique is a sheared Helvetica, not a
 * separately drawn italic.
 */
export const FACES = {
  helvetica: { base: 'Helvetica', metrics: 'Helvetica', label: 'Helvetica' },
  'helvetica-bold': { base: 'Helvetica-Bold', metrics: 'Helvetica-Bold', label: 'Helvetica Bold' },
  'helvetica-oblique': { base: 'Helvetica-Oblique', metrics: 'Helvetica', label: 'Helvetica Italic' },
  'helvetica-bold-oblique': { base: 'Helvetica-BoldOblique', metrics: 'Helvetica-Bold', label: 'Helvetica Bold Italic' },
  times: { base: 'Times-Roman', metrics: 'Times-Roman', label: 'Times' },
  'times-bold': { base: 'Times-Bold', metrics: 'Times-Bold', label: 'Times Bold' },
  'times-italic': { base: 'Times-Italic', metrics: 'Times-Italic', label: 'Times Italic' },
  'times-bold-italic': { base: 'Times-BoldItalic', metrics: 'Times-Bold', label: 'Times Bold Italic' },
  courier: { base: 'Courier', metrics: 'Courier', label: 'Courier' },
  'courier-bold': { base: 'Courier-Bold', metrics: 'Courier', label: 'Courier Bold' },
  // Courier's slanted cuts are part of the standard fourteen like the rest.
  // Leaving them out while the Italic toggle still built their names meant
  // asking for a face the table had never heard of, so slanting Courier
  // silently did nothing. Courier is monospaced in every cut, so they all
  // share one set of metrics.
  'courier-oblique': { base: 'Courier-Oblique', metrics: 'Courier', label: 'Courier Italic' },
  'courier-bold-oblique': { base: 'Courier-BoldOblique', metrics: 'Courier', label: 'Courier Bold Italic' },
};

export const DEFAULT_FACE = 'helvetica';

/**
 * The bold cut of a face, or the face unchanged when it has none.
 *
 * A table's header row is set in bold, and working that out at each call site
 * means spelling out the oblique/italic split again every time. Symbol and
 * ZapfDingbats have no bold in the standard set, so they come back as they
 * went in rather than naming a face that does not exist.
 */
export function boldFace(faceKey) {
  const key = FACES[faceKey] ? faceKey : DEFAULT_FACE;
  if (key.includes('bold')) return key;

  const family = key.startsWith('times')
    ? 'times'
    : key.startsWith('courier')
      ? 'courier'
      : key.startsWith('helvetica')
        ? 'helvetica'
        : null;
  if (!family) return key;

  const slanted = key.includes('italic') || key.includes('oblique');
  const slant = family === 'times' ? 'italic' : 'oblique';
  const candidate = slanted ? `${family}-bold-${slant}` : `${family}-bold`;
  return FACES[candidate] ? candidate : key;
}

/** Courier is monospaced: every glyph is 600, including the high range. */
const COURIER_WIDTH = 600;

/**
 * Unicode code points that WinAnsiEncoding places in 0x80..0x9F.
 *
 * Latin-1 is otherwise an identity map, which is why only this block needs a
 * table. Getting it wrong is how a curly apostrophe becomes a broken box — and
 * since word processors produce curly quotes by default, it would happen on
 * the very first real sentence anyone pasted.
 */
const WINANSI_SPECIALS = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
  [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
  [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
  [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
  [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
  [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f],
]);

/**
 * The same table, the other way round, for *reading* a document.
 *
 * Built from `WINANSI_SPECIALS` rather than written out again: two tables
 * that have to agree are one table and a bug waiting for whoever edits one of
 * them.
 */
const WINANSI_REVERSE = new Map([...WINANSI_SPECIALS].map(([point, code]) => [code, point]));

/**
 * One WinAnsi byte as a Unicode code point.
 *
 * Latin-1 is an identity map outside 0x80..0x9F, which is why only that block
 * needs looking up — and why decoding the whole range as Latin-1 looks
 * correct until a document contains a bullet, a curly quote, an en dash or an
 * ellipsis. Word puts those in by default.
 *
 * A byte with no WinAnsi character at all (0x81, 0x8D, 0x8F, 0x90, 0x9D) has
 * no sensible answer; U+FFFD says "something was here" rather than inventing
 * a letter.
 */
export function winAnsiToUnicode(code) {
  if (code < 0x80 || code > 0x9f) return code;
  return WINANSI_REVERSE.get(code) ?? 0xfffd;
}

/**
 * Characters that are safe to quietly fold to an ASCII lookalike.
 *
 * Only shapes a reader would not notice are listed. A curly quote becoming a
 * straight one is invisible in practice; an 'é' becoming an 'e' is a spelling
 * mistake, so accented letters are *not* here — WinAnsi covers them properly
 * and anything it does not cover must be reported, not silently mangled.
 */
const FOLDABLE = new Map([
  [' ', ' '], [' ', ' '], [' ', ' '], [' ', ' '],
  ['‑', '-'], ['−', '-'],
]);

/** Resolve a face key to its metrics table name. */
function metricsFor(faceKey) {
  const face = FACES[faceKey] ?? FACES[DEFAULT_FACE];
  return face.metrics;
}

/** Width of one WinAnsi byte in 1/1000 em, or null if the font has no glyph. */
function byteWidth(metrics, code) {
  if (metrics.startsWith('Courier')) return COURIER_WIDTH;

  if (code >= 32 && code <= 126) return ASCII_WIDTHS[metrics][code - 32];

  const explicit = HIGH_WIDTHS[metrics]?.[code];
  if (explicit !== undefined) return explicit;

  const derived = DERIVED_FROM[code];
  if (derived !== undefined) {
    const at = derived.charCodeAt(0);
    return at >= 32 && at <= 126 ? ASCII_WIDTHS[metrics][at - 32] : null;
  }
  return null;
}

/**
 * Encode text to WinAnsi bytes.
 *
 * Returns the bytes alongside the characters that have no WinAnsi code, so the
 * caller can tell the user exactly which characters it cannot place rather than
 * writing a page full of question marks. Unencodable characters are dropped
 * from the output; the caller is expected to refuse the operation when
 * `missing` is non-empty rather than use a half-encoded string.
 */
export function encodeWinAnsi(text) {
  const bytes = [];
  const missing = [];

  for (const ch of String(text)) {
    const folded = FOLDABLE.get(ch) ?? ch;
    const point = folded.codePointAt(0);

    if (point === 0x0a || point === 0x0d) continue; // lines are split by the caller
    if (point >= 0x20 && point <= 0x7e) {
      bytes.push(point);
      continue;
    }
    const special = WINANSI_SPECIALS.get(point);
    if (special !== undefined) {
      bytes.push(special);
      continue;
    }
    if (point >= 0xa0 && point <= 0xff) {
      bytes.push(point);
      continue;
    }
    if (!missing.includes(folded)) missing.push(folded);
  }

  return { bytes: Uint8Array.from(bytes), missing };
}

/**
 * Can this text be placed with a standard-14 font at all?
 *
 * `script` names what was found when it cannot, so the message can say
 * "Hindi text cannot be added with the built-in fonts" rather than listing
 * code points at the user.
 */
export function encodable(text) {
  const { missing } = encodeWinAnsi(text);
  if (!missing.length) return { ok: true, missing: [], script: null };
  return { ok: false, missing, script: detectScript(missing.join('')) };
}

const SCRIPT_RANGES = [
  { script: 'devanagari', from: 0x0900, to: 0x097f },
  { script: 'arabic', from: 0x0600, to: 0x06ff },
  { script: 'arabic', from: 0x0750, to: 0x077f },
  { script: 'hebrew', from: 0x0590, to: 0x05ff },
  { script: 'cyrillic', from: 0x0400, to: 0x04ff },
  { script: 'greek', from: 0x0370, to: 0x03ff },
  { script: 'thai', from: 0x0e00, to: 0x0e7f },
  { script: 'han', from: 0x4e00, to: 0x9fff },
  { script: 'hiragana', from: 0x3040, to: 0x309f },
  { script: 'katakana', from: 0x30a0, to: 0x30ff },
  { script: 'hangul', from: 0xac00, to: 0xd7af },
];

/** First non-Latin script found, for the "cannot place this text" message. */
export function detectScript(text) {
  for (const ch of String(text)) {
    const point = ch.codePointAt(0);
    for (const range of SCRIPT_RANGES) {
      if (point >= range.from && point <= range.to) return range.script;
    }
  }
  return 'other';
}

/** Width of a single line at a given size, in PDF points. */
export function measure(text, faceKey, size) {
  const metrics = metricsFor(faceKey);
  const { bytes } = encodeWinAnsi(text);
  let total = 0;
  for (const code of bytes) total += byteWidth(metrics, code) ?? 0;
  return (total * size) / 1000;
}

/**
 * Break text into lines that fit `maxWidth`.
 *
 * Explicit newlines are always honoured. Within a paragraph, breaks are taken
 * at spaces; a single word longer than the box is split mid-word rather than
 * allowed to overflow, because silently running off the edge of a form field
 * is worse than an ugly break.
 */
export function wrap(text, faceKey, size, maxWidth) {
  const lines = [];

  for (const paragraph of String(text).split(/\r\n|[\r\n]/)) {
    if (!paragraph) {
      lines.push('');
      continue;
    }
    if (!(maxWidth > 0) || measure(paragraph, faceKey, size) <= maxWidth) {
      lines.push(paragraph);
      continue;
    }

    let line = '';
    for (const word of paragraph.split(/(\s+)/)) {
      if (!word) continue;
      const candidate = line + word;
      if (line && measure(candidate, faceKey, size) > maxWidth) {
        lines.push(line.trimEnd());
        line = /^\s+$/.test(word) ? '' : word;
      } else {
        line = candidate;
      }

      // The word itself may still be too wide for an empty line.
      while (measure(line, faceKey, size) > maxWidth && line.length > 1) {
        let cut = line.length - 1;
        while (cut > 1 && measure(line.slice(0, cut), faceKey, size) > maxWidth) cut -= 1;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    }
    if (line.trim() || lines.length === 0) lines.push(line.trimEnd());
  }

  return lines;
}

/**
 * Largest size at or below `preferred` that fits the text in the box.
 *
 * Used for form fields whose `/DA` asks for size 0, which in PDF means
 * auto-size. Readers each pick their own size for that, so the appearance
 * stream has to commit to a real number or the field renders differently
 * everywhere.
 */
export function fitSize(text, faceKey, boxWidth, boxHeight, preferred = 12, minimum = 4) {
  for (let size = preferred; size >= minimum; size -= 0.5) {
    const lines = wrap(text, faceKey, size, boxWidth);
    if (lines.length * size * LINE_HEIGHT_RATIO <= boxHeight) return size;
  }
  return minimum;
}

/**
 * Lay out a bulleted or numbered list.
 *
 * ## Why this is here rather than in either place that needs it
 *
 * A list is the one piece of text formatting where what is stored and what is
 * shown differ: the wording holds one line per item, and the markers — the
 * bullets, or the numbers — are produced from the list's kind and the item's
 * position. Produce them twice and the preview and the written page will
 * eventually disagree about where a number starts or how far the text is
 * indented, which is the kind of difference nobody notices until a document
 * has been sent.
 *
 * Markers hang to the left of a common indent and wrapped continuation lines
 * align under the item's text, not under its marker — the behaviour every
 * word processor has and the thing that makes a long list item still read as
 * one item.
 *
 * @param {string} text        one item per line
 * @param {string} faceKey     the face the item text is set in
 * @param {number} size        type size in points
 * @param {number} boxWidth    the width available for the whole list
 * @param {'bullet'|'number'} kind
 * @returns {{indent: number, rows: {marker: string, text: string}[]}}
 */
export function listLayout(text, faceKey, size, boxWidth, kind) {
  const items = String(text ?? '').split(/\r\n|[\r\n]/);

  // Every marker is measured before any is placed, so a list that reaches
  // item 10 does not shift its text right when it gets there.
  const markers = items.map((_, index) => (kind === 'number' ? `${index + 1}.` : '•'));
  const widest = markers.reduce((most, marker) => Math.max(most, measure(marker, faceKey, size)), 0);
  const indent = widest + size * 0.45;

  const available = Math.max(size, (boxWidth || 0) - indent);
  const rows = [];

  for (const [index, item] of items.entries()) {
    const lines = item ? wrap(item, faceKey, size, available) : [''];
    for (const [lineIndex, line] of lines.entries()) {
      rows.push({ marker: lineIndex === 0 ? markers[index] : '', text: line });
    }
  }

  return { indent, rows };
}

/** Baseline-to-baseline distance as a multiple of the font size. */
export const LINE_HEIGHT_RATIO = 1.18;

/**
 * Cap height and descender as fractions of the font size.
 *
 * Needed to centre text vertically in a form field: centring on the full line
 * height leaves the text visibly low, because the descender space below the
 * baseline is usually empty.
 */
export const CAP_HEIGHT_RATIO = 0.72;
export const DESCENDER_RATIO = 0.21;

/** A /Font resource dictionary for a standard-14 face. */
export function fontDict(faceKey) {
  const face = FACES[faceKey] ?? FACES[DEFAULT_FACE];
  return new Map([
    ['Type', name('Font')],
    ['Subtype', name('Type1')],
    ['BaseFont', name(face.base)],
    ['Encoding', name('WinAnsiEncoding')],
  ]);
}

/** Resource name for a face, e.g. 'helvetica-bold' -> 'FHelvB'. */
export function resourceName(faceKey) {
  const face = FACES[faceKey] ?? FACES[DEFAULT_FACE];
  return `F${face.base.replace(/[^A-Za-z0-9]/g, '')}`;
}

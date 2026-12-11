/**
 * Embedding a font program, for the files that insist on it.
 *
 * ## Why this exists
 *
 * A PDF may name one of the standard fourteen fonts — Helvetica, Times,
 * Courier — and ship no font program at all, on the understanding that every
 * reader has something close enough. That is legal in a PDF and **forbidden
 * in PDF/A**, whose whole point is that the file will still render the same
 * way in fifty years when nobody has those fonts.
 *
 * So converting to PDF/A means finding a real font program for every font the
 * document only named, and embedding it.
 *
 * ## Where the programs come from
 *
 * They are already here. The vendored renderer ships the substitutes pdf.js
 * itself uses for the standard fourteen: **Liberation Sans** (metrically
 * identical to Arial, which is metrically identical to Helvetica) as TrueType,
 * and the **Foxit** serif, fixed-pitch, Symbol and Dingbats faces as CFF —
 * whatever their .pfb extension suggests, see `programKind`.
 * Nothing new is downloaded, and both sets are already licensed for
 * redistribution — see their LICENSE files beside them.
 *
 * ## The one thing to understand about the result
 *
 * The glyphs come from a different font than the one the document named. They
 * are the same *widths*, so nothing moves, no line re-wraps and no table
 * shifts — but a letter may be drawn a hair differently. The alternative is
 * to refuse the conversion, which helps nobody, so it is done and **reported**
 * rather than done quietly.
 */

/** Which vendored program substitutes for which named font. */
const SUBSTITUTES = [
  {
    match: /courier|mono/i,
    files: {
      regular: 'FoxitFixed.pfb',
      bold: 'FoxitFixedBold.pfb',
      italic: 'FoxitFixedItalic.pfb',
      boldItalic: 'FoxitFixedBoldItalic.pfb',
    },
    kind: 'cff',
    name: 'FoxitFixed',
    flags: { fixedPitch: true, serif: true },
  },
  {
    match: /times|georgia|book|roman|serif|garamond|palatino|minion/i,
    files: {
      regular: 'FoxitSerif.pfb',
      bold: 'FoxitSerifBold.pfb',
      italic: 'FoxitSerifItalic.pfb',
      boldItalic: 'FoxitSerifBoldItalic.pfb',
    },
    kind: 'cff',
    name: 'FoxitSerif',
    flags: { serif: true },
  },
  {
    match: /zapf|dingbat/i,
    files: { regular: 'FoxitDingbats.pfb' },
    kind: 'cff',
    name: 'FoxitDingbats',
    flags: { symbolic: true },
  },
  {
    match: /symbol/i,
    files: { regular: 'FoxitSymbol.pfb' },
    kind: 'cff',
    name: 'FoxitSymbol',
    flags: { symbolic: true },
  },
  {
    // Everything else is treated as a sans-serif text face, which is what a
    // reader would substitute anyway.
    match: /./,
    files: {
      regular: 'LiberationSans-Regular.ttf',
      bold: 'LiberationSans-Bold.ttf',
      italic: 'LiberationSans-Italic.ttf',
      boldItalic: 'LiberationSans-BoldItalic.ttf',
    },
    kind: 'truetype',
    name: 'LiberationSans',
    flags: {},
  },
];

/** Where the programs live, next to the renderer that brought them. */
export const FONT_DIRECTORY = new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href;

/**
 * Pick a program for a font the document only named.
 *
 * @param {string} baseFont the document's /BaseFont, subset tag and all
 * @param {{bold?: boolean, italic?: boolean}} style what the name or the
 *        descriptor says about weight and slope
 * @returns {{file: string, kind: 'cff'|'truetype', name: string, flags: object}}
 */
export function substituteFor(baseFont, { bold = false, italic = false } = {}) {
  const base = String(baseFont ?? '').replace(/^[A-Z]{6}\+/, '');
  const family = SUBSTITUTES.find((entry) => entry.match.test(base)) ?? SUBSTITUTES.at(-1);

  const weight = bold || /bold|black|heavy|semibold/i.test(base);
  const slope = italic || /italic|oblique/i.test(base);

  const key = weight && slope ? 'boldItalic' : weight ? 'bold' : slope ? 'italic' : 'regular';
  const file = family.files[key] ?? family.files.regular;

  // The name has to describe what is actually embedded, not what the document
  // asked for: a validator compares the two, and a program called Helvetica
  // that is really Liberation Sans is the sort of inconsistency it exists to
  // find.
  const suffix = weight && slope ? '-BoldItalic' : weight ? '-Bold' : slope ? '-Italic' : '';
  return {
    file,
    kind: family.kind,
    name: `${family.name}${family.files[key] ? suffix : ''}`,
    flags: { ...family.flags, italic: slope, bold: weight },
  };
}

/**
 * Read a TrueType program's own metrics.
 *
 * Taken from the font rather than assumed, because every one of these numbers
 * goes into a /FontDescriptor that a validator checks against the program —
 * and a descriptor that disagrees with its own font is a conformance failure
 * that looks like nothing at all on screen.
 */
export function truetypeMetrics(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tableCount = view.getUint16(4);

  const tables = new Map();
  for (let i = 0; i < tableCount; i += 1) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(
      bytes[at],
      bytes[at + 1],
      bytes[at + 2],
      bytes[at + 3],
    );
    tables.set(tag, { offset: view.getUint32(at + 8), length: view.getUint32(at + 12) });
  }

  const head = tables.get('head');
  const hhea = tables.get('hhea');
  const os2 = tables.get('OS/2');
  const post = tables.get('post');
  if (!head || !hhea) throw new Error('truetypeMetrics: the font has no head or hhea table');

  const unitsPerEm = view.getUint16(head.offset + 18) || 1000;
  const scale = (value) => Math.round((value * 1000) / unitsPerEm);

  const macStyle = view.getUint16(head.offset + 44);
  const metrics = {
    unitsPerEm,
    bbox: [
      scale(view.getInt16(head.offset + 36)),
      scale(view.getInt16(head.offset + 38)),
      scale(view.getInt16(head.offset + 40)),
      scale(view.getInt16(head.offset + 42)),
    ],
    ascent: scale(view.getInt16(hhea.offset + 4)),
    descent: scale(view.getInt16(hhea.offset + 6)),
    bold: Boolean(macStyle & 1),
    italic: Boolean(macStyle & 2),
    capHeight: 700,
    italicAngle: 0,
    stemV: 80,
  };

  // sCapHeight arrived in version 2 of OS/2; before that it has to be guessed.
  if (os2 && view.getUint16(os2.offset) >= 2 && os2.length >= 90) {
    const capHeight = view.getInt16(os2.offset + 88);
    if (capHeight) metrics.capHeight = scale(capHeight);
    const weight = view.getUint16(os2.offset + 4);
    metrics.stemV = weight >= 600 ? 160 : 80;
  }

  if (post && post.length >= 12) {
    // A 16.16 fixed-point angle, negative for a forward slope.
    metrics.italicAngle = Math.round(view.getInt32(post.offset + 4) / 65536);
  }

  return metrics;
}

/**
 * What format a font program is in.
 *
 * Decided by the first bytes rather than the file name, because the names
 * lie: every Foxit substitute pdf.js ships is called `.pfb` and every one of
 * them is a bare CFF. Embedding a CFF as though it were Type 1 produces a
 * page that draws nothing, with no error anywhere.
 */
export function programKind(bytes) {
  if (bytes.length < 4) return 'unknown';

  const first = (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
  // 'true', 'ttcf' or version 1.0: a TrueType or OpenType program.
  if (first === 0x00010000 || first === 0x74727565 || first === 0x74746366) return 'truetype';
  // 'OTTO': OpenType with CFF outlines, which embeds as a CFF.
  if (first === 0x4f54544f) return 'opentype-cff';
  // A CFF's header is major 1, minor 0, then its own header size.
  if (bytes[0] === 1 && bytes[1] === 0 && bytes[2] >= 4) return 'cff';
  // A PFB's segment marker, or a PFA's PostScript banner.
  if (bytes[0] === 0x80 || (bytes[0] === 0x25 && bytes[1] === 0x21)) return 'type1';
  return 'unknown';
}

/**
 * A CFF program's own metrics.
 *
 * Only the bounding box, the slope and whether it is monospaced — the three
 * things a /FontDescriptor needs that cannot be assumed. Everything else in
 * the descriptor is conventional, and reading more would mean walking the
 * charset and the private dictionaries for no gain.
 *
 * The format is four INDEX structures after a four-byte header. This walks
 * the first two to reach the Top DICT, which is where these live.
 */
export function cffMetrics(bytes) {
  const metrics = {
    bbox: [-200, -250, 1000, 950],
    italicAngle: 0,
    ascent: 750,
    descent: -250,
    capHeight: 700,
    stemV: 80,
    fixedPitch: false,
  };

  try {
    const headerSize = bytes[2];
    // Name INDEX, then Top DICT INDEX.
    const afterNames = skipIndex(bytes, headerSize);
    const topDict = indexEntry(bytes, afterNames, 0);
    if (!topDict) return metrics;

    const operators = parseDict(bytes.subarray(topDict.start, topDict.end));

    const bbox = operators.get(5);
    if (bbox && bbox.length === 4) metrics.bbox = bbox.map((value) => Math.round(value));

    // Two-byte operators are keyed as 1200 + the second byte.
    const italic = operators.get(1202);
    if (italic && italic.length) metrics.italicAngle = Math.round(italic[0]);

    const fixed = operators.get(1201);
    if (fixed && fixed.length) metrics.fixedPitch = Boolean(fixed[0]);

    // A sensible ascent and descent follow from the box when the program does
    // not state them, which CFF does not.
    metrics.ascent = Math.max(600, metrics.bbox[3]);
    metrics.descent = Math.min(-100, metrics.bbox[1]);
  } catch {
    // A program this cannot read still gets a descriptor; conventional
    // numbers are better than refusing to embed a font that renders.
  }

  return metrics;
}

/** Where an INDEX ends. */
function skipIndex(bytes, at) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(at);
  if (count === 0) return at + 2;
  const offSize = bytes[at + 2];
  const offsets = at + 3;
  const last = readOffset(bytes, offsets + count * offSize, offSize);
  return offsets + (count + 1) * offSize + last - 1;
}

/** One entry of an INDEX, as a range into the file. */
function indexEntry(bytes, at, index) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(at);
  if (index >= count) return null;

  const offSize = bytes[at + 2];
  const offsets = at + 3;
  const dataStart = offsets + (count + 1) * offSize - 1;
  return {
    start: dataStart + readOffset(bytes, offsets + index * offSize, offSize),
    end: dataStart + readOffset(bytes, offsets + (index + 1) * offSize, offSize),
  };
}

/** An offset of one to four bytes, big-endian, as CFF stores them. */
function readOffset(bytes, at, size) {
  let value = 0;
  for (let i = 0; i < size; i += 1) value = (value << 8) | bytes[at + i];
  return value;
}

/**
 * A CFF DICT: operands first, then the operator that consumes them.
 *
 * The number encoding is CFF's own — a single byte covers -1131..1131, which
 * is most of what a font says about itself.
 */
function parseDict(bytes) {
  const out = new Map();
  let operands = [];
  let at = 0;

  while (at < bytes.length) {
    const b0 = bytes[at];

    if (b0 <= 21) {
      // An operator. 12 introduces a two-byte one.
      if (b0 === 12) {
        out.set(1200 + bytes[at + 1], operands);
        at += 2;
      } else {
        out.set(b0, operands);
        at += 1;
      }
      operands = [];
      continue;
    }

    if (b0 === 28) {
      operands.push(((bytes[at + 1] << 24) >> 16) | bytes[at + 2]);
      at += 3;
    } else if (b0 === 29) {
      operands.push(
        (bytes[at + 1] << 24) | (bytes[at + 2] << 16) | (bytes[at + 3] << 8) | bytes[at + 4],
      );
      at += 5;
    } else if (b0 === 30) {
      // A real, as packed nibbles. Read to the terminator and parse.
      let text = '';
      at += 1;
      let done = false;
      while (at < bytes.length && !done) {
        for (const nibble of [bytes[at] >> 4, bytes[at] & 15]) {
          if (nibble <= 9) text += String(nibble);
          else if (nibble === 10) text += '.';
          else if (nibble === 11) text += 'E';
          else if (nibble === 12) text += 'E-';
          else if (nibble === 14) text += '-';
          else if (nibble === 15) {
            done = true;
            break;
          }
        }
        at += 1;
      }
      operands.push(Number(text) || 0);
    } else if (b0 >= 32 && b0 <= 246) {
      operands.push(b0 - 139);
      at += 1;
    } else if (b0 >= 247 && b0 <= 250) {
      operands.push((b0 - 247) * 256 + bytes[at + 1] + 108);
      at += 2;
    } else if (b0 >= 251 && b0 <= 254) {
      operands.push(-(b0 - 251) * 256 - bytes[at + 1] - 108);
      at += 2;
    } else {
      at += 1; // reserved
    }
  }

  return out;
}

/**
 * The /Flags value for a descriptor.
 *
 * Bit 3 (symbolic) and bit 6 (non-symbolic) are mutually exclusive and a
 * validator checks it: a font that claims both is rejected, and one that
 * claims neither is as well.
 */
export function descriptorFlags({ fixedPitch = false, serif = false, symbolic = false, italic = false } = {}) {
  let flags = 0;
  if (fixedPitch) flags |= 1;
  if (serif) flags |= 2;
  flags |= symbolic ? 4 : 32;
  if (italic) flags |= 64;
  return flags;
}

/**
 * Fetch one of the vendored programs.
 *
 * `load` exists so this can be tested in Node, where there is no origin to
 * fetch from: the checks pass a reader that goes to the filesystem instead.
 */
export async function loadFontProgram(file, { load } = {}) {
  if (load) return load(file);
  const response = await fetch(`${FONT_DIRECTORY}${file}`);
  if (!response.ok) throw new Error(`loadFontProgram: ${file} could not be fetched`);
  return new Uint8Array(await response.arrayBuffer());
}

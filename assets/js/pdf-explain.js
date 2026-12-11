/**
 * Why this PDF cannot be text-edited — answered inside the tool.
 *
 * ## Why this module exists at all
 *
 * "I click Edit and nothing happens" is one of the most repeated questions in
 * the whole PDF category, and every tool answers it the same way: it doesn't.
 * The user is left to conclude the software is broken. There are only three
 * real reasons, they are all detectable, and none of them is the user's fault:
 *
 *  1. **The page is a picture.** A scan or a phone photo has no text objects
 *     at all — nothing to edit, because nothing on the page is text.
 *  2. **The font is not embedded.** The file names a font it does not carry.
 *     Re-typing would change the shapes, so the edit is refused rather than
 *     silently substituted.
 *  3. **The glyph is missing from the subset.** Embedded fonts are almost
 *     always subsetted down to the characters the document happens to use, so
 *     a file with no `5` anywhere cannot be made to show a `5`.
 *
 * Reason 3 is the interesting one, because it is also the basis of the
 * restricted in-place edit the spec calls Tier C: if every glyph a replacement
 * needs is already in the subset, the edit is safe. `2024` → `2025` almost
 * always is. "Hello" → "Goodbye" often is not.
 *
 * ## Scope
 *
 * This reads the document to *explain* and to decide what is offered. It does
 * not re-encode anything. Parsing an embedded font program to enumerate its
 * real glyph set is a much larger job; the encoding and widths tell us which
 * character codes the font claims to cover, which is the information the
 * answer actually needs.
 */

import { Lexer, Name, PdfStream, isWhite, isDelim, latin1 } from './pdf-lex.js';
import { parseCMap } from './pdf-cmap.js';

const asName = (value) => (value instanceof Name ? value.name : undefined);

/** Operators that show text. */
const SHOW_TEXT = new Set(['Tj', 'TJ', "'", '"']);

/**
 * Scan a content stream for what it draws.
 *
 * A regular expression over the bytes would be wrong: `Tj` appears inside
 * string operands constantly — `(Subject: Tj)` — and a page's text is full of
 * parentheses. So operands are skipped properly, which means handling literal
 * strings with their nesting and escapes, hex strings, and comments.
 */
export function scanContent(bytes) {
  const result = { showText: 0, drawXObject: 0, fonts: new Set(), inlineImages: 0, operators: 0 };
  const lexer = new Lexer(bytes);
  let lastName = null;

  while (lexer.pos < bytes.length) {
    const ch = bytes[lexer.pos];

    if (isWhite(ch)) {
      lexer.pos += 1;
      continue;
    }
    if (ch === 0x25) {
      // Comment, to end of line.
      while (lexer.pos < bytes.length && bytes[lexer.pos] !== 0x0a && bytes[lexer.pos] !== 0x0d) lexer.pos += 1;
      continue;
    }
    if (ch === 0x28) {
      skipLiteralString(bytes, lexer);
      continue;
    }
    if (ch === 0x3c) {
      if (bytes[lexer.pos + 1] === 0x3c) {
        lexer.pos += 2; // dictionary open; its contents are scanned as tokens
      } else {
        skipHexString(bytes, lexer);
      }
      continue;
    }
    if (ch === 0x3e) {
      lexer.pos += bytes[lexer.pos + 1] === 0x3e ? 2 : 1;
      continue;
    }
    if (ch === 0x2f) {
      lastName = readRegular(bytes, lexer, 1);
      continue;
    }
    if (isDelim(ch)) {
      lexer.pos += 1;
      continue;
    }

    const token = readRegular(bytes, lexer, 0);
    if (!token) {
      lexer.pos += 1;
      continue;
    }
    if (/^[-+.\d]/.test(token)) continue; // a number operand

    result.operators += 1;

    if (SHOW_TEXT.has(token)) result.showText += 1;
    else if (token === 'Tf' && lastName) result.fonts.add(lastName);
    else if (token === 'Do') result.drawXObject += 1;
    else if (token === 'BI') {
      result.inlineImages += 1;
      skipInlineImage(bytes, lexer);
    }
  }

  return result;
}

function readRegular(bytes, lexer, skip) {
  lexer.pos += skip;
  const start = lexer.pos;
  while (lexer.pos < bytes.length && !isWhite(bytes[lexer.pos]) && !isDelim(bytes[lexer.pos])) lexer.pos += 1;
  return latin1(bytes.subarray(start, lexer.pos));
}

function skipLiteralString(bytes, lexer) {
  lexer.pos += 1;
  let depth = 1;
  while (lexer.pos < bytes.length && depth > 0) {
    const ch = bytes[lexer.pos];
    if (ch === 0x5c) {
      lexer.pos += 2; // escape consumes the next byte whatever it is
      continue;
    }
    if (ch === 0x28) depth += 1;
    else if (ch === 0x29) depth -= 1;
    lexer.pos += 1;
  }
}

function skipHexString(bytes, lexer) {
  lexer.pos += 1;
  while (lexer.pos < bytes.length && bytes[lexer.pos] !== 0x3e) lexer.pos += 1;
  lexer.pos += 1;
}

/** Inline image data is arbitrary bytes between `ID` and `EI`. */
function skipInlineImage(bytes, lexer) {
  while (lexer.pos < bytes.length - 1) {
    if (bytes[lexer.pos] === 0x49 && bytes[lexer.pos + 1] === 0x44) {
      lexer.pos += 2;
      break;
    }
    lexer.pos += 1;
  }
  while (lexer.pos < bytes.length - 1) {
    if (
      bytes[lexer.pos] === 0x45 &&
      bytes[lexer.pos + 1] === 0x49 &&
      (lexer.pos + 2 >= bytes.length || isWhite(bytes[lexer.pos + 2]) || isDelim(bytes[lexer.pos + 2]))
    ) {
      lexer.pos += 2;
      return;
    }
    lexer.pos += 1;
  }
}

/** Concatenated, decoded content of a page. */
async function pageContent(doc, page) {
  const contents = await doc.resolve(page.dict.get('Contents'));
  const streams = Array.isArray(contents) ? contents : [contents];
  const chunks = [];

  for (const entry of streams) {
    const stream = await doc.resolve(entry);
    if (!(stream instanceof PdfStream)) continue;
    try {
      chunks.push(await doc.decodeStream(stream));
    } catch {
      // A stream with a filter the engine cannot undo tells us nothing about
      // the text, and must not abort the analysis of the rest of the page.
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

/**
 * What a page's /Resources /Font entries are, and whether each is embedded.
 *
 * A Type 0 (composite) font keeps its program on the descendant font, so the
 * descriptor has to be followed one level down. Missing that makes every CJK
 * and every Identity-H encoded font look un-embedded.
 */
async function pageFonts(doc, page, inheritedResources) {
  const resources = (await doc.resolve(page.dict.get('Resources'))) ?? inheritedResources;
  const fontDict = resources instanceof Map ? await doc.resolve(resources.get('Font')) : null;
  const fonts = new Map();
  if (!(fontDict instanceof Map)) return fonts;

  for (const [key, ref] of fontDict) {
    const font = await doc.resolve(ref);
    if (!(font instanceof Map)) continue;

    const subtype = asName(await doc.resolve(font.get('Subtype')));
    let descriptorHolder = font;

    if (subtype === 'Type0') {
      const descendants = await doc.resolve(font.get('DescendantFonts'));
      const descendant = Array.isArray(descendants) ? await doc.resolve(descendants[0]) : null;
      if (descendant instanceof Map) descriptorHolder = descendant;
    }

    const descriptor = await doc.resolve(descriptorHolder.get('FontDescriptor'));
    const embedded =
      descriptor instanceof Map &&
      ['FontFile', 'FontFile2', 'FontFile3'].some((k) => descriptor.has(k));

    const baseFont = asName(await doc.resolve(font.get('BaseFont'))) ?? '';

    fonts.set(key, {
      resource: key,
      baseFont,
      subtype,
      embedded,
      // A subset's BaseFont is prefixed with six capitals and a plus sign,
      // e.g. ABCDEF+Arial. It is the most reliable signal that glyphs are
      // missing, because it is written by the producer that did the subsetting.
      subset: /^[A-Z]{6}\+/.test(baseFont),
      standard14: isStandard14(baseFont),
      codes: await coveredCodes(doc, font, subtype),
      characters: await coveredCharacters(doc, font, subtype),
    });
  }
  return fonts;
}

const STANDARD_14 = new Set([
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Symbol', 'ZapfDingbats',
  // The names readers substitute for them, which are just as safe.
  'Arial', 'Arial-Bold', 'Arial,Bold', 'ArialMT', 'Arial-BoldMT',
  'TimesNewRoman', 'TimesNewRomanPSMT', 'CourierNew', 'CourierNewPSMT',
]);

function isStandard14(baseFont) {
  return STANDARD_14.has(String(baseFont).replace(/^[A-Z]{6}\+/, ''));
}

/**
 * The characters a composite font can be made to draw.
 *
 * A Type 0 font has no code space worth comparing against text: its codes are
 * glyph indices. What it does have, when the producer wrote one, is a
 * `/ToUnicode` map — and that map is the inventory of the embedded subset, so
 * the characters it mentions are exactly the characters the file can show.
 * Read backwards it is also how an edit is written; see `pdf-text-rewrite.js`.
 */
async function coveredCharacters(doc, font, subtype) {
  if (subtype !== 'Type0') return null;
  const stream = await doc.resolve(font.get('ToUnicode'));
  if (!(stream instanceof PdfStream)) return null;
  try {
    const map = parseCMap(await doc.decodeStream(stream));
    if (!map.hasText) return null;
    return new Set(map.inverse().keys());
  } catch {
    return null;
  }
}

/**
 * Character codes the font declares a width for.
 *
 * `/Widths` runs from `/FirstChar` to `/LastChar`, and a width of zero for a
 * code in that range means the font has nothing to draw there. For composite
 * fonts the equivalent is `/W`, which is keyed by CID rather than by character
 * code — a different space entirely, so it is read but not conflated.
 */
async function coveredCodes(doc, font, subtype) {
  if (subtype === 'Type0') return null; // CID space; not comparable to codes

  const first = Number(await doc.resolve(font.get('FirstChar')));
  const widths = await doc.resolve(font.get('Widths'));
  if (!Array.isArray(widths) || !Number.isFinite(first)) return null;

  const codes = new Set();
  for (let i = 0; i < widths.length; i += 1) {
    const width = Number(await doc.resolve(widths[i]));
    if (Number.isFinite(width) && width > 0) codes.add(first + i);
  }
  return codes;
}

/**
 * Analyse a document and say what can be done with it.
 *
 * Returns a per-page verdict plus a document-level summary, in terms the UI can
 * turn into a sentence without having to know any of this.
 */
export async function analyse(doc, { maxPages = 40 } = {}) {
  const pages = await doc.pages();
  const limit = Math.min(pages.length, maxPages);
  const report = [];

  let textPages = 0;
  let scannedPages = 0;
  let embeddedEverywhere = true;
  let anySubset = false;

  for (let index = 0; index < limit; index += 1) {
    const page = pages[index];
    let content;
    try {
      content = await pageContent(doc, page);
    } catch {
      content = new Uint8Array(0);
    }

    const scan = scanContent(content);
    const fonts = await pageFonts(doc, page, page.inherited.Resources);
    const used = [...scan.fonts].map((key) => fonts.get(key)).filter(Boolean);

    const hasText = scan.showText > 0;
    const imageOnly = !hasText && (scan.drawXObject > 0 || scan.inlineImages > 0);
    const unembedded = used.filter((f) => !f.embedded && !f.standard14);
    const subsets = used.filter((f) => f.subset);

    if (hasText) textPages += 1;
    if (imageOnly) scannedPages += 1;
    if (unembedded.length) embeddedEverywhere = false;
    if (subsets.length) anySubset = true;

    report.push({
      index,
      hasText,
      imageOnly,
      showTextOperators: scan.showText,
      images: scan.drawXObject + scan.inlineImages,
      fonts: used,
      unembedded,
      subsets,
      /**
       * Which tier of editing this page supports.
       *
       * - `add`      place new text; always available
       * - `whiteout` cover and retype; needs nothing from the original font
       * - `inplace`  restricted in-place edit, only with an embedded subset
       */
      tiers: {
        add: true,
        whiteout: true,
        inplace: hasText && used.length > 0 && unembedded.length === 0,
      },
      reason: imageOnly ? 'scanned' : !hasText ? 'empty' : unembedded.length ? 'font-not-embedded' : 'editable',
    });
  }

  const scanned = scannedPages > 0 && textPages === 0;

  return {
    pageCount: pages.length,
    analysed: limit,
    truncated: pages.length > limit,
    pages: report,
    scanned,
    partiallyScanned: scannedPages > 0 && textPages > 0,
    textPages,
    scannedPages,
    embeddedEverywhere,
    anySubset,
    /**
     * The headline verdict, which the UI turns into one plain sentence.
     *
     * `scanned` is the one that matters most: it is the case where the honest
     * answer is "this page is a picture, so there is no text to edit — place
     * your own instead", and it is the case every other tool fails to explain.
     */
    verdict: scanned ? 'scanned' : !embeddedEverywhere ? 'font-not-embedded' : anySubset ? 'subset' : 'editable',
  };
}

/**
 * Can `replacement` be typed into text drawn with this font?
 *
 * The Tier C test. Every character the replacement needs must already have a
 * code the font declares a width for; if one does not, the file genuinely
 * cannot render it and the edit has to be refused. Returns the characters that
 * are missing so the refusal can name them.
 */
export function canRetypeWith(font, replacement) {
  if (!font || !font.embedded) return { ok: false, reason: 'font-not-embedded', missing: [] };

  // A composite font is answered from its own character inventory rather than
  // from a code range, which is the same test the rewriter applies — the two
  // have to agree, or the explanation says no to an edit the editor allows.
  if (font.subtype === 'Type0') {
    if (!font.characters) return { ok: false, reason: 'no-character-map', missing: [] };
    const absent = [];
    for (const ch of String(replacement)) {
      if (!font.characters.has(ch) && !absent.includes(ch)) absent.push(ch);
    }
    if (absent.length) return { ok: false, reason: 'glyph-not-in-subset', missing: absent };
    return { ok: true, reason: 'ok', missing: [] };
  }

  if (!font.codes) return { ok: false, reason: 'no-character-map', missing: [] };

  const missing = [];
  for (const ch of String(replacement)) {
    const code = ch.codePointAt(0);
    // Only the single-byte space the simple font's /Widths describes.
    if (code > 0xff || !font.codes.has(code)) {
      if (!missing.includes(ch)) missing.push(ch);
    }
  }

  if (missing.length) return { ok: false, reason: 'glyph-not-in-subset', missing };
  return { ok: true, reason: 'ok', missing: [] };
}

export { asName };

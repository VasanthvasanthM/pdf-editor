/**
 * Content-stream generation.
 *
 * A PDF page's drawing instructions are a little stack language — operands
 * first, then the operator — and this builds them as text. It is the piece the
 * compress-and-merge engine never needed: that one copies and rewrites streams
 * other software produced, while an editor has to emit its own.
 *
 * ## Why a builder rather than template strings
 *
 * Three rules are easy to break by hand and produce files that are subtly
 * wrong rather than obviously broken:
 *
 *  - **Numbers must never use exponent notation.** `1e-7` is not a PDF number.
 *    JavaScript produces it as soon as a coordinate gets small, and a reader
 *    hitting it abandons the rest of the stream — so the page renders up to
 *    the mistake and then goes blank.
 *  - **`q` and `Q` must balance.** An unclosed `q` leaks the clip path and
 *    colour into everything drawn after it, including the original page
 *    content when the overlay is appended.
 *  - **Text has to be inside `BT`/`ET`,** and the text matrix does not reset
 *    between them.
 *
 * So the builder owns the number formatting, tracks nesting depth, and exposes
 * `wrapped()` to append an overlay that cannot disturb what is already on the
 * page.
 */

import { PdfStream, toBytes, name } from './pdf-lex.js';
import { encodeWinAnsi, resourceName, measure, LINE_HEIGHT_RATIO } from './pdf-fonts.js';

/**
 * Format a number for a content stream.
 *
 * Six decimals is well past the precision of any output device at any sane
 * zoom, and trimming the zeros keeps streams small — which matters, because an
 * ink path is thousands of these.
 */
export function num(value) {
  if (!Number.isFinite(value)) return '0';

  // Clamp before formatting. `toFixed` switches to exponent notation at 1e21
  // whatever precision is asked for, so a number that large would produce
  // `1.2e+21` and abandon the rest of the stream. No real coordinate comes
  // near this: the largest page PDF allows is 14 400 points on a side, so
  // anything past COORD_LIMIT is a calculation that has already gone wrong,
  // and clamping it keeps the file readable instead of truncated.
  const clamped = value > COORD_LIMIT ? COORD_LIMIT : value < -COORD_LIMIT ? -COORD_LIMIT : value;

  if (Number.isInteger(clamped) && Math.abs(clamped) < 1e15) return String(clamped);
  const fixed = clamped.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return fixed === '-0' || fixed === '' ? '0' : fixed;
}

/** Far beyond any real page, but well inside the range `toFixed` handles. */
const COORD_LIMIT = 1e12;

/** Escape bytes for a literal string operand, e.g. `(Hello\(1\))`. */
export function literalString(bytes) {
  let out = '(';
  for (const byte of bytes) {
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) out += `\\${String.fromCharCode(byte)}`;
    else if (byte === 0x0d) out += '\\r';
    else if (byte === 0x0a) out += '\\n';
    else if (byte === 0x09) out += '\\t';
    else if (byte < 0x20) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(byte);
  }
  return `${out})`;
}

/** Clamp a colour component to the 0..1 PDF range. */
function unit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

/**
 * Parse `#rrggbb` (or `#rgb`) into PDF colour components.
 *
 * Pure black and white are emitted as greyscale rather than RGB: it is one
 * operand instead of three on what is overwhelmingly the most common colour,
 * and greyscale black prints as real black rather than a four-ink composite.
 */
export function parseColor(input) {
  let hex = String(input ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(hex)) return { gray: 0 };

  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  if (r === g && g === b) return { gray: r };
  return { r, g, b };
}

export class ContentBuilder {
  constructor() {
    this.parts = [];
    this.depth = 0;
    /** Face keys used, so the caller knows which /Font resources to add. */
    this.fonts = new Set();
    /** ExtGState names used, for the same reason. */
    this.states = new Set();
    /** XObject names used. */
    this.xobjects = new Set();
  }

  op(...tokens) {
    this.parts.push(tokens.join(' '));
    return this;
  }

  /** Raw operator text, for callers emitting many operands at once. */
  raw(text) {
    this.parts.push(text);
    return this;
  }

  save() {
    this.depth += 1;
    return this.op('q');
  }

  restore() {
    if (this.depth === 0) return this; // never emit an unmatched Q
    this.depth -= 1;
    return this.op('Q');
  }

  /** Concatenate a transformation matrix. */
  transform([a, b, c, d, e, f]) {
    return this.op(num(a), num(b), num(c), num(d), num(e), num(f), 'cm');
  }

  fillColor(color) {
    const c = typeof color === 'string' ? parseColor(color) : color;
    if (c.gray !== undefined) return this.op(num(unit(c.gray)), 'g');
    return this.op(num(unit(c.r)), num(unit(c.g)), num(unit(c.b)), 'rg');
  }

  strokeColor(color) {
    const c = typeof color === 'string' ? parseColor(color) : color;
    if (c.gray !== undefined) return this.op(num(unit(c.gray)), 'G');
    return this.op(num(unit(c.r)), num(unit(c.g)), num(unit(c.b)), 'RG');
  }

  lineWidth(width) {
    return this.op(num(Math.max(0, width)), 'w');
  }

  /** 0 butt, 1 round, 2 square. Round caps are what make ink look like ink. */
  lineCap(style) {
    return this.op(String(style | 0), 'J');
  }

  lineJoin(style) {
    return this.op(String(style | 0), 'j');
  }

  dash(pattern, phase = 0) {
    const array = Array.isArray(pattern) ? pattern : [];
    return this.op(`[${array.map(num).join(' ')}]`, num(phase), 'd');
  }

  /** Reference a named /ExtGState, used here for constant alpha. */
  graphicsState(stateName) {
    this.states.add(stateName);
    return this.op(`/${stateName}`, 'gs');
  }

  rect(x, y, width, height) {
    return this.op(num(x), num(y), num(width), num(height), 're');
  }

  moveTo(x, y) {
    return this.op(num(x), num(y), 'm');
  }

  lineTo(x, y) {
    return this.op(num(x), num(y), 'l');
  }

  curveTo(x1, y1, x2, y2, x3, y3) {
    return this.op(num(x1), num(y1), num(x2), num(y2), num(x3), num(y3), 'c');
  }

  closePath() {
    return this.op('h');
  }

  fill() {
    return this.op('f');
  }

  stroke() {
    return this.op('S');
  }

  fillAndStroke() {
    return this.op('B');
  }

  endPath() {
    return this.op('n');
  }

  /** Clip to the current path. Must be followed by a path-painting operator. */
  clip() {
    return this.op('W');
  }

  /** Draw an image or form XObject, which must already be in /Resources. */
  drawXObject(objectName) {
    this.xobjects.add(objectName);
    return this.op(`/${objectName}`, 'Do');
  }

  /**
   * Place an image into a rectangle.
   *
   * An image XObject always draws into the unit square, so positioning it is a
   * matrix, not coordinates — a detail that catches everyone once.
   */
  image(objectName, x, y, width, height) {
    this.save();
    this.transform([width, 0, 0, height, x, y]);
    this.drawXObject(objectName);
    return this.restore();
  }

  /**
   * Draw lines of text with the first baseline at (x, y).
   *
   * `lines` must already be wrapped — see `wrap()` in pdf-fonts.js. Nothing
   * here re-flows text, because PDF has no notion of a paragraph to re-flow
   * into, and pretending otherwise is the single most common disappointment
   * people report with PDF editors.
   */
  /**
   * Words nobody sees, each stretched to fit a box: an OCR text layer.
   *
   * ## Why render mode 3
   *
   * The page already *shows* the words — it is a photograph of them. What it
   * lacks is text a reader can select, search and copy, so this writes the
   * recognised words invisibly (`3 Tr`) exactly over the ink. Anything
   * visible would double every letter on screen.
   *
   * ## Why each word is scaled horizontally
   *
   * A recognised word comes with the box the ink occupied. Helvetica at that
   * height is almost never that width, and a selection rectangle that does
   * not line up with the letters makes copying feel broken — so `Tz` stretches
   * each word to its own box. Per word rather than per line, because OCR
   * reports the spacing between words as part of the geometry and re-deriving
   * it would move them.
   *
   * @param {{text: string, x: number, y: number, size: number, width: number}[]} words
   *        positions are the baseline-left corner, in the current space
   */
  ocrWords(words, { face = 'helvetica' } = {}) {
    const list = (words ?? []).filter((word) => word && word.text);
    if (!list.length) return this;

    const resource = resourceName(face);
    this.fonts.add(face);

    this.op('BT');
    // Render mode 3: take part in selection and search, draw nothing.
    this.op('3', 'Tr');

    for (const word of list) {
      const { bytes } = encodeWinAnsi(word.text);
      if (!bytes.length) continue;

      const size = Math.max(1, Number(word.size) || 10);
      const natural = measure(word.text, face, size);
      const wanted = Number(word.width) || natural;
      // Clamped: a box ten times the natural width is a mis-detection, and
      // honouring it would put one word across the whole page.
      const scale = natural > 0 ? Math.max(10, Math.min(400, (wanted / natural) * 100)) : 100;

      this.op(`/${resource}`, num(size), 'Tf');
      this.op(num(scale), 'Tz');
      this.op('1 0 0 1', num(word.x), num(word.y), 'Tm');
      this.op(literalString(bytes), 'Tj');
    }

    // Back to the default, so anything appended later is not invisible and
    // stretched — a page can be decorated after being made searchable.
    this.op('100', 'Tz');
    this.op('0', 'Tr');
    return this.op('ET');
  }

  text(lines, { x, y, face, size, color = '#000000', lineHeight = LINE_HEIGHT_RATIO, align = 'left', width = 0, charSpacing = 0 } = {}) {
    const list = Array.isArray(lines) ? lines : [String(lines)];
    const resource = resourceName(face);
    this.fonts.add(face);

    this.op('BT');
    this.fillColor(color);
    this.op(`/${resource}`, num(size), 'Tf');
    if (charSpacing) this.op(num(charSpacing), 'Tc');

    const leading = size * lineHeight;
    let cursorY = y;

    for (const line of list) {
      const { bytes } = encodeWinAnsi(line);
      if (bytes.length) {
        const offset = alignOffset(line, face, size, align, width);
        // A fresh text matrix per line: Td is relative to the previous line's
        // start, and mixing the two conventions is how alignment drifts.
        this.op('1 0 0 1', num(x + offset), num(cursorY), 'Tm');
        this.op(literalString(bytes), 'Tj');
      }
      cursorY -= leading;
    }

    return this.op('ET');
  }

  /** Finished stream bytes. Any unclosed `q` is balanced first. */
  bytes() {
    while (this.depth > 0) this.restore();
    return toBytes(this.parts.join('\n'));
  }

  /**
   * The same content wrapped in its own graphics state.
   *
   * This is what makes appending an overlay safe. Page content streams in the
   * wild routinely end mid-state — an unbalanced `q`, a left-over clip path, a
   * non-identity `cm` — and appended content inherits all of it. Leading with
   * `q` and `Q` isolates the overlay from whatever the page left behind.
   */
  wrappedBytes() {
    while (this.depth > 0) this.restore();
    return toBytes(`q\n${this.parts.join('\n')}\nQ`);
  }
}

/** Horizontal offset for an aligned line inside a box of `width`. */
function alignOffset(line, face, size, align, width) {
  if (!width || align === 'left') return 0;
  const textWidth = measure(line, face, size);
  if (align === 'center') return Math.max(0, (width - textWidth) / 2);
  if (align === 'right') return Math.max(0, width - textWidth);
  return 0;
}

/** A content stream object with a FlateDecode-free body. */
export function contentStream(bytes) {
  return new PdfStream(new Map(), bytes);
}

/**
 * An /ExtGState for constant alpha.
 *
 * Highlighting needs this. The alternative readers used before alpha existed
 * was a `/Multiply` blend, which prints as a muddy grey on devices that do not
 * composite — so alpha with an explicit blend mode is the portable choice.
 */
export function alphaState(alpha) {
  return new Map([
    ['Type', name('ExtGState')],
    ['ca', unit(alpha)],
    ['CA', unit(alpha)],
    ['BM', name('Multiply')],
  ]);
}

/**
 * Convert a polyline to a smoothed path on a builder.
 *
 * Freehand ink captured from a pointer is a dense list of points, and joining
 * them with straight segments looks visibly faceted at print resolution. This
 * draws a Catmull-Rom-style curve through the points by converting each span
 * to a cubic Bézier, which is what makes a drawn signature look drawn.
 */
export function strokePath(builder, points) {
  if (points.length < 2) {
    // A single tap should still leave a mark rather than nothing at all.
    if (points.length === 1) {
      const p = points[0];
      builder.moveTo(p.x, p.y).lineTo(p.x + 0.01, p.y);
    }
    return builder;
  }

  builder.moveTo(points[0].x, points[0].y);
  if (points.length === 2) {
    builder.lineTo(points[1].x, points[1].y);
    return builder;
  }

  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;

    // Catmull-Rom to Bézier, with the usual 1/6 tension.
    builder.curveTo(
      p1.x + (p2.x - p0.x) / 6,
      p1.y + (p2.y - p0.y) / 6,
      p2.x - (p3.x - p1.x) / 6,
      p2.y - (p3.y - p1.y) / 6,
      p2.x,
      p2.y,
    );
  }
  return builder;
}

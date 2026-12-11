/**
 * Document-wide decorations: page numbers and watermarks.
 *
 * ## Why these two are one module
 *
 * Both are the same shape of problem and neither is a placement. A placement
 * belongs to one page at one spot, the user dragged it there, and it is
 * selectable afterwards. These apply to *every* page by a rule — "bottom
 * centre, 12pt, starting at 1" — and the user edits the rule, not the forty
 * marks it produces. Modelling them as forty placements would mean remapping
 * all of them on every page insertion and offering forty things to drag when
 * what the user wants is to change one number.
 *
 * So they live outside `placements` as a pair of specs on the session, and
 * this module turns a spec plus a page into content.
 *
 * ## The part that is actually hard
 *
 * Not the drawing — the coordinates. Four things decide where "the bottom
 * centre of the page" is, and a decoration gets all four wrong in a way the
 * author never sees because the author's test file has none of them:
 *
 *  1. **`/CropBox`.** The viewer shows the crop box, so a number placed 36pt
 *     above the MediaBox bottom on a page cropped by 50pt is off the visible
 *     page entirely. `pageGeometry` already intersects the two boxes.
 *  2. **A MediaBox that does not start at the origin.** `[20 30 615 872]` is
 *     legal and common in scans.
 *  3. **`/Rotate`.** The reader's "bottom" is not the content stream's bottom.
 *     A number drawn at the natural bottom of a `/Rotate 90` page appears
 *     sideways up the left edge.
 *  4. **Mixed page sizes.** A4 and landscape slides in one document means the
 *     position has to be recomputed per page, not once.
 *
 * All four are handled by working in **display space** — the page as the
 * reader sees it, origin at the visual bottom-left, y upwards — and letting
 * `pdf-geometry.js` convert that to a `cm` matrix. Nothing here subtracts a y
 * coordinate by hand, which is the rule the geometry module exists to enforce.
 */

import { ContentBuilder, alphaState } from './pdf-content.js';
import { embedRgba, embedJpeg, attachSmask } from './pdf-image-embed.js';
import {
  pageGeometry,
  canvasRectToPdf,
  placementMatrix,
  placementSize,
  normaliseBox,
  normaliseRotation,
} from './pdf-geometry.js';
import {
  measure,
  fontDict,
  resourceName,
  encodable,
  DEFAULT_FACE,
  FACES,
  CAP_HEIGHT_RATIO,
  DESCENDER_RATIO,
} from './pdf-fonts.js';

/** Where a page number may sit, as the reader sees the page. */
export const NUMBER_POSITIONS = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
];

/** Numbering styles. Roman and letters are what appendices and prefaces use. */
export const NUMBER_STYLES = ['decimal', 'roman', 'roman-upper', 'alpha', 'alpha-upper'];

/** Ready-made patterns, with `{n}` and `{total}` substituted. */
export const NUMBER_PATTERNS = ['{n}', '{n} / {total}', 'Page {n} of {total}', '- {n} -'];

/** Watermark layouts. `diagonal` is the one everyone means by "watermark". */
export const WATERMARK_LAYOUTS = ['diagonal', 'horizontal', 'tiled'];

/** Defaults for a page-number spec, so a partial spec from storage is usable. */
export const NUMBER_DEFAULTS = {
  pattern: '{n}',
  style: 'decimal',
  position: 'bottom-center',
  face: DEFAULT_FACE,
  size: 11,
  color: '#1a1a1a',
  margin: 28,
  startAt: 1,
  /** 1-based inclusive page range to number; null means every page. */
  from: null,
  to: null,
  /**
   * Whether the first page in range counts toward `{total}`.
   *
   * `{total}` is the count of *numbered* pages rather than the document's
   * page count, because "Page 1 of 12" on a 14-page document whose first two
   * pages are an unnumbered cover is a typo, not a feature.
   */
  totalIsNumbered: true,
};

/** Defaults for a watermark spec. */
export const WATERMARK_DEFAULTS = {
  text: 'DRAFT',
  face: 'helvetica-bold',
  /** `null` fits the text to the page; a number is a literal point size. */
  size: null,
  color: '#9aa0a6',
  opacity: 0.25,
  layout: 'diagonal',
  /** Degrees anticlockwise. Ignored unless layout is `horizontal`. */
  angle: null,
  /** Fraction of the page's diagonal (or width) the text spans when auto-fit. */
  coverage: 0.72,
  /** An image watermark instead of text: { bitmap } or { jpeg }. */
  image: null,
  /** 1-based inclusive page range; null means every page. */
  from: null,
  to: null,
};

/** Most marks a tiled watermark may draw on one page. See `drawTextWatermark`. */
const TILE_LIMIT = 400;

const ROMAN = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
];

/**
 * Roman numerals, lower case.
 *
 * Clamped rather than looped: a document numbered past 3999 does not exist,
 * and without a ceiling a nonsensical `startAt` would build a string of ten
 * thousand `m`s and freeze the tab.
 */
function roman(value) {
  let n = Math.max(1, Math.min(3999, Math.floor(value)));
  let out = '';
  for (const [amount, numeral] of ROMAN) {
    while (n >= amount) {
      out += numeral;
      n -= amount;
    }
  }
  return out;
}

/** Spreadsheet-style letters: a, b, ... z, aa, ab. */
function alpha(value) {
  let n = Math.max(1, Math.floor(value));
  let out = '';
  while (n > 0) {
    const remainder = (n - 1) % 26;
    out = String.fromCharCode(97 + remainder) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** One page's number in the chosen style. */
export function formatNumber(value, style = 'decimal') {
  switch (style) {
    case 'roman':
      return roman(value);
    case 'roman-upper':
      return roman(value).toUpperCase();
    case 'alpha':
      return alpha(value);
    case 'alpha-upper':
      return alpha(value).toUpperCase();
    default:
      return String(Math.floor(value));
  }
}

/**
 * Substitute into a pattern.
 *
 * `{n}` and `{total}` only. No expression language: the pattern comes from a
 * text input, and a field that quietly evaluates what is typed into it is a
 * liability in a tool that promises nothing leaves the tab.
 */
export function fillPattern(pattern, { number, total, style }) {
  return String(pattern ?? '{n}')
    .replaceAll('{n}', formatNumber(number, style))
    .replaceAll('{total}', formatNumber(total, style));
}

/**
 * Which pages a spec applies to, and what number each one gets.
 *
 * Returned as a map rather than computed per page so `{total}` can be the
 * count of numbered pages — which needs the whole set known before the first
 * one is drawn.
 *
 * @returns {Map<number, {number: number, total: number}>} page index -> value
 */
export function numberingPlan(spec, pageCount) {
  const options = { ...NUMBER_DEFAULTS, ...(spec ?? {}) };
  const first = Math.max(1, Math.floor(Number(options.from) || 1));
  const last = Math.min(pageCount, Math.floor(Number(options.to) || pageCount));
  const startAt = Math.floor(Number(options.startAt));
  const start = Number.isFinite(startAt) ? startAt : 1;

  const plan = new Map();
  if (!(last >= first)) return plan;

  const numbered = last - first + 1;
  const total = options.totalIsNumbered ? numbered : pageCount;

  for (let index = first - 1; index <= last - 1; index += 1) {
    plan.set(index, { number: start + (index - (first - 1)), total });
  }
  return plan;
}

/** Whether a page is inside a decoration's 1-based inclusive range. */
function inRange(pageIndex, from, to, pageCount) {
  const first = Math.max(1, Math.floor(Number(from) || 1));
  const last = Math.min(pageCount, Math.floor(Number(to) || pageCount));
  const page = pageIndex + 1;
  return page >= first && page <= last;
}

/**
 * The page as the reader sees it, plus the matrix that draws into it.
 *
 * `box` is the local drawing box: origin at the visual bottom-left, y
 * upwards, sized as the reader sees the page. Everything below works in it
 * and never touches the page's own coordinates.
 */
export function displayFrame(rewriter, page) {
  const mediaBox = normaliseBox(numbers(rewriter, rewriter.pageAttr(page, 'MediaBox')));
  const rawCrop = rewriter.pageAttr(page, 'CropBox');
  const geometry = pageGeometry({
    mediaBox,
    cropBox: rawCrop ? normaliseBox(numbers(rewriter, rawCrop)) : null,
    rotate: normaliseRotation(Number(rewriter.pageAttr(page, 'Rotate')) || 0),
  });

  const pdfRect = canvasRectToPdf(geometry, 1, {
    x: 0,
    y: 0,
    width: geometry.displayWidth,
    height: geometry.displayHeight,
  });

  return {
    geometry,
    matrix: placementMatrix(geometry, pdfRect),
    ...placementSize(geometry, pdfRect),
  };
}

/** Resolve an array of PDF numbers that may be behind references. */
function numbers(rewriter, value) {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => Number(rewriter.deref(entry)));
}

/**
 * Draw one page's number.
 *
 * Returns the text drawn, or null when the page is outside the range or the
 * text cannot be written in a standard-14 face. The second case is not
 * hypothetical: a pattern typed in Hindi needs an embedded font subset and
 * complex shaping, and `encodable` is how the rest of the editor refuses that
 * honestly instead of writing a row of empty boxes.
 */
export function drawPageNumber(rewriter, page, spec, entry) {
  if (!entry) return null;
  const options = { ...NUMBER_DEFAULTS, ...(spec ?? {}) };
  const text = fillPattern(options.pattern, { ...entry, style: options.style });
  // `encodable` answers with a report, not a boolean — testing it for
  // truthiness accepts every string, including the ones it is there to
  // reject, because an object is always truthy.
  if (!text || !encodable(text).ok) return null;

  const face = FACES[options.face] ? options.face : DEFAULT_FACE;
  const size = clamp(Number(options.size) || NUMBER_DEFAULTS.size, 4, 96);
  const frame = displayFrame(rewriter, page);
  const margin = clamp(
    Number(options.margin) ?? NUMBER_DEFAULTS.margin,
    0,
    Math.max(0, Math.min(frame.width, frame.height) / 2 - size),
  );

  const textWidth = measure(text, face, size);
  const position = NUMBER_POSITIONS.includes(options.position)
    ? options.position
    : NUMBER_DEFAULTS.position;
  const [vertical, horizontal] = position.split('-');

  const x =
    horizontal === 'left'
      ? margin
      : horizontal === 'right'
        ? Math.max(margin, frame.width - margin - textWidth)
        : Math.max(0, (frame.width - textWidth) / 2);

  // Baselines, not boxes. A number sitting `margin` from the bottom means its
  // descender clears the margin, and one at the top means its cap height sits
  // under it — otherwise the top and bottom positions look unequal by about
  // a third of the font size, which is exactly the kind of thing that reads
  // as sloppy without being identifiable.
  const y =
    vertical === 'top'
      ? frame.height - margin - size * CAP_HEIGHT_RATIO
      : margin + size * DESCENDER_RATIO;

  const builder = new ContentBuilder();
  builder.save();
  builder.transform(frame.matrix);
  builder.text([text], { x, y, face, size, color: options.color });
  builder.restore();

  const fontRef = rewriter.addResource(
    page,
    'Font',
    resourceName(face),
    rewriter.allocate(fontDict(face)),
  );
  // `resourceName` is what the content stream asked for; a page that already
  // had a /F1 gets ours under another name, so the stream has to be rewritten
  // to match rather than assuming the preferred name was free.
  const bytes = renameResource(builder.wrappedBytes(), resourceName(face), fontRef);
  rewriter.appendContent(page, bytes);
  return text;
}

/**
 * Draw a watermark on one page.
 *
 * Over the content with a `Multiply` blend rather than under it. Under would
 * be truer to the word, but a content stream can only be appended to without
 * reparsing it, and `Multiply` never lightens what is beneath — so the page's
 * own text stays legible through the mark, which is the property that matters.
 */
export async function drawWatermark(rewriter, page, spec) {
  const options = { ...WATERMARK_DEFAULTS, ...(spec ?? {}) };
  const frame = displayFrame(rewriter, page);
  const builder = new ContentBuilder();

  const alpha = clamp(Number(options.opacity) ?? WATERMARK_DEFAULTS.opacity, 0.02, 1);
  const stateName = rewriter.addResource(page, 'ExtGState', 'GSwm', alphaState(alpha));

  builder.save();
  builder.transform(frame.matrix);
  builder.graphicsState(stateName);

  let drawn = null;
  if (options.image) {
    drawn = await drawImageWatermark(rewriter, page, builder, frame, options);
  } else {
    drawn = drawTextWatermark(rewriter, page, builder, frame, options);
  }
  builder.restore();

  if (!drawn) return null;
  rewriter.appendContent(page, renameResource(builder.wrappedBytes(), drawn.from, drawn.to));
  return drawn.label;
}

/** The text form: one diagonal line, one horizontal line, or a tiled grid. */
function drawTextWatermark(rewriter, page, builder, frame, options) {
  const text = String(options.text ?? '').trim();
  if (!text || !encodable(text).ok) return null;

  const face = FACES[options.face] ? options.face : 'helvetica-bold';
  const layout = WATERMARK_LAYOUTS.includes(options.layout)
    ? options.layout
    : WATERMARK_DEFAULTS.layout;

  const angle =
    layout === 'diagonal'
      ? (Math.atan2(frame.height, frame.width) * 180) / Math.PI
      : layout === 'tiled'
        ? 30
        : Number.isFinite(Number(options.angle))
          ? Number(options.angle)
          : 0;

  const size = watermarkSize(text, face, frame, layout, options);
  const fontRef = rewriter.addResource(
    page,
    'Font',
    resourceName(face),
    rewriter.allocate(fontDict(face)),
  );

  if (layout === 'tiled') {
    // A grid in the *rotated* frame, sized to cover the page's diagonal in
    // both directions so turning it cannot expose a bare corner.
    const width = measure(text, face, size);
    const reach = Math.hypot(frame.width, frame.height);

    // The steps are widened until the grid fits inside TILE_LIMIT. A short
    // word at the minimum point size would otherwise tile a page tens of
    // thousands of times — each one its own BT/ET block — and produce a
    // multi-megabyte content stream from a spec that looks innocuous in the
    // panel. Thinning the grid is a visible compromise; a tab that stops
    // responding is not.
    const perSide = Math.ceil(Math.sqrt(TILE_LIMIT) / 2);
    const stepX = Math.max(width + size * 2.2, reach / perSide);
    const stepY = Math.max(size * 3.4, reach / perSide);

    builder.save();
    builder.transform(rotationAbout(angle, frame.width / 2, frame.height / 2));
    for (let y = -reach; y <= reach; y += stepY) {
      for (let x = -reach; x <= reach; x += stepX) {
        builder.text([text], { x, y, face, size, color: options.color });
      }
    }
    builder.restore();
  } else {
    const width = measure(text, face, size);
    builder.save();
    builder.transform(rotationAbout(angle, frame.width / 2, frame.height / 2));
    builder.text([text], {
      x: (frame.width - width) / 2,
      // Centred on the cap height rather than the baseline: a baseline
      // through the middle of the page puts the visible mark a third of its
      // height too high, which is obvious once the mark is 60pt tall.
      y: frame.height / 2 - (size * CAP_HEIGHT_RATIO) / 2,
      face,
      size,
      color: options.color,
    });
    builder.restore();
  }

  return { from: resourceName(face), to: fontRef, label: text };
}

/**
 * Point size for a text watermark.
 *
 * An explicit size wins. Otherwise the text is fitted so it spans `coverage`
 * of the line it is drawn along — the diagonal for a diagonal mark, the width
 * for a horizontal one — which is what makes one spec look right on A4 and on
 * a landscape slide without being retuned.
 */
function watermarkSize(text, face, frame, layout, options) {
  const explicit = Number(options.size);
  if (Number.isFinite(explicit) && explicit > 0) return clamp(explicit, 4, 600);

  const coverage = clamp(Number(options.coverage) || WATERMARK_DEFAULTS.coverage, 0.1, 1);
  const span =
    layout === 'diagonal'
      ? Math.hypot(frame.width, frame.height)
      : layout === 'tiled'
        ? frame.width / 3
        : frame.width;

  // measure() is linear in size, so one measurement at 100pt gives the ratio.
  const unit = measure(text, face, 100) / 100;
  if (!(unit > 0)) return 48;
  return clamp((span * coverage) / unit, 4, 600);
}

/**
 * The image form: one picture, centred, scaled to `coverage` of the page.
 *
 * The aspect ratio comes from the embedded stream's own `/Width` and
 * `/Height` rather than from the caller, because for a JPEG those are read
 * out of the compressed data's markers and the caller's idea of the size may
 * disagree — in which case the stream is right and the caller is wrong.
 */
async function drawImageWatermark(rewriter, page, builder, frame, options) {
  const source = options.image ?? {};
  let stream = null;

  if (source.jpeg) {
    stream = embedJpeg(source.jpeg, {
      width: source.pixelWidth,
      height: source.pixelHeight,
      grayscale: Boolean(source.grayscale),
    });
  } else if (source.bitmap) {
    const { image, smask, empty } = await embedRgba(source.bitmap);
    if (empty || !image) return null;
    stream = attachSmask(rewriter, image, smask);
  }
  if (!stream) return null;

  const pixelWidth = Number(stream.dict.get('Width')) || 1;
  const pixelHeight = Number(stream.dict.get('Height')) || 1;

  const resourceKey = rewriter.addResource(
    page,
    'XObject',
    'Imwm',
    rewriter.allocate(stream),
  );

  const coverage = clamp(Number(options.coverage) || WATERMARK_DEFAULTS.coverage, 0.1, 1);
  const aspect = pixelHeight / pixelWidth;
  let width = frame.width * coverage;
  let height = width * aspect;
  if (height > frame.height * coverage) {
    height = frame.height * coverage;
    width = height / aspect;
  }

  builder.image(
    resourceKey,
    (frame.width - width) / 2,
    (frame.height - height) / 2,
    width,
    height,
  );
  return { from: resourceKey, to: resourceKey, label: 'image' };
}

/** A `cm` matrix rotating `degrees` anticlockwise about a point. */
function rotationAbout(degrees, cx, cy) {
  const radians = (Number(degrees) || 0) * (Math.PI / 180);
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return [cos, sin, -sin, cos, cx - cx * cos + cy * sin, cy - cx * sin - cy * cos];
}

/**
 * Rewrite a resource name in finished stream bytes.
 *
 * `ContentBuilder` emits the name a face or image prefers (`/F1`, `/Imwm`),
 * but `addResource` hands back a different one when the page already uses it.
 * Patching the bytes afterwards is uglier than threading the real name
 * through the builder, and it is what the rest of the engine does — the
 * alternative is every drawing routine taking a name map it does not
 * otherwise care about.
 *
 * Only whole tokens are replaced: `/F1` must not match inside `/F10`.
 */
export function renameResource(bytes, from, to) {
  if (from === to) return bytes;

  const text = new TextDecoder('latin1').decode(bytes);
  const pattern = new RegExp(`/${escapeRegex(from)}(?![0-9A-Za-z_])`, 'g');
  const patched = text.replace(pattern, `/${to}`);
  return new TextEncoder().encode(patched);
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clamp(value, low, high) {
  const n = Number(value);
  if (!Number.isFinite(n)) return low;
  return n < low ? low : n > high ? high : n;
}

/**
 * Apply both decorations to every page of a rewriter.
 *
 * One entry point so the save path and the preview path cannot drift — a
 * watermark visible in the editor but absent from the download, or the
 * reverse, is the defect this shape of code exists to prevent.
 *
 * @returns {Promise<{numbered: number, watermarked: number}>}
 */
export async function decorate(rewriter, { numbering = null, watermark = null } = {}) {
  const pages = rewriter.pages;
  const result = { numbered: 0, watermarked: 0 };

  if (numbering) {
    const plan = numberingPlan(numbering, pages.length);
    for (const [index, entry] of plan) {
      const page = pages[index];
      if (!page) continue;
      if (drawPageNumber(rewriter, page, numbering, entry)) result.numbered += 1;
    }
  }

  if (watermark) {
    for (let index = 0; index < pages.length; index += 1) {
      if (!inRange(index, watermark.from, watermark.to, pages.length)) continue;
      if (await drawWatermark(rewriter, pages[index], watermark)) result.watermarked += 1;
    }
  }

  return result;
}

export { inRange as pageInRange };

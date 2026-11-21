/**
 * Coordinate mapping between the canvas the user clicks and PDF user space.
 *
 * ## Why this is its own module
 *
 * This is the single most reliable source of defects in a PDF editor, and the
 * symptom is always the same: the signature lands in the wrong corner, or
 * drifts when the page is rotated, or is right on page 1 and wrong on page 3.
 * Four separate things have to agree:
 *
 *  1. **Y runs the other way.** Canvas puts the origin top-left with y
 *     increasing downwards. PDF puts it bottom-left with y increasing upwards.
 *  2. **The page does not start at zero.** `/MediaBox` may be
 *     `[0 0 595 842]`, but it is perfectly legal for it to be
 *     `[20 30 615 872]`, and scanned pages often are. Treating the box as if
 *     it began at the origin shifts everything placed on the page.
 *  3. **`/CropBox` is what the viewer shows.** When a page carries both, the
 *     viewer displays the CropBox, so a click is relative to the CropBox while
 *     content coordinates are still MediaBox-based.
 *  4. **`/Rotate` changes which way is up** for display only. The content
 *     stream is unaffected, so anything drawn at the natural coordinates on a
 *     rotated page appears sideways to the reader.
 *
 * Getting one of the four right and three wrong produces a bug that looks
 * random. So the conversion lives here, once, as a matrix pair with tests, and
 * nothing else in the codebase is allowed to subtract a y coordinate by hand.
 *
 * ## The transforms
 *
 * `displayMatrix` matches the viewport transform pdf.js builds for the same
 * page and scale, which is what makes a click on the rendered canvas and the
 * coordinates written into the file refer to the same spot. Its inverse is
 * derived rather than written out four times, because four hand-written
 * inverses is four chances to transpose a sign.
 */

/** Normalise a /MediaBox-style array to [x0, y0, x1, y1] with x0 < x1. */
export function normaliseBox(box) {
  if (!Array.isArray(box) || box.length < 4) return [0, 0, 612, 792];

  const nums = box.slice(0, 4).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  const [a, b, c, d] = nums;
  const rect = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];

  // A zero-area box is unusable and appears in the wild; fall back to Letter
  // rather than dividing by zero further down.
  if (!(rect[2] - rect[0] > 0) || !(rect[3] - rect[1] > 0)) return [0, 0, 612, 792];
  return rect;
}

/** Clamp /Rotate to the four legal quarter turns. PDF allows any multiple. */
export function normaliseRotation(rotate) {
  const value = Number(rotate);
  if (!Number.isFinite(value)) return 0;
  return ((Math.round(value / 90) * 90) % 360 + 360) % 360;
}

/** Intersection of the crop box with the media box, per the specification. */
function effectiveBox(mediaBox, cropBox) {
  const media = normaliseBox(mediaBox);
  if (!cropBox) return media;

  const crop = normaliseBox(cropBox);
  const rect = [
    Math.max(media[0], crop[0]),
    Math.max(media[1], crop[1]),
    Math.min(media[2], crop[2]),
    Math.min(media[3], crop[3]),
  ];
  // A crop box that does not overlap the media box is meaningless: ignore it
  // rather than producing an empty page the user cannot click on.
  if (!(rect[2] - rect[0] > 0) || !(rect[3] - rect[1] > 0)) return media;
  return rect;
}

/**
 * Everything the mapping needs about one page, resolved once.
 *
 * `width`/`height` are the box's own dimensions; `displayWidth`/`displayHeight`
 * are what the reader sees, which differ on a quarter-turned page.
 */
export function pageGeometry({ mediaBox, cropBox, rotate } = {}) {
  const box = effectiveBox(mediaBox, cropBox);
  const rotation = normaliseRotation(rotate);
  const width = box[2] - box[0];
  const height = box[3] - box[1];
  const quarter = rotation === 90 || rotation === 270;

  return {
    box,
    rotation,
    width,
    height,
    displayWidth: quarter ? height : width,
    displayHeight: quarter ? width : height,
  };
}

/**
 * PDF user space -> canvas pixels, as [a, b, c, d, e, f].
 *
 *   cx = a*x + c*y + e
 *   cy = b*x + d*y + f
 */
export function displayMatrix(geom, scale = 1) {
  const [x0, y0, x1, y1] = geom.box;
  const s = scale;

  switch (geom.rotation) {
    case 90:
      return [0, s, s, 0, -y0 * s, -x0 * s];
    case 180:
      return [-s, 0, 0, s, x1 * s, -y0 * s];
    case 270:
      return [0, -s, -s, 0, y1 * s, x1 * s];
    default:
      return [s, 0, 0, -s, -x0 * s, y1 * s];
  }
}

/** Invert an affine matrix. Returns null for a degenerate one. */
export function invertMatrix([a, b, c, d, e, f]) {
  const det = a * d - b * c;
  if (!det) return null;
  return [
    d / det,
    -b / det,
    -c / det,
    a / det,
    (c * f - d * e) / det,
    (b * e - a * f) / det,
  ];
}

/** Apply a matrix to a point. */
export function applyMatrix([a, b, c, d, e, f], x, y) {
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

/** Multiply two matrices: the result applies `m` first, then `n`. */
export function multiplyMatrix(m, n) {
  const [a, b, c, d, e, f] = m;
  const [A, B, C, D, E, F] = n;
  return [
    a * A + b * C,
    a * B + b * D,
    c * A + d * C,
    c * B + d * D,
    e * A + f * C + E,
    e * B + f * D + F,
  ];
}

/** Canvas pixels -> PDF user space. */
export function canvasToPdf(geom, scale, x, y) {
  const inverse = invertMatrix(displayMatrix(geom, scale));
  if (!inverse) return { x: 0, y: 0 };
  return applyMatrix(inverse, x, y);
}

/** PDF user space -> canvas pixels. */
export function pdfToCanvas(geom, scale, x, y) {
  return applyMatrix(displayMatrix(geom, scale), x, y);
}

/**
 * A canvas-space rectangle as a PDF-space rectangle.
 *
 * The corners are mapped and then re-bounded rather than mapped directly,
 * because on a quarter-turned page the top-left corner of the canvas rectangle
 * is not the top-left corner in PDF space — it becomes a side. Mapping only
 * two opposite corners and assuming their order still holds is the bug this
 * avoids.
 */
export function canvasRectToPdf(geom, scale, { x, y, width, height }) {
  const corners = [
    canvasToPdf(geom, scale, x, y),
    canvasToPdf(geom, scale, x + width, y),
    canvasToPdf(geom, scale, x, y + height),
    canvasToPdf(geom, scale, x + width, y + height),
  ];
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

/** PDF-space rectangle as a canvas-space rectangle. */
export function pdfRectToCanvas(geom, scale, { x, y, width, height }) {
  const corners = [
    pdfToCanvas(geom, scale, x, y),
    pdfToCanvas(geom, scale, x + width, y),
    pdfToCanvas(geom, scale, x, y + height),
    pdfToCanvas(geom, scale, x + width, y + height),
  ];
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

/**
 * A `cm` matrix that makes content drawn in natural orientation appear upright
 * to the reader of a rotated page.
 *
 * `/Rotate 90` means the reader's viewer turns the page a quarter turn
 * clockwise. Text drawn with the identity matrix is turned with it and reads
 * bottom-to-top. Pre-rotating the content anticlockwise by the same angle
 * cancels it out. Without this, every signature on a rotated scan — which is
 * most phone-camera scans — comes out sideways.
 *
 * The rotation is about the origin, so the caller positions afterwards with
 * the text matrix rather than baking a translation in here.
 */
export function uprightMatrix(rotation) {
  switch (normaliseRotation(rotation)) {
    case 90:
      return [0, 1, -1, 0, 0, 0];
    case 180:
      return [-1, 0, 0, -1, 0, 0];
    case 270:
      return [0, -1, 1, 0, 0, 0];
    default:
      return [1, 0, 0, 1, 0, 0];
  }
}

/**
 * Where to put a rectangle of content so it reads upright on a rotated page.
 *
 * Returns the `cm` matrix placing an unrotated `width` x `height` box with its
 * visual top-left at the PDF-space point that corresponds to the canvas
 * rectangle. Callers draw into a local box from (0,0) to (width, height) and
 * let this matrix handle both the rotation and the offset, which keeps the
 * rotation arithmetic out of every drawing routine.
 */
export function placementMatrix(geom, pdfRect) {
  const { x, y, width, height } = pdfRect;
  const rotate = uprightMatrix(geom.rotation);

  // After rotating, shift so the box lands inside pdfRect. Which corner
  // becomes the origin depends on the quarter turn.
  switch (geom.rotation) {
    case 90:
      return [rotate[0], rotate[1], rotate[2], rotate[3], x + width, y];
    case 180:
      return [rotate[0], rotate[1], rotate[2], rotate[3], x + width, y + height];
    case 270:
      return [rotate[0], rotate[1], rotate[2], rotate[3], x, y + height];
    default:
      return [rotate[0], rotate[1], rotate[2], rotate[3], x, y];
  }
}

/**
 * Size of the box a rotated placement draws into.
 *
 * On a quarter-turned page the content box is the rectangle with its sides
 * swapped, because the caller works in upright content coordinates.
 */
export function placementSize(geom, pdfRect) {
  const quarter = geom.rotation === 90 || geom.rotation === 270;
  return quarter
    ? { width: pdfRect.height, height: pdfRect.width }
    : { width: pdfRect.width, height: pdfRect.height };
}

/** Scale that fits a page's display box inside the given pixel dimensions. */
export function fitScale(geom, maxWidth, maxHeight) {
  const byWidth = maxWidth > 0 ? maxWidth / geom.displayWidth : Infinity;
  const byHeight = maxHeight > 0 ? maxHeight / geom.displayHeight : Infinity;
  const scale = Math.min(byWidth, byHeight);
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

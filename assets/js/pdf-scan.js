/**
 * Scan to PDF: photographs of paper, turned into a document.
 *
 * ## What this is actually for
 *
 * Someone has a paper form and no scanner, which in practice means everyone.
 * They take a photograph of it with the phone they are already holding, and
 * what they get is a picture of a page that is slightly rotated, slightly
 * trapezoidal because the camera was not directly overhead, and lit unevenly
 * from one side. A tool that wraps that photograph in a PDF unchanged has not
 * helped: the result does not look like a scan, and a form built from four of
 * them is unusable.
 *
 * So the useful work is the correction, and it is three steps:
 *
 *  1. **Find the paper.** The sheet is the bright quadrilateral against a
 *     darker background, which is what `findDocumentCorners` looks for.
 *  2. **Flatten it.** A projective transform maps those four corners onto a
 *     rectangle, which removes the rotation and the perspective together —
 *     `warpToRectangle`.
 *  3. **Clean it up.** Paper is white and ink is dark, so stretching the
 *     contrast towards those two makes a photograph read as a scan rather
 *     than a snapshot — `enhanceScan`.
 *
 * ## Why no library
 *
 * The obvious answer is OpenCV, which is 8 MB of WebAssembly for four
 * functions. The whole of this file is a few hundred lines and loads as
 * ordinary script; against an 8 MB download on a phone that is not a close
 * call. The corner detection is deliberately simpler than OpenCV's — see the
 * note on it — and says when it is not confident rather than guessing.
 *
 * ## Deliberately not here
 *
 * **No OCR.** The output is a picture of a page, not searchable text. That is
 * stated plainly in the interface, because "scan" makes people expect text,
 * and finding out later is worse than knowing first.
 */

import { Ref, PdfStream, name } from './pdf-lex.js';
import { writeDocument } from './pdf-write.js';
import { embedJpeg, embedRgba, readJpegSize } from './pdf-image-embed.js';

/**
 * Downsample an image for analysis.
 *
 * Corner detection does not need the full twelve megapixels, and running it
 * at that size costs a second of main-thread time on a phone for an answer
 * that is no better. Everything below works on this small copy and the result
 * is scaled back up.
 */
const ANALYSIS_WIDTH = 480;

/** Greyscale samples plus the dimensions they describe. */
function toGrey({ data, width, height }) {
  const grey = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; i < grey.length; i += 1, p += 4) {
    // Rec. 601 luma: green dominates perceived brightness, and using a plain
    // average instead makes a yellow desk read as bright as white paper.
    grey[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  }
  return { grey, width, height };
}

/** Nearest-neighbour downscale of a greyscale buffer. */
function shrink({ grey, width, height }, targetWidth) {
  if (width <= targetWidth) return { grey, width, height, scale: 1 };

  const scale = targetWidth / width;
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(w * h);

  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(height - 1, Math.floor(y / scale));
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(width - 1, Math.floor(x / scale));
      out[y * w + x] = grey[sy * width + sx];
    }
  }
  return { grey: out, width: w, height: h, scale };
}

/**
 * Otsu's threshold: the grey level that best separates two populations.
 *
 * Used rather than a fixed value because the brightness of a photograph
 * depends entirely on the room. A fixed threshold works in one kitchen and
 * fails in the next, which is the sort of bug that arrives as "it does not
 * work on my phone" with no way to reproduce it.
 */
export function otsuThreshold(grey) {
  const histogram = new Uint32Array(256);
  for (const value of grey) histogram[value] += 1;

  const total = grey.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * histogram[i];

  let backgroundWeight = 0;
  let backgroundSum = 0;
  let best = 0;
  let bestVariance = -1;

  for (let threshold = 0; threshold < 256; threshold += 1) {
    backgroundWeight += histogram[threshold];
    if (backgroundWeight === 0) continue;
    const foregroundWeight = total - backgroundWeight;
    if (foregroundWeight === 0) break;

    backgroundSum += threshold * histogram[threshold];
    const backgroundMean = backgroundSum / backgroundWeight;
    const foregroundMean = (sum - backgroundSum) / foregroundWeight;

    const variance =
      backgroundWeight * foregroundWeight * (backgroundMean - foregroundMean) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      best = threshold;
    }
  }
  return best;
}

/**
 * Find the four corners of the sheet of paper.
 *
 * ## Why this is not edge detection
 *
 * The textbook answer is Canny edges, a Hough transform for lines, and the
 * intersections of the four strongest. That needs a lot of code and is
 * fragile on a photograph where the paper's edge is a soft gradient rather
 * than a line — which it is whenever the lighting is uneven, meaning usually.
 *
 * This instead treats the problem as "which pixels are paper": threshold the
 * image, take the largest bright region, and find the extreme points of that
 * region in each diagonal direction. Those four extremes *are* the corners of
 * a convex quadrilateral, and paper is convex. It is both shorter and more
 * robust, and it degrades honestly: a photograph where the paper fills the
 * frame, or where the background is as bright as the page, produces a low
 * `confidence` and the caller can offer the full frame instead.
 *
 * @param {ImageData} image
 * @returns {{corners: {x: number, y: number}[], confidence: number,
 *            coverage: number}}
 */
export function findDocumentCorners(image) {
  const full = toGrey(image);
  const { grey, width, height, scale } = shrink(full, ANALYSIS_WIDTH);

  const threshold = otsuThreshold(grey);

  // Which pixels are bright enough to be paper, and where they are.
  // Accumulated as extremes rather than stored as a mask: the four corners
  // are the only thing wanted and a mask of the region is not needed.
  let bright = 0;
  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  let topLeft = null;
  let bottomRight = null;
  let topRight = null;
  let bottomLeft = null;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (grey[y * width + x] <= threshold) continue;
      bright += 1;

      // x+y is smallest at the top-left corner and largest at the
      // bottom-right; x-y is smallest at the bottom-left and largest at the
      // top-right. Four running extremes, one pass.
      const sum = x + y;
      const diff = x - y;
      if (sum < minSum) {
        minSum = sum;
        topLeft = { x, y };
      }
      if (sum > maxSum) {
        maxSum = sum;
        bottomRight = { x, y };
      }
      if (diff > maxDiff) {
        maxDiff = diff;
        topRight = { x, y };
      }
      if (diff < minDiff) {
        minDiff = diff;
        bottomLeft = { x, y };
      }
    }
  }

  const coverage = bright / (width * height);
  if (!topLeft || !topRight || !bottomRight || !bottomLeft) {
    return { corners: frameCorners(image), confidence: 0, coverage };
  }

  const corners = [topLeft, topRight, bottomRight, bottomLeft].map((point) => ({
    x: point.x / scale,
    y: point.y / scale,
  }));

  return { corners, confidence: confidenceOf(corners, image, coverage), coverage };
}

/** The whole frame, as the fallback when no sheet can be made out. */
function frameCorners({ width, height }) {
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
}

/**
 * How much to trust a detected quadrilateral.
 *
 * Three things make a detection suspect, and each of them is the signature of
 * a specific failure rather than a general vagueness:
 *
 *  - **It fills almost the whole frame.** Either the paper really does, in
 *    which case the corners are the frame and the correction is a no-op, or
 *    the background was as bright as the page and the "paper" is everything.
 *  - **It covers very little.** The bright region was a reflection or a lamp,
 *    not a sheet.
 *  - **It is not convex, or is nearly degenerate.** Two corners have
 *    collapsed together, which makes the transform below produce nonsense.
 */
function confidenceOf(corners, { width, height }, coverage) {
  const area = quadArea(corners);
  const frame = width * height;
  const ratio = area / frame;

  if (!(area > 0)) return 0;
  if (ratio > 0.985) return 0.2;
  if (ratio < 0.08) return 0.1;

  // The shortest side, relative to the longest. A sliver means two corners
  // have merged.
  const sides = corners.map((point, i) => distance(point, corners[(i + 1) % 4]));
  const shortest = Math.min(...sides);
  const longest = Math.max(...sides);
  if (!(longest > 0) || shortest / longest < 0.1) return 0.15;

  // A sheet of paper photographed from anywhere reasonable keeps its corners
  // in order; a crossed quadrilateral means the extremes did not come from
  // one region.
  if (!isConvex(corners)) return 0.25;

  // Good coverage and a sane shape. Scaled so a page filling two thirds of
  // the frame — about what someone photographing a document produces — comes
  // out high.
  return Math.max(0.4, Math.min(1, coverage * 1.6));
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Shoelace area of a quadrilateral, always positive. */
export function quadArea(points) {
  let total = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    total += a.x * b.y - b.x * a.y;
  }
  return Math.abs(total) / 2;
}

/** Whether the four points turn the same way at every corner. */
export function isConvex(points) {
  let sign = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const c = points[(i + 2) % points.length];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) continue;
    const current = Math.sign(cross);
    if (sign === 0) sign = current;
    else if (current !== sign) return false;
  }
  return sign !== 0;
}

/**
 * The projective transform mapping a unit square onto four points.
 *
 * Returned as the eight coefficients of
 *
 *     x' = (a·u + b·v + c) / (g·u + h·v + 1)
 *     y' = (d·u + e·v + f) / (g·u + h·v + 1)
 *
 * which is the standard homography with the ninth coefficient fixed at 1.
 * Solved directly rather than with a general matrix library: for the unit
 * square the eight equations collapse to this closed form, which is both
 * shorter and free of the numerical trouble a naive Gaussian elimination hits
 * when two corners are close together.
 */
export function squareToQuad(corners) {
  if (!Array.isArray(corners) || corners.length !== 4) return null;
  // A quadrilateral with no area has no transform, and the affine shortcut
  // below would happily return a matrix of zeros for one — which warps every
  // output pixel to the same source point and produces a flat colour.
  if (!(quadArea(corners) > 1e-6)) return null;

  const [p0, p1, p2, p3] = corners;

  const dx1 = p1.x - p2.x;
  const dx2 = p3.x - p2.x;
  const dx3 = p0.x - p1.x + p2.x - p3.x;
  const dy1 = p1.y - p2.y;
  const dy2 = p3.y - p2.y;
  const dy3 = p0.y - p1.y + p2.y - p3.y;

  // An affine case: the quadrilateral is a parallelogram, so there is no
  // perspective term and the general solution would divide by zero.
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    return {
      a: p1.x - p0.x,
      b: p2.x - p1.x,
      c: p0.x,
      d: p1.y - p0.y,
      e: p2.y - p1.y,
      f: p0.y,
      g: 0,
      h: 0,
    };
  }

  const determinant = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(determinant) < 1e-9) return null;

  const g = (dx3 * dy2 - dx2 * dy3) / determinant;
  const h = (dx1 * dy3 - dx3 * dy1) / determinant;

  return {
    a: p1.x - p0.x + g * p1.x,
    b: p3.x - p0.x + h * p3.x,
    c: p0.x,
    d: p1.y - p0.y + g * p1.y,
    e: p3.y - p0.y + h * p3.y,
    f: p0.y,
    g,
    h,
  };
}

/**
 * Flatten a quadrilateral region of an image into a rectangle.
 *
 * Walks the *output* and samples the input, which is the right way round:
 * walking the input leaves unfilled gaps wherever the transform stretches.
 * Sampling is bilinear, because nearest-neighbour on a photograph of text
 * produces visibly ragged letters.
 *
 * @param {ImageData} image
 * @param {{x: number, y: number}[]} corners clockwise from the top-left
 * @param {{width?: number, height?: number}} size output size
 * @returns {ImageData|null}
 */
export function warpToRectangle(image, corners, { width = 0, height = 0 } = {}) {
  const transform = squareToQuad(corners);
  if (!transform) return null;

  // Default to the average of the two opposite sides, so the output keeps
  // roughly the aspect ratio the paper had rather than the frame's.
  const top = distance(corners[0], corners[1]);
  const bottom = distance(corners[3], corners[2]);
  const left = distance(corners[0], corners[3]);
  const right = distance(corners[1], corners[2]);

  const outWidth = Math.max(1, Math.round(width || (top + bottom) / 2));
  const outHeight = Math.max(1, Math.round(height || (left + right) / 2));

  const out = new ImageData(outWidth, outHeight);
  const { a, b, c, d, e, f, g, h } = transform;
  const { data, width: inWidth, height: inHeight } = image;

  for (let y = 0; y < outHeight; y += 1) {
    const v = y / outHeight;
    for (let x = 0; x < outWidth; x += 1) {
      const u = x / outWidth;

      const denominator = g * u + h * v + 1;
      const sx = (a * u + b * v + c) / denominator;
      const sy = (d * u + e * v + f) / denominator;

      const target = (y * outWidth + x) * 4;

      if (sx < 0 || sy < 0 || sx >= inWidth - 1 || sy >= inHeight - 1) {
        // Outside the source: white, because the result is a sheet of paper
        // and black borders would print.
        out.data[target] = 255;
        out.data[target + 1] = 255;
        out.data[target + 2] = 255;
        out.data[target + 3] = 255;
        continue;
      }

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;

      for (let channel = 0; channel < 3; channel += 1) {
        const p00 = data[(y0 * inWidth + x0) * 4 + channel];
        const p10 = data[(y0 * inWidth + x0 + 1) * 4 + channel];
        const p01 = data[((y0 + 1) * inWidth + x0) * 4 + channel];
        const p11 = data[((y0 + 1) * inWidth + x0 + 1) * 4 + channel];

        const topRow = p00 + (p10 - p00) * fx;
        const bottomRow = p01 + (p11 - p01) * fx;
        out.data[target + channel] = topRow + (bottomRow - topRow) * fy;
      }
      out.data[target + 3] = 255;
    }
  }

  return out;
}

/**
 * Make a photograph read as a scan.
 *
 * Two corrections, in this order:
 *
 *  1. **Flatten the lighting.** A photograph of paper is brighter on one side
 *     than the other, and a global contrast stretch applied to it turns the
 *     dim side grey. So the local background brightness is estimated over a
 *     coarse grid and divided out first. This is the step that matters most,
 *     and the one a naive "increase the contrast" misses.
 *  2. **Stretch towards paper and ink.** Anything near the local background
 *     becomes white and anything well below it becomes black, with a ramp
 *     between so that grey pencil and faint print survive rather than being
 *     thresholded away.
 *
 * `mode` picks how far to take it: `photo` leaves it alone, `grey` keeps the
 * tones, `mono` goes closest to a black-and-white scan.
 *
 * @param {ImageData} image
 * @param {{mode?: 'photo'|'grey'|'mono', strength?: number}} options
 * @returns {ImageData}
 */
export function enhanceScan(image, { mode = 'grey', strength = 1 } = {}) {
  if (mode === 'photo') return image;

  const { width, height } = image;
  const { grey } = toGrey(image);

  // The local background, over a grid. Each cell takes a high percentile of
  // its own samples: paper is the brightest thing in any patch of a document,
  // so a high percentile is the paper and not the ink.
  const cells = 12;
  const cellWidth = Math.max(1, Math.ceil(width / cells));
  const cellHeight = Math.max(1, Math.ceil(height / cells));
  const background = new Float32Array(cells * cells);

  for (let cy = 0; cy < cells; cy += 1) {
    for (let cx = 0; cx < cells; cx += 1) {
      const histogram = new Uint32Array(256);
      let count = 0;
      const x0 = cx * cellWidth;
      const y0 = cy * cellHeight;
      const x1 = Math.min(width, x0 + cellWidth);
      const y1 = Math.min(height, y0 + cellHeight);

      // Every fourth pixel: a percentile does not need every sample, and this
      // is the inner loop over a twelve-megapixel photograph.
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          histogram[grey[y * width + x]] += 1;
          count += 1;
        }
      }

      let seen = 0;
      let value = 255;
      const target = count * 0.85;
      for (let level = 0; level < 256; level += 1) {
        seen += histogram[level];
        if (seen >= target) {
          value = level;
          break;
        }
      }
      background[cy * cells + cx] = Math.max(1, value);
    }
  }

  // Spread each cell's estimate to its neighbours, taking the brightest.
  //
  // "The high percentile of a patch is the paper" holds only while the patch
  // contains some paper, and a cell filled entirely by a dense paragraph does
  // not. Its percentile is then the *ink*, the ink is treated as the
  // background, and the text comes out white — the paragraph vanishes. A
  // neighbourhood maximum lets such a cell borrow the paper level from around
  // it, which is what makes the correction survive a real page of text.
  const spread = new Float32Array(background);
  for (let cy = 0; cy < cells; cy += 1) {
    for (let cx = 0; cx < cells; cx += 1) {
      let best = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const ny = cy + dy;
          const nx = cx + dx;
          if (ny < 0 || nx < 0 || ny >= cells || nx >= cells) continue;
          best = Math.max(best, background[ny * cells + nx]);
        }
      }
      spread[cy * cells + cx] = best;
    }
  }

  const out = new ImageData(width, height);
  const amount = Math.max(0, Math.min(1, strength));
  const monochrome = mode === 'mono';

  /**
   * The background at a pixel, interpolated between cell centres.
   *
   * Sampling the nearest cell instead leaves a visible grid of blocks
   * wherever the lighting varies, which is the one artefact that makes an
   * otherwise good correction look broken.
   */
  const backgroundAt = (x, y) => {
    const fx = x / cellWidth - 0.5;
    const fy = y / cellHeight - 0.5;
    const x0 = Math.max(0, Math.min(cells - 1, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(cells - 1, Math.floor(fy)));
    const x1 = Math.min(cells - 1, x0 + 1);
    const y1 = Math.min(cells - 1, y0 + 1);
    const tx = Math.max(0, Math.min(1, fx - x0));
    const ty = Math.max(0, Math.min(1, fy - y0));

    const top =
      spread[y0 * cells + x0] + (spread[y0 * cells + x1] - spread[y0 * cells + x0]) * tx;
    const bottom =
      spread[y1 * cells + x0] + (spread[y1 * cells + x1] - spread[y1 * cells + x0]) * tx;
    return Math.max(1, top + (bottom - top) * ty);
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const local = backgroundAt(x, y);

      const i = y * width + x;
      const target = i * 4;

      // Brightness relative to the paper around it. Above 1 is brighter than
      // the local paper, which is a highlight and should simply be white.
      const relative = grey[i] / local;

      // The ramp: white from `white` upwards, black from `black` down. These
      // are where print and pencil actually fall on a phone photograph.
      const white = 0.92;
      const black = monochrome ? 0.72 : 0.55;
      let level;
      if (relative >= white) level = 255;
      else if (relative <= black) level = 0;
      else level = Math.round(((relative - black) / (white - black)) * 255);

      if (monochrome) {
        const value = grey[i] + (level - grey[i]) * amount;
        out.data[target] = value;
        out.data[target + 1] = value;
        out.data[target + 2] = value;
      } else {
        // Keep the colour, scale the brightness. A document with a red stamp
        // on it should keep the stamp red rather than turning it grey.
        const gain = grey[i] > 0 ? (grey[i] + (level - grey[i]) * amount) / grey[i] : 1;
        for (let channel = 0; channel < 3; channel += 1) {
          out.data[target + channel] = Math.min(255, image.data[target + channel] * gain);
        }
      }
      out.data[target + 3] = 255;
    }
  }

  return out;
}

/** Rotate an ImageData by a quarter turn. 1 = clockwise, 3 = anticlockwise. */
export function rotateImageData(image, quarters) {
  const turns = ((Math.round(quarters) % 4) + 4) % 4;
  if (turns === 0) return image;

  const { width, height, data } = image;
  const swapped = turns === 1 || turns === 3;
  const outWidth = swapped ? height : width;
  const outHeight = swapped ? width : height;
  const out = new ImageData(outWidth, outHeight);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let tx;
      let ty;
      if (turns === 1) {
        tx = height - 1 - y;
        ty = x;
      } else if (turns === 2) {
        tx = width - 1 - x;
        ty = height - 1 - y;
      } else {
        tx = y;
        ty = width - 1 - x;
      }

      const from = (y * width + x) * 4;
      const to = (ty * outWidth + tx) * 4;
      out.data[to] = data[from];
      out.data[to + 1] = data[from + 1];
      out.data[to + 2] = data[from + 2];
      out.data[to + 3] = data[from + 3];
    }
  }
  return out;
}

/** Corner order the warp expects: top-left, top-right, bottom-right, bottom-left. */
export function orderCorners(points) {
  if (!Array.isArray(points) || points.length !== 4) return null;

  const centreX = points.reduce((sum, p) => sum + p.x, 0) / 4;
  const centreY = points.reduce((sum, p) => sum + p.y, 0) / 4;

  // Sorted by angle about the centre, starting from the top-left quadrant.
  // Sorting by y then x instead gets a rotated sheet wrong, which is exactly
  // the case this feature exists for.
  const sorted = [...points].sort(
    (a, b) =>
      Math.atan2(a.y - centreY, a.x - centreX) - Math.atan2(b.y - centreY, b.x - centreX),
  );

  // `atan2` starts at the negative x axis going clockwise in screen
  // coordinates, so rotate the list until the first point is the top-left.
  let best = 0;
  let bestScore = Infinity;
  for (let i = 0; i < 4; i += 1) {
    const score = sorted[i].x + sorted[i].y;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }

  return [sorted[best], sorted[(best + 1) % 4], sorted[(best + 2) % 4], sorted[(best + 3) % 4]];
}

/**
 * Paper sizes a scan can be fitted to, in points.
 *
 * A photograph has whatever aspect ratio the phone's sensor has, which is
 * never a paper size. Fitting it to one means the result prints correctly;
 * keeping the photograph's own shape means nothing is cropped. Both are
 * defensible, so both are offered — see `scanToPdf`.
 */
export const SCAN_SIZES = {
  a4: { width: 595.276, height: 841.89, label: 'A4' },
  letter: { width: 612, height: 792, label: 'Letter' },
  legal: { width: 612, height: 1008, label: 'Legal' },
};

/**
 * The page size for one scanned image.
 *
 * `fit` places the image inside a sheet of the chosen size, centred, with
 * white margins where the shapes differ. `image` makes the page exactly the
 * image's own shape at `dpi`, so nothing is added and nothing is lost — which
 * is the better default for a photograph of a receipt, and the worse one for
 * something that has to go in a printer.
 */
export function scanPageLayout({ width, height }, { paper = 'a4', mode = 'fit', dpi = 150 } = {}) {
  const aspect = height / Math.max(1, width);

  if (mode === 'image') {
    const scale = 72 / Math.max(36, Math.min(600, Number(dpi) || 150));
    const pageWidth = Math.max(1, width * scale);
    return {
      pageWidth,
      pageHeight: Math.max(1, pageWidth * aspect),
      drawX: 0,
      drawY: 0,
      drawWidth: pageWidth,
      drawHeight: Math.max(1, pageWidth * aspect),
    };
  }

  const sheet = SCAN_SIZES[paper] ?? SCAN_SIZES.a4;
  // A landscape photograph goes on a landscape sheet: rotating the paper is
  // what anyone would do with a physical page, and the alternative is a
  // letterboxed image with half the sheet blank.
  const portrait = aspect >= 1;
  const pageWidth = portrait ? sheet.width : sheet.height;
  const pageHeight = portrait ? sheet.height : sheet.width;

  const scale = Math.min(pageWidth / width, pageHeight / height);
  const drawWidth = width * scale;
  const drawHeight = height * scale;

  return {
    pageWidth,
    pageHeight,
    drawX: (pageWidth - drawWidth) / 2,
    drawY: (pageHeight - drawHeight) / 2,
    drawWidth,
    drawHeight,
  };
}

/**
 * Write the captured pages out as a PDF.
 *
 * ## Why this is here and not in `pdf-create.js`
 *
 * `pdf-create.js` makes a document of empty pages, and knows nothing about
 * images. This needs the page size to come from `scanPageLayout` and the
 * samples to come from the corrections above, so it lives beside them: a
 * scan is one pipeline from the photograph to the file, and splitting it
 * across two modules would mean the layout rule and the thing that applies
 * it could drift apart.
 *
 * ## Two ways in, because the right encoding depends on the mode
 *
 * A cleaned-up page is grey, mostly white, and compresses to a fraction of
 * its size with Flate — losslessly, which matters for small print that JPEG
 * would ring around. An untouched photograph is a photograph: Flate on it is
 * both enormous and pointless, and it arrives from a camera as JPEG anyway.
 * So a page may carry either `image` (RGBA samples, deflated here) or `jpeg`
 * (bytes handed straight to `/DCTDecode`), and the caller picks per mode.
 *
 * ## Why a page may arrive as a function
 *
 * `image` may be an `ImageData` or a function returning one (or a promise of
 * one). The second form exists for memory: forty corrected pages held at once
 * is most of a gigabyte of samples, and a phone does not have it to spare.
 * With a provider each page is resolved, deflated into its stream, and
 * released before the next is asked for, so one page's samples are alive at a
 * time — the same discipline `pdf-raster.js` uses for its canvases.
 *
 * @param {{image?: ImageData|function, jpeg?: Uint8Array, width?: number,
 *          height?: number, grayscale?: boolean}[]} pages
 * @param {{paper?: string, fit?: 'fit'|'image', dpi?: number}} options
 * @returns {Promise<Uint8Array>}
 */
export async function scanToPdf(pages, { paper = 'a4', fit = 'fit', dpi = 150 } = {}) {
  const list = [].concat(pages).filter(Boolean);
  if (!list.length) throw new Error('scanToPdf: there are no pages to write');

  const objects = new Map();
  const catalogRef = new Ref(1, 0);
  const pagesRef = new Ref(2, 0);
  const kids = [];
  let next = 3;

  for (const entry of list) {
    const provided = typeof entry.image === 'function' ? await entry.image() : entry.image;
    const source = provided ?? null;
    // A JPEG carries its own dimensions, and the layout needs them before the
    // image is embedded, so they are read here rather than demanded of the
    // caller — which would mean every caller parsing the JPEG header itself.
    const declared = source
      ? { width: source.width, height: source.height }
      : (entry.width && entry.height
          ? { width: Number(entry.width), height: Number(entry.height) }
          : (entry.jpeg ? readJpegSize(entry.jpeg) : null)) ?? { width: 0, height: 0 };

    const width = Math.round(declared.width || 0);
    const height = Math.round(declared.height || 0);
    if (!(width > 0 && height > 0)) {
      throw new Error('scanToPdf: a page arrived with no dimensions');
    }
    const layout = scanPageLayout({ width, height }, { paper, mode: fit, dpi });

    let image = null;
    let smask = null;
    if (entry.jpeg) {
      image = embedJpeg(entry.jpeg, { width, height, grayscale: entry.grayscale === true });
    } else {
      const embedded = await embedRgba(source);
      image = embedded.image;
      smask = embedded.smask;
    }

    const pageRef = new Ref(next, 0);
    const contentsRef = new Ref(next + 1, 0);
    next += 2;

    const resources = new Map();
    if (image) {
      const imageRef = new Ref(next, 0);
      next += 1;
      if (smask) {
        const smaskRef = new Ref(next, 0);
        next += 1;
        image.dict.set('SMask', smaskRef);
        objects.set(smaskRef.num, smask);
      }
      objects.set(imageRef.num, image);
      resources.set('XObject', new Map([['Im0', imageRef]]));
    }

    // `cm` scales the unit square the image is drawn into up to the size the
    // layout asked for and moves it to the margin. Wrapped in q/Q so the
    // matrix cannot leak into anything appended later — the editing session
    // appends to `/Contents` when it saves, and a page left in a scaled
    // coordinate system would place every stamp in the wrong spot.
    const body = image
      ? [
          'q',
          `${round(layout.drawWidth)} 0 0 ${round(layout.drawHeight)} ` +
            `${round(layout.drawX)} ${round(layout.drawY)} cm`,
          '/Im0 Do',
          'Q',
          '',
        ].join('\n')
      : '';

    objects.set(
      pageRef.num,
      new Map([
        ['Type', name('Page')],
        ['Parent', pagesRef],
        ['MediaBox', [0, 0, round(layout.pageWidth), round(layout.pageHeight)]],
        ['Resources', resources],
        ['Contents', contentsRef],
      ]),
    );
    objects.set(contentsRef.num, new PdfStream(new Map(), encodeAscii(body)));
    kids.push(pageRef);
  }

  objects.set(
    catalogRef.num,
    new Map([
      ['Type', name('Catalog')],
      ['Pages', pagesRef],
    ]),
  );
  objects.set(
    pagesRef.num,
    new Map([
      ['Type', name('Pages')],
      ['Kids', kids],
      ['Count', kids.length],
    ]),
  );

  return writeDocument(objects, new Map([['Root', catalogRef]]));
}

/** Content stream operators are ASCII; no need for a TextEncoder. */
function encodeAscii(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** Three decimal places is finer than any printer resolves. */
function round(value) {
  return Math.round(value * 1000) / 1000;
}

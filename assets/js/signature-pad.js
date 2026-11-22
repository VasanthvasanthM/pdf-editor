/**
 * Capturing a signature: drawn, typed, or photographed.
 *
 * ## Why a drawn signature stays vector
 *
 * The obvious implementation captures the canvas as a PNG and places that. It
 * is also the wrong one. A signature drawn in a 400-pixel-wide box and placed
 * on a page at 200 points is being scaled, and a bitmap scaled up is visibly
 * soft — which is exactly the detail that makes a signed PDF look like a
 * photocopy of a signed PDF. Printing it makes it worse.
 *
 * So the stroke points are kept, normalised to a 0..1 box, and written into
 * the page as real Bézier curves. The result is resolution-independent, prints
 * at the device's full resolution, and costs a few hundred bytes instead of a
 * few hundred kilobytes. It is also what lets a saved signature be re-used at
 * a different size on a different document without degrading.
 *
 * Typed and photographed signatures cannot work that way — one needs a script
 * typeface that the standard-14 PDF fonts do not include, the other is a
 * photograph — so those become images, with the background removed.
 *
 * ## Why pointer events and not mouse or touch events
 *
 * Pointer events cover mouse, finger and stylus in one path, and carry
 * `pressure` for styluses. Handling mouse and touch separately is where the
 * "works on my phone but not my tablet" complaints in this category come
 * from: the two code paths drift and only one gets tested.
 */

import { thresholdToAlpha, trimTransparent } from './pdf-image-embed.js';

/** Points closer together than this are dropped, in CSS pixels. */
const MIN_POINT_DISTANCE = 1.2;

/** A stroke this short is a tap, not a mark. */
const MIN_STROKE_POINTS = 1;

/** Typed signatures are offered in these faces, best-effort by platform. */
export const SCRIPT_FACES = [
  { id: 'cursive', stack: '"Segoe Script", "Bradley Hand", "Brush Script MT", cursive' },
  { id: 'formal', stack: '"Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif' },
  { id: 'plain', stack: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
];

export class SignaturePad {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{color?: string, width?: number, onChange?: Function}} options
   */
  constructor(canvas, { color = '#101010', width = 2.2, onChange } = {}) {
    this.canvas = canvas;
    this.color = color;
    this.width = width;
    this.onChange = onChange;

    /** Completed strokes, each an array of CSS-pixel points. */
    this.strokes = [];
    this.current = null;
    this.pointerId = null;

    this.handlePointerDown = this.#onPointerDown.bind(this);
    this.handlePointerMove = this.#onPointerMove.bind(this);
    this.handlePointerUp = this.#onPointerUp.bind(this);

    canvas.addEventListener('pointerdown', this.handlePointerDown);
    // Listening on the window, not the canvas, so a stroke that leaves the box
    // still ends cleanly instead of staying stuck down.
    window.addEventListener('pointermove', this.handlePointerMove, { passive: false });
    window.addEventListener('pointerup', this.handlePointerUp);
    window.addEventListener('pointercancel', this.handlePointerUp);

    this.resize();

    /**
     * Keep the backing store matched to the box, for the whole life of the pad.
     *
     * Sizing once in the constructor is not enough, and the way it failed was
     * invisible: the pad is built while its panel is still hidden, so the
     * element measures zero and the canvas ends up one pixel square. Strokes
     * were captured — the Use button even enabled — but they were drawn into
     * a one-pixel bitmap, so the pad stayed blank and it looked like drawing
     * simply did not work.
     *
     * An observer also covers the window being resized and the panel column
     * changing width, neither of which fires anything else.
     */
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(canvas);
    } else {
      this.handleWindowResize = () => this.resize();
      window.addEventListener('resize', this.handleWindowResize);
    }
  }

  destroy() {
    this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
    window.removeEventListener('pointermove', this.handlePointerMove);
    window.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('pointercancel', this.handlePointerUp);
    this.observer?.disconnect();
    if (this.handleWindowResize) window.removeEventListener('resize', this.handleWindowResize);
  }

  /**
   * Match the backing store to the element's displayed size.
   *
   * Without this the canvas is 300x150 regardless of its CSS size, and the
   * signature comes out stretched — the most common canvas bug there is.
   */
  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const ratio = Math.min(2, Math.max(1, Number(window.devicePixelRatio) || 1));
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));

    if (this.canvas.width === width * ratio && this.canvas.height === height * ratio) return;

    this.canvas.width = width * ratio;
    this.canvas.height = height * ratio;
    this.cssWidth = width;
    this.cssHeight = height;
    this.ratio = ratio;
    this.redraw();
  }

  #point(event) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      // A mouse reports 0.5; a stylus reports real pressure. Clamped so a
      // mouse-drawn line is a sensible weight rather than half of one.
      p: event.pressure > 0 ? Math.max(0.35, Math.min(1, event.pressure)) : 0.5,
    };
  }

  #onPointerDown(event) {
    if (this.pointerId !== null) return; // ignore a second finger mid-stroke
    if (event.button !== undefined && event.button !== 0) return;

    this.pointerId = event.pointerId;
    this.canvas.setPointerCapture?.(event.pointerId);
    this.current = [this.#point(event)];
    event.preventDefault();
  }

  #onPointerMove(event) {
    if (this.pointerId !== event.pointerId || !this.current) return;

    const point = this.#point(event);
    const last = this.current[this.current.length - 1];
    const dx = point.x - last.x;
    const dy = point.y - last.y;
    if (dx * dx + dy * dy < MIN_POINT_DISTANCE * MIN_POINT_DISTANCE) return;

    this.current.push(point);
    this.#drawSegment(last, point);
    event.preventDefault();
  }

  #onPointerUp(event) {
    if (this.pointerId !== event.pointerId) return;
    this.canvas.releasePointerCapture?.(event.pointerId);
    this.pointerId = null;

    if (this.current && this.current.length > MIN_STROKE_POINTS) {
      this.strokes.push(this.current);
      this.onChange?.(this);
    } else if (this.current?.length === 1) {
      // A single tap: keep it, so dotting an 'i' works.
      this.strokes.push(this.current);
      this.onChange?.(this);
    }
    this.current = null;
    this.redraw();
  }

  #context() {
    const context = this.canvas.getContext('2d');
    if (!context) return null;
    context.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.strokeStyle = this.color;
    return context;
  }

  #drawSegment(from, to) {
    const context = this.#context();
    if (!context) return;
    context.lineWidth = this.width * ((from.p + to.p) / 2) * 1.4;
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
  }

  /** Repaint every stroke, smoothed the same way the PDF output will be. */
  redraw() {
    const context = this.#context();
    if (!context) return;

    context.clearRect(0, 0, this.cssWidth, this.cssHeight);

    for (const stroke of [...this.strokes, this.current].filter(Boolean)) {
      if (stroke.length === 1) {
        const p = stroke[0];
        context.fillStyle = this.color;
        context.beginPath();
        context.arc(p.x, p.y, (this.width * p.p * 1.4) / 2, 0, Math.PI * 2);
        context.fill();
        continue;
      }

      context.lineWidth = this.width * 1.4;
      context.beginPath();
      context.moveTo(stroke[0].x, stroke[0].y);
      for (let i = 0; i < stroke.length - 1; i += 1) {
        const p0 = stroke[i - 1] ?? stroke[i];
        const p1 = stroke[i];
        const p2 = stroke[i + 1];
        const p3 = stroke[i + 2] ?? p2;
        context.bezierCurveTo(
          p1.x + (p2.x - p0.x) / 6,
          p1.y + (p2.y - p0.y) / 6,
          p2.x - (p3.x - p1.x) / 6,
          p2.y - (p3.y - p1.y) / 6,
          p2.x,
          p2.y,
        );
      }
      context.stroke();
    }
  }

  clear() {
    this.strokes = [];
    this.current = null;
    this.redraw();
    this.onChange?.(this);
  }

  undoStroke() {
    this.strokes.pop();
    this.redraw();
    this.onChange?.(this);
  }

  get isEmpty() {
    return this.strokes.length === 0;
  }

  /**
   * The signature as normalised strokes, ready to store or place.
   *
   * Points are expressed in the 0..1 box of the signature's own bounding box —
   * not of the drawing canvas — with y flipped to PDF's upward direction. That
   * means the ink fills the box it is placed in, so a signature drawn small in
   * the corner of the pad still lands at the size the user dragged on the page.
   */
  toStrokes() {
    if (this.isEmpty) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const stroke of this.strokes) {
      for (const point of stroke) {
        if (point.x < minX) minX = point.x;
        if (point.x > maxX) maxX = point.x;
        if (point.y < minY) minY = point.y;
        if (point.y > maxY) maxY = point.y;
      }
    }

    // A perfectly straight horizontal or vertical line has zero extent in one
    // axis; give it a little so the division below stays finite.
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);

    const strokes = this.strokes.map((stroke) =>
      stroke.map((point) => ({
        x: Number(((point.x - minX) / spanX).toFixed(4)),
        // Canvas y grows downward, PDF upward.
        y: Number((1 - (point.y - minY) / spanY).toFixed(4)),
      })),
    );

    return { strokes, aspect: spanX / spanY };
  }
}

/**
 * Render normalised strokes into a canvas, for previewing a saved signature.
 *
 * Shares the stroke format with the PDF writer, so what the preview shows and
 * what lands on the page cannot drift apart.
 */
export function drawStrokes(canvas, strokes, { color = '#101010', width = 2.2, padding = 4 } = {}) {
  const context = canvas.getContext('2d');
  if (!context) return;

  const ratio = Math.min(2, Math.max(1, Number(window.devicePixelRatio) || 1));
  const rect = canvas.getBoundingClientRect();
  const cssWidth = Math.max(1, Math.floor(rect.width || canvas.width));
  const cssHeight = Math.max(1, Math.floor(rect.height || canvas.height));

  canvas.width = cssWidth * ratio;
  canvas.height = cssHeight * ratio;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, cssWidth, cssHeight);

  const innerWidth = Math.max(1, cssWidth - padding * 2);
  const innerHeight = Math.max(1, cssHeight - padding * 2);

  context.strokeStyle = color;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = width;

  for (const stroke of strokes) {
    if (!stroke.length) continue;
    const at = (point) => ({
      x: padding + point.x * innerWidth,
      y: padding + (1 - point.y) * innerHeight,
    });

    if (stroke.length === 1) {
      const p = at(stroke[0]);
      context.fillStyle = color;
      context.beginPath();
      context.arc(p.x, p.y, width / 2, 0, Math.PI * 2);
      context.fill();
      continue;
    }

    context.beginPath();
    const first = at(stroke[0]);
    context.moveTo(first.x, first.y);
    for (let i = 0; i < stroke.length - 1; i += 1) {
      const p0 = at(stroke[i - 1] ?? stroke[i]);
      const p1 = at(stroke[i]);
      const p2 = at(stroke[i + 1]);
      const p3 = at(stroke[i + 2] ?? stroke[i + 1]);
      context.bezierCurveTo(
        p1.x + (p2.x - p0.x) / 6,
        p1.y + (p2.y - p0.y) / 6,
        p2.x - (p3.x - p1.x) / 6,
        p2.y - (p3.y - p1.y) / 6,
        p2.x,
        p2.y,
      );
    }
    context.stroke();
  }
}

/**
 * Render typed text as a transparent bitmap.
 *
 * Typed signatures have to become images: a script face is not among the 14
 * fonts a PDF reader is guaranteed to have, and embedding one means font
 * subsetting, which is explicitly out of scope for this release. Drawing the
 * text at a high pixel density and placing it as an image with an alpha
 * channel gets the look without the font engineering.
 *
 * The text is measured first and the canvas sized to it, so the placed image
 * is all signature and no margin.
 */
export function renderTypedSignature(text, { face = 'cursive', color = '#101010', pixelHeight = 180 } = {}) {
  const value = String(text ?? '').trim();
  if (!value) return null;

  const stack = (SCRIPT_FACES.find((f) => f.id === face) ?? SCRIPT_FACES[0]).stack;
  const font = `${pixelHeight}px ${stack}`;

  // Measure on a scratch canvas before sizing the real one.
  const probe = document.createElement('canvas').getContext('2d');
  if (!probe) return null;
  probe.font = font;
  const metrics = probe.measureText(value);

  const ascent = metrics.actualBoundingBoxAscent || pixelHeight * 0.8;
  const descent = metrics.actualBoundingBoxDescent || pixelHeight * 0.25;
  const padding = Math.ceil(pixelHeight * 0.12);

  const width = Math.ceil(metrics.width) + padding * 2;
  const height = Math.ceil(ascent + descent) + padding * 2;
  if (!(width > 0) || !(height > 0)) return null;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;

  context.font = font;
  context.fillStyle = color;
  context.textBaseline = 'alphabetic';
  context.fillText(value, padding, padding + ascent);

  const bitmap = {
    width,
    height,
    data: context.getImageData(0, 0, width, height).data,
  };
  return trimTransparent(bitmap, 1) ?? bitmap;
}

/**
 * Load an image file and drop its paper background.
 *
 * `createImageBitmap` is used rather than an `<img>` element because it
 * decodes off the main thread and does not need the image to be in the
 * document. HEIC from an iPhone will fail to decode in most browsers; the
 * caller is expected to report that rather than show an empty box.
 */
export async function loadSignatureImage(file, { removeBackground = true, maxPixels = 1_400_000 } = {}) {
  let source;
  try {
    source = await createImageBitmap(file);
  } catch {
    throw new Error('unsupported-image');
  }

  // Cap the resolution: a 12-megapixel phone photo of a signature is
  // thousands of times more detail than the placed image can show.
  let { width, height } = source;
  const pixels = width * height;
  if (pixels > maxPixels) {
    const factor = Math.sqrt(maxPixels / pixels);
    width = Math.max(1, Math.round(width * factor));
    height = Math.max(1, Math.round(height * factor));
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('no-canvas');

  context.drawImage(source, 0, 0, width, height);
  source.close?.();

  const image = context.getImageData(0, 0, width, height);
  if (removeBackground) {
    thresholdToAlpha(image.data);
    const trimmed = trimTransparent({ width, height, data: image.data }, 2);
    if (trimmed) return trimmed;
  }
  return { width, height, data: image.data };
}

/** A bitmap as a data URL, for storing a photographed signature. */
export function bitmapToDataUrl({ width, height, data }, type = 'image/png', quality = 0.85) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
  return canvas.toDataURL(type, quality);
}

/** The inverse, for placing a stored photographed signature. */
export async function dataUrlToBitmap(dataUrl) {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const source = await createImageBitmap(blob);

  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;

  context.drawImage(source, 0, 0);
  source.close?.();
  return {
    width: canvas.width,
    height: canvas.height,
    data: context.getImageData(0, 0, canvas.width, canvas.height).data,
  };
}

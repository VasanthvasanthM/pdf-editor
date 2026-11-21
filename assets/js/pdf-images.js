/**
 * Image re-encoding, the part of compression that needs a canvas.
 *
 * Kept out of pdf-compress.js so the compressor stays testable outside a
 * browser, and injected into it as a hook.
 */

/** Decode a JPEG (DCTDecode) stream straight from its bytes. */
async function bitmapFromJpeg(raw) {
  const blob = new Blob([raw], { type: 'image/jpeg' });
  return createImageBitmap(blob);
}

/**
 * Build a bitmap from raw 8-bit samples.
 * Only 8-bit RGB and grey samples are handled; the compressor resolves the
 * colour space (including ICCBased) and declines anything else, because
 * guessing at a layout corrupts the image.
 */
async function bitmapFromSamples(samples, width, height, kind) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const channels = kind === 'rgb' ? 3 : 1;
  const expected = width * height * channels;
  if (samples.length < expected) return null;

  for (let i = 0, p = 0; i < width * height; i += 1) {
    if (channels === 3) {
      pixels[p] = samples[i * 3];
      pixels[p + 1] = samples[i * 3 + 1];
      pixels[p + 2] = samples[i * 3 + 2];
    } else {
      const v = samples[i];
      pixels[p] = v;
      pixels[p + 1] = v;
      pixels[p + 2] = v;
    }
    pixels[p + 3] = 255;
    p += 4;
  }

  return createImageBitmap(new ImageData(pixels, width, height));
}

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function canvasToJpeg(canvas, quality) {
  if (typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type: 'image/jpeg', quality });
  }
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

/**
 * Re-encode one image.
 *
 * Returns null whenever the result would not be an improvement, which the
 * compressor treats as "leave the original alone".
 */
export async function recodeImage(info, decodeStream) {
  const { raw, filter, width, height, colorKind, quality, maxDimension } = info;

  let bitmap = null;
  try {
    if (filter === 'DCTDecode') {
      bitmap = await bitmapFromJpeg(raw);
    } else {
      // FlateDecode or raw samples: the caller hands us a decoder because the
      // bytes still need inflating.
      const samples = await decodeStream();
      if (!samples) return null;
      bitmap = await bitmapFromSamples(samples, width, height, colorKind);
    }
  } catch {
    return null;
  }
  if (!bitmap) return null;

  // Never upscale: compression should not invent pixels.
  const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
  const outWidth = Math.max(1, Math.round(bitmap.width * scale));
  const outHeight = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = makeCanvas(outWidth, outHeight);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // JPEG has no alpha; compose onto white so transparency does not go black.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outWidth, outHeight);
  ctx.drawImage(bitmap, 0, 0, outWidth, outHeight);
  bitmap.close?.();

  const blob = await canvasToJpeg(canvas, quality);
  if (!blob) return null;

  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { bytes, width: outWidth, height: outHeight };
}

/** Render a page to a canvas is out of scope — we only inspect, never rasterise. */
export const supportsRecoding =
  typeof createImageBitmap === 'function' &&
  (typeof OffscreenCanvas === 'function' || typeof document !== 'undefined');

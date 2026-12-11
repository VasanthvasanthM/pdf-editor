/**
 * Finding the pictures a page already contains.
 *
 * ## Why this is separate from pdf-images.js
 *
 * `pdf-images.js` re-encodes image *data* for the compressor. This module is
 * about image *placement*: where on the page a picture is drawn, how big it
 * is, and which operator put it there — the things needed to point at one and
 * say "remove that".
 *
 * ## How a picture's position is found
 *
 * A PDF never says where an image is. It says "draw XObject /Im0", and the
 * current transformation matrix decides where that lands, because an image
 * XObject always draws into the unit square from (0,0) to (1,1). So the only
 * way to know where a picture sits is to walk the content stream keeping the
 * same matrix stack the viewer keeps, which is exactly what `extractText`
 * does for words. The two walkers are deliberately alike; a page whose text
 * positions are right and whose image positions are wrong would be a sign
 * they had drifted apart.
 *
 * Inline images (`BI ... ID ... EI`) are reported too. They carry their bytes
 * in the content stream rather than in a resource, so they can be located and
 * removed but not swapped for a different picture.
 */

import { PdfStream } from './pdf-doc.js';
import { tokenise, multiplyMatrix as mul, concatContent } from './pdf-text-extract.js';

const IDENTITY = [1, 0, 0, 1, 0, 0];

/** The unit square through a matrix, as an axis-aligned page rectangle. */
function unitSquareRect(ctm) {
  const corners = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ].map(([x, y]) => ({
    x: ctm[0] * x + ctm[2] * y + ctm[4],
    y: ctm[1] * x + ctm[3] * y + ctm[5],
  }));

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
 * Whether a matrix turns the image, and by how much.
 *
 * Kept so a rotated picture can be reported as rotated rather than as a
 * larger upright box that does not match what is on the page.
 */
function rotationOf(ctm) {
  const angle = (Math.atan2(ctm[1], ctm[0]) * 180) / Math.PI;
  return Math.round(angle);
}

/**
 * Every picture drawn on a page, in the order the page draws them.
 *
 * Returns, for each: a stable `id`, the resource `name` it was drawn by, the
 * page rectangle it covers in PDF user space, its pixel dimensions where they
 * are known, and `occurrence` — which `Do` of that name this is, counting
 * from zero. The occurrence matters because the same picture can be drawn
 * many times on one page, and removing "the logo" must mean removing the one
 * that was pointed at rather than all of them.
 */
export async function extractImages(doc, page, { maxImages = 2000 } = {}) {
  const resources = (await doc.resolve(page.dict.get('Resources'))) ?? page.inherited?.Resources;
  const resolved = await doc.resolve(resources);
  const xobjects = resolved ? await doc.resolve(resolved.get?.('XObject')) : null;

  // Resource dictionaries are resolved once and cached: a page that draws the
  // same picture two hundred times must not fetch it two hundred times.
  const described = new Map();
  const describe = async (key) => {
    if (described.has(key)) return described.get(key);

    let info = null;
    try {
      const entry = await doc.resolve(xobjects?.get?.(key));
      if (entry instanceof PdfStream) {
        // A parsed /Name keeps its text in `.name`; only a *token* from the
        // content lexer uses `.value`. Reading the wrong one here matched
        // nothing and reported a page full of pictures as having none.
        const subtype = (await doc.resolve(entry.dict.get('Subtype')))?.name ?? null;
        if (subtype === 'Image') {
          info = {
            pixelWidth: Number(await doc.resolve(entry.dict.get('Width'))) || 0,
            pixelHeight: Number(await doc.resolve(entry.dict.get('Height'))) || 0,
            isMask: Boolean(await doc.resolve(entry.dict.get('ImageMask'))),
          };
        }
      }
    } catch {
      // A resource that cannot be read is not a picture this release can
      // offer to edit, and must not stop the rest of the page being usable.
    }

    described.set(key, info);
    return info;
  };

  const content = await concatContent(doc, page);
  const tokens = tokenise(content);

  const images = [];
  const stack = [];
  const counts = new Map();
  let ctm = IDENTITY;
  let operands = [];
  let arrayDepth = 0;

  for (const token of tokens) {
    if (token.kind === 'array-open') {
      arrayDepth += 1;
      continue;
    }
    if (token.kind === 'array-close') {
      arrayDepth -= 1;
      continue;
    }
    if (arrayDepth > 0) continue;

    if (token.kind !== 'op') {
      operands.push(token);
      continue;
    }

    const op = token.value;
    const n = (i) => {
      const t = operands[operands.length + i];
      return t && t.kind === 'number' ? t.value : 0;
    };

    if (op === 'q') {
      stack.push(ctm);
    } else if (op === 'Q') {
      const saved = stack.pop();
      if (saved) ctm = saved;
    } else if (op === 'cm') {
      ctm = mul([n(-6), n(-5), n(-4), n(-3), n(-2), n(-1)], ctm);
    } else if (op === 'Do') {
      const nameToken = operands[operands.length - 1];
      const key = nameToken && nameToken.kind === 'name' ? nameToken.value : null;
      if (key) {
        const info = await describe(key);
        // A form XObject is not a picture. Reporting one as an image would
        // offer to delete a chunk of the page's own drawing.
        if (info) {
          const occurrence = counts.get(key) ?? 0;
          counts.set(key, occurrence + 1);
          const rect = unitSquareRect(ctm);
          if (rect.width > 0.5 && rect.height > 0.5 && images.length < maxImages) {
            images.push({
              id: `img-${key}-${occurrence}`,
              name: key,
              occurrence,
              inline: false,
              rect,
              rotation: rotationOf(ctm),
              ...info,
            });
          }
        }
      }
    } else if (op === 'BI') {
      // Inline image: located the same way, but its bytes live here in the
      // stream rather than in a resource.
      const occurrence = counts.get('__inline') ?? 0;
      counts.set('__inline', occurrence + 1);
      const rect = unitSquareRect(ctm);
      if (rect.width > 0.5 && rect.height > 0.5 && images.length < maxImages) {
        images.push({
          id: `img-inline-${occurrence}`,
          name: null,
          occurrence,
          inline: true,
          rect,
          rotation: rotationOf(ctm),
          pixelWidth: 0,
          pixelHeight: 0,
          isMask: false,
        });
      }
    }

    operands = [];
  }

  return images;
}

/**
 * The byte ranges that draw the named pictures, for splicing out.
 *
 * Deleting a picture means deleting the operator that draws it — `/Im0 Do` —
 * and nothing else. The `q`, `cm` and `Q` around it are left exactly as they
 * were: they only set and restore a matrix, so with nothing drawn between
 * them they do nothing at all, and leaving them alone keeps the edit to the
 * smallest possible change. Anything larger risks taking a piece of the
 * page's own drawing with it.
 *
 * Identifiers are the ones `extractImages` hands out, occurrence included, so
 * a picture drawn twice on one page can have one of the two removed.
 *
 * @returns {{start: number, end: number, bytes: Uint8Array}[]} ranges to cut
 */
export function planImageRemovals(content, wanted) {
  const targets = wanted instanceof Set ? wanted : new Set(wanted ?? []);
  if (!targets.size) return [];
  return walkImageDraws(content)
    .filter((draw) => targets.has(draw.id))
    .map((draw) => ({ start: draw.start, end: draw.end, bytes: new Uint8Array(0) }));
}

/**
 * Which image resources the page stops drawing once `wanted` is removed.
 *
 * Removing the `Do` operator stops the picture being drawn; it does not take
 * the image out of the file, because the page's /Resources still names it and
 * a named object is a reachable object. So the caller needs to know which
 * names have no draw left — those, and only those, can be pruned.
 *
 * A name drawn twice with one occurrence removed is **not** in this list, and
 * neither is a form XObject: nothing can mark one for removal, so its removed
 * count is always zero.
 *
 * @param {Uint8Array} content the page's content stream
 * @param {Set<string>|string[]} wanted the removal ids
 * @returns {string[]} resource names with no remaining draw
 */
export function orphanedImageNames(content, wanted) {
  const targets = wanted instanceof Set ? wanted : new Set(wanted ?? []);
  if (!targets.size) return [];

  const draws = new Map();
  const removed = new Map();

  for (const draw of walkImageDraws(content)) {
    if (draw.name === null) continue; // an inline image has no resource entry
    draws.set(draw.name, (draws.get(draw.name) ?? 0) + 1);
    if (targets.has(draw.id)) removed.set(draw.name, (removed.get(draw.name) ?? 0) + 1);
  }

  return [...draws.keys()].filter((name) => (removed.get(name) ?? 0) >= draws.get(name));
}

/**
 * Every `Do` and every inline image in a content stream, in order.
 *
 * One walk, shared by the two questions above, so the occurrence numbering
 * they depend on cannot drift between them — an id counted one way here and
 * another way there would remove the wrong picture.
 *
 * @returns {{id: string, name: string|null, start: number, end: number}[]}
 */
function walkImageDraws(content) {
  const tokens = tokenise(content);
  const out = [];
  const counts = new Map();

  let operands = [];
  let arrayDepth = 0;

  for (const [index, token] of tokens.entries()) {
    if (token.kind === 'array-open') {
      arrayDepth += 1;
      continue;
    }
    if (token.kind === 'array-close') {
      arrayDepth -= 1;
      continue;
    }
    if (arrayDepth > 0) continue;

    if (token.kind !== 'op') {
      operands.push(token);
      continue;
    }

    const op = token.value;

    if (op === 'Do') {
      const nameToken = operands[operands.length - 1];
      const key = nameToken && nameToken.kind === 'name' ? nameToken.value : null;
      if (key) {
        const occurrence = counts.get(key) ?? 0;
        counts.set(key, occurrence + 1);
        out.push({
          id: `img-${key}-${occurrence}`,
          name: key,
          start: nameToken.start,
          end: token.end,
        });
      }
    } else if (op === 'BI') {
      // An inline image carries its own bytes between ID and EI, so the whole
      // span goes rather than a reference to something stored elsewhere.
      //
      // The end has to be derived. The tokeniser cannot tokenise binary image
      // data, so on `BI` it consumes everything through `EI` itself and emits
      // no token for any of it — which is why the version of this that waited
      // for an `EI` operator never removed a single inline image. Where the
      // *next* token begins is therefore the end of the inline image, and the
      // only record of how much was swallowed.
      const occurrence = counts.get('__inline') ?? 0;
      counts.set('__inline', occurrence + 1);

      const next = tokens[index + 1];
      let end = next ? next.start : content.length;
      // Back off the whitespace between `EI` and whatever follows, so the cut
      // does not join two operators together.
      while (end > token.end && isSpace(content[end - 1])) end -= 1;

      out.push({
        id: `img-inline-${occurrence}`,
        name: null,
        start: token.start,
        end,
      });
    }

    operands = [];
  }

  return out;
}

/** The six characters PDF counts as whitespace. */
function isSpace(byte) {
  return (
    byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00
  );
}

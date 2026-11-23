/**
 * Making a PDF that did not exist a moment ago.
 *
 * ## Why this is here
 *
 * Everything else in this folder reads a document and writes it back. This
 * writes one from nothing, which is what "start a blank page" needs — and it
 * turns the tool from a PDF *editor* into something you can also begin a
 * document in: a note, a sign for a door, an invoice built out of a table.
 *
 * ## Why it is twenty lines rather than a library
 *
 * A blank PDF is four objects: a catalogue, a page tree, a page, and an empty
 * content stream for the page to own. The serialiser, the lexer and the page
 * geometry are already here and already tested, so building the smallest
 * legal document is a matter of naming those four objects correctly. Pulling
 * in a generator to do it would add a megabyte to the tab to avoid writing
 * this comment.
 *
 * The page is given a real `/Contents` stream even though it is empty,
 * because the editing session appends to `/Contents` when it saves. A page
 * without one is legal but means every later write has to special-case it.
 */

import { Ref, PdfStream, name } from './pdf-lex.js';
import { writeDocument } from './pdf-write.js';

/**
 * Page sizes offered when starting from nothing, in PDF points.
 *
 * A4 first: it is the paper almost everywhere outside North America, and the
 * people this tool is for are mostly filling in forms that arrived on it.
 */
export const PAGE_SIZES = {
  a4: { width: 595.276, height: 841.89, label: 'A4' },
  letter: { width: 612, height: 792, label: 'Letter' },
  legal: { width: 612, height: 1008, label: 'Legal' },
  a3: { width: 841.89, height: 1190.55, label: 'A3' },
  a5: { width: 419.528, height: 595.276, label: 'A5' },
};

export const DEFAULT_SIZE = 'a4';

/**
 * A new document of blank pages.
 *
 * @param {object} options
 * @param {string} options.size one of `PAGE_SIZES`
 * @param {boolean} options.landscape swap width and height
 * @param {number} options.pages how many blank pages to start with
 * @returns {Uint8Array} the file
 */
export function blankDocument({ size = DEFAULT_SIZE, landscape = false, pages = 1 } = {}) {
  const chosen = PAGE_SIZES[size] ?? PAGE_SIZES[DEFAULT_SIZE];
  const width = landscape ? chosen.height : chosen.width;
  const height = landscape ? chosen.width : chosen.height;
  const count = Math.max(1, Math.min(200, Math.round(Number(pages) || 1)));

  const objects = new Map();
  const catalogRef = new Ref(1, 0);
  const pagesRef = new Ref(2, 0);

  // Object numbers are assigned up front so the page tree can name its
  // children before they exist, which is the one ordering constraint here.
  const kids = [];
  let next = 3;
  for (let i = 0; i < count; i += 1) {
    const pageRef = new Ref(next, 0);
    const contentsRef = new Ref(next + 1, 0);
    next += 2;

    objects.set(
      pageRef.num,
      new Map([
        ['Type', name('Page')],
        ['Parent', pagesRef],
        ['MediaBox', [0, 0, round(width), round(height)]],
        ['Resources', new Map()],
        ['Contents', contentsRef],
      ]),
    );
    objects.set(contentsRef.num, new PdfStream(new Map(), new Uint8Array(0)));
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

/**
 * Round to a sensible number of decimal places.
 *
 * A4 is 595.27559... points; written in full it is noise in every MediaBox,
 * and three places is finer than any printer resolves.
 */
function round(value) {
  return Math.round(value * 1000) / 1000;
}

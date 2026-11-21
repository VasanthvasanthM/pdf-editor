/**
 * Merge pages from several PDFs into one document.
 *
 * The work is a graph copy: each page drags in its resources, fonts, images
 * and content streams, and every indirect reference inside them has to be
 * renumbered into the output. Two things keep that from exploding:
 *  - /Parent is rewritten rather than followed, or copying one page would pull
 *    in the entire source document through the page tree,
 *  - a visited map keyed by source document and object number stops cycles and
 *    makes shared resources shared in the output too.
 */

import { PdfDocument, PdfError } from './pdf-doc.js';
import { Ref, Name, PdfStream, PdfString, name } from './pdf-lex.js';
import { writeDocument } from './pdf-write.js';

/** Keys never carried across: they point back into the source structure. */
const DROP_FROM_PAGE = new Set(['Parent', 'Annots', 'B', 'PieceInfo', 'StructParents', 'Tabs']);

/** Page attributes that may be inherited and so must be made explicit. */
const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

class Copier {
  constructor() {
    this.objects = new Map();
    this.next = 1;
    this.maps = new Map(); // document -> Map(sourceKey -> new Ref)
  }

  allocate(value = null) {
    const num = this.next;
    this.next += 1;
    this.objects.set(num, value);
    return new Ref(num, 0);
  }

  mapFor(doc) {
    let map = this.maps.get(doc);
    if (!map) {
      map = new Map();
      this.maps.set(doc, map);
    }
    return map;
  }

  /** Copy a value, following references into `doc`. */
  async copy(doc, value, depth = 0) {
    if (depth > 160) return null; // pathological nesting

    if (value instanceof Ref) {
      const map = this.mapFor(doc);
      const existing = map.get(value.key);
      if (existing) return existing;

      // Reserve the slot before recursing so cycles resolve to it.
      const ref = this.allocate(null);
      map.set(value.key, ref);

      const resolved = await doc.get(value);
      this.objects.set(ref.num, await this.copy(doc, resolved, depth + 1));
      return ref;
    }

    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) out.push(await this.copy(doc, item, depth + 1));
      return out;
    }

    if (value instanceof PdfStream) {
      const dict = await this.copy(doc, value.dict, depth + 1);
      const copied = new PdfStream(dict, value.raw);
      copied.imageFilter = value.imageFilter;
      return copied;
    }

    if (value instanceof Map) {
      const out = new Map();
      for (const [key, entry] of value) {
        out.set(key, await this.copy(doc, entry, depth + 1));
      }
      return out;
    }

    // Names, strings, numbers and booleans are immutable; share them.
    return value;
  }
}

/**
 * @param {Array<{bytes: Uint8Array, pages?: number[]}>} inputs
 *        `pages` is a 0-based list; omit it to take every page.
 * @param {{onProgress?: (done: number, total: number) => void}} options
 */
export async function mergePdfs(inputs, options = {}) {
  if (!inputs.length) throw new PdfError('no-input');

  const copier = new Copier();
  const pagesRootRef = copier.allocate(null);
  const catalogRef = copier.allocate(null);

  const pageRefs = [];
  let totalPages = 0;
  const docs = [];

  for (const input of inputs) {
    const doc = await PdfDocument.load(input.bytes);
    const all = await doc.pages();
    const selected = input.pages ? input.pages.filter((i) => i >= 0 && i < all.length) : all.map((_, i) => i);
    docs.push({ doc, all, selected });
    totalPages += selected.length;
  }

  if (totalPages === 0) throw new PdfError('no-pages');

  let done = 0;
  for (const { doc, all, selected } of docs) {
    for (const index of selected) {
      const page = all[index];

      const out = new Map();
      for (const [key, value] of page.dict) {
        if (DROP_FROM_PAGE.has(key)) continue;
        out.set(key, await copier.copy(doc, value));
      }

      // Make inherited attributes explicit before the page leaves its tree.
      for (const key of INHERITABLE) {
        if (!out.has(key) && page.inherited[key] !== undefined) {
          out.set(key, await copier.copy(doc, page.inherited[key]));
        }
      }

      if (!out.has('Type')) out.set('Type', name('Page'));
      if (!out.has('MediaBox')) out.set('MediaBox', [0, 0, 612, 792]);
      if (!out.has('Resources')) out.set('Resources', new Map());
      out.set('Parent', pagesRootRef);

      const ref = copier.allocate(out);
      pageRefs.push(ref);

      done += 1;
      options.onProgress?.(done, totalPages);
      // Let the UI paint between pages on large merges.
      if (done % 8 === 0) await Promise.resolve();
    }
  }

  const pagesRoot = new Map([
    ['Type', name('Pages')],
    ['Kids', pageRefs],
    ['Count', pageRefs.length],
  ]);
  copier.objects.set(pagesRootRef.num, pagesRoot);

  const catalog = new Map([
    ['Type', name('Catalog')],
    ['Pages', pagesRootRef],
  ]);
  copier.objects.set(catalogRef.num, catalog);

  const trailer = new Map([['Root', catalogRef]]);
  return writeDocument(copier.objects, trailer);
}

/** Load just enough to report page count and size, for the file list. */
export async function inspect(bytes) {
  const doc = await PdfDocument.load(bytes);
  const pages = await doc.pages();
  const first = pages[0] ? await doc.pageSize(pages[0]) : { width: 0, height: 0 };
  return {
    pageCount: pages.length,
    width: Math.round(first.width),
    height: Math.round(first.height),
    recovered: doc.recovered,
  };
}

export { PdfError };

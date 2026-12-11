/**
 * Whole-document rewriting: copy a PDF's object graph, then change parts of it.
 *
 * ## Why not reuse pdf-merge.js
 *
 * The merger deliberately drops `/Annots`, `/AcroForm` and the page tree's
 * structure, because its job is to lift bare pages out of several documents
 * and build a fresh one. For an editor that behaviour is exactly wrong: the
 * form fields *are* the thing being edited, and discarding the annotations
 * would silently delete every comment, link and signature already in the file.
 *
 * So this copies everything the catalog can reach, keeps a map from each
 * source object to its new number, and hands the caller a mutable object graph
 * to edit before it is written.
 *
 * ## Why a full rewrite rather than an incremental update
 *
 * Appending a changed object and a second cross-reference section is less work
 * and is what Acrobat does. It is also how you keep a copy of the old value in
 * the file: the previous version of every object stays in the bytes, and
 * anything redacted or any form field cleared is still recoverable with a text
 * editor. For a tool whose entire argument is that the document stays private,
 * shipping a file that still contains the number the user just removed is not
 * acceptable. A full rewrite emits each object once, with no history.
 *
 * It also drops unreferenced objects as a side effect, which usually makes the
 * edited file smaller than the original even after adding to it.
 */

import { PdfDocument, PdfError } from './pdf-doc.js';
import { Ref, PdfStream, PdfString, name } from './pdf-lex.js';
import { writeDocument } from './pdf-write.js';
import { createEncryption, encryptObject } from './pdf-crypt.js';

/** Depth limit matching the rest of the engine, for pathological nesting. */
const MAX_DEPTH = 160;

/**
 * Attributes a page may inherit from a /Pages node above it.
 *
 * These are the whole reason the page tree cannot simply be rearranged: move a
 * page out from under the node that held its /MediaBox and the page silently
 * changes size. Materialising them onto the page first is what makes the tree
 * safe to flatten.
 */
const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

/**
 * Smallest page side a crop may leave, in points.
 *
 * A quarter of an inch. Below this the result is not a page anyone meant to
 * produce, and a zero-area box makes viewers show a blank sheet with no
 * explanation — so a crop that small is refused rather than written.
 */
const MIN_PAGE_SIDE = 18;

/** `[x0, y0, x1, y1]` with the corners the right way round, or null. */
function normaliseCropBox(box) {
  if (!Array.isArray(box) || box.length < 4) return null;
  const nums = box.slice(0, 4).map(Number);
  if (!nums.every(Number.isFinite)) return null;
  const [a, b, c, d] = nums;
  const rect = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  return rect[2] - rect[0] > 0 && rect[3] - rect[1] > 0 ? rect : null;
}

/** Overlap of two rectangles, or null when they do not overlap. */
function intersectBoxes(a, b) {
  const rect = [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  return rect[2] - rect[0] > 0 && rect[3] - rect[1] > 0 ? rect : null;
}

export class DocumentRewriter {
  /**
   * @param {PdfDocument} doc
   */
  constructor(doc) {
    this.doc = doc;
    /** object number -> value */
    this.objects = new Map();
    /** source `num:gen` -> new Ref */
    this.mapping = new Map();
    /**
     * Trailer entries beyond /Root and /Info.
     *
     * Only `/ID` so far, which PDF/A requires and nothing else sets. Kept as
     * a map rather than a parameter to `write` because whatever sets it does
     * so long before anything serialises.
     */
    this.trailerExtras = new Map();
    this.next = 1;
  }

  static async load(bytes) {
    return new DocumentRewriter(await PdfDocument.load(bytes));
  }

  allocate(value = null) {
    const ref = new Ref(this.next, 0);
    this.objects.set(this.next, value);
    this.next += 1;
    return ref;
  }

  /** Replace what an allocated reference points at. */
  put(ref, value) {
    this.objects.set(ref.num, value);
    return ref;
  }

  /** The value behind a reference in the *output* graph. */
  get(ref) {
    return ref instanceof Ref ? this.objects.get(ref.num) : ref;
  }

  /**
   * Copy a value from the source document into the output graph.
   *
   * References are reserved before recursing, so a cycle — a page pointing at
   * its parent pointing back at the page — resolves to the reserved number
   * instead of recursing forever. Real files are full of these.
   */
  async copy(value, depth = 0) {
    if (depth > MAX_DEPTH) return null;

    if (value instanceof Ref) {
      const existing = this.mapping.get(value.key);
      if (existing) return existing;

      const ref = this.allocate(null);
      this.mapping.set(value.key, ref);
      const resolved = await this.doc.get(value);
      this.objects.set(ref.num, await this.copy(resolved, depth + 1));
      return ref;
    }

    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) out.push(await this.copy(item, depth + 1));
      return out;
    }

    if (value instanceof PdfStream) {
      const copied = new PdfStream(await this.copy(value.dict, depth + 1), value.raw);
      copied.imageFilter = value.imageFilter;
      return copied;
    }

    if (value instanceof Map) {
      const out = new Map();
      for (const [key, entry] of value) {
        out.set(key, await this.copy(entry, depth + 1));
      }
      return out;
    }

    // Names, strings, numbers, booleans and null are immutable: share them.
    return value;
  }

  /**
   * Copy the whole reachable document and index its pages.
   *
   * Returns the pages in order, each carrying both the source page record and
   * the output reference, which is what lets a caller say "put this signature
   * on page 3" and have it land in the right object.
   */
  async copyAll({ onProgress } = {}) {
    const sourcePages = await this.doc.pages();

    const catalogRef = this.doc.trailer.get('Root');
    this.catalogRef = await this.copy(catalogRef);
    if (!(this.get(this.catalogRef) instanceof Map)) throw new PdfError('no-catalog');

    // Carry /Info across so author and title survive an edit, unless the
    // caller strips it. Other trailer keys (/Encrypt, /XRefStm, /Prev) are
    // deliberately not copied: they describe the old file's layout.
    const infoRef = this.doc.trailer.get('Info');
    this.infoRef = infoRef ? await this.copy(infoRef) : null;

    this.pages = [];
    for (let index = 0; index < sourcePages.length; index += 1) {
      const source = sourcePages[index];
      const ref = source.ref instanceof Ref ? this.mapping.get(source.ref.key) : null;

      // A page reached only as a direct object inside the tree has no
      // reference of its own to map; copy it and splice it in so it can still
      // be edited rather than silently skipped.
      const outRef = ref ?? (await this.#adoptDirectPage(source));

      this.pages.push({ index, source, ref: outRef, dict: this.get(outRef) });
      onProgress?.(index + 1, sourcePages.length);
    }

    return this.pages;
  }

  /** Give a page that was stored inline its own object number. */
  async #adoptDirectPage(source) {
    const copied = await this.copy(source.dict);
    return this.allocate(copied);
  }

  // -------------------------------------------------------------------------
  // The page tree
  //
  // Adding, removing and reordering pages all go through one flattening step
  // rather than editing the tree where it stands. A real page tree is a
  // balanced structure of /Pages nodes whose /Count must agree at every level,
  // and whose children may inherit /MediaBox, /Resources, /CropBox and /Rotate
  // from any ancestor. Splicing a page out of the middle of that means fixing
  // counts up the whole spine and discovering, later and silently, that a page
  // moved out from under the node holding its size has quietly become Letter.
  //
  // Flattening to a single root with a flat /Kids is legal, is what most
  // producers emit anyway, and reduces every operation here to an array
  // splice. The cost is one pass materialising inherited attributes, which has
  // to happen first and exactly once.
  // -------------------------------------------------------------------------

  /** The catalog's root /Pages node, as a reference. */
  pagesRootRef() {
    const catalog = this.get(this.catalogRef);
    const ref = catalog instanceof Map ? catalog.get('Pages') : null;
    if (!(ref instanceof Ref)) throw new PdfError('no-pages');
    return ref;
  }

  /**
   * Collapse the page tree to one root node holding every page directly.
   *
   * Idempotent: a tree already flat is left alone apart from the /Count, so
   * callers can call it before each operation without accumulating work.
   */
  flattenPageTree() {
    const rootRef = this.pagesRootRef();
    const root = this.get(rootRef);
    if (!(root instanceof Map)) throw new PdfError('no-pages');

    // Materialise first, while the tree that supplies the inherited values is
    // still standing.
    for (const page of this.pages) {
      if (!(page.dict instanceof Map)) continue;
      for (const key of INHERITABLE) {
        if (page.dict.get(key) !== undefined) continue;
        const value = this.pageAttr(page, key);
        if (value !== undefined && value !== null) page.dict.set(key, value);
      }
    }

    // The root keeps its own identity — the catalog points at it, and an
    // outline or a /Dests entry may too — so it is rewritten rather than
    // replaced.
    root.set('Type', name('Pages'));
    root.set('Kids', this.pages.map((page) => page.ref));
    root.set('Count', this.pages.length);
    for (const key of INHERITABLE) root.delete(key);

    for (const page of this.pages) {
      if (page.dict instanceof Map) page.dict.set('Parent', rootRef);
    }

    this.#reindexPages();
    return this.pages;
  }

  /** Put `this.pages` back in step with the root's /Kids. */
  #reindexPages() {
    this.pages.forEach((page, index) => {
      page.index = index;
    });
  }

  /** Rewrite the root's /Kids and /Count from `this.pages`. */
  #syncPageTree() {
    const root = this.get(this.pagesRootRef());
    if (!(root instanceof Map)) return;
    root.set('Kids', this.pages.map((page) => page.ref));
    root.set('Count', this.pages.length);
    this.#reindexPages();
    this.#pruneOrphanedFields();
  }

  /**
   * Drop form fields whose widgets lived on pages that are gone.
   *
   * /AcroForm /Fields is a second path to every widget, independent of the
   * page tree, so removing a page does not remove its fields. Left behind they
   * are written out with a /P pointing at a page no longer in the document —
   * which viewers handle by variously ignoring the field, showing it on page
   * one, or refusing to open the form at all.
   */
  #pruneOrphanedFields() {
    const form = this.acroForm();
    if (!form) return;
    const fields = this.deref(form.get('Fields'));
    if (!Array.isArray(fields)) return;

    const live = new Set(this.pages.map((page) => page.ref?.num));
    const kept = fields.filter((entry) => this.#fieldIsLive(entry, live, 0));
    if (kept.length === fields.length) return;

    if (kept.length) form.set('Fields', kept);
    else this.removeAcroForm();
  }

  /** True while a field still has at least one widget on a surviving page. */
  #fieldIsLive(entry, live, depth) {
    if (depth > 32) return false;
    const field = this.deref(entry);
    if (!(field instanceof Map)) return false;

    const kids = this.deref(field.get('Kids'));
    if (Array.isArray(kids)) {
      const kept = kids.filter((kid) => this.#fieldIsLive(kid, live, depth + 1));
      if (!kept.length) return false;
      field.set('Kids', kept);
      return true;
    }

    // A field with no /P is not itself a widget — a parent node in a field
    // hierarchy, say — and is kept on the strength of its children.
    const page = field.get('P');
    if (!(page instanceof Ref)) return true;
    return live.has(page.num);
  }

  /**
   * Turn a page a quarter at a time.
   *
   * /Rotate is clockwise and must be a multiple of 90; a file carrying 45 or
   * -90 is not rare, so the value is normalised rather than trusted.
   */
  rotatePage(index, degrees) {
    const page = this.pages[index];
    if (!page?.dict) return false;
    const current = Number(this.pageAttr(page, 'Rotate')) || 0;
    const next = (((current + degrees) % 360) + 360) % 360;
    page.dict.set('Rotate', Math.round(next / 90) * 90 % 360);
    return true;
  }

  /**
   * Crop a page to a rectangle, given in PDF user space.
   *
   * ## What this does and does not do
   *
   * It writes `/CropBox`, which is the entry every viewer and every printer
   * obeys: the page displays, prints and exports at the new size. It does
   * **not** delete the content outside the rectangle. That content is still
   * in the file and anyone can recover it by editing the box back out.
   *
   * There is no honest way to make appending remove it — a content stream can
   * only be added to without reparsing it, and even a clip path appended at
   * the end cannot retroactively clip what was drawn before it. So the caller
   * has to say so plainly in the interface rather than let someone crop their
   * address off a scan and send it believing it has gone. That warning is
   * part of this feature, not a caveat to it.
   *
   * `/MediaBox` is narrowed to match when `media` is set. Some printers and
   * older RIPs ignore `/CropBox` and image the whole MediaBox, which prints
   * the crop away again; narrowing both is what makes the crop survive them.
   * It is not the default because it is the more destructive of the two and a
   * MediaBox smaller than the content is the thing a later editor will fight.
   *
   * @param {number} index page position
   * @param {number[]} box `[x0, y0, x1, y1]` in PDF user space
   * @param {{media?: boolean}} options
   */
  cropPage(index, box, { media = false } = {}) {
    const page = this.pages[index];
    if (!page?.dict) return false;

    const wanted = normaliseCropBox(box);
    if (!wanted) return false;

    const mediaBox = normaliseCropBox(this.numericArray(this.pageAttr(page, 'MediaBox')));
    if (!mediaBox) return false;

    // The rectangle arrives in the coordinates of what the user could see,
    // which is already the current crop box. Intersecting with both boxes is
    // what keeps a second crop from re-exposing content the first one hid —
    // a crop that makes the page bigger is not a crop.
    const current = normaliseCropBox(this.numericArray(this.pageAttr(page, 'CropBox')));
    const bounds = current ? intersectBoxes(mediaBox, current) ?? mediaBox : mediaBox;

    const rect = intersectBoxes(bounds, wanted);
    // A rectangle outside the page entirely would leave nothing to display,
    // and a viewer handed an empty /CropBox shows a blank sheet rather than
    // an error. Refusing is the only outcome the user can act on.
    if (!rect) return false;
    if (rect[2] - rect[0] < MIN_PAGE_SIDE || rect[3] - rect[1] < MIN_PAGE_SIDE) return false;

    page.dict.set('CropBox', rect);
    if (media) page.dict.set('MediaBox', rect.slice());

    // /BleedBox, /TrimBox and /ArtBox must stay inside /CropBox. Left at the
    // old full-page values a prepress reader reports the file as broken, and
    // some clip to them — showing the uncropped page after all.
    for (const key of ['BleedBox', 'TrimBox', 'ArtBox']) {
      const existing = normaliseCropBox(this.numericArray(this.pageAttr(page, key)));
      if (!existing) continue;
      const clipped = intersectBoxes(rect, existing);
      if (clipped) page.dict.set(key, clipped);
      else page.dict.delete(key);
    }

    return true;
  }

  /** A page attribute as plain numbers, with any references resolved. */
  numericArray(value) {
    if (!Array.isArray(value)) return null;
    return value.map((entry) => Number(this.deref(entry)));
  }

  /** Remove a page. Refuses to leave the document with none. */
  deletePage(index) {
    if (this.pages.length <= 1) return false;
    if (!this.pages[index]) return false;
    this.flattenPageTree();
    this.pages.splice(index, 1);
    this.#syncPageTree();
    return true;
  }

  /**
   * Copy a page, inserting the copy after it.
   *
   * Content streams and resources are shared by reference rather than cloned:
   * they are immutable from here on, and copying a scanned page's image would
   * double the file size for nothing.
   *
   * Form widgets are the exception and are dropped from the copy. Two widgets
   * for one field, both claiming to be its appearance on different pages, is
   * not a valid AcroForm — viewers disagree about which one wins, and filling
   * the field can update only one of them. Links and other annotations are
   * kept, because they copy harmlessly.
   */
  duplicatePage(index) {
    const page = this.pages[index];
    if (!(page?.dict instanceof Map)) return false;
    this.flattenPageTree();

    const copy = new Map(page.dict);
    const annots = this.deref(copy.get('Annots'));
    if (Array.isArray(annots)) {
      const kept = annots.filter((entry) => {
        const annot = this.deref(entry);
        const subtype = annot instanceof Map ? this.deref(annot.get('Subtype')) : null;
        return subtype?.name !== 'Widget';
      });
      if (kept.length) copy.set('Annots', kept);
      else copy.delete('Annots');
    }

    // The copy keeps the original's source record. It is the same content, so
    // anything that needs to read the original page in order to rewrite this
    // one — redaction above all — has to be able to find it. With `source`
    // null the duplicate was skipped, which for redaction meant the copy
    // quietly kept the content the user had marked for removal on the page it
    // was copied from.
    const ref = this.allocate(copy);
    this.pages.splice(index + 1, 0, { index: index + 1, source: page.source, ref, dict: copy });
    this.#syncPageTree();
    return true;
  }

  /**
   * Insert a blank page at `index`.
   *
   * It takes its size from the page it is inserted before, or the one before
   * that at the end of the document: a blank A4 dropped into a deck of
   * landscape slides is a mistake nobody wants to discover at the printer.
   */
  insertBlankPage(index, { width, height } = {}) {
    this.flattenPageTree();
    const at = Math.max(0, Math.min(index, this.pages.length));
    const neighbour = this.pages[at] ?? this.pages[at - 1] ?? null;

    let box = [0, 0, 595.276, 841.89];
    if (neighbour) {
      const inherited = this.pageAttr(neighbour, 'MediaBox');
      const resolved = Array.isArray(inherited)
        ? inherited.map((n) => Number(this.deref(n)))
        : null;
      if (resolved && resolved.length === 4 && resolved.every(Number.isFinite)) box = resolved;
    }
    if (Number.isFinite(width) && Number.isFinite(height)) box = [0, 0, width, height];

    const dict = new Map([
      ['Type', name('Page')],
      ['Parent', this.pagesRootRef()],
      ['MediaBox', box],
      ['Resources', new Map()],
      ['Contents', this.allocate(new PdfStream(new Map(), new Uint8Array(0)))],
    ]);

    const ref = this.allocate(dict);
    this.pages.splice(at, 0, { index: at, source: null, ref, dict });
    this.#syncPageTree();
    return true;
  }

  /**
   * Keep only the named pages, in the order given.
   *
   * Used by "save this page only"; also the primitive a reordering UI would
   * build on.
   */
  keepPages(order) {
    const wanted = order
      .map((index) => this.pages[index])
      .filter((page) => page && page.dict instanceof Map);
    if (!wanted.length) return false;
    this.flattenPageTree();
    this.pages = wanted;
    this.#syncPageTree();
    return true;
  }

  /**
   * Resolve a value in the *output* graph, following one level of reference.
   *
   * Editing routines work on the copied graph, where everything is already
   * local, so this never needs to touch the source document.
   */
  deref(value) {
    return value instanceof Ref ? this.objects.get(value.num) : value;
  }

  /** Follow a chain of keys through the output graph. */
  lookup(dict, ...keys) {
    let current = this.deref(dict);
    for (const key of keys) {
      if (!(current instanceof Map)) return undefined;
      current = this.deref(current.get(key));
    }
    return current;
  }

  /**
   * A page attribute, falling back to what the page inherited.
   *
   * `/MediaBox`, `/Resources`, `/CropBox` and `/Rotate` are inheritable, and a
   * page that leaves them to an ancestor is common. Reading only the page's
   * own dictionary is how an editor ends up treating a legal-size page as
   * Letter.
   */
  pageAttr(page, key) {
    const own = this.deref(page.dict?.get(key));
    if (own !== undefined && own !== null) return own;

    // A page this rewriter created — an inserted blank, a duplicate — has no
    // source to inherit from, and carries everything it needs on itself.
    if (!page.source) return undefined;

    // The inherited value belongs to the source graph; copy-on-read is not
    // possible synchronously, so resolve it through the mapping instead.
    const inherited = page.source.inherited[key];
    if (inherited === undefined) return undefined;
    if (inherited instanceof Ref) {
      const mapped = this.mapping.get(inherited.key);
      return mapped ? this.objects.get(mapped.num) : undefined;
    }
    return inherited;
  }

  /**
   * Make sure a page owns its own /Resources dictionary.
   *
   * Resources are routinely shared between pages through inheritance or a
   * shared object. Adding a font to a shared dictionary would add it to every
   * page at once — harmless — but adding an *XObject* to one would let page 2
   * reference page 5's signature image, and a later edit removing it would
   * blank both. So the page gets its own copy the first time it is written to.
   */
  ownResources(page) {
    const own = page.dict.get('Resources');
    const direct = this.deref(own);

    if (direct instanceof Map && page.ownsResources) return direct;

    const base = direct instanceof Map ? direct : this.pageAttr(page, 'Resources');
    const copy = base instanceof Map ? new Map(base) : new Map();
    const ref = this.allocate(copy);
    page.dict.set('Resources', ref);
    page.ownsResources = true;
    return copy;
  }

  /** A named sub-dictionary of /Resources, created and owned if absent. */
  resourceCategory(page, category) {
    const resources = this.ownResources(page);
    const existing = this.deref(resources.get(category));
    if (existing instanceof Map && resources.get(category) instanceof Ref) {
      // Shared between pages: take a private copy before adding to it.
      const copy = new Map(existing);
      resources.set(category, copy);
      return copy;
    }
    if (existing instanceof Map) return existing;

    const created = new Map();
    resources.set(category, created);
    return created;
  }

  /**
   * Add a resource under a name that is free on this page.
   *
   * Names must not collide with what the page already uses, or the page's own
   * content would start drawing our signature instead of its logo.
   */
  addResource(page, category, preferredName, value) {
    const dict = this.resourceCategory(page, category);
    let key = preferredName;
    let suffix = 1;
    while (dict.has(key)) {
      key = `${preferredName}_${suffix}`;
      suffix += 1;
    }
    dict.set(key, value);
    return key;
  }

  /**
   * Append a content stream to a page, isolating it from the page's own state.
   *
   * `/Contents` may be one stream or an array of them, and an array is
   * concatenated as though it were a single stream. That is what makes
   * appending possible at all — but it also means the overlay inherits
   * whatever graphics state the page's content left behind: an unbalanced `q`,
   * a live clip path, a non-identity transformation.
   *
   * So the original content is bracketed with its own `q` and `Q` before the
   * overlay is added. A page that leaks *several* unclosed `q` operators can
   * still affect the overlay, which no amount of bracketing can fix without
   * parsing the stream; it is rare enough, and visibly wrong rather than
   * silently wrong, that it is not worth the cost of a full parse here.
   */
  appendContent(page, bytes) {
    const contents = page.dict.get('Contents');
    const parts = [];

    if (contents === undefined || contents === null) {
      // A page with no content at all is legal: a blank sheet.
    } else if (Array.isArray(contents)) {
      parts.push(...contents);
    } else {
      parts.push(contents);
    }

    const open = this.allocate(new PdfStream(new Map(), new Uint8Array([0x71]))); // 'q'
    const close = this.allocate(new PdfStream(new Map(), new Uint8Array([0x51]))); // 'Q'
    const overlay = this.allocate(new PdfStream(new Map(), bytes));

    page.dict.set('Contents', parts.length ? [open, ...parts, close, overlay] : [overlay]);
    return overlay;
  }

  /** The page's /Annots array, created and owned by the page if absent. */
  pageAnnots(page) {
    const existing = this.deref(page.dict.get('Annots'));
    if (Array.isArray(existing)) {
      // Replace a shared reference with the page's own array so that removing
      // an annotation here cannot remove it from another page.
      if (page.dict.get('Annots') instanceof Ref) {
        const copy = [...existing];
        page.dict.set('Annots', copy);
        return copy;
      }
      return existing;
    }
    const created = [];
    page.dict.set('Annots', created);
    return created;
  }

  /** The document's /AcroForm dictionary in the output graph, if it has one. */
  acroForm() {
    const catalog = this.get(this.catalogRef);
    const form = this.deref(catalog?.get('AcroForm'));
    return form instanceof Map ? form : null;
  }

  /** Remove /AcroForm entirely — used after flattening every field. */
  removeAcroForm() {
    const catalog = this.get(this.catalogRef);
    catalog?.delete('AcroForm');
  }

  /**
   * Drop the document's identifying metadata.
   *
   * `/Info` carries author, producer and timestamps, and `/Metadata` carries
   * an XMP packet that usually repeats them plus the editing history. People
   * sending a filled form to a stranger generally do not intend to send their
   * computer's account name with it.
   */
  stripMetadata() {
    this.infoRef = null;
    const catalog = this.get(this.catalogRef);
    if (!catalog) return;
    for (const key of ['Metadata', 'PieceInfo', 'LastModified']) catalog.delete(key);

    for (const page of this.pages ?? []) {
      for (const key of ['Metadata', 'PieceInfo', 'LastModified']) page.dict.delete(key);
    }
  }

  /**
   * Mark the file as this tool's output.
   *
   * Only /Producer is set, and only when metadata was not stripped. No name,
   * no account, no timestamp beyond what the user already had.
   */
  setProducer(producer) {
    if (!this.infoRef) return;
    const info = this.deref(this.infoRef);
    if (info instanceof Map) info.set('Producer', producer);
  }

  /**
   * Serialise the output graph, encrypted.
   *
   * Encryption is a pass over the finished object map rather than something
   * the serialiser does, which keeps `writeDocument` synchronous and
   * unchanged — WebCrypto is promise-based, and threading promises through
   * the writer would have meant rewriting the one piece of this engine that
   * has no reason to change.
   *
   * Always AES-256, revision 6. See the note at the top of `pdf-crypt.js`
   * for why there is no option for the weaker handlers.
   */
  async writeEncrypted({
    userPassword = '',
    ownerPassword = '',
    permissions = {},
    version = '2.0',
  } = {}) {
    const crypt = await createEncryption({ userPassword, ownerPassword, permissions });

    const trailer = new Map([['Root', this.catalogRef]]);
    if (this.infoRef) trailer.set('Info', this.infoRef);

    for (const [num, value] of this.objects) {
      if (value === null || value === undefined) this.objects.delete(num);
    }

    // The /Encrypt dictionary is allocated after the sweep and before the
    // encryption pass: it has to exist in the map to be written, must be
    // reachable from the trailer so the sweep cannot drop it, and must not
    // itself be encrypted.
    const encryptRef = this.allocate(
      new Map([
        ['Filter', name('Standard')],
        ['V', 5],
        ['R', 6],
        ['Length', 256],
        ['CF', new Map([[
          'StdCF',
          new Map([
            ['CFM', name('AESV3')],
            ['AuthEvent', name('DocOpen')],
            ['Length', 32],
          ]),
        ]])],
        ['StmF', name('StdCF')],
        ['StrF', name('StdCF')],
        ['O', new PdfString(crypt.entries.O)],
        ['U', new PdfString(crypt.entries.U)],
        ['OE', new PdfString(crypt.entries.OE)],
        ['UE', new PdfString(crypt.entries.UE)],
        ['Perms', new PdfString(crypt.entries.Perms)],
        ['P', crypt.entries.P],
        ['EncryptMetadata', true],
      ]),
    );

    trailer.set('Encrypt', encryptRef);
    this.#dropUnreachable(trailer);

    // A file identifier. AES-256 does not mix it into the key, but readers
    // expect /ID to be present and some refuse an encrypted file without one.
    const id = new Uint8Array(16);
    globalThis.crypto.getRandomValues(id);
    const idString = new PdfString(id, true);
    trailer.set('ID', [idString, idString]);

    for (const [num, value] of [...this.objects]) {
      if (num === encryptRef.num) continue;
      this.objects.set(num, await encryptObject(crypt.handler, value, num, 0));
    }

    return writeDocument(this.objects, trailer, { version });
  }

  /** Serialise the output graph. */
  write({ version = '1.7' } = {}) {
    const trailer = new Map([['Root', this.catalogRef]]);
    if (this.infoRef) trailer.set('Info', this.infoRef);
    for (const [key, value] of this.trailerExtras ?? []) trailer.set(key, value);

    // Prune slots that were reserved and never filled. A null in the middle of
    // the table is written as a free entry, which is legal, but a dangling
    // reference *to* it is not — so it is better to leave the number as a hole
    // than to emit `null` where a dictionary is expected.
    for (const [num, value] of this.objects) {
      if (value === null || value === undefined) this.objects.delete(num);
    }

    this.#dropUnreachable(trailer);
    return writeDocument(this.objects, trailer, { version });
  }

  /**
   * Drop objects nothing in the trailer can reach any more.
   *
   * Copying only brings across what the catalog reaches, so a freshly copied
   * graph has no garbage in it. Editing creates some: delete a page and its
   * content stream, its images and its fonts are still sitting in the table,
   * referenced by nothing. Without this sweep, removing a scanned page writes
   * a file no smaller than the original — the one outcome a reader is certain
   * to notice, because deleting a page is usually *why* they are here.
   */
  #dropUnreachable(trailer) {
    const live = new Set();
    const queue = [...trailer.values()];

    while (queue.length) {
      const value = queue.pop();
      if (value instanceof Ref) {
        if (live.has(value.num)) continue;
        live.add(value.num);
        queue.push(this.objects.get(value.num));
        continue;
      }
      if (value instanceof PdfStream) {
        queue.push(value.dict);
        continue;
      }
      if (value instanceof Map) {
        for (const entry of value.values()) queue.push(entry);
        continue;
      }
      if (Array.isArray(value)) {
        for (const entry of value) queue.push(entry);
      }
    }

    for (const num of [...this.objects.keys()]) {
      if (!live.has(num)) this.objects.delete(num);
    }
  }
}

export { PdfError, MIN_PAGE_SIDE, normaliseCropBox, intersectBoxes };

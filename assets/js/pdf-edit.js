/**
 * The editing session: what the user has done, and how it becomes a file.
 *
 * ## Why edits are a list rather than a mutated document
 *
 * Every placement the user makes is appended to `placements`, and nothing is
 * written into the PDF until save. That buys three things cheaply:
 *
 *  - **Undo and redo** are a pointer into a list, not a document diff.
 *  - **Saving twice is safe.** Each save rebuilds from the original bytes, so
 *    pressing Download, changing one thing and pressing it again produces a
 *    file with one copy of each edit rather than two.
 *  - **The work can be stored.** A placement is a few numbers and a string;
 *    the whole session fits in IndexedDB, which is what lets an accidental
 *    refresh not destroy twenty minutes of form filling.
 *
 * ## Coordinates
 *
 * Placements are stored in **PDF user space**, converted once at the moment of
 * the click by `pdf-geometry.js`. Storing canvas pixels instead would make
 * every stored edit depend on the zoom level it was made at, so reopening the
 * file at a different zoom would move everything.
 */

import { PdfDocument, PdfError } from './pdf-doc.js';
import { PdfString, toBytes } from './pdf-lex.js';
import { DocumentRewriter } from './pdf-rewrite.js';
import { ContentBuilder, strokePath, alphaState } from './pdf-content.js';
import { drawShape, SHAPE_KINDS } from './pdf-shapes.js';
import { embedRgba, embedJpeg, attachSmask } from './pdf-image-embed.js';
import { analyse } from './pdf-explain.js';
import { extractText, groupLines } from './pdf-text-extract.js';
import { planLineEdit, applyEdits } from './pdf-text-rewrite.js';
import { PdfStream } from './pdf-lex.js';
import { readForm, fillForm, flattenForm } from './pdf-form.js';
import {
  pageGeometry,
  placementMatrix,
  placementSize,
  normaliseBox,
  normaliseRotation,
} from './pdf-geometry.js';
import {
  encodable,
  wrap,
  fontDict,
  resourceName,
  DEFAULT_FACE,
  CAP_HEIGHT_RATIO,
  LINE_HEIGHT_RATIO,
} from './pdf-fonts.js';

export const PRODUCER = 'Client-side PDF editor';

/**
 * Kinds of thing the user can put on a page.
 *
 * The five original kinds are drawn here; the markup, shape and fill-and-sign
 * kinds are drawn by `pdf-shapes.js` and are merged in rather than listed
 * twice, so adding a tool there cannot be forgotten here.
 */
export const PLACEMENT_KINDS = new Set([
  'text',
  'image',
  'whiteout',
  'ink',
  'check',
  ...SHAPE_KINDS,
]);

/** Structural operations a stored snapshot is allowed to carry. */
export const PAGE_OPS = new Set(['rotate', 'insert', 'delete', 'duplicate', 'extract', 'reorder']);

let nextId = 1;

export class EditSession {
  /**
   * @param {Uint8Array} bytes the original file, kept for every save
   */
  constructor(bytes, { doc, pages, report, form }) {
    this.original = bytes;
    this.doc = doc;
    this.pageInfo = pages;
    this.report = report;
    this.form = form;

    /** Field id -> value, for AcroForm filling. */
    this.fieldValues = {};
    /** pageIndex -> { lineId -> newText }, for in-place text editing. */
    this.textEdits = {};
    /** pageIndex -> extracted lines, loaded on demand. */
    this.textCache = new Map();
    /** Things placed on pages, in the order they were added. */
    this.placements = [];
    /**
     * Structural changes to the page tree, in the order they were made.
     *
     * Kept as a replayable list for the same reason placements are: every
     * save rebuilds from the original bytes, so the operations have to be
     * reapplied rather than accumulated into a working document. It also
     * means page changes survive into the stored snapshot and come back after
     * a refresh along with everything else.
     */
    this.pageOps = [];
    /** Undo stack of inverse operations. */
    this.history = [];
    this.future = [];
  }

  static async open(bytes) {
    const doc = await PdfDocument.load(bytes);
    const report = await analyse(doc);

    // A rewriter is needed to read the form, because field and widget
    // dictionaries are only addressable once copied into a local graph.
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    const form = readForm(rewriter);

    const pages = [];
    for (const page of rewriter.pages) {
      const geometry = pageGeometry({
        mediaBox: normaliseBox(numbers(rewriter, rewriter.pageAttr(page, 'MediaBox'))),
        cropBox: rewriter.pageAttr(page, 'CropBox')
          ? normaliseBox(numbers(rewriter, rewriter.pageAttr(page, 'CropBox')))
          : null,
        rotate: normaliseRotation(Number(rewriter.pageAttr(page, 'Rotate')) || 0),
      });
      pages.push({ index: page.index, geometry });
    }

    return new EditSession(bytes, { doc, pages, report, form });
  }

  get pageCount() {
    return this.pageInfo.length;
  }

  geometryFor(pageIndex) {
    return this.pageInfo[pageIndex]?.geometry ?? null;
  }

  /** True when the document has fields worth showing a form panel for. */
  get hasForm() {
    return this.form.hasForm;
  }

  /**
   * Why the document cannot be text-edited, if it cannot.
   *
   * Returned as a code rather than a sentence so the UI can translate it.
   */
  get verdict() {
    return this.report.verdict;
  }

  // -------------------------------------------------------------------------
  // Editing
  // -------------------------------------------------------------------------

  /**
   * Add something to a page.
   *
   * `rect` is in PDF user space with y upwards, as the geometry module
   * produces. Text is checked for encodability here rather than at save time,
   * so the user is told immediately instead of after filling in a whole form.
   */
  place(placement) {
    if (!PLACEMENT_KINDS.has(placement.kind)) {
      throw new Error(`place: unknown kind ${placement.kind}`);
    }
    // Every kind that carries wording is checked here rather than at save,
    // so an unwritable script is reported on the keystroke that introduced it
    // instead of after a whole form has been filled in.
    for (const wording of wordingOf(placement)) {
      const check = encodable(wording);
      if (!check.ok) {
        const error = new PdfError('unsupported-script');
        error.script = check.script;
        error.characters = check.missing;
        throw error;
      }
    }

    const pageIndex = Number(placement.pageIndex) || 0;
    const entry = {
      id: `p${nextId++}`,
      pageIndex,
      /**
       * The page rotation this mark was made under.
       *
       * Drawing routines are uprighted for the reader, which means the matrix
       * depends on /Rotate — so if the page is turned afterwards and the
       * current rotation is used, every mark already on it silently spins
       * relative to the content it was annotating. Remembering the rotation at
       * the moment of placement is what keeps a mark glued to the words under
       * it, while a mark made after the turn is uprighted for the new view.
       */
      rotation: this.geometryFor(pageIndex)?.rotation ?? 0,
      ...placement,
    };
    this.placements.push(entry);
    this.history.push({ undo: () => this.#removeById(entry.id), redo: () => this.placements.push(entry) });
    this.future.length = 0;
    return entry;
  }

  update(id, patch) {
    const entry = this.placements.find((p) => p.id === id);
    if (!entry) return null;

    // Retyping a box is the other way unwritable text gets in, so the patch
    // is checked exactly as a new placement is.
    for (const wording of wordingOf(patch)) {
      const check = encodable(wording);
      if (!check.ok) {
        const error = new PdfError('unsupported-script');
        error.script = check.script;
        error.characters = check.missing;
        throw error;
      }
    }

    // Record only the keys this patch touches, and which of them did not
    // exist before.
    //
    // `Object.assign(entry, {...entry})` cannot undo an update that *added* a
    // key: assigning the old snapshot back restores the values it held but
    // leaves the new key in place, so undoing a colour applied to a shape that
    // never had one leaves the colour behind. The absent list is what makes
    // undo return the object to its actual previous shape rather than an
    // approximation of it.
    const before = {};
    const absent = [];
    for (const key of Object.keys(patch)) {
      if (Object.hasOwn(entry, key)) before[key] = entry[key];
      else absent.push(key);
    }

    Object.assign(entry, patch);
    this.history.push({
      undo: () => {
        Object.assign(entry, before);
        for (const key of absent) delete entry[key];
      },
      redo: () => Object.assign(entry, patch),
    });
    this.future.length = 0;
    return entry;
  }

  remove(id) {
    const index = this.placements.findIndex((p) => p.id === id);
    if (index < 0) return false;
    const [entry] = this.placements.splice(index, 1);
    this.history.push({
      undo: () => this.placements.splice(index, 0, entry),
      redo: () => this.#removeById(entry.id),
    });
    this.future.length = 0;
    return true;
  }

  #removeById(id) {
    const index = this.placements.findIndex((p) => p.id === id);
    if (index >= 0) this.placements.splice(index, 1);
  }

  /**
   * Group everything `body` does into a single undo step.
   *
   * One gesture should be one undo. Highlighting a paragraph can mean eight
   * placements, because the text extractor hands back fragments rather than
   * whole lines — and without this, undoing that highlight removes an eighth
   * of it and leaves the rest, which reads as the editor being broken rather
   * than as a granularity choice.
   *
   * The entries are replaced with one that reverses them in the opposite
   * order, which is the only order that is correct when the operations are
   * not independent.
   */
  batch(body) {
    const mark = this.history.length;
    const result = body();
    const steps = this.history.splice(mark);
    if (steps.length > 1) {
      this.history.push({
        undo: () => {
          for (let i = steps.length - 1; i >= 0; i -= 1) steps[i].undo();
        },
        redo: () => {
          for (const step of steps) step.redo();
        },
      });
    } else if (steps.length === 1) {
      this.history.push(steps[0]);
    }
    this.future.length = 0;
    return result;
  }

  /**
   * Drop the last `count` history entries without applying them.
   *
   * For edits that turn out never to have happened. The interface creates a
   * text box the moment the page is clicked, because the user has to be able
   * to see where they are typing — but a box abandoned empty is not an edit,
   * and it is removed again. Without this, both halves of that round trip sit
   * in the history and undo restores an invisible empty box.
   *
   * Deliberately narrow: it cannot be used to rewrite history, only to forget
   * the tail of it, and only for operations the caller has already reversed.
   */
  forgetLast(count = 1) {
    for (let i = 0; i < count && this.history.length; i += 1) this.history.pop();
    this.future.length = 0;
  }

  setField(id, value) {
    const before = this.fieldValues[id];
    if (before === value) return;
    this.fieldValues[id] = value;
    this.history.push({
      undo: () => {
        if (before === undefined) delete this.fieldValues[id];
        else this.fieldValues[id] = before;
      },
      redo: () => {
        this.fieldValues[id] = value;
      },
    });
    this.future.length = 0;
  }

  get canUndo() {
    return this.history.length > 0;
  }

  get canRedo() {
    return this.future.length > 0;
  }

  undo() {
    const step = this.history.pop();
    if (!step) return false;
    step.undo();
    this.future.push(step);
    return true;
  }

  redo() {
    const step = this.future.pop();
    if (!step) return false;
    step.redo();
    this.history.push(step);
    return true;
  }

  get dirty() {
    return (
      this.placements.length > 0 ||
      Object.keys(this.fieldValues).length > 0 ||
      this.textEditCount > 0 ||
      this.pageOps.length > 0
    );
  }

  // -------------------------------------------------------------------------
  // Page structure
  // -------------------------------------------------------------------------

  /**
   * Rotate, insert, delete, duplicate or extract a page.
   *
   * Three things have to move together or the document and the edits stop
   * agreeing about which page is which: the operation list, the geometry this
   * session answers `geometryFor` from, and the page index on every placement
   * and text edit. Doing them in one place is what stops a signature ending up
   * on the page after the one it was put on.
   *
   * Returns the rebuilt document bytes, because the viewer is showing the old
   * structure and has to be reopened on the new one — there is no way to add a
   * page to a rendered document without re-rendering it.
   */
  async pageCommand(kind, index, options = {}) {
    const at = Number(index) || 0;

    // Reordering addresses the whole document rather than one page, so it is
    // validated as a permutation instead of as a position. A partial or
    // repeated order would quietly drop pages.
    if (kind === 'reorder') {
      const order = Array.isArray(options.order) ? options.order.map(Number) : [];
      const valid =
        order.length === this.pageCount &&
        order.every((n) => Number.isInteger(n) && n >= 0 && n < this.pageCount) &&
        new Set(order).size === order.length;
      if (!valid) return null;
      // Nothing to do, and recording it would put a no-op in the history.
      if (order.every((n, i) => n === i)) return null;
      options = { ...options, order };
    } else {
      // Insertion addresses the gaps between pages, so one past the last page
      // is a valid position — it is how a page is added at the end.
      const limit = kind === 'insert' ? this.pageCount : this.pageCount - 1;
      if (at < 0 || at > limit) return null;
      if (kind === 'delete' && this.pageCount <= 1) {
        throw new PdfError('last-page');
      }
    }

    const op = { kind, index: at, ...options };
    this.pageOps.push(op);

    const before = {
      placements: this.placements.map((p) => ({ ...p })),
      textEdits: structuredClone(this.textEdits),
      pageInfo: this.pageInfo,
    };

    this.#remapEdits(op);
    const rebuilt = await this.#rebuildStructure();
    this.pageInfo = rebuilt.pages;

    this.history.push({
      undo: () => {
        this.pageOps.pop();
        this.placements = before.placements;
        this.textEdits = before.textEdits;
        this.pageInfo = before.pageInfo;
      },
      redo: () => {
        this.pageOps.push(op);
        this.#remapEdits(op);
      },
    });
    this.future.length = 0;

    return rebuilt.bytes;
  }

  /**
   * Move placements and text edits to the pages they are now on.
   *
   * A duplicated page takes a copy of what was placed on it — that is what
   * "duplicate" means to the person who pressed it — while a deleted page
   * takes its placements with it.
   */
  #remapEdits(op) {
    const shift = (fromIndex, delta) => {
      for (const placement of this.placements) {
        if (placement.pageIndex >= fromIndex) placement.pageIndex += delta;
      }
      const moved = {};
      for (const [key, value] of Object.entries(this.textEdits)) {
        const page = Number(key);
        moved[page >= fromIndex ? page + delta : page] = value;
      }
      this.textEdits = moved;
    };

    switch (op.kind) {
      case 'delete':
        this.placements = this.placements.filter((p) => p.pageIndex !== op.index);
        delete this.textEdits[op.index];
        shift(op.index + 1, -1);
        break;

      case 'insert':
        shift(op.index, 1);
        break;

      case 'duplicate': {
        const copied = this.placements
          .filter((p) => p.pageIndex === op.index)
          .map((p) => ({ ...p, id: `p${nextId++}`, pageIndex: op.index + 1 }));
        shift(op.index + 1, 1);
        this.placements.push(...copied);
        break;
      }

      case 'extract': {
        this.placements = this.placements.filter((p) => p.pageIndex === op.index);
        for (const placement of this.placements) placement.pageIndex = 0;
        const keptEdits = this.textEdits[op.index];
        this.textEdits = keptEdits ? { 0: keptEdits } : {};
        break;
      }

      case 'reorder': {
        // `order[newIndex] = oldIndex`, so the inverse is what the edits need.
        const toNew = new Map(op.order.map((oldIndex, newIndex) => [oldIndex, newIndex]));
        for (const placement of this.placements) {
          placement.pageIndex = toNew.get(placement.pageIndex) ?? placement.pageIndex;
        }
        const moved = {};
        for (const [key, value] of Object.entries(this.textEdits)) {
          const page = Number(key);
          moved[toNew.get(page) ?? page] = value;
        }
        this.textEdits = moved;
        break;
      }

      case 'rotate':
      default:
        break;
    }
  }

  /** Replay the page operations onto a rewriter. */
  applyPageOps(rewriter) {
    for (const op of this.pageOps) {
      switch (op.kind) {
        case 'rotate':
          rewriter.rotatePage(op.index, Number(op.degrees) || 90);
          break;
        case 'delete':
          rewriter.deletePage(op.index);
          break;
        case 'duplicate':
          rewriter.duplicatePage(op.index);
          break;
        case 'insert':
          rewriter.insertBlankPage(op.index, op);
          break;
        case 'extract':
          rewriter.keepPages([op.index]);
          break;
        case 'reorder':
          rewriter.keepPages(op.order);
          break;
        default:
          break;
      }
    }
    return rewriter.pages;
  }

  /**
   * The document as its structure now stands, without the overlays.
   *
   * Placements and field values are deliberately left out: they are drawn by
   * the interface over the rendered page, and writing them in here would show
   * every mark twice.
   */
  async #rebuildStructure() {
    const doc = await PdfDocument.load(this.original);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    this.applyPageOps(rewriter);

    const pages = rewriter.pages.map((page) => ({
      index: page.index,
      geometry: pageGeometry({
        mediaBox: normaliseBox(numbers(rewriter, rewriter.pageAttr(page, 'MediaBox'))),
        cropBox: rewriter.pageAttr(page, 'CropBox')
          ? normaliseBox(numbers(rewriter, rewriter.pageAttr(page, 'CropBox')))
          : null,
        rotate: normaliseRotation(Number(rewriter.pageAttr(page, 'Rotate')) || 0),
      }),
    }));

    return { bytes: rewriter.write(), pages };
  }

  /**
   * The document as it should currently *look*, for the renderer.
   *
   * Structure and the document's own retyped text, but not the overlays —
   * placements are drawn over the page by the interface, and writing them in
   * here would show every mark twice.
   *
   * This exists because a text edit changes bytes the renderer has already
   * parsed. Without it the page kept showing the original wording and the
   * change only appeared in the downloaded file, which reads as the edit
   * having silently failed.
   */
  async previewBytes() {
    if (!this.pageOps.length && this.textEditCount === 0) return this.original;

    const doc = await PdfDocument.load(this.original);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    this.applyPageOps(rewriter);

    for (const [pageIndex, edits] of Object.entries(this.textEdits)) {
      await this.#applyTextEdits(rewriter, Number(pageIndex), edits);
    }
    return rewriter.write();
  }

  /** The current structure as bytes, for reopening the viewer. */
  async structureBytes() {
    if (!this.pageOps.length) return this.original;
    return (await this.#rebuildStructure()).bytes;
  }

  /**
   * Re-derive the page geometry from the stored operations.
   *
   * `restore` is synchronous because the interface calls it while putting a
   * screen back together, but replaying page operations means reparsing the
   * document. So a snapshot that carried any is finished off here, and the
   * caller reopens the viewer on the bytes this returns.
   */
  async refreshStructure() {
    if (!this.pageOps.length) return this.original;
    const rebuilt = await this.#rebuildStructure();
    this.pageInfo = rebuilt.pages;
    return rebuilt.bytes;
  }

  /** A serialisable snapshot, for keeping work across a refresh. */
  snapshot() {
    return {
      fieldValues: { ...this.fieldValues },
      placements: this.placements.map((p) => ({ ...p })),
      textEdits: structuredClone(this.textEdits),
      pageOps: this.pageOps.map((op) => ({ ...op })),
    };
  }

  restore(snapshot) {
    if (!snapshot) return;
    this.fieldValues = { ...(snapshot.fieldValues ?? {}) };
    this.placements = (snapshot.placements ?? []).filter((p) => PLACEMENT_KINDS.has(p.kind));
    this.textEdits = snapshot.textEdits && typeof snapshot.textEdits === 'object' ? snapshot.textEdits : {};
    this.pageOps = (snapshot.pageOps ?? []).filter((op) => PAGE_OPS.has(op?.kind));
    this.history.length = 0;
    this.future.length = 0;

    // Move the counter past everything restored.
    //
    // `nextId` is module state that starts at 1 on every page load, while the
    // snapshot carries ids minted before the reload. Without this the first
    // new placement is handed an id a restored one already holds, and since
    // `update` and `remove` match by id and take the first hit, editing or
    // deleting the new object silently changes the old one instead. The whole
    // point of restoring work is not to lose it, so this is the one place that
    // must not be approximate.
    for (const placement of this.placements) {
      const match = /^p(\d+)$/.exec(String(placement.id ?? ''));
      if (match) nextId = Math.max(nextId, Number(match[1]) + 1);
    }
  }


  // -------------------------------------------------------------------------
  // Editing text that is already in the document
  // -------------------------------------------------------------------------

  /**
   * The editable lines of text on a page.
   *
   * Extracted on demand and cached: running the text state machine over a
   * content stream is not free, and a 200-page document would otherwise pay
   * for every page at open time to show the user one.
   */
  async textLines(pageIndex) {
    if (this.textCache.has(pageIndex)) return this.textCache.get(pageIndex);

    const pages = await this.doc.pages();
    const page = pages[pageIndex];
    if (!page) return [];

    let lines = [];
    try {
      const { runs } = await extractText(this.doc, page);
      lines = groupLines(runs);
    } catch {
      // A page whose content cannot be parsed simply offers no text editing,
      // rather than breaking the document for every other feature.
      lines = [];
    }

    this.textCache.set(pageIndex, lines);
    return lines;
  }

  /** The text currently showing for a line, edit included. */
  textOf(pageIndex, lineId, originalText) {
    return this.textEdits[pageIndex]?.[lineId] ?? originalText;
  }

  /**
   * Change a line of the document's own text.
   *
   * Validated immediately against the line's real font, so an edit that the
   * file cannot render is refused while the user is still looking at it
   * rather than at save time.
   */
  editText(pageIndex, line, newText) {
    const plan = planLineEdit(line, newText);
    if (!plan.ok) {
      const error = new PdfError(plan.reason);
      error.characters = plan.missing ?? [];
      throw error;
    }

    const before = this.textEdits[pageIndex]?.[line.id];
    const bucket = (this.textEdits[pageIndex] ??= {});
    bucket[line.id] = newText;

    this.history.push({
      undo: () => {
        if (before === undefined) delete bucket[line.id];
        else bucket[line.id] = before;
      },
      redo: () => {
        bucket[line.id] = newText;
      },
    });
    this.future.length = 0;
    return plan;
  }

  /** Drop an in-place text edit, restoring the original wording. */
  revertText(pageIndex, lineId) {
    const bucket = this.textEdits[pageIndex];
    if (!bucket || !(lineId in bucket)) return false;
    const before = bucket[lineId];
    delete bucket[lineId];
    this.history.push({
      undo: () => {
        bucket[lineId] = before;
      },
      redo: () => {
        delete bucket[lineId];
      },
    });
    this.future.length = 0;
    return true;
  }

  get textEditCount() {
    return Object.values(this.textEdits).reduce((sum, b) => sum + Object.keys(b).length, 0);
  }

  /**
   * Rewrite a page's own content stream with the accepted text edits.
   *
   * The spliced bytes replace `/Contents` entirely. That is safe because they
   * came from concatenating those same streams: the specification interprets
   * an array of content streams exactly as though it were one, so collapsing
   * them changes nothing about how the page renders.
   */
  async #applyTextEdits(rewriter, pageIndex, edits) {
    const sourcePages = await this.doc.pages();
    const sourcePage = sourcePages[pageIndex];
    const outPage = rewriter.pages[pageIndex];
    if (!sourcePage || !outPage) return 0;

    const { runs, tokens, content } = await extractText(this.doc, sourcePage);
    const lines = groupLines(runs);

    const spliced = [];
    let applied = 0;

    for (const [lineId, newText] of Object.entries(edits)) {
      const line = lines.find((l) => l.id === lineId);
      if (!line) continue;
      const plan = planLineEdit(line, newText);
      if (!plan.ok) continue;
      spliced.push(...plan.edits);
      applied += 1;
    }

    if (!spliced.length) return 0;

    const bytes = applyEdits(content, tokens, spliced);
    outPage.dict.set('Contents', rewriter.allocate(new PdfStream(new Map(), bytes)));
    outPage.rewritten = true;
    return applied;
  }

  // -------------------------------------------------------------------------
  // Saving
  // -------------------------------------------------------------------------

  /**
   * Produce the edited file.
   *
   * Rebuilt from the original bytes every time, so this is safe to call more
   * than once and the result never accumulates.
   *
   * @param {{flatten?: boolean, stripMetadata?: boolean, onProgress?: Function}} options
   */
  async save({ flatten = true, stripMetadata = true, onProgress } = {}) {
    const doc = await PdfDocument.load(this.original);
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll({ onProgress });

    // Structure first: everything below addresses pages by index, and those
    // indices are the ones this session has been handing out since the last
    // page was added or removed.
    this.applyPageOps(rewriter);

    const summary = {
      bytesBefore: this.original.length,
      bytesAfter: 0,
      pagesTouched: new Set(),
      fieldsFilled: 0,
      fieldsRejected: [],
      placements: this.placements.length,
      textEdits: 0,
      flattened: 0,
      metadataRemoved: false,
    };

    // The document's own text first: it rewrites /Contents wholesale, so it
    // has to happen before anything is appended to the page.
    for (const [pageIndex, edits] of Object.entries(this.textEdits)) {
      const index = Number(pageIndex);
      const applied = await this.#applyTextEdits(rewriter, index, edits);
      if (applied) {
        summary.textEdits += applied;
        summary.pagesTouched.add(index);
      }
    }

    // Fields next: flattening has to happen after the values are written, or
    // it would draw the empty appearances.
    const form = readForm(rewriter);
    if (form.hasForm && Object.keys(this.fieldValues).length) {
      const { written, rejected } = fillForm(rewriter, form, this.fieldValues);
      summary.fieldsFilled = written.length;
      summary.fieldsRejected = rejected.map((r) => ({
        name: r.field.label || r.field.name,
        reason: r.reason,
        script: r.script,
        characters: r.characters,
        limit: r.limit,
      }));
      for (const entry of written) summary.pagesTouched.add(entry.field.pageIndex);
    }

    // Placements, grouped per page so each page's overlay is one stream.
    const byPage = new Map();
    for (const placement of this.placements) {
      if (!byPage.has(placement.pageIndex)) byPage.set(placement.pageIndex, []);
      byPage.get(placement.pageIndex).push(placement);
    }

    for (const [pageIndex, list] of byPage) {
      const page = rewriter.pages[pageIndex];
      const geometry = this.geometryFor(pageIndex);
      if (!page || !geometry) continue;

      await this.#drawPage(rewriter, page, geometry, list);
      summary.pagesTouched.add(pageIndex);
    }

    if (form.hasForm && flatten) {
      const flat = flattenForm(rewriter, form);
      summary.flattened = flat.drawn;
      // Flattening rewrites every page that had a widget on it.
      for (const field of form.fields) {
        for (const widget of field.widgets) summary.pagesTouched.add(widget.pageIndex);
      }
    }

    if (stripMetadata) {
      rewriter.stripMetadata();
      summary.metadataRemoved = true;
    } else {
      rewriter.setProducer(producerString());
    }

    const bytes = rewriter.write();
    summary.bytesAfter = bytes.length;
    summary.pagesTouched = [...summary.pagesTouched].sort((a, b) => a - b);

    return { bytes, summary };
  }

  /** Emit one overlay content stream for everything placed on a page. */
  async #drawPage(rewriter, page, geometry, list) {
    const builder = new ContentBuilder();
    const images = [];

    for (const placement of list) {
      const rect = {
        x: placement.x,
        y: placement.y,
        width: placement.width,
        height: placement.height,
      };

      builder.save();
      // One matrix handles both the page's rotation and the offset, so each
      // drawing routine below works in plain upright coordinates from (0,0).
      //
      // The rotation used is the one the mark was made under, not the page's
      // current one: see the note on `rotation` in `place`.
      const asDrawn =
        placement.rotation === undefined || placement.rotation === geometry.rotation
          ? geometry
          : { ...geometry, rotation: normaliseRotation(placement.rotation) };
      builder.transform(placementMatrix(asDrawn, rect));
      const box = placementSize(asDrawn, rect);

      switch (placement.kind) {
        case 'whiteout':
          builder.fillColor(placement.color ?? '#ffffff').rect(0, 0, box.width, box.height).fill();
          break;

        case 'text':
          drawText(builder, placement, box);
          break;

        case 'check':
          drawCheck(builder, placement, box);
          break;

        case 'ink':
          drawInk(builder, placement, box);
          break;

        case 'image': {
          const embedded = await embedImage(rewriter, placement);
          if (embedded) {
            const key = rewriter.addResource(page, 'XObject', 'EdImg', rewriter.allocate(embedded));
            builder.image(key, 0, 0, box.width, box.height);
            images.push(key);
          }
          break;
        }

        default:
          // Markup, shapes, fill-and-sign marks, stamps, notes and tables.
          drawShape(builder, placement, box);
          break;
      }

      builder.restore();
    }

    // Fonts are added after drawing, because the builder records which faces
    // the text actually used rather than every face offered in the UI.
    for (const face of builder.fonts) {
      rewriter.addResource(page, 'Font', resourceKeyFor(face), rewriter.allocate(fontFor(face)));
    }
    for (const state of builder.states) {
      rewriter.addResource(page, 'ExtGState', state, rewriter.allocate(alphaFor(state)));
    }

    rewriter.appendContent(page, builder.wrappedBytes());
    return images;
  }
}

/**
 * Every piece of wording a placement will write onto the page.
 *
 * A plain text box has one string; a table has one per cell. Returning a list
 * rather than a concatenation keeps the error's `characters` pointing at the
 * real offender instead of at a joined blob.
 */
function wordingOf(placement) {
  const out = [];
  if (typeof placement.text === 'string' && placement.text) out.push(placement.text);
  if (Array.isArray(placement.cells)) {
    for (const cell of placement.cells) {
      if (typeof cell === 'string' && cell) out.push(cell);
    }
  }
  return out;
}

/** Resolve an array of possibly-indirect numbers in the output graph. */
function numbers(rewriter, value) {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => Number(rewriter.deref(entry)));
}

function drawText(builder, placement, box) {
  const face = placement.face ?? DEFAULT_FACE;
  const size = Number(placement.size) || 12;
  const lines = wrap(placement.text ?? '', face, size, box.width || 0);

  // The first baseline sits a cap height below the top of the box, so the text
  // starts where the user saw the box's top edge rather than one line below it.
  const first = box.height - size * CAP_HEIGHT_RATIO;

  builder.text(lines, {
    x: 0,
    y: first,
    face,
    size,
    color: placement.color ?? '#000000',
    align: placement.align ?? 'left',
    width: box.width,
    lineHeight: placement.lineHeight ?? LINE_HEIGHT_RATIO,
  });
}

/** A tick for a scanned form that has no real checkbox to set. */
function drawCheck(builder, placement, box) {
  const s = Math.min(box.width, box.height);
  const cx = box.width / 2;
  const cy = box.height / 2;
  builder
    .strokeColor(placement.color ?? '#1a1a1a')
    .lineWidth(Math.max(0.8, s * 0.13))
    .lineCap(1)
    .lineJoin(1)
    .moveTo(cx - s * 0.3, cy + s * 0.03)
    .lineTo(cx - s * 0.08, cy - s * 0.24)
    .lineTo(cx + s * 0.32, cy + s * 0.26)
    .stroke();
}

/**
 * Freehand ink, stored as normalised points so it survives resizing.
 *
 * Points arrive in the 0..1 range relative to the stroke's own box, which is
 * what lets a signature be dragged larger without re-sampling the path.
 */
function drawInk(builder, placement, box) {
  const strokes = Array.isArray(placement.strokes) ? placement.strokes : [];
  if (!strokes.length) return;

  builder
    .strokeColor(placement.color ?? '#101010')
    .lineWidth(Math.max(0.4, (Number(placement.width) || 0.012) * Math.min(box.width, box.height)))
    .lineCap(1)
    .lineJoin(1);

  for (const stroke of strokes) {
    const points = (Array.isArray(stroke) ? stroke : []).map((p) => ({
      x: p.x * box.width,
      y: p.y * box.height,
    }));
    if (!points.length) continue;
    strokePath(builder, points);
    builder.stroke();
  }
}

/** Build an image XObject from whatever the UI captured. */
async function embedImage(rewriter, placement) {
  if (placement.jpeg) {
    return embedJpeg(placement.jpeg, {
      width: placement.pixelWidth,
      height: placement.pixelHeight,
      grayscale: Boolean(placement.grayscale),
    });
  }
  if (placement.bitmap) {
    const { image, smask, empty } = await embedRgba(placement.bitmap);
    if (empty) return null;
    return attachSmask(rewriter, image, smask);
  }
  return null;
}

const fontFor = (face) => fontDict(face);
const resourceKeyFor = (face) => resourceName(face);

/**
 * Resolve an /ExtGState name back to the alpha it encodes.
 *
 * The builder records state names rather than values, so the convention
 * `GS<percent>` is what carries the number from the drawing code to here.
 */
const alphaFor = (stateName) => {
  const match = /^GS(\d+)$/.exec(stateName);
  return alphaState(match ? Number(match[1]) / 100 : 1);
};

/** /Producer as a PDF string, which is what the serialiser expects. */
function producerString() {
  return new PdfString(toBytes(PRODUCER), false);
}

export { PdfError };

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
import {
  DocumentRewriter,
  MIN_PAGE_SIDE,
  normaliseCropBox,
  intersectBoxes,
} from './pdf-rewrite.js';
import { ContentBuilder, strokePath, alphaState } from './pdf-content.js';
import { drawShape, SHAPE_KINDS } from './pdf-shapes.js';
import { embedRgba, embedJpeg, attachSmask } from './pdf-image-embed.js';
import { analyse } from './pdf-explain.js';
import { decorate } from './pdf-decorate.js';
import { applyPageRedactions, planPageRedactions } from './pdf-redact.js';
import { extractText, groupLines } from './pdf-text-extract.js';
import { planLineEdit, applyEdits, applySplices, operand } from './pdf-text-rewrite.js';
import { extractImages, planImageRemovals, orphanedImageNames } from './pdf-image-extract.js';
import { PdfStream } from './pdf-lex.js';
import { readForm, fillForm, flattenForm, addField, CREATABLE_KINDS } from './pdf-form.js';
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
  listLayout,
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

/**
 * Structural operations a stored snapshot is allowed to carry.
 *
 * `extract` keeps one page and `keep` keeps a set of them, so the first is a
 * special case of the second. Both are listed because snapshots written by
 * earlier releases carry `extract`, and a stored session that silently lost
 * its page operations would reopen as the wrong document.
 */
export const PAGE_OPS = new Set([
  'rotate',
  'insert',
  'delete',
  'duplicate',
  'extract',
  'keep',
  'reorder',
  'crop',
]);

/**
 * Slack allowed before a crop counts as changing the page, in points.
 *
 * A drag that lands a hundredth of a point inside the page edge is a drag
 * meant to select the whole page, and recording it would give the user an
 * undo step for a document that looks identical.
 */
const CROP_EPSILON = 0.5;

/**
 * Smallest side a created form field may have, in points.
 *
 * Matches `pdf-form.js`. Below this a field cannot be hit with a mouse, let
 * alone a finger, and a zero-height one is invisible — so it is refused at
 * the point the user draws it rather than silently written and never found.
 */
const MIN_FIELD_SIDE = 8;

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
    /** pageIndex -> Set of image ids the user has deleted. */
    this.imageRemovals = {};
    /** pageIndex -> located images, loaded on demand. */
    this.imageCache = new Map();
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
    /**
     * Document-wide decorations: page numbers and a watermark.
     *
     * Kept apart from `placements` because they are a rule rather than a
     * mark. "Bottom centre, 11pt, from page 3" produces forty numbers in a
     * forty-page document, and the user wants to edit the rule, not the
     * forty — nor to have forty objects appear in their way when selecting.
     * See `pdf-decorate.js`.
     */
    this.decorations = { numbering: null, watermark: null };
    /**
     * The password the original bytes were opened with.
     *
     * Every save and every preview reparses `this.original`, so the password
     * has to be kept for the life of the session — without it the document
     * opens once and then fails on the first page command. It is held in
     * memory only and is never put in the stored snapshot.
     */
    this.password = '';
    /** How the file was encrypted when it arrived, or null. */
    this.sourceEncryption = null;
    /**
     * Encryption to apply on save: `null` writes an unprotected file.
     *
     * Deliberately not defaulted from `sourceEncryption`. Re-protecting a
     * file with a password the user has not re-entered would mean handing
     * back something they cannot open, and silently carrying the original
     * protection across would make "unlock" impossible.
     */
    this.encryption = null;
    /**
     * Areas to take the content out of, as `{id, pageIndex, x, y, width,
     * height}` in PDF user space.
     *
     * Kept apart from `placements` because a redaction is not a mark on the
     * page — it is an instruction to remove what is under it. Storing it as a
     * placement would make it draggable and selectable, which is wrong for
     * something destructive, and would put it in the same list as the
     * whiteout rectangles it must never be confused with.
     */
    this.redactions = [];
    /**
     * Fields to add to the document, as `{id, pageIndex, kind, rect, ...}`.
     *
     * A list replayed at save time, like the page operations — not objects
     * written into the document as they are drawn. A form field is structure
     * rather than a mark, so there is nothing for the overlay to own, and
     * rebuilding from the original on every save is what keeps two saves from
     * producing two copies of every field.
     */
    this.newFields = [];
    /** Undo stack of inverse operations. */
    this.history = [];
    this.future = [];
  }

  /**
   * @param {Uint8Array} bytes
   * @param {{password?: string}} options a password for an encrypted file
   */
  static async open(bytes, { password = '' } = {}) {
    const doc = await PdfDocument.load(bytes, { password });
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
      // `sourceIndex` is which page of the original this one came from.
      // Before any page operation that is the same number; after one it is
      // not, and everything that reads the document's own content needs it.
      pages.push({ index: page.index, geometry, sourceIndex: page.index });
    }

    const session = new EditSession(bytes, { doc, pages, report, form });
    session.password = password;
    // What the file arrived as, so the interface can say "this was protected,
    // and the copy you download will not be" rather than leaving the user to
    // discover that for themselves.
    session.sourceEncryption = doc.crypt
      ? {
          revision: doc.crypt.revision,
          method: doc.crypt.method,
          openedAsOwner: doc.crypt.asOwner,
          permissions: doc.crypt.permissionSummary(),
        }
      : null;
    return session;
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

  /**
   * Set or clear a document-wide decoration.
   *
   * @param {'numbering'|'watermark'} kind
   * @param {object|null} spec `null` removes it
   */
  setDecoration(kind, spec) {
    if (kind !== 'numbering' && kind !== 'watermark') return false;

    const before = this.decorations[kind];
    const next = spec ? { ...spec } : null;
    // An unchanged spec would put a step in the history that undoes nothing,
    // which is worse than useless: the user presses undo and the document
    // does not move.
    if (JSON.stringify(before ?? null) === JSON.stringify(next)) return false;

    this.decorations[kind] = next;
    this.history.push({
      undo: () => {
        this.decorations[kind] = before;
      },
      redo: () => {
        this.decorations[kind] = next;
      },
    });
    this.future.length = 0;
    return true;
  }

  /**
   * Set or clear the protection applied on save.
   *
   * @param {object|null} spec `{userPassword, ownerPassword, permissions}`,
   *   or `null` to write the file unprotected
   */
  setEncryption(spec) {
    const before = this.encryption;
    const next = spec ? { ...spec } : null;
    if (JSON.stringify(before ?? null) === JSON.stringify(next)) return false;

    this.encryption = next;
    this.history.push({
      undo: () => {
        this.encryption = before;
      },
      redo: () => {
        this.encryption = next;
      },
    });
    this.future.length = 0;
    return true;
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
      this.pageOps.length > 0 ||
      this.hasDecorations ||
      this.encryption !== null ||
      this.redactions.length > 0 ||
      this.newFields.length > 0
    );
  }

  get hasDecorations() {
    return Boolean(this.decorations.numbering || this.decorations.watermark);
  }

  /** Pages carrying at least one redaction, in order. */
  get redactedPages() {
    return [...new Set(this.redactions.map((r) => r.pageIndex))].sort((a, b) => a - b);
  }

  /**
   * Mark an area for redaction.
   *
   * Undoable like everything else, because marking is not the destructive
   * step — saving is. Up to that point a redaction is a rectangle the user
   * can take back, and `applyRedactions` is what makes it permanent.
   */
  addRedaction({ pageIndex, x, y, width, height }) {
    const area = {
      id: `r${nextId++}`,
      pageIndex: Number(pageIndex) || 0,
      x: Number(x),
      y: Number(y),
      width: Math.abs(Number(width)),
      height: Math.abs(Number(height)),
    };
    if (!(area.width > 0) || !(area.height > 0)) return null;
    if (!Number.isFinite(area.x) || !Number.isFinite(area.y)) return null;

    this.redactions.push(area);
    this.history.push({
      undo: () => {
        this.redactions = this.redactions.filter((r) => r.id !== area.id);
      },
      redo: () => {
        this.redactions.push(area);
      },
    });
    this.future.length = 0;
    return area;
  }

  removeRedaction(id) {
    const index = this.redactions.findIndex((r) => r.id === id);
    if (index < 0) return false;
    const [area] = this.redactions.splice(index, 1);

    this.history.push({
      undo: () => {
        this.redactions.splice(index, 0, area);
      },
      redo: () => {
        this.redactions = this.redactions.filter((r) => r.id !== area.id);
      },
    });
    this.future.length = 0;
    return true;
  }

  clearRedactions() {
    if (!this.redactions.length) return false;
    const before = this.redactions;
    this.redactions = [];
    this.history.push({
      undo: () => {
        this.redactions = before;
      },
      redo: () => {
        this.redactions = [];
      },
    });
    this.future.length = 0;
    return true;
  }

  /**
   * Add a fillable field to a page.
   *
   * `rect` is in PDF user space. Returns the record, or null when the
   * rectangle is unusable — too small to click, or not four numbers.
   */
  addFormField({ pageIndex, kind, rect, ...rest }) {
    const normalised = normaliseCropBox(rect);
    if (!normalised) return null;
    if (
      normalised[2] - normalised[0] < MIN_FIELD_SIDE ||
      normalised[3] - normalised[1] < MIN_FIELD_SIDE
    ) {
      return null;
    }

    const field = {
      id: `f${nextId++}`,
      pageIndex: Math.max(0, Math.floor(Number(pageIndex) || 0)),
      kind: CREATABLE_KINDS[kind] ? kind : 'text',
      rect: normalised,
      ...rest,
    };

    this.newFields.push(field);
    this.history.push({
      undo: () => {
        this.newFields = this.newFields.filter((f) => f.id !== field.id);
      },
      redo: () => {
        this.newFields.push(field);
      },
    });
    this.future.length = 0;
    return field;
  }

  updateFormField(id, patch) {
    const index = this.newFields.findIndex((f) => f.id === id);
    if (index < 0) return false;

    const before = { ...this.newFields[index] };
    const after = { ...before, ...patch, id: before.id };
    this.newFields[index] = after;

    this.history.push({
      undo: () => {
        const at = this.newFields.findIndex((f) => f.id === id);
        if (at >= 0) this.newFields[at] = before;
      },
      redo: () => {
        const at = this.newFields.findIndex((f) => f.id === id);
        if (at >= 0) this.newFields[at] = after;
      },
    });
    this.future.length = 0;
    return true;
  }

  removeFormField(id) {
    const index = this.newFields.findIndex((f) => f.id === id);
    if (index < 0) return false;
    const [field] = this.newFields.splice(index, 1);

    this.history.push({
      undo: () => {
        this.newFields.splice(index, 0, field);
      },
      redo: () => {
        this.newFields = this.newFields.filter((f) => f.id !== field.id);
      },
    });
    this.future.length = 0;
    return true;
  }

  /**
   * Write the pending fields into a rewriter.
   *
   * Ordered by page so a radio group spread across pages still ends up as one
   * field: `addField` finds an existing group by name, and finding it depends
   * on the earlier button already having been written.
   */
  #createFields(rewriter) {
    const made = [];
    for (const field of this.newFields) {
      const page = rewriter.pages[field.pageIndex];
      if (!page) continue;
      const created = addField(rewriter, page, field);
      if (created) made.push(created);
    }
    return made;
  }

  /** What redacting would take out, per page, without doing it. */
  async redactionPlan() {
    const pages = await this.doc.pages();
    const summary = { pages: 0, text: 0, partial: 0, images: 0, annotations: 0, fallback: 0 };

    for (const pageIndex of this.redactedPages) {
      const page = pages[pageIndex];
      if (!page) continue;
      const rects = this.redactions.filter((r) => r.pageIndex === pageIndex);
      const plan = await planPageRedactions(this.doc, page, rects);
      summary.pages += 1;
      summary.text += plan.textRemoved;
      summary.partial += plan.textPartial;
      summary.images += plan.imagesRemoved;
      summary.fallback += plan.textWholeFallback;
    }
    return summary;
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
    } else if (kind === 'keep') {
      // A subset rather than a permutation: duplicates are meaningless and an
      // empty set would leave a document with no pages, which is not a file.
      const pages = Array.isArray(options.pages)
        ? [...new Set(options.pages.map(Number))]
            .filter((n) => Number.isInteger(n) && n >= 0 && n < this.pageCount)
            .sort((a, b) => a - b)
        : [];
      if (!pages.length) return null;
      if (pages.length === this.pageCount) return null; // keeping everything
      options = { ...options, pages };
    } else if (kind === 'crop') {
      const box = normaliseCropBox(options.box);
      if (!box) return null;
      if (at < 0 || at > this.pageCount - 1) return null;

      // Which pages to crop, defaulting to the one asked for. Cropping a run
      // of pages to the same rectangle is the common case — a scan with the
      // same margin of rubbish on every sheet — and doing it one page at a
      // time would put twenty entries in the undo history for one intention.
      const requested = Array.isArray(options.pages)
        ? [...new Set(options.pages.map(Number))]
            .filter((n) => Number.isInteger(n) && n >= 0 && n < this.pageCount)
            .sort((a, b) => a - b)
        : [at];

      // Only pages the crop would actually change. `cropPage` refuses a
      // rectangle that misses the page or leaves a sliver, and it refuses
      // silently — so without this the operation is recorded, the document is
      // rebuilt unchanged, and the user is left with an undo step that undoes
      // nothing. Deciding it here is also the only place with the geometry to
      // hand, which is what makes the refusal explainable.
      const targets = requested.filter((index) => {
        const geometry = this.geometryFor(index);
        if (!geometry) return false;
        const rect = intersectBoxes(geometry.box, box);
        if (!rect) return false;
        if (rect[2] - rect[0] < MIN_PAGE_SIDE || rect[3] - rect[1] < MIN_PAGE_SIDE) return false;
        // A rectangle that contains the whole visible page crops nothing.
        return (
          rect[2] - rect[0] < geometry.width - CROP_EPSILON ||
          rect[3] - rect[1] < geometry.height - CROP_EPSILON
        );
      });

      if (!targets.length) throw new PdfError('crop-empty');
      options = { ...options, box, pages: targets };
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

    // Everything keyed by page index, captured before the remap. Three of
    // these were missing: redactions, pending fields and picture removals
    // kept the shifted indices after an undo, which put a redaction on a page
    // the user never marked — the same silent failure `#remapEdits` exists to
    // prevent, one level up.
    const before = {
      placements: this.placements.map((p) => ({ ...p })),
      textEdits: structuredClone(this.textEdits),
      redactions: this.redactions.map((r) => ({ ...r })),
      newFields: structuredClone(this.newFields),
      imageRemovals: cloneImageRemovals(this.imageRemovals),
      pageInfo: this.pageInfo,
    };

    this.#remapEdits(op);
    const rebuilt = await this.#rebuildStructure();
    this.pageInfo = rebuilt.pages;

    this.history.push({
      undo: () => {
        this.pageOps.pop();
        // Fresh copies every time. `redo` remaps the *live* objects, and the
        // captured ones were the same objects — so a second undo handed back
        // a set the redo had already shifted. Copying on the way out keeps
        // the capture immutable and undo/redo/undo stable.
        this.placements = before.placements.map((p) => ({ ...p }));
        this.textEdits = structuredClone(before.textEdits);
        this.redactions = before.redactions.map((r) => ({ ...r }));
        this.newFields = structuredClone(before.newFields);
        this.imageRemovals = cloneImageRemovals(before.imageRemovals);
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
   * Move every edit to the page it is now on.
   *
   * A duplicated page takes a copy of what was placed on it — that is what
   * "duplicate" means to the person who pressed it — while a deleted page
   * takes its placements with it.
   *
   * **Everything keyed by page index has to be moved here**: placements,
   * redactions, pending form fields, text edits and picture removals. Each of
   * the last four was added after the first, and each was a bug until it was:
   * an edit left on a stale index does not fail, it silently applies to
   * whichever page ends up holding that number.
   */
  #remapEdits(op) {
    const shift = (fromIndex, delta) => {
      for (const placement of this.placements) {
        if (placement.pageIndex >= fromIndex) placement.pageIndex += delta;
      }
      // Redactions carry a page index too, and one left behind would take
      // the content out of whichever page later holds that number — a silent
      // deletion on a page the user never marked.
      for (const area of this.redactions) {
        if (area.pageIndex >= fromIndex) area.pageIndex += delta;
      }
      // And so do pending form fields, which would otherwise land on whatever
      // page ends up at that index.
      for (const field of this.newFields) {
        if (field.pageIndex >= fromIndex) field.pageIndex += delta;
      }
      const moved = {};
      for (const [key, value] of Object.entries(this.textEdits)) {
        const page = Number(key);
        moved[page >= fromIndex ? page + delta : page] = value;
      }
      this.textEdits = moved;

      // And pictures marked for removal. Left behind, a removal keyed to
      // page 3 takes the picture out of whatever page later holds that
      // number — a deletion on a page the user never touched, which is the
      // same failure the redaction case above describes.
      const movedImages = {};
      for (const [key, value] of Object.entries(this.imageRemovals)) {
        const page = Number(key);
        movedImages[page >= fromIndex ? page + delta : page] = value;
      }
      this.imageRemovals = movedImages;
    };

    switch (op.kind) {
      case 'delete':
        this.placements = this.placements.filter((p) => p.pageIndex !== op.index);
        this.redactions = this.redactions.filter((r) => r.pageIndex !== op.index);
        this.newFields = this.newFields.filter((f) => f.pageIndex !== op.index);
        delete this.textEdits[op.index];
        delete this.imageRemovals[op.index];
        shift(op.index + 1, -1);
        break;

      case 'insert':
        shift(op.index, 1);
        break;

      case 'duplicate': {
        const copied = this.placements
          .filter((p) => p.pageIndex === op.index)
          .map((p) => ({ ...p, id: `p${nextId++}`, pageIndex: op.index + 1 }));
        // A duplicated page takes its redactions with it: the copy holds the
        // same content, so leaving it unredacted would put back exactly what
        // the user asked to have removed.
        const copiedAreas = this.redactions
          .filter((r) => r.pageIndex === op.index)
          .map((r) => ({ ...r, id: `r${nextId++}`, pageIndex: op.index + 1 }));
        // A duplicated page does *not* take its pending fields. Two fields
        // with one name are one field with two widgets, so typing in either
        // would fill both — and `addField` would rename the copy, which is
        // not what duplicating a page means either. The user adds the field
        // to the copy if they want it there.
        // A duplicated page takes its picture removals with it, for the
        // same reason it takes its redactions: the copy holds the same
        // content, so leaving it alone would put back the picture the user
        // had just taken out.
        const copiedImages = this.imageRemovals[op.index];
        shift(op.index + 1, 1);
        this.placements.push(...copied);
        this.redactions.push(...copiedAreas);
        if (copiedImages) this.imageRemovals[op.index + 1] = new Set(copiedImages);
        break;
      }

      case 'extract': {
        this.placements = this.placements.filter((p) => p.pageIndex === op.index);
        for (const placement of this.placements) placement.pageIndex = 0;
        this.redactions = this.redactions.filter((r) => r.pageIndex === op.index);
        for (const area of this.redactions) area.pageIndex = 0;
        this.newFields = this.newFields.filter((f) => f.pageIndex === op.index);
        for (const field of this.newFields) field.pageIndex = 0;
        const keptEdits = this.textEdits[op.index];
        this.textEdits = keptEdits ? { 0: keptEdits } : {};
        const keptRemovals = this.imageRemovals[op.index];
        this.imageRemovals = keptRemovals ? { 0: keptRemovals } : {};
        break;
      }

      case 'keep': {
        // Pages not kept take their work with them; the rest close up the gap.
        const toNew = new Map(op.pages.map((oldIndex, newIndex) => [oldIndex, newIndex]));
        this.placements = this.placements.filter((p) => toNew.has(p.pageIndex));
        for (const placement of this.placements) {
          placement.pageIndex = toNew.get(placement.pageIndex);
        }
        this.redactions = this.redactions.filter((r) => toNew.has(r.pageIndex));
        for (const area of this.redactions) area.pageIndex = toNew.get(area.pageIndex);
        this.newFields = this.newFields.filter((f) => toNew.has(f.pageIndex));
        for (const field of this.newFields) field.pageIndex = toNew.get(field.pageIndex);
        const kept = {};
        for (const [key, value] of Object.entries(this.textEdits)) {
          const next = toNew.get(Number(key));
          if (next !== undefined) kept[next] = value;
        }
        this.textEdits = kept;

        const keptImages = {};
        for (const [key, value] of Object.entries(this.imageRemovals)) {
          const next = toNew.get(Number(key));
          if (next !== undefined) keptImages[next] = value;
        }
        this.imageRemovals = keptImages;
        break;
      }

      case 'reorder': {
        // `order[newIndex] = oldIndex`, so the inverse is what the edits need.
        const toNew = new Map(op.order.map((oldIndex, newIndex) => [oldIndex, newIndex]));
        for (const placement of this.placements) {
          placement.pageIndex = toNew.get(placement.pageIndex) ?? placement.pageIndex;
        }
        for (const area of this.redactions) {
          area.pageIndex = toNew.get(area.pageIndex) ?? area.pageIndex;
        }
        for (const field of this.newFields) {
          field.pageIndex = toNew.get(field.pageIndex) ?? field.pageIndex;
        }
        const moved = {};
        for (const [key, value] of Object.entries(this.textEdits)) {
          const page = Number(key);
          moved[toNew.get(page) ?? page] = value;
        }
        this.textEdits = moved;

        const movedImages = {};
        for (const [key, value] of Object.entries(this.imageRemovals)) {
          const page = Number(key);
          movedImages[toNew.get(page) ?? page] = value;
        }
        this.imageRemovals = movedImages;
        break;
      }

      case 'rotate':
      default:
        break;
    }
  }

  /**
   * Take the content out of every marked area.
   *
   * Applied page by page because the redaction planner works from the source
   * document's own page records: it needs the original content stream and the
   * original fonts to know which glyphs sit where, and the rewriter's copy of
   * a page has neither until it is written.
   *
   * Page operations are a problem here and are handled by refusing to guess.
   * A redaction is recorded against a page index, and deleting or reordering
   * pages moves that index — so `#remapEdits` moves redactions along with
   * the placements, exactly as it does for text edits.
   */
  async #applyRedactions(rewriter) {
    const result = {
      pages: 0,
      text: 0,
      partial: 0,
      images: 0,
      annotations: 0,
      fallback: 0,
      skipped: 0,
    };
    if (!this.redactions.length) return result;

    for (const pageIndex of this.redactedPages) {
      const rects = this.redactions.filter((r) => r.pageIndex === pageIndex);
      if (!rects.length) continue;

      // The source page is taken from the rewriter's own record, not from
      // `doc.pages()[pageIndex]`.
      //
      // Those two are the same document only until a page is deleted,
      // reordered or inserted. After that, index 1 of the output is some
      // other page of the original — and planning against the original's
      // index while writing to the output's produced splice offsets measured
      // on one page's content stream and applied to another's. The streams
      // are often the same length, so it did not fail: it cut the wrong bytes
      // out of the wrong page and left the content the user had marked. For a
      // redaction tool that is the worst defect available, and it is invisible
      // unless a check reads the pages back by name.
      const outputPage = rewriter.pages[pageIndex];
      const source = outputPage?.source ?? null;
      if (!source) {
        // A page this rewriter invented — an inserted blank — has no original
        // content to take anything out of. Counted rather than ignored, so
        // the summary cannot overstate what was done.
        result.skipped += 1;
        continue;
      }

      let plan = null;
      try {
        plan = await applyPageRedactions(rewriter, this.doc, pageIndex, rects, {
          sourcePage: source,
        });
      } catch {
        // One page that cannot be rewritten must not abandon the others —
        // but it must also not be reported as redacted, because it is not.
        result.skipped += 1;
        continue;
      }
      if (!plan) continue;

      result.pages += 1;
      result.text += plan.textRemoved;
      result.partial += plan.textPartial;
      result.images += plan.imagesRemoved;
      result.annotations += plan.annotationsRemoved ?? 0;
      result.fallback += plan.textWholeFallback;
    }

    // Metadata last. A redacted document whose /Info still carries the title
    // and author is a redaction that missed the easiest place to look, and
    // the user asked for the content to be gone rather than hidden.
    rewriter.stripMetadata();
    return result;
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
        case 'keep':
          rewriter.keepPages(op.pages);
          break;
        case 'reorder':
          rewriter.keepPages(op.order);
          break;
        case 'crop':
          for (const target of op.pages ?? [op.index]) {
            rewriter.cropPage(target, op.box, { media: Boolean(op.media) });
          }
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
    const doc = await PdfDocument.load(this.original, { password: this.password });
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    this.applyPageOps(rewriter);

    // Which source page each output page came from. An inserted blank has
    // none, and reading content from it is not a thing that can be done.
    //
    // Matched on the page object reference rather than by identity: every
    // call to `pages()` builds fresh records, so `indexOf` on them finds
    // nothing — and a mapping that silently answers -1 looks exactly like a
    // page with no content.
    const sourcePages = await doc.pages();
    const indexByRef = new Map(sourcePages.map((page, index) => [page.ref?.key, index]));
    const sourceIndexOf = (page) => {
      const key = page.source?.ref?.key;
      return key === undefined ? -1 : indexByRef.get(key) ?? -1;
    };

    const pages = rewriter.pages.map((page) => ({
      index: page.index,
      sourceIndex: sourceIndexOf(page),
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
    // An encrypted original can never be the short answer: pdf.js would need
    // the password too, and threading one into the renderer, the thumbnail
    // pass and the image export would mean four places that have to agree
    // about it. Rebuilding once, unencrypted, is what keeps everything
    // downstream from knowing the file was ever protected.
    if (
      !this.pageOps.length &&
      this.textEditCount === 0 &&
      !this.hasDecorations &&
      !this.redactions.length &&
      !this.newFields.length &&
      !this.sourceEncryption
    ) {
      return this.original;
    }

    const doc = await PdfDocument.load(this.original, { password: this.password });
    const rewriter = new DocumentRewriter(doc);
    await rewriter.copyAll();
    this.applyPageOps(rewriter);

    for (const pageIndex of this.#pagesWithOwnContentEdits()) {
      await this.#rewritePageContent(
        rewriter,
        pageIndex,
        this.textEdits[pageIndex],
        this.imageRemovals[pageIndex],
      );
    }

    // Redactions before the decorations, because they rewrite each page's
    // content stream wholesale and anything appended first would be thrown
    // away with it.
    await this.#applyRedactions(rewriter);

    // New fields, so the preview shows the boxes the user has drawn. Without
    // this they would be invisible until the file was downloaded, which is
    // the same complaint `/NeedAppearances` causes and is answered in the
    // same way: draw it here rather than hope.
    this.#createFields(rewriter);

    // The same calls the save path makes, so what the editor shows and what
    // downloads cannot disagree. A watermark visible on screen and missing
    // from the file — or the reverse — is the defect this shares one entry
    // point to prevent. For redaction it is more than tidiness: the preview
    // is the only way the user can see that the content really went.
    await decorate(rewriter, this.decorations);
    return rewriter.write();
  }

  /** The current structure as bytes, for reopening the viewer. */
  async structureBytes() {
    if (!this.pageOps.length && !this.sourceEncryption) return this.original;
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
    if (!this.pageOps.length && !this.sourceEncryption) return this.original;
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
      // Stored as plain arrays rather than Sets: a snapshot goes through
      // IndexedDB, and what comes back has to be something the restore can
      // rely on whatever the browser did with it on the way.
      imageRemovals: Object.fromEntries(
        Object.entries(this.imageRemovals)
          .filter(([, set]) => set?.size)
          .map(([key, set]) => [key, [...set]]),
      ),
      pageOps: this.pageOps.map((op) => ({ ...op })),
      redactions: this.redactions.map((r) => ({ ...r })),
      newFields: this.newFields.map((f) => ({ ...f })),
      // Only the text form survives a refresh. An image watermark holds a
      // decoded bitmap, which is megabytes of sample data that IndexedDB
      // would have to carry for every autosave — and the image came from a
      // file the user still has. Dropping it is better than an autosave that
      // takes a second and sometimes fails on quota.
      decorations: {
        numbering: this.decorations.numbering ? { ...this.decorations.numbering } : null,
        watermark: this.decorations.watermark?.image
          ? null
          : this.decorations.watermark
            ? { ...this.decorations.watermark }
            : null,
      },
    };
  }

  restore(snapshot) {
    if (!snapshot) return;
    this.fieldValues = { ...(snapshot.fieldValues ?? {}) };
    this.placements = (snapshot.placements ?? []).filter((p) => PLACEMENT_KINDS.has(p.kind));
    this.textEdits = snapshot.textEdits && typeof snapshot.textEdits === 'object' ? snapshot.textEdits : {};

    this.imageRemovals = {};
    for (const [key, ids] of Object.entries(snapshot.imageRemovals ?? {})) {
      const list = Array.isArray(ids) ? ids : [...(ids ?? [])];
      if (list.length) this.imageRemovals[key] = new Set(list);
    }
    this.imageCache.clear();
    this.pageOps = (snapshot.pageOps ?? []).filter((op) => PAGE_OPS.has(op?.kind));

    // Numbers only, and a page index that exists. A restored redaction drives
    // content removal, so a malformed one from storage would delete a region
    // of a page nobody marked.
    this.redactions = (Array.isArray(snapshot.redactions) ? snapshot.redactions : [])
      .filter(
        (r) =>
          r &&
          Number.isFinite(Number(r.x)) &&
          Number.isFinite(Number(r.y)) &&
          Number(r.width) > 0 &&
          Number(r.height) > 0,
      )
      .map((r) => ({
        id: typeof r.id === 'string' ? r.id : `r${nextId++}`,
        pageIndex: Math.max(0, Math.floor(Number(r.pageIndex) || 0)),
        x: Number(r.x),
        y: Number(r.y),
        width: Math.abs(Number(r.width)),
        height: Math.abs(Number(r.height)),
      }));

    // A restored field becomes real structure in the document, so anything
    // malformed from storage is dropped rather than written.
    this.newFields = (Array.isArray(snapshot.newFields) ? snapshot.newFields : [])
      .map((f) => {
        if (!f || typeof f !== 'object') return null;
        const rect = normaliseCropBox(f.rect);
        if (!rect) return null;
        if (rect[2] - rect[0] < MIN_FIELD_SIDE || rect[3] - rect[1] < MIN_FIELD_SIDE) return null;
        return {
          id: typeof f.id === 'string' ? f.id : `f${nextId++}`,
          pageIndex: Math.max(0, Math.floor(Number(f.pageIndex) || 0)),
          kind: CREATABLE_KINDS[f.kind] ? f.kind : 'text',
          rect,
          name: typeof f.name === 'string' ? f.name : undefined,
          tooltip: typeof f.tooltip === 'string' ? f.tooltip : undefined,
          group: typeof f.group === 'string' ? f.group : undefined,
          required: f.required === true,
          readOnly: f.readOnly === true,
          maxLen: Number.isFinite(Number(f.maxLen)) ? Number(f.maxLen) : undefined,
          options: Array.isArray(f.options)
            ? f.options.filter((o) => typeof o === 'string')
            : undefined,
        };
      })
      .filter(Boolean);

    const stored = snapshot.decorations ?? {};
    this.decorations = {
      numbering: plainSpec(stored.numbering),
      watermark: plainSpec(stored.watermark),
    };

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
    for (const area of this.redactions) {
      const match = /^r(\d+)$/.exec(String(area.id ?? ''));
      if (match) nextId = Math.max(nextId, Number(match[1]) + 1);
    }
    for (const field of this.newFields) {
      const match = /^f(\d+)$/.exec(String(field.id ?? ''));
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
    // Keyed by the source page rather than by the page on screen: a source
    // page's lines never change, so nothing has to invalidate this when the
    // pages are reordered — and a cache keyed by screen position would serve
    // one page's lines for another after a single delete.
    const sourceIndex = this.#sourceIndexOf(pageIndex);
    if (sourceIndex < 0) return [];
    if (this.textCache.has(sourceIndex)) return this.textCache.get(sourceIndex);

    const pages = await this.doc.pages();
    const page = pages[sourceIndex];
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

    this.textCache.set(sourceIndex, lines);
    return lines;
  }

  /**
   * Which page of the original a page on screen came from.
   *
   * -1 for a page this session invented — an inserted blank — which has no
   * original content to read or edit.
   */
  #sourceIndexOf(pageIndex) {
    const info = this.pageInfo?.[pageIndex];
    if (!info) return pageIndex;
    return info.sourceIndex ?? pageIndex;
  }

  /** The text currently showing for a line, edit included. */
  /**
   * The pictures already on a page, located so they can be pointed at.
   *
   * Cached per page like the text lines are: locating them means walking the
   * whole content stream, and the viewer asks every time a page is drawn.
   */
  async images(pageIndex) {
    const sourceIndex = this.#sourceIndexOf(pageIndex);
    if (sourceIndex < 0) return [];
    if (this.imageCache.has(sourceIndex)) return this.imageCache.get(sourceIndex);

    const pages = await this.doc.pages();
    const page = pages[sourceIndex];
    if (!page) return [];

    let found = [];
    try {
      found = await extractImages(this.doc, page);
    } catch {
      // A page whose content cannot be walked simply offers no pictures to
      // edit, rather than breaking every other feature on it.
      found = [];
    }

    this.imageCache.set(sourceIndex, found);
    return found;
  }

  /** Whether a picture has been deleted. */
  imageRemoved(pageIndex, imageId) {
    return Boolean(this.imageRemovals[pageIndex]?.has(imageId));
  }

  /** How many pictures have been deleted, across the document. */
  get removedImageCount() {
    return Object.values(this.imageRemovals).reduce((sum, set) => sum + set.size, 0);
  }

  /**
   * Delete a picture that is already in the file, or put it back.
   *
   * Recorded rather than performed: like every other edit here, nothing is
   * written until save, so this is undoable and saving twice cannot delete
   * the same picture twice.
   */
  removeImage(pageIndex, imageId) {
    const bucket = (this.imageRemovals[pageIndex] ??= new Set());
    if (bucket.has(imageId)) return false;
    bucket.add(imageId);

    this.history.push({
      undo: () => this.imageRemovals[pageIndex]?.delete(imageId),
      redo: () => (this.imageRemovals[pageIndex] ??= new Set()).add(imageId),
    });
    this.future.length = 0;
    return true;
  }

  restoreImage(pageIndex, imageId) {
    const bucket = this.imageRemovals[pageIndex];
    if (!bucket?.has(imageId)) return false;
    bucket.delete(imageId);

    // Undo puts the deletion back, which is the opposite of the pair above.
    this.history.push({
      undo: () => (this.imageRemovals[pageIndex] ??= new Set()).add(imageId),
      redo: () => this.imageRemovals[pageIndex]?.delete(imageId),
    });
    this.future.length = 0;
    return true;
  }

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
  /**
   * Every page whose own content has been changed, each listed once.
   *
   * Retyped words and deleted pictures are tracked separately but share a
   * single rewrite, so the two sets of page indices have to be merged before
   * the loop rather than iterated one after the other.
   */
  #pagesWithOwnContentEdits() {
    const pages = new Set();
    for (const key of Object.keys(this.textEdits)) {
      if (Object.keys(this.textEdits[key] ?? {}).length) pages.add(Number(key));
    }
    for (const key of Object.keys(this.imageRemovals)) {
      if (this.imageRemovals[key]?.size) pages.add(Number(key));
    }
    return [...pages].sort((a, b) => a - b);
  }

  /**
   * Rewrite one page's own content: retyped words and deleted pictures.
   *
   * Both in one pass, deliberately. `/Contents` is replaced wholesale, so
   * doing these as two rewrites of the same page would mean whichever ran
   * second threw away the other's work — delete a logo and retype a line on
   * the same page, and one of the two would silently not happen.
   *
   * @returns {{text: number, images: number}} how many of each were applied
   */
  async #rewritePageContent(rewriter, pageIndex, edits, removals) {
    const outPage = rewriter.pages[pageIndex];
    // The page this *output* page came from, which after any page operation
    // is not `doc.pages()[pageIndex]`. Measuring byte offsets on one page's
    // content stream and splicing them into another's is how a deleted
    // picture stayed and a retyped line came back — silently, because the
    // line id and the picture id simply are not found in the wrong page.
    // `#applyRedactions` already takes this route; this was the last place
    // that did not.
    const sourcePage = outPage?.source ?? null;
    // An inserted blank page has no original content to edit.
    if (!sourcePage || !outPage) return { text: 0, images: 0 };

    const { runs, tokens, content } = await extractText(this.doc, sourcePage);
    const lines = groupLines(runs);

    const textEdits = [];
    let applied = 0;

    for (const [lineId, newText] of Object.entries(edits ?? {})) {
      const line = lines.find((l) => l.id === lineId);
      if (!line) continue;
      const plan = planLineEdit(line, newText);
      if (!plan.ok) continue;
      textEdits.push(...plan.edits);
      applied += 1;
    }

    // Both kinds of change are reduced to byte ranges over the *same*
    // original stream, then applied in one back-to-front pass. Measuring both
    // against the original is what lets them share a page safely: a string
    // operand and an image-drawing operator never overlap, so neither set of
    // offsets can be disturbed by the other.
    const splices = [];
    for (const edit of textEdits) {
      const token = tokens[edit.tokenIndex];
      if (token && token.kind === 'string') {
        splices.push({ start: token.start, end: token.end, bytes: toBytes(operand(edit)) });
      }
    }

    const cuts = removals?.size ? planImageRemovals(content, removals) : [];
    splices.push(...cuts);
    if (!splices.length) return { text: 0, images: 0 };

    const bytes = applySplices(content, splices);
    outPage.dict.set('Contents', rewriter.allocate(new PdfStream(new Map(), bytes)));
    outPage.rewritten = true;

    // Taking the operator out stops the page *drawing* the picture; the image
    // object only leaves the file once nothing names it. Pruning the resource
    // entry is what lets `write()` drop it — otherwise "deleted" means
    // "not shown", and the bytes are still there for anyone who looks.
    if (cuts.length) this.#pruneOrphanedImages(rewriter, outPage, content, removals);

    return { text: applied, images: cuts.length };
  }

  /**
   * Drop the resource names this page has stopped drawing.
   *
   * Copy-on-write, because a resource dictionary is routinely shared between
   * pages: cutting a name out of a shared /XObject would take the picture off
   * every page that used it, which is a far worse bug than the one this fixes.
   * An image still drawn by another page keeps its object — `write()` only
   * drops what nothing reaches.
   *
   * @returns {number} how many names were pruned
   */
  #pruneOrphanedImages(rewriter, outPage, content, removals) {
    const orphans = orphanedImageNames(content, removals);
    if (!orphans.length) return 0;

    const resources = rewriter.ownResources(outPage);
    const existing = rewriter.deref(resources.get('XObject'));
    if (!(existing instanceof Map)) return 0;

    const own = new Map(existing);
    let pruned = 0;
    for (const name of orphans) {
      if (own.delete(name)) pruned += 1;
    }
    if (!pruned) return 0;

    resources.set('XObject', rewriter.allocate(own));
    return pruned;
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
  async save({ flatten = true, stripMetadata = true, onProgress, encryption = null } = {}) {
    const doc = await PdfDocument.load(this.original, { password: this.password });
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
      imagesRemoved: 0,
      flattened: 0,
      metadataRemoved: false,
      pagesNumbered: 0,
      pagesWatermarked: 0,
      encrypted: false,
      protectionRemoved: false,
      redactedPages: 0,
      redactedText: 0,
      redactedPartial: 0,
      redactedImages: 0,
      redactedAnnotations: 0,
      fieldsCreated: 0,
    };

    // The page's own content first — retyped words and deleted pictures. It
    // rewrites /Contents wholesale, so it has to happen before anything is
    // appended to the page.
    for (const index of this.#pagesWithOwnContentEdits()) {
      const applied = await this.#rewritePageContent(
        rewriter,
        index,
        this.textEdits[index],
        this.imageRemovals[index],
      );
      if (applied.text || applied.images) {
        summary.textEdits += applied.text;
        summary.imagesRemoved += applied.images;
        summary.pagesTouched.add(index);
      }
    }

    // New fields before the form is read, because everything below works from
    // what `readForm` found: a field created after that point could not be
    // filled in the same save, and would not be flattened either.
    const created = this.#createFields(rewriter);
    summary.fieldsCreated = created.length;
    for (const field of this.newFields) summary.pagesTouched.add(field.pageIndex);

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

    // Redactions before anything is appended to a page: they replace the
    // content stream, so an overlay written first would be discarded.
    const redacted = await this.#applyRedactions(rewriter);
    summary.redactedPages = redacted.pages;
    summary.redactedText = redacted.text;
    summary.redactedPartial = redacted.partial;
    summary.redactedImages = redacted.images;
    summary.redactedAnnotations = redacted.annotations;
    for (const index of this.redactedPages) summary.pagesTouched.add(index);

    // Decorations last of the drawing steps, so a watermark sits over the
    // user's own marks as well as the page's content — a mark the signature
    // covered would not be a watermark.
    const decorated = await decorate(rewriter, this.decorations);
    summary.pagesNumbered = decorated.numbered;
    summary.pagesWatermarked = decorated.watermarked;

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

    // Encryption last, because it rewrites every string and stream in the
    // finished graph — anything added after it would go out in the clear.
    const protection = encryption ?? this.encryption;
    const bytes = protection
      ? await rewriter.writeEncrypted(protection)
      : rewriter.write();

    summary.bytesAfter = bytes.length;
    summary.pagesTouched = [...summary.pagesTouched].sort((a, b) => a - b);
    summary.encrypted = Boolean(protection);
    // Worth reporting on its own: a user who opened a protected file and did
    // not ask for a new password gets an unprotected copy, and should be told
    // rather than find out when they forward it.
    summary.protectionRemoved = Boolean(this.sourceEncryption) && !protection;

    return { bytes, summary };
  }

  /** Emit one overlay content stream for everything placed on a page. */
  async #drawPage(rewriter, page, geometry, list) {
    const builder = new ContentBuilder();
    const images = [];

    for (const placement of list) {
      // `width` is the box, always. A stroke thickness belongs in a key of
      // its own — ink spent a release writing its 0.014 pt pen width here,
      // which collapsed every freehand mark and every drawn signature to a
      // box fourteen thousandths of a point wide, drawn as a vertical hair.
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

/**
 * A decoration spec read back from storage, reduced to plain scalars.
 *
 * A restored snapshot is the one input to this session that did not come from
 * the current page's own code: it was written by an earlier release, possibly
 * a different one, and it is sitting in IndexedDB where anything running on
 * this origin could have changed it. The spec is handed to code that measures
 * text and builds content streams, so a nested object or a function arriving
 * where a number belongs is worth dropping here rather than finding out at
 * save time with a half-written file.
 *
 * `image` is deliberately not carried: `snapshot` does not store it.
 */
/**
 * A deep copy of the page -> removed-picture-ids map.
 *
 * The values are Sets, so a spread of the object would share them and an
 * "undo" would hand back the same mutable set it was asked to restore.
 */
function cloneImageRemovals(map) {
  const out = {};
  for (const [key, ids] of Object.entries(map)) out[key] = new Set(ids);
  return out;
}

function plainSpec(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'image') continue;
    const type = typeof entry;
    if (entry === null || type === 'string' || type === 'number' || type === 'boolean') {
      out[key] = entry;
    }
  }
  return Object.keys(out).length ? out : null;
}

function drawText(builder, placement, box) {
  const face = placement.face ?? DEFAULT_FACE;
  const size = Number(placement.size) || 12;
  const colour = placement.color ?? '#000000';
  const lineHeight = placement.lineHeight ?? LINE_HEIGHT_RATIO;

  // The first baseline sits a cap height below the top of the box, so the text
  // starts where the user saw the box's top edge rather than one line below it.
  const first = box.height - size * CAP_HEIGHT_RATIO;

  // A list is drawn in two columns: the markers hang at the left edge and
  // every line of text — the first and any it wraps onto — starts at the
  // indent, so a long item still reads as one item.
  if (placement.list === 'bullet' || placement.list === 'number') {
    const layout = listLayout(placement.text ?? '', face, size, box.width || 0, placement.list);

    for (const [index, row] of layout.rows.entries()) {
      const y = first - index * size * lineHeight;
      if (row.marker) {
        builder.text([row.marker], { x: 0, y, face, size, color: colour, align: 'left', width: layout.indent });
      }
      if (row.text) {
        builder.text([row.text], {
          x: layout.indent,
          y,
          face,
          size,
          color: colour,
          align: placement.align ?? 'left',
          width: Math.max(size, box.width - layout.indent),
        });
      }
    }
    return;
  }

  const lines = wrap(placement.text ?? '', face, size, box.width || 0);

  builder.text(lines, {
    x: 0,
    y: first,
    face,
    size,
    color: colour,
    align: placement.align ?? 'left',
    width: box.width,
    lineHeight,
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
    .lineWidth(Math.max(0.4, (Number(placement.inkWidth) || 0.012) * Math.min(box.width, box.height)))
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

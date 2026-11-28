/**
 * The editor shell.
 *
 * ## One screen, not a mode you get stuck in
 *
 * Acrobat's biggest usability failure is that "edit" is a mode you enter and
 * then cannot find your way out of. So there is one layout here: the document
 * in the middle, a tool palette beside it, and the panel for the selected tool
 * below the palette. Switching tool never changes what the document looks like
 * and never hides anything the user had done.
 *
 * ## What this file is responsible for
 *
 * Only the interface. Every byte written into a PDF is written by the engine
 * in `pdf-*.js`, and every coordinate that crosses between the screen and the
 * file goes through `pdf-geometry.js`. Keeping that boundary means the parts
 * that are hard to get right are testable in Node, which is where they are
 * tested — there are no unit tests for this file and there do not need to be.
 */

import { store, work, documentKey, WORK_TTL_MS } from './store.js';
import { t, applyTranslations, formatNumber } from './i18n.js';
import { EditSession, PdfError } from './pdf-edit.js';
import { Viewer, loadPdfjs } from './viewer.js';
import { FACES, DEFAULT_FACE, encodable } from './pdf-fonts.js';
import { pdfRectToCanvas } from './pdf-geometry.js';
import { EditorUI } from './editor-ui.js';
import { mergePdfs } from './pdf-merge.js';
import { compressPdf } from './pdf-compress.js';
import { blankDocument } from './pdf-create.js';
import {
  SignaturePad,
  SCRIPT_FACES,
  drawStrokes,
  renderTypedSignature,
  loadSignatureImage,
  bitmapToDataUrl,
  dataUrlToBitmap,
} from './signature-pad.js';

const $ = (id) => document.getElementById(id);

/** Work in progress is written back this long after the last change. */
const AUTOSAVE_DEBOUNCE_MS = 1200;

const state = {
  /** @type {EditSession|null} */
  session: null,
  /** @type {Viewer|null} */
  viewer: null,
  fileName: '',
  scale: 1,
  fitMode: true,
  /** The tool a click on the page will use. */
  tool: 'edit',
  /** What the sign tool will stamp: a stored signature id, or a draft. */
  pendingStamp: null,
  /** The text line currently open for editing, if any. */
  editingLine: null,
  /** pageIndex -> extracted lines, mirrored for the overlay. */
  textLines: new Map(),
  selectedId: null,
  autosaveTimer: 0,
  output: null,
  busy: false,
  /** @type {EditorUI|null} The Acrobat-shaped chrome and the object layer. */
  ui: null,
};

/**
 * Build the editor shell and give it everything it is not allowed to own.
 *
 * The split is deliberate: `editor-ui.js` owns the chrome and what happens on
 * the page; this file keeps the file, the save path, the signature pad and the
 * stored preferences. Anything the shell needs from those arrives through this
 * object, so neither half reaches into the other's state.
 */
function buildEditorUI() {
  const ui = new EditorUI({
    root: document.body,
    t,
    host: {
      scale: () => state.scale,
      async setScale(value) {
        state.fitMode = false;
        state.scale = Math.max(0.1, Math.min(4, value));
        await relayout();
      },
      async fitScale() {
        state.fitMode = true;
        await relayout({ fit: true });
      },
      save: () => save(),
      print: () => printOutput(),
      close: () => {
        if (state.session?.dirty && !window.confirm(t('confirm.close'))) return;
        closeDocument();
      },
      openFile: () => $('file-input')?.click(),
      toast: (message, options) => toast(message, options),
      announce: (message) => announce(message),
      changed: () => {
        scheduleAutosave();
        updateSaveState();
      },
      textLines: (pageIndex) => state.session?.textLines(pageIndex) ?? [],
      editLine: (pageIndex, line) => openLineEditor(pageIndex, line),

      /** Commit words retyped on the page itself. */
      commitLine: (pageIndex, line, text) => commitLineEdit(pageIndex, line, text),

      /** Say why a line cannot be retyped, in the sentence for its reason. */
      explainLine: (line) => {
        toast(t(`edit.refuse.${refusalKey(line.reason)}`, { chars: '' }), { error: true });
      },

      /**
       * Rebuild the text layer whenever the live tool changes.
       *
       * Whether the document's own lines are reachable depends on the mode —
       * they are, with the arrow; they are not, under a drawing tool, or a
       * stroke across a paragraph would select it instead of drawing. So the
       * layer has to be rebuilt on a mode change, and nothing did: it was
       * only rebuilt when a page re-rendered, which meant picking any tool
       * and coming back to the arrow left the lines gone until something
       * else happened to redraw the page.
       */
      modeChanged: () => refreshTextLayers(),

      /** Hand the shell whichever side panel the catalogue asked for. */
      panel: (id) => {
        const map = { edit: 'edit', sign: 'sign', form: 'fill', text: 'text' };
        const element = map[id] ? document.querySelector(`[data-tool-panel="${map[id]}"]`) : null;
        if (!element) {
          toast(t('tool.unavailable'));
          return;
        }
        element.hidden = false;
        selectTool(map[id]);
        ui.showPanel(id, element);
      },

      /** The signature tools ask for a stamp before the cursor changes. */
      signatureStamp: async () => {
        if (state.pendingStamp) return state.pendingStamp;
        ui.showPanel('sign', document.querySelector('[data-tool-panel="sign"]'));
        selectTool('sign');
        toast(t('sign.pickFirst'));
        return null;
      },

      async pickImage() {
        const picked = await pickImageFile();
        return picked;
      },

      /**
       * A snapshot becomes the image waiting to be placed.
       *
       * Awaited rather than fired and forgotten: the shell switches to the
       * image tool the moment this returns, and that tool asks for a file
       * when nothing is armed — so returning early meant a file dialog
       * instead of the snapshot that had just been taken.
       */
      snapshotTaken: async (blob) => {
        const bitmap = await blobToBitmap(blob);
        if (bitmap) state.ui.pendingImage = { bitmap, aspect: bitmap.width / bitmap.height };
      },

      pageCommand: (command, index, options) => runPageCommand(command, index, options),
      action: (name) => {
        if (name === 'combine') return combineFiles();
        if (name === 'compress') return compressDocument();
        return undefined;
      },

      /**
       * The page tree changed underneath the viewer — after an undo, say.
       *
       * Reopening is the only honest way to show it: pdf.js has parsed the
       * old structure, and there is no way to add a page to a document it has
       * already rendered.
       */
      structureChanged: async () => {
        if (!state.session) return;
        const bytes = await state.session.refreshStructure();
        await reopenStructure(bytes);
      },
    },
  });
  return ui;
}

/**
 * Append other PDFs to the one being edited.
 *
 * The merged pages go on the end, which is what keeps every placement, field
 * value and text edit valid: nothing already in the document changes index.
 * The session is rebuilt on the merged bytes and the work is restored into
 * it, so combining is not a reason to lose twenty minutes of form filling.
 *
 * The merger deliberately drops `/AcroForm`, so a document with real fields
 * loses them — said plainly before it happens rather than discovered after.
 */
async function combineFiles() {
  const session = state.session;
  if (!session || state.busy) return;

  const files = await pickPdfFiles();
  if (!files.length) return;

  if (session.hasForm && !window.confirm(t('combine.formWarning'))) return;

  setBusy(true, t('busy.combining'));
  try {
    const inputs = [{ bytes: await session.structureBytes() }];
    for (const file of files) inputs.push({ bytes: new Uint8Array(await file.arrayBuffer()) });

    const merged = await mergePdfs(inputs);
    const snapshot = session.snapshot();
    const before = session.pageCount;

    await openBytes(merged, state.fileName);
    // Page operations are already baked into the merged bytes, so only the
    // overlay work is carried across.
    state.session.restore({ ...snapshot, pageOps: [] });
    state.ui?.structureChanged(state.viewer);
    renderForm();
    updateSaveState();
    scheduleAutosave();

    toast(t('combine.done', { count: state.session.pageCount - before }));
  } catch (err) {
    console.error(err);
    toast(t('error.combine-failed'), { error: true });
  } finally {
    setBusy(false);
  }
}

/**
 * Write a smaller copy of the finished document.
 *
 * Compression acts on the output rather than on the session: recoding images
 * is lossy, and doing it to the document being edited would mean every later
 * save compounded the loss. This produces the file once, from the same bytes
 * Download would have produced, and says what it saved.
 */
async function compressDocument() {
  const session = state.session;
  if (!session || state.busy) return;

  setBusy(true, t('busy.compressing'));
  try {
    const { bytes } = await session.save({
      flatten: store.get('flatten'),
      stripMetadata: store.get('stripMetadata'),
    });
    const result = await compressPdf(bytes);
    const after = result?.bytes ?? bytes;

    const saved = bytes.length - after.length;
    downloadBytes(after, outputName(state.fileName, '-small'));
    toast(
      saved > 0
        ? t('compress.done', { before: formatBytes(bytes.length), after: formatBytes(after.length) })
        : t('compress.none'),
    );
  } catch (err) {
    console.error(err);
    toast(t('error.compress-failed'), { error: true });
  } finally {
    setBusy(false);
  }
}

/** Ask for one or more PDFs. */
function pickPdfFiles() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/pdf,.pdf';
    input.multiple = true;
    input.addEventListener('change', () => resolve([...(input.files ?? [])]), { once: true });
    input.click();
  });
}

/**
 * Write words retyped on the page back into the document.
 *
 * The same engine call the side panel used to make, with the same refusals,
 * but reached by typing on the line rather than by filling in a form about
 * it. The page is re-rendered afterwards so the new words are there to read.
 */
async function commitLineEdit(pageIndex, line, text) {
  const session = state.session;
  if (!session) return;

  try {
    const plan = session.editText(pageIndex, line, text);
    state.textLines.delete(pageIndex);
    await refreshPreview();
    updateSaveState();
    updateEditStatus();
    scheduleAutosave();
    maybeShowReflowNote('text');
    toast(plan.mixedFonts ? t('edit.appliedMixed') : t('edit.applied'));
    announce(t('edit.applied'));
  } catch (err) {
    toast(
      t(`edit.refuse.${refusalKey(err?.code)}`, {
        chars: (err?.characters ?? []).slice(0, 6).join(' '),
      }),
      { error: true },
    );
  }
}

/**
 * Re-render the page from the document as it now reads.
 *
 * A retyped line changes bytes pdf.js has already parsed, so the canvas went
 * on showing the original wording and the change only appeared once the file
 * was downloaded — which looks exactly like the edit not working. Reopening
 * the renderer on the edited bytes is the only way to show it, the same way a
 * page command has to.
 *
 * The session keeps reading its lines from the *original* document, so the
 * line ids the edits are keyed by stay valid however many times this runs.
 */
async function refreshPreview() {
  const session = state.session;
  if (!session || !state.viewer) return;

  const bytes = await session.previewBytes();
  const scroll = $('viewer-scroll')?.scrollTop ?? 0;

  await state.viewer.open(bytes);
  await relayout({ fit: state.fitMode });
  state.ui?.structureChanged(state.viewer);
  refreshTextLayers();

  // Put the reader back where they were rather than at the top of page one.
  const scroller = $('viewer-scroll');
  if (scroller) scroller.scrollTop = scroll;
}

/**
 * Begin a document that does not exist yet.
 *
 * The editor was only ever a way to change a PDF somebody sent you. A blank
 * page makes it a way to produce one: a note, a sign, an invoice built from
 * the table tool. Everything downstream — placing text, pages, saving — is
 * the same code, because what it opens is an ordinary PDF.
 */
async function startBlankDocument() {
  if (state.busy) return;
  const choice = String($('blank-size')?.value ?? 'a4');
  const landscape = choice.endsWith('-landscape');
  const size = landscape ? choice.replace('-landscape', '') : choice;

  setBusy(true, t('busy.opening'));
  try {
    const bytes = blankDocument({ size, landscape });
    await openBytes(bytes, t('blank.name'));
    await work.save({
      bytes,
      name: state.fileName,
      pageCount: state.session.pageCount,
      snapshot: state.session.snapshot(),
    });
    toast(t('blank.started'));
  } catch (err) {
    reportOpenFailure(err);
  } finally {
    setBusy(false);
  }
}

/**
 * Run one of the page commands from the rail.
 *
 * Every one of them changes which page is which, so the work is: ask the
 * session to do it, then put the viewer back on the document it produced. The
 * session has already moved the placements; this only has to re-render.
 */
async function runPageCommand(command, index, extra = {}) {
  const session = state.session;
  if (!session || state.busy) return;

  setBusy(true, t('busy.pages'));
  try {
    const options = command === 'rotate' ? { degrees: 90, ...extra } : extra;
    // A blank page goes *after* the one being looked at: "add a page" while
    // reading page three means a new page four, not a new page three.
    const target = command === 'insert' ? index + 1 : index;
    const bytes = await session.pageCommand(command, target, options);
    if (!bytes) return;

    await reopenStructure(bytes);
    const reported = command === 'insert' ? target + 1 : index + 1;
    toast(t(`pages.${PAGE_MESSAGES[command] ?? 'rotated'}`, { page: reported }));
  } catch (err) {
    if (err instanceof PdfError && err.code === 'last-page') {
      toast(t('pages.lastPage'), { error: true });
    } else {
      console.error(err);
      toast(t('error.page-failed'), { error: true });
    }
  } finally {
    setBusy(false);
  }
}

/** Command name -> the dictionary key that reports it. */
const PAGE_MESSAGES = {
  rotate: 'rotated',
  insert: 'inserted',
  delete: 'deleted',
  duplicate: 'duplicated',
  extract: 'extracted',
  reorder: 'reordered',
};

/**
 * Put the viewer back on a rebuilt document.
 *
 * The extracted-text cache and every rendered page belong to the structure
 * that just changed, so both are dropped rather than reconciled — a line
 * cached against page three is worse than no cache at all once page three is
 * a different page.
 */
async function reopenStructure(bytes) {
  state.textLines.clear();
  closeLineEditor();
  await state.viewer.open(bytes);
  await relayout({ fit: state.fitMode });
  state.ui?.structureChanged(state.viewer);
  renderExplain();
  updateEditStatus();
  renderForm();
  updateSaveState();
  scheduleAutosave();
}

/**
 * Arm a signature and switch to the tool that places it.
 *
 * Choosing a signature and then having to find the signature tool is a step
 * nobody expects: "use this" plainly means "I want to put this on the page".
 * Every path that produces a stamp — drawn, typed, photographed, or picked
 * from the saved list — goes through here so they all behave the same way.
 */
function armStamp(stamp) {
  state.pendingStamp = stamp;
  state.ui?.setMode('signature');
  return stamp;
}

/**
 * Ask for an image file and decode it.
 *
 * The input is created and thrown away rather than kept in the markup,
 * because a file input that has already been used will not re-fire `change`
 * for the same file — so a user who places a logo, undoes, and picks the same
 * logo again would get nothing at all.
 */
function pickImageFile() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp,image/gif';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      try {
        const bitmap = await loadSignatureImage(file, { removeBackground: false });
        resolve({ bitmap, aspect: bitmap.width / bitmap.height });
      } catch {
        toast(t('error.unsupported-image'), { error: true });
        resolve(null);
      }
    }, { once: true });
    input.click();
  });
}

/** A blob from the snapshot tool, as the bitmap a placement stores. */
async function blobToBitmap(blob) {
  try {
    return await loadSignatureImage(blob, { removeBackground: false });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Browser support
// ---------------------------------------------------------------------------

/**
 * Features the editor cannot work without.
 *
 * Checked up front and reported in one sentence, because the alternative is a
 * tool that looks functional and fails at the moment the user tries to save —
 * after they have done the work.
 */
function unsupported() {
  const missing = [];
  if (typeof window.CompressionStream !== 'function') missing.push('CompressionStream');
  if (typeof window.structuredClone !== 'function') missing.push('structuredClone');
  if (typeof window.createImageBitmap !== 'function') missing.push('createImageBitmap');
  if (!window.PointerEvent) missing.push('PointerEvent');
  return missing;
}

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

function applyTheme(theme) {
  const dark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);

  document.documentElement.classList.toggle('dark', dark);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#171a22' : '#f6f7f9');

  for (const icon of document.querySelectorAll('[data-theme-icon]')) {
    icon.hidden = icon.dataset.themeIcon !== theme;
  }
  const button = $('theme-toggle');
  if (button) {
    const label = t(`theme.${theme}`);
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
  }
}

function initTheme() {
  applyTheme(store.get('theme'));
  $('theme-toggle')?.addEventListener('click', () => {
    const order = ['system', 'light', 'dark'];
    const next = order[(order.indexOf(store.get('theme')) + 1) % order.length];
    store.set({ theme: next });
    applyTheme(next);
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (store.get('theme') === 'system') applyTheme('system');
  });
}

// ---------------------------------------------------------------------------
// Chrome: toast, live region, busy state
// ---------------------------------------------------------------------------

let toastTimer = 0;

function toast(message, { error = false } = {}) {
  const node = $('toast');
  if (!node) return;
  node.textContent = message;
  node.hidden = false;
  node.classList.toggle('toast-error', error);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    node.hidden = true;
  }, error ? 7000 : 3200);
}

function announce(message) {
  const region = $('live-region');
  if (region) region.textContent = message;
}

function setBusy(busy, label = '') {
  state.busy = busy;
  const overlay = $('busy');
  if (overlay) {
    overlay.hidden = !busy;
    const text = $('busy-label');
    if (text) text.textContent = label;
  }
  for (const node of document.querySelectorAll('[data-disable-when-busy]')) {
    node.disabled = busy;
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return t('unit.bytes', { count: bytes });
  const kb = bytes / 1024;
  if (kb < 1024) return `${formatNumber(Math.round(kb))} KB`;
  return `${formatNumber(Number((kb / 1024).toFixed(1)))} MB`;
}

// ---------------------------------------------------------------------------
// Opening a document
// ---------------------------------------------------------------------------

async function openFile(file) {
  if (!file) return;
  if (file.size === 0) {
    toast(t('error.empty-file'), { error: true });
    return;
  }

  // Cancel the previous document's pending autosave before its snapshot can
  // be written against the new document's bytes.
  clearTimeout(state.autosaveTimer);
  state.autosaveTimer = 0;

  setBusy(true, t('busy.opening'));
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    await openBytes(bytes, file.name);
    await work.save({
      bytes,
      name: file.name,
      pageCount: state.session.pageCount,
      snapshot: state.session.snapshot(),
    });
  } catch (err) {
    reportOpenFailure(err);
  } finally {
    setBusy(false);
  }
}

async function openBytes(bytes, name) {
  const session = await EditSession.open(bytes);

  state.session = session;
  state.fileName = name || 'document.pdf';
  state.selectedId = null;
  state.output = null;

  if (!state.viewer) {
    state.viewer = new Viewer($('pages'));
  }
  await state.viewer.open(bytes);

  $('intro')?.setAttribute('hidden', '');
  $('workspace')?.removeAttribute('hidden');
  $('file-name').textContent = state.fileName;
  const meta = t('doc.meta', {
    pages: session.pageCount,
    size: formatBytes(bytes.length),
  });
  $('file-meta').textContent = meta;

  // The shell has to be showing before the first layout: the viewer resolves
  // its scroll root from the ancestry of the container it lays out into, and
  // a hidden shell has no width to fit the page to.
  state.ui?.show(true);
  state.ui?.setFileInfo(state.fileName, meta);
  state.ui?.setSession(session, state.viewer);

  await relayout({ fit: true });
  state.textLines.clear();
  closeLineEditor();
  renderExplain();
  updateEditStatus();
  renderForm();
  renderToolPanels();
  renderPlacements();
  updateSaveState();

  announce(t('a11y.opened', { name: state.fileName, pages: session.pageCount }));
}

/**
 * Turn an engine error into a sentence a person can act on.
 *
 * The engine's codes are deliberately specific — `encrypted` is a different
 * problem from `no-catalog` and needs different advice — and flattening them
 * all to "could not open file" is what makes a tool feel broken.
 */
function reportOpenFailure(err) {
  const code = err instanceof PdfError ? err.code : null;
  const known = ['encrypted', 'no-catalog', 'no-pages', 'too-many-pages'];
  const key = known.includes(code) ? `error.${code}` : 'error.open-failed';
  toast(t(key), { error: true });
  announce(t(key));
}

async function relayout({ fit = false } = {}) {
  const viewer = state.viewer;
  if (!viewer) return;

  if (fit || state.fitMode) {
    const available = $('viewer-scroll').clientWidth - 32;
    // Layout once at scale 1 to learn the page widths, then fit.
    if (!viewer.pages.length) await viewer.layout(1);
    state.scale = viewer.fitScale(Math.max(240, available));
    state.fitMode = true;
  }

  await viewer.layout(state.scale);
  viewer.onPageRendered = (index) => {
    state.ui?.attachPage(index);
    state.ui?.renderPage(index);
    renderTextLayer(index);
  };

  $('zoom-level').textContent = `${Math.round(state.scale * 100)}%`;
  state.ui?.renderAll();
  refreshTextLayers();

  if (viewer.degraded) toast(t('warn.large-document'));
}

function closeDocument() {
  // Drop any pending autosave first: it holds a snapshot of the document being
  // closed, and letting it fire after the next one is opened would store this
  // document's placements against that document's bytes.
  clearTimeout(state.autosaveTimer);
  state.autosaveTimer = 0;

  state.viewer?.close();
  state.session = null;
  state.output = null;
  state.selectedId = null;
  state.ui?.show(false);
  state.ui?.closePanel();
  $('workspace')?.setAttribute('hidden', '');
  $('intro')?.removeAttribute('hidden');
}

// ---------------------------------------------------------------------------
// Explain-why panel
// ---------------------------------------------------------------------------

/**
 * Say what the document is and what can be done to it.
 *
 * This is the panel the spec calls the one nobody can copy, and the reason is
 * not technical: every competitor *could* build it, but none has, so thousands
 * of people search "why can't I edit text in my PDF" and find forum threads
 * instead of an answer. Answering it inside the tool, at the moment it
 * matters, is the whole point.
 */
function renderExplain() {
  const session = state.session;
  const panel = $('explain');
  if (!session || !panel) return;

  const report = session.report;
  const verdictKey = `explain.${report.verdict}`;

  $('explain-verdict').textContent = t(verdictKey);
  $('explain-detail').textContent = t(`explain.${report.verdict}.detail`);

  const list = $('explain-facts');
  list.replaceChildren();

  const facts = [];
  if (report.scannedPages > 0) {
    facts.push(t('explain.fact.scannedPages', { count: report.scannedPages }));
  }
  if (report.textPages > 0) {
    facts.push(t('explain.fact.textPages', { count: report.textPages }));
  }
  if (!report.embeddedEverywhere) facts.push(t('explain.fact.fontMissing'));
  if (report.anySubset) facts.push(t('explain.fact.subset'));
  if (session.hasForm) {
    facts.push(t('explain.fact.hasForm', { count: session.form.fields.filter((f) => f.kind !== 'button').length }));
  } else {
    facts.push(t('explain.fact.noForm'));
  }
  if (report.truncated) facts.push(t('explain.fact.truncated', { count: report.analysed }));

  for (const fact of facts) {
    const li = document.createElement('li');
    li.textContent = fact;
    list.append(li);
  }

  panel.hidden = false;
}

// ---------------------------------------------------------------------------
// The form panel
// ---------------------------------------------------------------------------

/**
 * Render the form's fields as real inputs.
 *
 * When there are none, this is where the scanned-form path begins: rather than
 * an empty panel, the user is told the document has no fields and pointed at
 * the tool that works anyway. That is the case the spec identifies as the
 * biggest blocked audience, and the one Adobe's free tier cannot help with.
 */
function renderForm() {
  const session = state.session;
  const container = $('form-fields');
  if (!session || !container) return;

  container.replaceChildren();
  const fields = session.form.fields.filter((f) => f.kind !== 'button');

  $('form-empty').hidden = fields.length > 0;
  $('form-count').textContent = fields.length ? t('form.count', { count: fields.length }) : '';

  for (const field of fields) {
    container.append(fieldRow(session, field));
  }
}

function fieldRow(session, field) {
  const row = document.createElement('div');
  row.className = 'field-row';

  const id = `field-${field.id}`;
  const label = document.createElement('label');
  label.className = 'label';
  label.htmlFor = id;
  label.textContent = field.label || field.name || t('form.unnamed');

  if (field.flags.required) {
    const mark = document.createElement('span');
    mark.className = 'ml-1 text-rose-600 dark:text-rose-400';
    mark.textContent = '*';
    mark.setAttribute('aria-label', t('form.required'));
    label.append(mark);
  }

  const meta = document.createElement('p');
  meta.className = 'hint';
  meta.textContent = t('form.onPage', { page: field.pageIndex + 1 });

  let input;

  if (field.kind === 'checkbox') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'h-5 w-5 rounded border-ink-300 text-indigo-600 focus:ring-indigo-500';
    input.checked = field.value !== 'Off' && field.value !== '';
    input.addEventListener('change', () => {
      session.setField(field.id, input.checked);
      scheduleAutosave();
      updateSaveState();
    });
  } else if (field.kind === 'radio') {
    input = document.createElement('div');
    input.className = 'mt-1 flex flex-wrap gap-3';
    input.setAttribute('role', 'radiogroup');
    input.setAttribute('aria-labelledby', id);
    label.id = id;

    for (const option of field.options) {
      const wrap = document.createElement('label');
      wrap.className = 'inline-flex min-h-[2.5rem] cursor-pointer items-center gap-1.5 text-sm';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = `radio-${field.id}`;
      radio.value = option;
      radio.checked = field.value === option;
      radio.className = 'h-4 w-4 border-ink-300 text-indigo-600 focus:ring-indigo-500';
      radio.addEventListener('change', () => {
        session.setField(field.id, option);
        scheduleAutosave();
        updateSaveState();
      });
      const text = document.createElement('span');
      text.textContent = option;
      wrap.append(radio, text);
      input.append(wrap);
    }
  } else if (field.kind === 'choice') {
    input = document.createElement('select');
    input.id = id;
    input.className = 'input mt-1';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = t('form.choose');
    input.append(blank);
    for (const option of field.options) {
      const node = document.createElement('option');
      node.value = option.value;
      node.textContent = option.label;
      node.selected = field.value === option.value || field.value === option.label;
      input.append(node);
    }
    input.addEventListener('change', () => {
      session.setField(field.id, input.value);
      scheduleAutosave();
      updateSaveState();
    });
  } else if (field.kind === 'signature') {
    input = document.createElement('p');
    input.className = 'mt-1 rounded-lg bg-ink-100 px-3 py-2 text-sm text-ink-600 dark:bg-ink-800 dark:text-ink-300';
    input.textContent = t('form.signatureField');
  } else if (field.flags.multiline) {
    input = document.createElement('textarea');
    input.id = id;
    input.rows = 3;
    input.className = 'input mt-1';
    input.value = field.value;
    bindTextField(session, field, input);
  } else {
    input = document.createElement('input');
    input.id = id;
    input.type = field.flags.password ? 'password' : 'text';
    input.className = 'input mt-1';
    input.value = field.value;
    if (field.maxLen > 0) input.maxLength = field.maxLen;
    bindTextField(session, field, input);
  }

  if (field.flags.readOnly && 'disabled' in input) {
    input.disabled = true;
    meta.textContent += ` · ${t('form.readOnly')}`;
  }

  if (field.kind === 'checkbox') {
    const inline = document.createElement('label');
    inline.className = 'flex min-h-[2.75rem] cursor-pointer items-center gap-2';
    input.id = id;
    inline.append(input, label);
    row.append(inline, meta);
  } else {
    row.append(label, input, meta);
  }

  const warning = document.createElement('p');
  warning.className = 'hint mt-1 text-amber-700 dark:text-amber-400';
  warning.hidden = true;
  warning.dataset.fieldWarning = field.id;
  row.append(warning);

  return row;
}

/**
 * Bind a text input, warning immediately about text that cannot be drawn.
 *
 * Telling someone at save time that their Hindi name could not be written into
 * the form — after they have filled in thirty fields — is the worst possible
 * moment. The check is the same one the writer uses, so what it says here and
 * what happens at save cannot disagree.
 */
function bindTextField(session, field, input) {
  const commit = () => {
    session.setField(field.id, input.value);
    scheduleAutosave();
    updateSaveState();

    const warning = document.querySelector(`[data-field-warning="${field.id}"]`);
    if (!warning) return;

    const check = encodable(input.value);
    if (check.ok) {
      warning.hidden = true;
      return;
    }
    warning.hidden = false;
    warning.textContent = t('error.script-in-field', {
      script: t(`script.${check.script}`),
      characters: check.missing.slice(0, 6).join(' '),
    });
  };

  input.addEventListener('input', commit);
  input.addEventListener('change', commit);
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function selectTool(tool) {
  state.tool = tool;
  store.set({ tool });

  for (const button of document.querySelectorAll('[data-tool]')) {
    const active = button.dataset.tool === tool;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('[data-tool-panel]')) {
    panel.hidden = panel.dataset.toolPanel !== tool;
  }

  $('pages').dataset.tool = tool;
  $('placement-hint').textContent = t(`hint.${tool}`);

  if (tool !== 'edit') closeLineEditor();
  refreshTextLayers();
}

function renderToolPanels() {
  renderSignatureList();
  renderTextOptions();
}

// --- Sign ------------------------------------------------------------------

let pad = null;

function initSignaturePad() {
  const canvas = $('sig-canvas');
  if (!canvas) return;

  pad = new SignaturePad(canvas, {
    color: '#101010',
    onChange: () => {
      $('sig-save').disabled = pad.isEmpty;
      $('sig-use').disabled = pad.isEmpty;
    },
  });

  const resize = () => pad.resize();
  window.addEventListener('resize', resize);

  $('sig-clear')?.addEventListener('click', () => pad.clear());
  $('sig-undo')?.addEventListener('click', () => pad.undoStroke());

  $('sig-use')?.addEventListener('click', () => {
    const drawn = pad.toStrokes();
    if (!drawn) return;
    armStamp({ kind: 'ink', strokes: drawn.strokes, aspect: drawn.aspect });
    announce(t('sign.ready'));
    toast(t('sign.ready'));
  });

  $('sig-save')?.addEventListener('click', () => {
    const drawn = pad.toStrokes();
    if (!drawn) return;
    const saved = store.addSignature({ kind: 'draw', strokes: drawn.strokes, aspect: drawn.aspect });
    if (!saved) {
      toast(t('error.signature-not-saved'), { error: true });
      return;
    }
    renderSignatureList();
    armStamp({ kind: 'ink', strokes: drawn.strokes, aspect: drawn.aspect });
    toast(t('sign.saved'));
  });

  // Typed signature.
  const typeInput = $('sig-type-text');
  const typeFace = $('sig-type-face');
  const preview = $('sig-type-preview');

  const renderTyped = () => {
    const bitmap = renderTypedSignature(typeInput.value, { face: typeFace.value });
    preview.replaceChildren();
    $('sig-type-use').disabled = !bitmap;
    $('sig-type-save').disabled = !bitmap;
    if (!bitmap) return;

    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.className = 'max-h-16 w-auto';
    canvas.getContext('2d')?.putImageData(
      new ImageData(new Uint8ClampedArray(bitmap.data), bitmap.width, bitmap.height),
      0,
      0,
    );
    preview.append(canvas);
    preview.dataset.ready = 'true';
  };

  typeInput?.addEventListener('input', renderTyped);
  typeFace?.addEventListener('change', renderTyped);

  $('sig-type-use')?.addEventListener('click', () => {
    const bitmap = renderTypedSignature(typeInput.value, { face: typeFace.value });
    if (!bitmap) return;
    armStamp({ kind: 'image', bitmap, aspect: bitmap.width / bitmap.height });
    toast(t('sign.ready'));
  });

  $('sig-type-save')?.addEventListener('click', () => {
    const bitmap = renderTypedSignature(typeInput.value, { face: typeFace.value });
    if (!bitmap) return;
    const saved = store.addSignature({ kind: 'type', text: typeInput.value, face: typeFace.value });
    if (!saved) {
      toast(t('error.signature-not-saved'), { error: true });
      return;
    }
    renderSignatureList();
    armStamp({ kind: 'image', bitmap, aspect: bitmap.width / bitmap.height });
    toast(t('sign.saved'));
  });

  // Photographed signature.
  $('sig-upload')?.addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true, t('busy.reading-image'));
    try {
      const bitmap = await loadSignatureImage(file, { removeBackground: $('sig-remove-bg').checked });
      armStamp({ kind: 'image', bitmap, aspect: bitmap.width / bitmap.height });

      const dataUrl = bitmapToDataUrl(bitmap, 'image/png');
      if (dataUrl && dataUrl.length < 180_000) {
        store.addSignature({ kind: 'image', dataUrl, aspect: bitmap.width / bitmap.height });
        renderSignatureList();
      }
      toast(t('sign.ready'));
    } catch (err) {
      toast(t(err?.message === 'unsupported-image' ? 'error.unsupported-image' : 'error.image-failed'), {
        error: true,
      });
    } finally {
      setBusy(false);
      event.target.value = '';
    }
  });
}

function renderSignatureList() {
  const list = $('sig-saved');
  if (!list) return;

  const signatures = store.signatures;
  list.replaceChildren();
  $('sig-saved-empty').hidden = signatures.length > 0;

  for (const signature of signatures) {
    const item = document.createElement('li');
    item.className = 'sig-item';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sig-pick';
    button.setAttribute('aria-label', t('sign.useSaved'));

    if (signature.kind === 'draw') {
      const canvas = document.createElement('canvas');
      canvas.className = 'h-10 w-full';
      button.append(canvas);
      // Drawn after insertion, so getBoundingClientRect has a size to read.
      requestAnimationFrame(() => drawStrokes(canvas, signature.strokes));
    } else if (signature.kind === 'type') {
      const span = document.createElement('span');
      span.className = 'truncate text-base';
      span.style.fontFamily = (SCRIPT_FACES.find((f) => f.id === signature.face) ?? SCRIPT_FACES[0]).stack;
      span.textContent = signature.text;
      button.append(span);
    } else {
      const img = document.createElement('img');
      img.src = signature.dataUrl;
      img.alt = t('sign.savedImage');
      img.className = 'h-10 w-auto object-contain';
      button.append(img);
    }

    button.addEventListener('click', async () => {
      armStamp(await stampFromSignature(signature));
      toast(t('sign.ready'));
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-icon-sm';
    remove.setAttribute('aria-label', t('sign.remove'));
    remove.textContent = '✕';
    remove.addEventListener('click', () => {
      store.removeSignature(signature.id);
      renderSignatureList();
    });

    item.append(button, remove);
    list.append(item);
  }
}

async function stampFromSignature(signature) {
  if (signature.kind === 'draw') {
    return { kind: 'ink', strokes: signature.strokes, aspect: signature.aspect ?? 3 };
  }
  if (signature.kind === 'type') {
    const bitmap = renderTypedSignature(signature.text, { face: signature.face });
    return bitmap ? { kind: 'image', bitmap, aspect: bitmap.width / bitmap.height } : null;
  }
  const bitmap = await dataUrlToBitmap(signature.dataUrl);
  return bitmap ? { kind: 'image', bitmap, aspect: bitmap.width / bitmap.height } : null;
}

// --- Text ------------------------------------------------------------------

function renderTextOptions() {
  const faceSelect = $('text-face');
  if (faceSelect && !faceSelect.options.length) {
    for (const [key, face] of Object.entries(FACES)) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = face.label;
      faceSelect.append(option);
    }
  }
  if (faceSelect) faceSelect.value = store.get('face') || DEFAULT_FACE;
  if ($('text-size')) $('text-size').value = String(store.get('size'));
  if ($('text-size-value')) $('text-size-value').textContent = `${store.get('size')} pt`;
  if ($('text-color')) $('text-color').value = store.get('color');
}


// ---------------------------------------------------------------------------
// Editing the document's own text
// ---------------------------------------------------------------------------

/**
 * Draw a clickable box over every line of real text on a page.
 *
 * This is what turns "a picture of a document" into something you can edit:
 * the boxes are positioned from the same geometry the writer uses, so what the
 * user clicks and what gets changed are the same thing by construction.
 *
 * Built only for rendered pages and only while the edit tool is active — a
 * 200-page document would otherwise create tens of thousands of nodes for text
 * nobody is looking at.
 */
async function renderTextLayer(pageIndex) {
  const session = state.session;
  const overlay = state.viewer?.overlayFor(pageIndex);
  const geometry = session?.geometryFor(pageIndex);
  if (!session || !overlay || !geometry) return;

  overlay.querySelectorAll('[data-line-id]').forEach((n) => n.remove());

  // The document's own words are editable whenever the arrow is the live
  // tool, not only inside a panel. Picking a drawing tool takes them out of
  // the way again so a stroke across a paragraph draws rather than selects.
  const editable = state.ui?.mode === 'select' || state.tool === 'edit';
  if (!editable) return;

  // Never rebuild the layer while a line is being typed into. Pages render
  // lazily, so a refresh can land in the middle of a sentence; the box
  // survives it, but the strip underneath reappearing on top of it does not
  // help anyone. The refresh after the commit puts everything right.
  if (state.ui?.openEditor) return;

  let lines = state.textLines.get(pageIndex);
  if (!lines) {
    lines = await session.textLines(pageIndex);
    state.textLines.set(pageIndex, lines);
  }

  for (const line of lines) {
    const box = pdfRectToCanvas(geometry, state.scale, line.rect);
    if (!(box.width > 1) || !(box.height > 1)) continue;

    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'text-line';
    node.dataset.lineId = line.id;
    node.dataset.pageIndex = String(pageIndex);
    node.style.left = box.x + 'px';
    node.style.top = box.y + 'px';
    node.style.width = box.width + 'px';
    node.style.height = box.height + 'px';

    const edited = session.textEdits[pageIndex]?.[line.id];
    if (edited !== undefined) node.dataset.edited = 'true';
    // A line retyped to nothing is deleted, so it gets no "changed" tint:
    // an empty green rectangle where words used to be looks like a fault
    // rather than like the words having gone.
    if (edited === '') node.dataset.removed = 'true';
    if (!line.editable) node.dataset.locked = 'true';

    node.title = edited ?? line.text;
    node.setAttribute('aria-label', t('edit.lineLabel', { text: (edited ?? line.text).slice(0, 60) }));

    // One click offers what can be done with the words; two edits them where
    // they are. The same pair as every object on the page.
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      if (event.detail > 1) return;
      state.ui?.showSelectionPopup({
        pageIndex,
        line,
        box: pdfRectToCanvas(geometry, state.scale, line.rect),
      });
    });

    node.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      state.ui?.beginLineEdit(pageIndex, line);
    });

    overlay.append(node);
  }
}

/** Refresh the text layer on every rendered page. */
function refreshTextLayers() {
  if (!state.viewer) return;
  for (const page of state.viewer.pages) renderTextLayer(page.index);
}

/** Open the side panel on one line of text. */
function openLineEditor(pageIndex, line) {
  const session = state.session;
  if (!session) return;

  state.editingLine = { pageIndex, line };

  for (const node of document.querySelectorAll('[data-line-id]')) delete node.dataset.selected;
  document
    .querySelector('[data-line-id="' + line.id + '"][data-page-index="' + pageIndex + '"]')
    ?.setAttribute('data-selected', 'true');

  const panel = $('edit-active');
  const input = $('edit-value');
  const meta = $('edit-meta');
  const warning = $('edit-warning');
  if (!panel || !input) return;

  panel.hidden = false;
  input.value = session.textEdits[pageIndex]?.[line.id] ?? line.text;
  input.focus();
  input.select();

  if (meta) {
    meta.textContent = t('edit.lineMeta', {
      page: pageIndex + 1,
      size: Math.round(line.size * 10) / 10,
      font: line.font?.baseFont || '-',
    });
  }

  if (warning) {
    warning.hidden = line.editable;
    if (!line.editable) warning.textContent = t('edit.refuse.composite', { chars: '' });
  }

  const apply = $('edit-apply');
  if (apply) apply.disabled = !line.editable;
  const revert = $('edit-revert');
  if (revert) revert.hidden = session.textEdits[pageIndex]?.[line.id] === undefined;
}

function closeLineEditor() {
  state.editingLine = null;
  const panel = $('edit-active');
  if (panel) panel.hidden = true;
  for (const node of document.querySelectorAll('[data-line-id]')) delete node.dataset.selected;
}

/**
 * Say once that a PDF page has no word wrap.
 *
 * People expect a longer line to push the rest of the page down, because
 * every other editor they have used does that. A PDF page is not a document
 * in that sense — each piece of text sits where it is placed — and finding
 * that out by looking at a ruined page is worse than being told.
 *
 * Shown once per document and dismissed for the session: a note that returns
 * every time is one nobody reads.
 */
let reflowNoteShown = false;

function maybeShowReflowNote(kind) {
  if (reflowNoteShown) return;
  if (kind !== 'text') return;
  const note = $('reflow-note');
  if (!note) return;
  reflowNoteShown = true;
  note.hidden = false;
}

/** Map an engine refusal code onto its translation key suffix. */
function refusalKey(code) {
  switch (code) {
    case 'composite-font':
      return 'composite';
    case 'glyph-not-in-subset':
      return 'subset';
    case 'unsupported-script':
      return 'script';
    case 'no-font':
      return 'noFont';
    default:
      return 'other';
  }
}

/** Commit the edit currently in the panel. */
function applyLineEdit() {
  const session = state.session;
  const active = state.editingLine;
  const input = $('edit-value');
  if (!session || !active || !input) return;

  try {
    const plan = session.editText(active.pageIndex, active.line, input.value);
    state.textLines.delete(active.pageIndex);
    refreshPreview();
    updateSaveState();
    updateEditStatus();
    scheduleAutosave();
    maybeShowReflowNote('text');
    closeLineEditor();
    toast(plan.mixedFonts ? t('edit.appliedMixed') : t('edit.applied'));
    announce(t('edit.applied'));
  } catch (err) {
    const warning = $('edit-warning');
    if (!warning) return;
    warning.hidden = false;
    warning.textContent = t('edit.refuse.' + refusalKey(err?.code), {
      chars: (err?.characters ?? []).slice(0, 6).join(' '),
    });
  }
}

/** Undo one line's edit, restoring the document's original wording. */
function revertLineEdit() {
  const session = state.session;
  const active = state.editingLine;
  if (!session || !active) return;

  session.revertText(active.pageIndex, active.line.id);
  state.textLines.delete(active.pageIndex);
  refreshPreview();
  updateSaveState();
  updateEditStatus();
  scheduleAutosave();
  closeLineEditor();
  toast(t('edit.reverted'));
}

/** The one-line summary above the editor panel. */
function updateEditStatus() {
  const node = $('edit-status');
  const session = state.session;
  if (!node || !session) return;

  const changed = session.textEditCount;
  if (changed > 0) {
    node.textContent = t('edit.changed', { count: changed });
  } else if (session.verdict === 'scanned') {
    node.textContent = t('edit.scanned');
  } else {
    node.textContent = t('edit.ready');
  }
}

/**
 * Draw every placement.
 *
 * The object layer moved into `editor-ui.js`, where a placement is a live
 * thing with handles rather than a preview. This stays as the one name the
 * rest of this file calls, so the hand-over is a single line rather than
 * forty call sites.
 */
function renderPlacements() {
  state.ui?.renderAll();
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

function updateSaveState() {
  const session = state.session;
  const button = $('btn-save');
  if (!button || !session) return;

  const pending =
    session.placements.length + Object.keys(session.fieldValues).length + session.textEditCount;
  button.disabled = pending === 0;
  $('save-hint').textContent = pending ? t('save.pending', { count: pending }) : t('save.nothing');

  $('btn-undo').disabled = !session.canUndo;
  $('btn-redo').disabled = !session.canRedo;
}

/**
 * Build the file and show what changed before handing it over.
 *
 * The summary is the fourth of the spec's trust features, and it exists
 * because an editor that silently rewrites a document asks for a lot of faith.
 * Saying "3 fields filled, 1 page touched, metadata removed, 412 KB → 398 KB"
 * costs one dialog and answers the question before it is asked.
 */
async function save() {
  const session = state.session;
  if (!session) return;

  setBusy(true, t('busy.saving'));
  try {
    const flatten = $('opt-flatten')?.checked ?? true;
    const stripMetadata = $('opt-strip')?.checked ?? true;
    const { bytes, summary } = await session.save({ flatten, stripMetadata });

    state.output = { bytes, summary };
    showSummary(summary);
  } catch (err) {
    toast(t('error.save-failed'), { error: true });
    announce(t('error.save-failed'));
    if (err) console.error(err);
  } finally {
    setBusy(false);
  }
}

function showSummary(summary) {
  const dialog = $('summary-dialog');
  if (!dialog) return;

  // The file, named and measured, as the one fact anyone wants here.
  const name = $('summary-name');
  if (name) name.textContent = outputName(state.fileName);
  const size = $('summary-size');
  if (size) {
    const delta = summary.bytesAfter - summary.bytesBefore;
    size.textContent = `${formatBytes(summary.bytesAfter)}${
      delta === 0 ? '' : ` (${delta > 0 ? '+' : '−'}${formatBytes(Math.abs(delta))})`
    }`;
  }

  // Then what changed, as lines someone would actually read. Nothing is
  // listed at zero: "Fields filled: 0" is a row that costs attention to
  // learn nothing.
  const list = $('summary-list');
  list.replaceChildren();

  const rows = [];
  if (summary.pagesTouched.length) {
    rows.push(t('summary.linePages', { pages: summary.pagesTouched.map((p) => p + 1).join(', ') }));
  }
  if (summary.placements) rows.push(t('summary.lineMarks', { count: summary.placements }));
  if (summary.fieldsFilled) rows.push(t('summary.lineFields', { count: summary.fieldsFilled }));
  if (summary.textEdits) rows.push(t('summary.lineText', { count: summary.textEdits }));
  if (summary.flattened) rows.push(t('summary.lineLocked', { count: summary.flattened }));
  if (summary.metadataRemoved) rows.push(t('summary.lineMetadata'));
  if (!rows.length) rows.push(t('summary.lineNothing'));

  for (const line of rows) {
    const li = document.createElement('li');
    li.textContent = line;
    list.append(li);
  }

  const warnings = $('summary-warnings');
  warnings.replaceChildren();
  warnings.hidden = summary.fieldsRejected.length === 0;

  for (const rejected of summary.fieldsRejected) {
    const li = document.createElement('li');
    li.textContent = describeRejection(rejected);
    warnings.append(li);
  }

  dialog.showModal();
}

function describeRejection(rejected) {
  const name = rejected.name || t('form.unnamed');
  if (rejected.reason === 'unsupported-script') {
    return t('reject.script', { name, script: t(`script.${rejected.script}`) });
  }
  if (rejected.reason === 'too-long') return t('reject.tooLong', { name, limit: rejected.limit });
  if (rejected.reason === 'read-only') return t('reject.readOnly', { name });
  if (rejected.reason === 'not-an-option') return t('reject.notAnOption', { name });
  return t('reject.other', { name });
}

function download() {
  const output = state.output;
  if (!output) return;
  downloadBytes(output.bytes, outputName(state.fileName));
}

/** Hand bytes to the browser as a download. */
function downloadBytes(bytes, name) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked on a timeout rather than immediately: Safari cancels an in-flight
  // download when the object URL disappears from under it.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);

  announce(t('a11y.downloaded'));
}

function outputName(name, suffix = '-edited') {
  const base = String(name || 'document.pdf').replace(/\.pdf$/i, '');
  return `${base}${suffix}.pdf`;
}

function printOutput() {
  const output = state.output;
  if (!output) return;

  // Printing from a hidden iframe keeps the user on the page. A new tab would
  // be blocked as a popup about half the time.
  const blob = new Blob([output.bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = url;
  frame.addEventListener('load', () => {
    try {
      frame.contentWindow?.focus();
      frame.contentWindow?.print();
    } catch {
      toast(t('error.print-failed'), { error: true });
    }
    setTimeout(() => {
      frame.remove();
      URL.revokeObjectURL(url);
    }, 60_000);
  });
  document.body.append(frame);
}

// ---------------------------------------------------------------------------
// Work in progress
// ---------------------------------------------------------------------------

function scheduleAutosave() {
  clearTimeout(state.autosaveTimer);
  state.autosaveTimer = window.setTimeout(() => flushAutosave(), AUTOSAVE_DEBOUNCE_MS);
}

/** Write the snapshot now, cancelling any pending debounce. */
function flushAutosave() {
  clearTimeout(state.autosaveTimer);
  state.autosaveTimer = 0;
  if (!state.session) return null;
  // Tagged with the document it belongs to, so a write still in flight when
  // another file is opened is refused rather than grafted onto that file.
  return work.saveSnapshot(
    state.session.snapshot(),
    documentKey(state.fileName, state.session.original),
  );
}

/**
 * Write pending work before the page goes away.
 *
 * Without this the debounce is a hole in the one promise this feature makes:
 * the edit made in the last second before an accidental refresh — which is the
 * most likely moment for one — would be the edit that is lost.
 *
 * `visibilitychange` is the primary signal because it fires early enough that
 * the browser will still finish an IndexedDB transaction. `pagehide` is the
 * backup for the case where the tab is closed outright.
 */
function initAutosaveFlush() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAutosave();
  });
  window.addEventListener('pagehide', () => flushAutosave());
}

/**
 * Offer to pick up where the user left off.
 *
 * Offered rather than restored silently: the document is reopened from this
 * device's storage, and someone who has finished with a bank statement should
 * not find it back on screen without having asked.
 */
async function offerRestore() {
  const banner = $('restore');
  if (!banner) return;

  const found = await work.peek();
  if (!found) return;

  const hours = Math.max(1, Math.round((Date.now() - found.savedAt) / 3_600_000));
  $('restore-text').textContent = t('restore.text', { name: found.name, hours });
  banner.hidden = false;

  $('restore-open')?.addEventListener('click', async () => {
    setBusy(true, t('busy.opening'));
    try {
      const record = await work.load();
      if (!record) {
        toast(t('error.restore-failed'), { error: true });
        return;
      }
      await openBytes(record.bytes, record.name);
      state.session.restore(record.snapshot);

      // Stored work can include pages that were added, removed or turned.
      // The viewer was opened on the original bytes a moment ago, so it has
      // to be put back on the structure those operations produce — otherwise
      // the restored placements sit on pages that no longer match.
      if (state.session.pageOps.length) {
        await reopenStructure(await state.session.refreshStructure());
      }

      renderForm();
      renderPlacements();
      updateSaveState();
      banner.hidden = true;
      toast(t('restore.done'));
    } catch (err) {
      reportOpenFailure(err);
    } finally {
      setBusy(false);
    }
  });

  $('restore-discard')?.addEventListener('click', async () => {
    await work.discard();
    banner.hidden = true;
    toast(t('restore.discarded'));
  });
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function initFileIntake() {
  const zone = $('drop-zone');
  const input = $('file-input');

  input?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    openFile(file);
    event.target.value = '';
  });

  if (!zone) return;

  for (const type of ['dragenter', 'dragover']) {
    zone.addEventListener(type, (event) => {
      event.preventDefault();
      zone.dataset.dragging = 'true';
    });
  }
  for (const type of ['dragleave', 'dragend']) {
    zone.addEventListener(type, () => delete zone.dataset.dragging);
  }
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    delete zone.dataset.dragging;
    const file = [...(event.dataTransfer?.files ?? [])].find(
      (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name),
    );
    if (!file) {
      toast(t('error.not-a-pdf'), { error: true });
      return;
    }
    openFile(file);
  });

  // Dropping anywhere on the page is what people try; without this the file
  // opens in the browser's own viewer and the user loses their place.
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => {
    if (zone.contains(event.target)) return;
    event.preventDefault();
    const file = [...(event.dataTransfer?.files ?? [])].find(
      (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name),
    );
    if (file) openFile(file);
  });
}

function initToolbar() {
  for (const button of document.querySelectorAll('[data-tool]')) {
    button.addEventListener('click', () => selectTool(button.dataset.tool));
  }

  const afterHistoryStep = () => {
    state.textLines.clear();
    renderForm();
    renderPlacements();
    refreshTextLayers();
    updateSaveState();
    updateEditStatus();
    scheduleAutosave();
  };
  $('btn-undo')?.addEventListener('click', () => {
    state.session?.undo();
    afterHistoryStep();
  });
  $('btn-redo')?.addEventListener('click', () => {
    state.session?.redo();
    afterHistoryStep();
  });

  $('btn-zoom-in')?.addEventListener('click', async () => {
    state.fitMode = false;
    state.scale = Math.min(4, state.scale * 1.25);
    await relayout();
  });
  $('btn-zoom-out')?.addEventListener('click', async () => {
    state.fitMode = false;
    state.scale = Math.max(0.1, state.scale / 1.25);
    await relayout();
  });
  $('btn-zoom-fit')?.addEventListener('click', async () => {
    state.fitMode = true;
    await relayout({ fit: true });
  });

  $('btn-save')?.addEventListener('click', save);
  $('btn-download')?.addEventListener('click', download);
  $('btn-print')?.addEventListener('click', printOutput);
  $('btn-close')?.addEventListener('click', () => {
    if (state.session?.dirty && !window.confirm(t('confirm.close'))) return;
    closeDocument();
  });

  $('summary-close')?.addEventListener('click', () => $('summary-dialog')?.close());

  $('opt-flatten')?.addEventListener('change', (event) => store.set({ flatten: event.target.checked }));
  $('opt-strip')?.addEventListener('change', (event) => store.set({ stripMetadata: event.target.checked }));
  $('opt-keep-work')?.addEventListener('change', async (event) => {
    store.set({ keepWork: event.target.checked });
    if (!event.target.checked) {
      await work.discard();
      toast(t('privacy.workOff'));
    }
  });

  $('btn-forget')?.addEventListener('click', async () => {
    if (!window.confirm(t('confirm.forget'))) return;
    await work.destroy();
    store.reset();
    applyTheme(store.get('theme'));
    renderSignatureList();
    toast(t('privacy.forgotten'));
  });

  $('text-face')?.addEventListener('change', (event) => store.set({ face: event.target.value }));
  $('text-size')?.addEventListener('input', (event) => {
    const size = Number(event.target.value);
    store.set({ size });
    $('text-size-value').textContent = `${size} pt`;
  });
  $('text-color')?.addEventListener('input', (event) => store.set({ color: event.target.value }));

  $('btn-blank')?.addEventListener('click', startBlankDocument);

  $('reflow-dismiss')?.addEventListener('click', () => {
    $('reflow-note').hidden = true;
  });

  $('edit-apply')?.addEventListener('click', applyLineEdit);
  $('edit-delete')?.addEventListener('click', () => {
    const input = $('edit-value');
    if (!input) return;
    // Deleting a line is retyping it as nothing: the words come out of the
    // content stream rather than being covered over, so they are not still
    // in the file for anyone who looks.
    input.value = '';
    applyLineEdit();
  });
  $('edit-revert')?.addEventListener('click', revertLineEdit);
  $('edit-cancel')?.addEventListener('click', closeLineEditor);
  $('edit-value')?.addEventListener('keydown', (event) => {
    // Enter commits, Shift+Enter makes a new line, Escape backs out.
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      applyLineEdit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeLineEditor();
    }
  });
}

/** Leaving with unsaved edits should ask, because the work is only in memory. */
function initUnloadGuard() {
  window.addEventListener('beforeunload', (event) => {
    if (!state.session?.dirty) return;
    event.preventDefault();
    // Browsers show their own wording; the returned string is legacy but
    // still required by some of them for the dialog to appear at all.
    event.returnValue = '';
    return '';
  });
}

function initKeyboard() {
  window.addEventListener('keydown', (event) => {
    if (!state.session) return;
    const target = event.target;
    const typing =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement;

    const meta = event.ctrlKey || event.metaKey;
    if (meta && event.key.toLowerCase() === 'z' && !typing) {
      event.preventDefault();
      if (event.shiftKey) state.session.redo();
      else state.session.undo();
      renderForm();
      renderPlacements();
      updateSaveState();
    }
    if (meta && event.key.toLowerCase() === 's') {
      event.preventDefault();
      save();
    }
  });
}

function initResizeHandling() {
  let timer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (state.session && state.fitMode) relayout({ fit: true });
      else renderPlacements();
    }, 180);
  });
}

async function main() {
  applyTranslations(document);

  const missing = unsupported();
  if (missing.length) {
    const note = $('unsupported-note');
    if (note) note.hidden = false;
    announce(t('error.unsupported-browser'));
    return;
  }

  initTheme();
  initFileIntake();
  initToolbar();
  initSignaturePad();
  initUnloadGuard();
  initAutosaveFlush();
  initKeyboard();
  initResizeHandling();

  if ($('opt-flatten')) $('opt-flatten').checked = store.get('flatten');
  if ($('opt-strip')) $('opt-strip').checked = store.get('stripMetadata');
  if ($('opt-keep-work')) $('opt-keep-work').checked = store.get('keepWork');

  selectTool(store.get('tool') || 'edit');
  renderToolPanels();

  // The shell is built once and reused: it takes the document view with it, so
  // creating a second one would leave the first holding the only scroll
  // container the viewer knows about.
  state.ui = buildEditorUI();
  state.ui.mount({ viewerScroll: $('viewer-scroll') });

  store.onPersistFailure = () => {
    const note = $('storage-note');
    if (note) note.hidden = false;
  };
  if (!store.persistent) {
    const note = $('storage-note');
    if (note) note.hidden = false;
  }

  await offerRestore();

  // Warm the renderer while the user is still choosing a file, so the first
  // open feels immediate rather than pausing for a megabyte of worker.
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(() => loadPdfjs().catch(() => {}));
  }
}

main().catch((err) => {
  console.error(err);
  toast(t('error.startup'), { error: true });
});

export { state, WORK_TTL_MS };

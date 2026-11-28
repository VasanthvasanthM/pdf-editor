/**
 * End-to-end check in a real browser.
 *
 * ## Why this exists alongside check.js
 *
 * `check.js` verifies the engine, which is pure functions over bytes and is
 * therefore testable in Node. It cannot verify the half of this tool that only
 * exists in a browser: the renderer, the canvas work behind signatures and
 * images, IndexedDB, and — most importantly — whether the Content-Security-
 * Policy that ships in `_headers` actually permits the app to run. A CSP
 * mistake is invisible to every other check here and breaks the entire tool on
 * the deployed site.
 *
 * So this drives the real Chrome against the real dev server, which serves the
 * real `_headers`, and fails on any console error or blocked request.
 *
 * Run the server first:  npm run serve
 * Then:                  node scripts/browser-test.js
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

import puppeteer from 'puppeteer-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.BASE_URL || 'http://localhost:4173';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

let passed = 0;
const failures = [];

/**
 * Progress is printed as it happens.
 *
 * A browser test that prints only at the end is impossible to debug when it
 * hangs: there is no way to tell which step it stopped on. Each stage prints
 * before it runs, so a timeout names its own cause.
 */
const stage = (label) => console.log(`  … ${label}`);
const ok = (condition, label) => (condition ? (passed += 1) : failures.push(label));
const is = (actual, expected, label) =>
  Object.is(actual, expected)
    ? (passed += 1)
    : failures.push(`${label}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);

async function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      await readFile(candidate);
      return candidate;
    } catch {
      // Reading the executable fails on permissions but it still exists; fall
      // back to letting Chrome itself report the problem on launch.
      if (candidate === process.env.CHROME_PATH) return candidate;
    }
  }
  return CHROME_CANDIDATES[0];
}

/** A fillable form fixture, written to disk so the file input can pick it up. */
async function writeFormFixture(dir) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Membership application', { x: 50, y: 740, size: 18, font });

  const form = doc.getForm();
  form.createTextField('member.name').addToPage(page, { x: 50, y: 680, width: 300, height: 24 });
  form.createTextField('member.email').addToPage(page, { x: 50, y: 630, width: 300, height: 24 });
  form.createCheckBox('member.agree').addToPage(page, { x: 50, y: 580, width: 16, height: 16 });

  const file = path.join(dir, 'form-fixture.pdf');
  await writeFile(file, Buffer.from(await doc.save()));
  return file;
}

/** A two-page plain document, for the placement and viewer checks. */
async function writePlainFixture(dir) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of [1, 2]) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Plain page ${n}`, { x: 60, y: 760, size: 22, font });
  }
  const file = path.join(dir, 'plain-fixture.pdf');
  await writeFile(file, Buffer.from(await doc.save()));
  return file;
}

/** Open a panel from the More menu, the way a person would. */
async function openFromMore(page, panel) {
  await page.click('.tool[data-tool="more"]');
  await page.waitForFunction(() => document.querySelector('.menu-item[data-more]') !== null, { timeout: 5000 });
  await page.click(`.menu-item[data-more="${panel}"]`);
  await page.waitForFunction(() => document.querySelector('.alltools')?.hidden === false, { timeout: 5000 });
}

/** The page panel, which is where the page commands live now. */
async function openPagesPanel(page) {
  const open = await page.evaluate(
    async () => (await import('./assets/js/app.js')).state.ui.activePanel === 'pages',
  );
  if (open) return;
  await page.click('[data-action="pages-panel"]');
  await page.waitForFunction(() => document.querySelectorAll('.thumb').length > 0, { timeout: 10000 });
}

async function main() {
  const tmp = path.join(os.tmpdir(), 'pdf-editor-browser-test');
  await mkdir(tmp, { recursive: true });
  const formFixture = await writeFormFixture(tmp);
  const plainFixture = await writePlainFixture(tmp);

  const browser = await puppeteer.launch({
    executablePath: await findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-file-access-from-files'],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 1000 });

  /** Everything the page complains about, so a CSP block cannot pass silently. */
  const consoleErrors = [];
  const failedRequests = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
  page.on('requestfailed', (request) => {
    failedRequests.push(`${request.url()} — ${request.failure()?.errorText ?? 'unknown'}`);
  });

  /**
   * Accept every native dialog, and record what it asked.
   *
   * The editor guards closing a document and clearing stored data with
   * `window.confirm`. A browser driven by automation does not dismiss those on
   * its own — the call blocks until something answers it — so without this the
   * test hangs on the first guarded action with no error at all.
   */
  const dialogs = [];
  page.on('dialog', async (dialog) => {
    dialogs.push({ type: dialog.type(), message: dialog.message() });
    await dialog.accept();
  });

  // -----------------------------------------------------------------------
  // The page loads and the app starts
  // -----------------------------------------------------------------------
  stage('loading the editor page');
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });

  is(await page.title(), await expectedTitle('en'), 'the English page has its translated title');
  ok(await page.$('#drop-zone'), 'the drop zone is present');
  is(await page.$eval('#unsupported-note', (el) => el.hidden), true, 'the browser is supported');
  is(await page.$eval('#workspace', (el) => el.hidden), true, 'the workspace starts hidden');

  // The module graph must have executed: if any import failed, the tool
  // selection never gets applied and this attribute is missing.
  await page.waitForFunction(() => document.getElementById('pages')?.dataset.tool, { timeout: 5000 });
  // The stored default, not a hardcoded guess: this assertion used to name
  // 'sign' and passed only because a previous run had left that preference in
  // the profile. On a genuinely clean profile it is whatever store.js says.
  is(await page.$eval('#pages', (el) => el.dataset.tool), 'edit', 'the default tool is applied by app.js');

  // -----------------------------------------------------------------------
  // Starting from nothing
  //
  // The tool is not only an editor: a blank page has to be one click, and
  // what it produces has to be an ordinary PDF the rest of this file can
  // open, edit and save.
  // -----------------------------------------------------------------------
  stage('starting a blank document');
  await page.click('#btn-blank');
  await page.waitForFunction(() => document.querySelector('.page-shell[data-rendered="true"]'), { timeout: 20000 });
  const blank = await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    const geometry = state.session.geometryFor(0);
    return {
      pages: state.session.pageCount,
      width: Math.round(geometry.width),
      height: Math.round(geometry.height),
    };
  });
  is(blank.pages, 1, 'a blank document has one page');
  is(blank.width, 595, 'it is A4 wide');
  is(blank.height, 842, 'and A4 tall');

  const blankSaved = await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    const geometry = state.session.geometryFor(0);
    state.session.place({
      kind: 'text', pageIndex: 0, x: 60, y: geometry.height - 80,
      width: 300, height: 20, text: 'Written from nothing', size: 14,
    });
    const { bytes } = await state.session.save({ flatten: false });
    return { bytes: bytes.length, hasText: new TextDecoder('latin1').decode(bytes).includes('Written from nothing') };
  });
  ok(blankSaved.hasText, 'a blank page can be written on and saved');
  await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    const { work } = await import('./assets/js/store.js');
    await work.discard();
    state.ui.host.close();
  });
  await page.waitForFunction(() => document.getElementById('workspace').hidden, { timeout: 10000 });

  // -----------------------------------------------------------------------
  // Opening a form, filling it, and saving
  // -----------------------------------------------------------------------
  stage('opening a fillable form');
  const input = await page.$('#file-input');
  await input.uploadFile(formFixture);

  await page.waitForFunction(() => !document.getElementById('workspace').hidden, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelectorAll('.page-shell').length > 0, { timeout: 20000 });

  ok(await page.$eval('#file-name', (el) => el.textContent.includes('form-fixture')), 'the file name is shown');
  is(await page.$eval('#explain', (el) => el.hidden), false, 'the explain panel is shown');

  // The renderer has to have actually painted, which is the real test of
  // whether the worker was allowed to start.
  await page.waitForFunction(
    () => document.querySelector('.page-shell[data-rendered="true"]') !== null,
    { timeout: 20000 },
  );
  ok(true, 'pdf.js rendered a page (so the worker was permitted by the CSP)');

  const canvasPainted = await page.$eval('.page-canvas', (canvas) => {
    const context = canvas.getContext('2d');
    if (!context || !canvas.width) return false;
    const { data } = context.getImageData(0, 0, Math.min(canvas.width, 60), Math.min(canvas.height, 60));
    // A rendered page is mostly white; an unrendered canvas is transparent.
    return data.some((v, i) => i % 4 === 3 && v > 0);
  });
  ok(canvasPainted, 'the page canvas has real pixels in it');

  stage('reading and filling the form fields');
  // Switch to the fill tool and check the fields were read out of the file.
  await openFromMore(page, 'form');
  await page.waitForFunction(() => document.querySelectorAll('#form-fields .field-row').length > 0, { timeout: 5000 });
  const fieldCount = await page.$$eval('#form-fields .field-row', (rows) => rows.length);
  is(fieldCount, 3, 'all three form fields are listed');

  // Fill them the way a person would.
  const textInputs = await page.$$('#form-fields input[type="text"]');
  is(textInputs.length, 2, 'two text inputs are rendered');
  await textInputs[0].type('Ada Lovelace');
  await textInputs[1].type('ada@example.com');
  await page.click('#form-fields input[type="checkbox"]');

  await page.waitForFunction(() => !document.getElementById('btn-save').disabled, { timeout: 5000 });
  ok(true, 'the save button enables once there are changes');

  stage('saving and reviewing the summary');
  // Saving opens the summary dialog rather than downloading straight away.
  await page.click('[data-action="save"]');
  await page.waitForFunction(() => document.getElementById('summary-dialog')?.open === true, { timeout: 20000 });

  // The dialog answers one question first — is it ready — and then says what
  // changed in sentences rather than as a table of measurements.
  const done = await page.evaluate(() => ({
    name: document.getElementById('summary-name')?.textContent ?? '',
    size: document.getElementById('summary-size')?.textContent ?? '',
    lines: [...document.querySelectorAll('#summary-list li')].map((n) => n.textContent),
  }));
  ok(done.name.endsWith('.pdf'), `the finished file is named (${done.name})`);
  ok(/\d/.test(done.size), `and measured (${done.size})`);
  ok(done.lines.length > 0, 'the dialog says what changed');
  ok(
    done.lines.some((line) => line.includes('3') && /field/i.test(line)),
    `three filled fields are reported (${done.lines.join(' | ')})`,
  );
  ok(
    !done.lines.some((line) => /: 0|^0 /.test(line)),
    'nothing is listed at zero',
  );
  is(await page.$eval('#summary-warnings', (el) => el.hidden), true, 'no warnings for a clean fill');

  // Capture the produced bytes and verify them with pdf-lib, which is the only
  // check that proves the browser path writes a correct file.
  const savedBase64 = await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    const bytes = state.output?.bytes;
    if (!bytes) return null;
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  });
  ok(savedBase64, 'the saved bytes are available to inspect');

  if (savedBase64) {
    const saved = Buffer.from(savedBase64, 'base64');
    const reloaded = await PDFDocument.load(new Uint8Array(saved));
    is(reloaded.getPageCount(), 1, 'the browser-produced file has one page');
    // Flatten is on by default, so the fields should be gone and drawn in.
    is(reloaded.getForm().getFields().length, 0, 'the browser-produced file is flattened');
    ok(saved.length > 1000, 'the browser-produced file is a real PDF');
    ok(
      Buffer.from(saved).toString('latin1').includes('/FlatFld'),
      'the flattened answers are drawn into the page',
    );
  }

  await page.click('#summary-close');

  // -----------------------------------------------------------------------
  // Signing: drawing on the pad, then placing it on the page
  // -----------------------------------------------------------------------
  stage('closing, then opening a plain document');
  // There are unsaved field values, so this must ask before discarding them.
  const dialogsBefore = dialogs.length;
  await page.click('[data-action="close"]');
  await page.waitForFunction(() => document.getElementById('workspace').hidden, { timeout: 10000 });
  ok(true, 'the document closes back to the intro screen');
  ok(dialogs.length > dialogsBefore, 'closing with unsaved edits asks for confirmation first');
  is(dialogs[dialogs.length - 1]?.type, 'confirm', 'the guard is a confirm dialog');

  await (await page.$('#file-input')).uploadFile(plainFixture);
  await page.waitForFunction(() => !document.getElementById('workspace').hidden, { timeout: 20000 });
  await page.waitForFunction(
    () => document.querySelector('.page-shell[data-rendered="true"]') !== null,
    { timeout: 20000 },
  );
  is(await page.$$eval('.page-shell', (s) => s.length), 2, 'both pages of the plain fixture are laid out');

  await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    state.ui.host.panel('sign');
  });

  // A panel has to actually appear, and bring a way to close it.
  await page.waitForFunction(
    () => document.querySelector('.alltools')?.hidden === false,
    { timeout: 5000 },
  );
  ok(await page.$('[data-action="close-panel"]'), 'an open panel can be closed again');
  ok(
    await page.$eval('#sig-canvas', (el) => el.closest('.alltools') !== null),
    'the signature panel is hosted inside the tool column',
  );

  // The column has to stay inside the window and scroll what does not fit.
  // It used to grow to its content, so everything past the fold — the photo
  // option, the saved signatures — could not be reached at all.
  const column = await page.evaluate(() => {
    const aside = document.querySelector('.alltools');
    const body = [...document.querySelectorAll('.alltools-list')].find((n) => !n.hidden);
    return {
      overflows: aside.getBoundingClientRect().bottom > window.innerHeight + 1,
      scrollable: body.scrollHeight > body.clientHeight,
      fits: body.scrollHeight <= body.clientHeight,
    };
  });
  ok(!column.overflows, 'the tool column stays inside the window');
  ok(column.scrollable || column.fits, 'and scrolls whatever does not fit');

  stage('drawing a signature with pointer events');
  // Draw a signature with real pointer events, which is the only way to know
  // the pad's pointer handling works.
  const pad = await page.$('#sig-canvas');
  const box = await pad.boundingBox();
  await page.mouse.move(box.x + 30, box.y + box.height * 0.6);
  await page.mouse.down();
  for (let i = 1; i <= 12; i += 1) {
    await page.mouse.move(
      box.x + 30 + (box.width - 60) * (i / 12),
      box.y + box.height * (0.6 - 0.28 * Math.sin((i / 12) * Math.PI)),
    );
  }
  await page.mouse.up();

  await page.waitForFunction(() => !document.getElementById('sig-use').disabled, { timeout: 5000 });
  ok(true, 'drawing on the pad enables the use button');

  // The ink has to be visible, not merely recorded.
  //
  // The pad sizes its backing store to its box, and it was built while its
  // panel was still hidden — so the canvas was one pixel square while the
  // element was 221x144. Strokes were captured and this button enabled, but
  // nothing was drawn, and the pad looked completely dead. Checking the
  // button alone is what let that ship.
  const padState = await page.evaluate(() => {
    const canvas = document.getElementById('sig-canvas');
    const box = canvas.getBoundingClientRect();
    const context = canvas.getContext('2d');
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let ink = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 20) ink += 1;
    return { width: canvas.width, cssWidth: Math.round(box.width), ink };
  });
  ok(padState.width >= padState.cssWidth, `the pad's canvas matches its box (${padState.width} vs ${padState.cssWidth}px)`);
  ok(padState.ink > 200, `the stroke leaves visible ink (${padState.ink} pixels)`);

  await page.click('#sig-use');
  await page.click('#sig-save');
  await page.waitForFunction(() => document.querySelectorAll('#sig-saved .sig-item').length > 0, { timeout: 5000 });
  ok(true, 'the signature is saved for reuse');

  stage('placing, dragging and nudging the signature');

  // The stamp must be armed, or the click only shows a "pick one first" hint.
  const armed = await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    return state.pendingStamp?.kind ?? null;
  });
  is(armed, 'ink', 'using a drawn signature arms it as vector ink');

  // Place it on the first page.
  //
  // The click point is deliberately near the top-left of the page rather than
  // a fraction of its height: a rendered page is taller than its scroll
  // container, so a point at 70% of the way down is below the visible area and
  // the click lands outside the overlay entirely.
  const overlay = await page.$('.page-overlay[data-page-index="0"]');
  const overlayBox = await overlay.boundingBox();
  await page.mouse.click(overlayBox.x + 120, overlayBox.y + 90);

  await page.waitForFunction(() => document.querySelectorAll('.obj').length > 0, { timeout: 5000 });
  is(await page.$$eval('.obj', (n) => n.length), 1, 'the signature is placed on the page');
  is(
    await page.$eval('.obj', (el) => el.dataset.kind),
    'ink',
    'a drawn signature is placed as vector ink',
  );

  // Dragging must move it, and the move must survive as PDF coordinates.
  const before = await page.$eval('.obj', (el) => el.getBoundingClientRect().left);
  const node = await page.$('.obj');
  const nodeBox = await node.boundingBox();
  await page.mouse.move(nodeBox.x + nodeBox.width / 2, nodeBox.y + nodeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(nodeBox.x + nodeBox.width / 2 + 60, nodeBox.y + nodeBox.height / 2, { steps: 6 });
  await page.mouse.up();
  const after = await page.$eval('.obj', (el) => el.getBoundingClientRect().left);
  ok(after > before + 20, 'dragging moves the placement');

  // Arrow-key nudging is how a signature gets onto the line.
  await page.focus('.obj');
  const nudgeBefore = await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    return state.session.placements[0].x;
  });
  await page.keyboard.press('ArrowRight');
  const nudgeAfter = await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    return state.session.placements[0].x;
  });
  is(nudgeAfter - nudgeBefore, 1, 'an arrow key nudges by one point');

  stage('saving the signed document');
  // Save and verify the ink reached the file as curves, not as an image.
  await page.click('[data-action="save"]');
  await page.waitForFunction(() => document.getElementById('summary-dialog')?.open === true, { timeout: 20000 });
  const inkBase64 = await page.evaluate(async () => {
    const { state } = await import('./assets/js/app.js');
    const bytes = state.output?.bytes;
    if (!bytes) return null;
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  });
  if (inkBase64) {
    const saved = Buffer.from(inkBase64, 'base64');
    const text = saved.toString('latin1');
    const reloaded = await PDFDocument.load(new Uint8Array(saved));
    is(reloaded.getPageCount(), 2, 'the signed file keeps both pages');
    ok(text.includes(' c\n') || text.includes(' c '), 'the signature was written as Bézier curves');
    ok(!text.includes('/Subtype /Image'), 'no bitmap was added for a drawn signature');
  }
  await page.click('#summary-close');

  // -----------------------------------------------------------------------
  // Work in progress survives a reload
  // -----------------------------------------------------------------------
  stage('checking work survives a reload');
  {
    const stored = await page.evaluate(async () => {
      const { work } = await import('./assets/js/store.js');
      const found = await work.peek();
      return found ? { name: found.name, pageCount: found.pageCount } : null;
    });
    ok(stored, 'work in progress was written to IndexedDB');
    ok(stored?.name?.includes('plain-fixture'), 'the stored record names the open document');

    // The snapshot is debounced, so an edit made immediately before the page
    // goes away must still be flushed — that is the moment the feature exists
    // for, and the one a debounce would otherwise lose.
    const flushed = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { work } = await import('./assets/js/store.js');

      // A fresh edit, then no waiting at all.
      state.session.place({ kind: 'check', pageIndex: 0, x: 200, y: 200, width: 16, height: 16 });
      const expected = state.session.placements.length;

      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));

      // Give the transaction a tick to commit, then read it back.
      await new Promise((resolve) => setTimeout(resolve, 250));
      const record = await work.load();
      return { expected, stored: record?.snapshot?.placements?.length ?? -1 };
    });
    is(flushed.stored, flushed.expected, 'an edit is flushed when the page is hidden, not lost to the debounce');

    // Put it back to one placement so the reload assertion below is exact.
    const trimmed = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const last = state.session.placements[state.session.placements.length - 1];
      state.session.remove(last.id);
      const { work } = await import('./assets/js/store.js');
      await work.saveSnapshot(state.session.snapshot());
      const record = await work.load();
      return {
        inSession: state.session.placements.length,
        inStore: record?.snapshot?.placements?.length ?? -1,
        kinds: state.session.placements.map((p) => p.kind),
      };
    });
    is(trimmed.inSession, trimmed.inStore, 'the store holds exactly what the session holds');

    // A snapshot must never be grafted onto a different document's bytes.
    // Reading and writing in separate transactions left a window where
    // closing one file and opening another spliced the two together, and the
    // restore then offered a document whose marks belonged elsewhere.
    const refused = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { work, documentKey } = await import('./assets/js/store.js');
      const mine = documentKey(state.fileName, state.session.original);
      const wrote = await work.saveSnapshot({ placements: [], fieldValues: {}, textEdits: {} }, 'some-other-file:999');
      const after = await work.load();
      return {
        wrote,
        stillThere: after?.snapshot?.placements?.length ?? -1,
        keyMatches: after?.docKey === mine,
      };
    });
    is(refused.wrote, false, 'a snapshot tagged for another document is refused');
    is(refused.stillThere, trimmed.inStore, 'the stored edits are left alone');
    ok(refused.keyMatches, 'the record names the document it belongs to');

    await page.reload({ waitUntil: 'networkidle2' });
    await page.waitForFunction(() => !document.getElementById('restore').hidden, { timeout: 10000 });
    ok(true, 'the restore banner is offered after a reload');

    await page.click('#restore-open');
    await page.waitForFunction(() => !document.getElementById('workspace').hidden, { timeout: 20000 });
    const restored = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.session?.placements.length ?? 0;
    });
    is(restored, 1, 'the placement survived the reload');

    // Discarding must actually clear the store.
    const cleared = await page.evaluate(async () => {
      const { work } = await import('./assets/js/store.js');
      await work.discard();
      return (await work.peek()) === null;
    });
    ok(cleared, 'discarding clears the stored work');
  }

  // -----------------------------------------------------------------------
  // Refusing text the built-in fonts cannot draw
  // -----------------------------------------------------------------------
  stage('refusing text the built-in fonts cannot draw');
  {
    // Put the tool column away, whether or not anything opened it.
    await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      state.ui.closePanel();
    });

    // Text is typed straight onto the page now, so the refusal has to happen
    // on the keystrokes that commit it rather than on a panel field.
    await page.click('.tool[data-tool="type-text"]');
    is(
      await page.evaluate(async () => (await import('./assets/js/app.js')).state.ui.mode),
      'type-text',
      'the toolbar selects the text tool',
    );

    // Scroll back to the top first. A rendered page is far taller than its
    // scroll container, so after the reload check above an offset measured
    // from the page's top-left can land outside the window entirely, and the
    // click goes to whatever happens to be there instead.
    await page.evaluate(() => {
      document.querySelector('.stage-scroll').scrollTop = 0;
    });
    // Find bare page. A press that lands on something already placed belongs
    // to that object, not to the tool, so a fixed offset here would silently
    // test nothing the moment an earlier step leaves a signature in the way.
    const spot = await page.evaluate(() => {
      const overlay = document.querySelector('.page-overlay[data-page-index="0"]');
      const r = overlay.getBoundingClientRect();
      const maxY = Math.min(r.bottom, window.innerHeight) - 40;
      for (let y = r.top + 60; y < maxY; y += 40) {
        for (let x = r.left + 60; x < Math.min(r.right, window.innerWidth) - 40; x += 60) {
          const hit = document.elementFromPoint(x, y);
          if (hit === overlay) return { x, y };
        }
      }
      return null;
    });
    ok(spot, 'there is bare page to put text on');
    const placedBefore = await page.$$eval('.obj', (n) => n.length);

    await page.mouse.click(spot.x, spot.y);
    await page.waitForFunction(
      () => document.querySelector('.obj[data-editing="true"] [data-role="text"]') !== null,
      { timeout: 5000 },
    );
    ok(true, 'the text tool opens an editable box on the page itself');

    await page.keyboard.type('\u0928\u092e\u0938\u094d\u0924\u0947');
    await page.keyboard.press('Enter');

    await page.waitForFunction(() => !document.getElementById('toast').hidden, { timeout: 5000 });
    const toast = await page.$eval('#toast', (el) => el.textContent);
    ok(/Devanagari|Hindi/i.test(toast), 'typing Devanagari shows a clear refusal');

    // The refused wording must not survive anywhere: the box is dropped, so
    // the count returns to what it was before the click.
    await page.waitForFunction(
      (before) => document.querySelectorAll('.obj').length === before,
      { timeout: 5000 },
      placedBefore,
    );
    const kept = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.session.placements.filter((p) => p.kind === 'text' && p.text).length;
    });
    is(kept, 0, 'nothing was placed for unsupported text');
  }

  // -----------------------------------------------------------------------
  // Page commands
  //
  // These are the one group that changes the document under the renderer, so
  // the thing worth checking is not the model — check.js covers that — but
  // whether the viewer is actually showing the structure the session now has.
  // -----------------------------------------------------------------------
  stage('adding, duplicating and deleting pages');
  {
    const pageState = () =>
      page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        return {
          model: state.session.pageCount,
          shells: document.querySelectorAll('.page-shell').length,
          rail: document.querySelector('.pill-count')?.textContent?.trim(),
        };
      });

    // Page commands live on the thumbnails now, one row per page.
    const railClick = async (action) => {
      await openPagesPanel(page);
      const selector =
        action === 'page-insert'
          ? '[data-action="page-insert"]'
          : `.thumb[data-index="0"] [data-action="${action}"]`;
      await page.waitForFunction((sel) => document.querySelector(sel) !== null, { timeout: 10000 }, selector);
      await page.click(selector);
      await page.waitForFunction(() => document.getElementById('busy')?.hidden !== false, { timeout: 20000 });
      await page.waitForFunction(
        async () => {
          const { state } = await import('./assets/js/app.js');
          return document.querySelectorAll('.page-shell').length === state.session.pageCount;
        },
        { timeout: 20000 },
      );
    };

    const start = await pageState();
    is(start.shells, start.model, 'the renderer starts in step with the model');

    await railClick('page-insert');
    const inserted = await pageState();
    is(inserted.model, start.model + 1, 'inserting adds a page to the document');
    is(inserted.shells, inserted.model, 'the renderer shows the inserted page');
    is(inserted.rail, `/ ${inserted.model}`, 'the page pill reports the new count');

    await railClick('page-duplicate');
    const duplicated = await pageState();
    is(duplicated.model, inserted.model + 1, 'duplicating adds a page');
    is(duplicated.shells, duplicated.model, 'the renderer shows the duplicate');

    await railClick('page-delete');
    const deleted = await pageState();
    is(deleted.model, duplicated.model - 1, 'deleting removes a page');
    is(deleted.shells, deleted.model, 'the renderer drops the deleted page');

    // Undo has to put the page back *and* re-render, which is the step a
    // model-only implementation gets wrong.
    await page.click('[data-action="undo"]');
    await page.waitForFunction(() => document.getElementById('busy')?.hidden !== false, { timeout: 20000 });
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return document.querySelectorAll('.page-shell').length === state.session.pageCount;
      },
      { timeout: 20000 },
    );
    const undone = await pageState();
    is(undone.model, duplicated.model, 'undo restores the deleted page');
    is(undone.shells, undone.model, 'undo re-renders the restored structure');

    // Turning a page must reach the geometry the writer uses.
    const before = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.session.geometryFor(0).rotation;
    });
    await railClick('page-rotate');
    const after = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.session.geometryFor(0).rotation;
    });
    is(after, (before + 90) % 360, 'rotating turns the page a quarter');

    // And the whole thing still writes a file with that many pages.
    const written = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { bytes } = await state.session.save({ flatten: false });
      return bytes.length;
    });
    ok(written > 400, 'the document with its changed pages still saves');
  }

  // A message must not sit on top of the controls it is reporting about.
  {
    const clash = await page.evaluate(() => {
      const toast = document.getElementById('toast');
      const pill = document.querySelector('.pill');
      if (!toast || !pill) return 'missing';
      toast.hidden = false;
      const t = toast.getBoundingClientRect();
      const p = pill.getBoundingClientRect();
      toast.hidden = true;
      return !(t.bottom < p.top || t.top > p.bottom || t.right < p.left || t.left > p.right);
    });
    is(clash, false, 'a toast does not cover the page and zoom controls');
  }

  stage('reordering pages in the page panel');
  {
    await page.click('[data-action="pages-panel"]');
    await page.waitForFunction(() => document.querySelectorAll('.thumb').length > 0, { timeout: 10000 });

    const count = await page.$$eval('.thumb', (n) => n.length);
    const pages = await page.evaluate(async () => (await import('./assets/js/app.js')).state.session.pageCount);
    is(count, pages, 'the panel shows one thumbnail per page');

    // Thumbnails have to actually rasterise, not just reserve a box.
    await page.waitForFunction(() => document.querySelectorAll('.thumb-canvas').length >= 2, { timeout: 20000 });
    ok(true, 'thumbnails render');

    // Every row must be reachable without the list growing past the panel —
    // sizing them from the page's aspect ratio made two fill the column.
    const rows = await page.$$eval('.thumb', (items) =>
      items.map((n) => Math.round(n.getBoundingClientRect().height)),
    );
    ok(rows.every((h) => h < 220), `thumbnail rows stay compact (tallest ${Math.max(...rows)}px)`);

    // Drag the second page above the first, and check the model agrees.
    const boxes = await page.$$eval('.thumb', (items) =>
      items.slice(0, 2).map((n) => {
        const r = n.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top };
      }),
    );
    await page.mouse.move(boxes[1].x, boxes[1].y);
    await page.mouse.down();
    await page.mouse.move(boxes[0].x, boxes[0].top - 6, { steps: 12 });
    const indicator = await page.$('.thumb-drop');
    ok(indicator, 'a drop line shows where the page will land');
    await page.mouse.up();

    await page.waitForFunction(() => document.getElementById('busy')?.hidden !== false, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('.thumb').length > 0, { timeout: 20000 });

    const reordered = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return {
        ops: state.session.pageOps.map((o) => o.kind),
        pages: state.session.pageCount,
        thumbs: document.querySelectorAll('.thumb').length,
      };
    });
    ok(reordered.ops.includes('reorder'), 'the drag is recorded as a reorder');
    is(reordered.pages, pages, 'reordering keeps every page');
    is(reordered.thumbs, reordered.pages, 'the panel is rebuilt on the new order');
  }

  // -----------------------------------------------------------------------
  // Typing into a table
  //
  // A table that cannot be typed into is a picture of a table, and the cells
  // have to show what the file will contain — the grid used to preview empty
  // while the save wrote the wording.
  // -----------------------------------------------------------------------
  stage('typing into a table');
  {
    // Put the page panel away so the document has the width again.
    await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      state.ui.closePanel();
    });
    await page.waitForFunction(
      () => document.querySelector('.tool[data-tool="table"]')?.offsetParent !== null,
      { timeout: 5000 },
    );
    await page.click('.tool[data-tool="table"]');
    is(
      await page.evaluate(async () => (await import('./assets/js/app.js')).state.ui.mode),
      'table',
      'the toolbar selects the table tool',
    );

    await page.evaluate(() => {
      document.querySelector('.stage-scroll').scrollTop = 0;
    });
    const area = await page.evaluate(() => {
      const overlay = document.querySelector('.page-overlay[data-page-index="0"]');
      const r = overlay.getBoundingClientRect();
      const bottom = Math.min(r.bottom, window.innerHeight);
      return {
        x1: r.left + r.width * 0.15,
        y1: r.top + (bottom - r.top) * 0.35,
        x2: r.left + r.width * 0.75,
        y2: r.top + (bottom - r.top) * 0.6,
      };
    });

    await page.mouse.move(area.x1, area.y1);
    await page.mouse.down();
    await page.mouse.move(area.x2, area.y2, { steps: 12 });
    await page.mouse.up();

    await page.waitForFunction(() => document.querySelectorAll('.obj-cell').length > 0, { timeout: 5000 });
    const cells = await page.$$eval('.obj-cell', (n) => n.length);
    is(cells, 9, 'a new table has nine cells to type in');

    // A new table opens on its first cell: a grid that gives no sign it wants
    // words is the same dead end as the empty callout used to be.
    await page.waitForFunction(() => document.querySelector('.obj-cell[data-editing]') !== null, { timeout: 5000 });
    is(
      await page.$eval('.obj-cell[data-editing]', (el) => el.dataset.cell),
      '0,0',
      'the first cell is ready to type into',
    );

    const words = ['Item', 'Qty', 'Price', 'Widget', '2', '4.00'];
    for (let i = 0; i < words.length; i += 1) {
      await page.keyboard.type(words[i]);
      if (i < words.length - 1) await page.keyboard.press('Tab');
    }
    await page.keyboard.press('Enter');

    const table = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const entry = state.session.placements.find((p) => p.kind === 'table');
      return {
        cells: entry?.cells ?? [],
        shown: [...document.querySelectorAll('.obj-cell')].map((n) => n.textContent),
      };
    });
    is(table.cells.slice(0, 6).join('|'), words.join('|'), 'Tab walks the grid as it is typed');
    is(table.shown.slice(0, 6).join('|'), words.join('|'), 'the cells show what the model holds');

    // Double-click has to open the cell that was clicked, not the first one.
    await page.evaluate(() => {
      document
        .querySelector('.obj-cell[data-cell="1,0"]')
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('.obj-cell[data-editing]') !== null, { timeout: 5000 });
    is(
      await page.$eval('.obj-cell[data-editing]', (el) => el.dataset.cell),
      '1,0',
      'double-clicking opens the cell under the pointer',
    );
    await page.keyboard.press('Escape');

    // And the wording has to reach the file.
    const written = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { bytes } = await state.session.save({ flatten: false });
      const text = new TextDecoder('latin1').decode(bytes);
      return { widget: text.includes('Widget'), price: text.includes('Price') };
    });
    ok(written.widget && written.price, 'the cell wording is written into the saved file');
  }

  // -----------------------------------------------------------------------
  // The tools, driven the way they were reported broken
  //
  // Every check here stands for a bug that shipped and was found by someone
  // using the editor rather than by a test.
  // -----------------------------------------------------------------------
  stage('comments, erasing and picking things up again');
  {
    await page.evaluate(() => {
      document.querySelector('.stage-scroll').scrollTop = 0;
    });
    const area = await page.evaluate(() => {
      const overlay = document.querySelector('.page-overlay[data-page-index="0"]');
      const r = overlay.getBoundingClientRect();
      // The page is taller than the window; fractions are of the visible part
      // or the click lands below the fold and reaches nothing.
      return { x: r.left, y: r.top, w: r.width, h: Math.min(r.bottom, window.innerHeight) - r.top };
    });
    const kinds = () =>
      page.evaluate(async () => (await import('./assets/js/app.js')).state.session.placements.map((p) => p.kind));

    // A comment has to be typeable. It used to place a bare icon with no way
    // to say anything, and Enter inserted a newline instead of committing.
    await page.evaluate(async () => { const { state } = await import('./assets/js/app.js'); await state.ui.setMode('note'); });
    await page.mouse.click(area.x + area.w * 0.2, area.y + area.h * 0.2);
    await page.waitForFunction(() => document.querySelector('.obj[data-editing="true"] [data-role="text"]') !== null, { timeout: 5000 });
    await page.keyboard.type('Check this figure');
    await page.keyboard.press('Enter');
    const comment = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.session.placements.find((p) => p.kind === 'note')?.text ?? null;
    });
    is(comment, 'Check this figure', 'a comment keeps what was typed into it');

    // A vertex shape must be finishable. Double-click was the only way out
    // and it was suppressed by the same preventDefault that protects text.
    await page.evaluate(async () => { const { state } = await import('./assets/js/app.js'); await state.ui.setMode('polygon'); });
    const corner = { x: area.x + area.w * 0.55, y: area.y + area.h * 0.35 };
    await page.mouse.click(corner.x, corner.y);
    await page.mouse.click(area.x + area.w * 0.72, area.y + area.h * 0.33);
    await page.mouse.click(area.x + area.w * 0.68, area.y + area.h * 0.45);
    await page.mouse.click(corner.x, corner.y);
    await page.waitForFunction(
      async () => (await import('./assets/js/app.js')).state.session.placements.some((p) => p.kind === 'polygon'),
      { timeout: 5000 },
    );
    ok(true, 'a polygon closes by clicking its first corner');

    // A hollow shape used to swallow every click inside it, which made
    // anything underneath impossible to pick up and so impossible to delete.
    await page.evaluate(async () => { const { state } = await import('./assets/js/app.js'); await state.ui.setMode('rectangle'); });
    await page.mouse.move(area.x + area.w * 0.12, area.y + area.h * 0.55);
    await page.mouse.down();
    await page.mouse.move(area.x + area.w * 0.85, area.y + area.h * 0.8, { steps: 10 });
    await page.mouse.up();

    await page.evaluate(async () => { const { state } = await import('./assets/js/app.js'); await state.ui.setMode('dot'); });
    const spot = { x: area.x + area.w * 0.5, y: area.y + area.h * 0.68 };
    await page.mouse.click(spot.x, spot.y);
    const dotId = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.session.placements.filter((p) => p.kind === 'dot').pop()?.id ?? null;
    });

    await page.keyboard.press('Escape');
    is(
      await page.evaluate(async () => (await import('./assets/js/app.js')).state.ui.mode),
      'select',
      'escape puts the arrow back',
    );

    await page.mouse.click(spot.x + 6, spot.y + 6);
    is(
      await page.evaluate(async () => (await import('./assets/js/app.js')).state.ui.selectedId),
      dotId,
      'a small mark inside a hollow shape can still be picked up',
    );

    const beforeDelete = (await kinds()).length;
    await page.keyboard.press('Delete');
    is((await kinds()).length, beforeDelete - 1, 'and deleted');

    // The eraser has to rub out what it is dragged over, in one undo.
    await page.evaluate(async () => { const { state } = await import('./assets/js/app.js'); await state.ui.setMode('erase'); });
    const beforeErase = (await kinds()).length;
    await page.mouse.move(area.x + area.w * 0.12, area.y + area.h * 0.55);
    await page.mouse.down();
    await page.mouse.move(area.x + area.w * 0.85, area.y + area.h * 0.56, { steps: 20 });
    await page.mouse.up();
    const afterErase = (await kinds()).length;
    ok(afterErase < beforeErase, `the eraser rubs things out (${beforeErase} -> ${afterErase})`);

    await page.evaluate(async () => { const { state } = await import('./assets/js/app.js'); state.ui.undo(); });
    is((await kinds()).length, beforeErase, 'one sweep of the eraser is one undo');

    // Text formatting reaches the file as a real standard-14 face.
    await page.evaluate(async () => { const { state } = await import('./assets/js/app.js'); await state.ui.setMode('type-text'); });
    await page.mouse.click(area.x + area.w * 0.2, area.y + area.h * 0.3);
    await page.waitForFunction(() => document.querySelector('.obj[data-editing="true"]') !== null, { timeout: 5000 });
    await page.keyboard.type('Styled');
    await page.keyboard.press('Enter');
    await page.evaluate(() => {
      [...document.querySelectorAll('.objbar button')].find((b) => /bold/i.test(b.title))?.click();
    });
    await page.evaluate(() => {
      const select = [...document.querySelectorAll('.objbar select')].find((s) =>
        /font/i.test(s.getAttribute('aria-label') || ''),
      );
      select.value = 'times';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const styled = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const entry = state.session.placements.filter((p) => p.kind === 'text').pop();
      const { bytes } = await state.session.save({ flatten: false });
      return { face: entry?.face, inFile: new TextDecoder('latin1').decode(bytes).includes('Times-Bold') };
    });
    is(styled.face, 'times-bold', 'bold and family combine into a real face');
    ok(styled.inFile, 'the chosen face is written into the saved file');

    // Combine and compress are engines the editor already had but never
    // offered; the catalogue is where they are reachable from.
    await page.click('.tool[data-tool="more"]');
    await page.waitForFunction(() => document.querySelector('.menu-item[data-more]') !== null, { timeout: 5000 });
    const more = await page.$$eval('.menu-item[data-more]', (n) => n.map((e) => e.dataset.more));
    ok(more.includes('combine'), 'combine files is offered under More');
    ok(more.includes('compress'), 'compress is offered under More');

    await page.click('.menu-item[data-more="compress"]');
    await page.waitForFunction(() => document.getElementById('busy')?.hidden !== false, { timeout: 60000 });
    // A raw dictionary key is one unspaced token with a dot in it; a real
    // sentence has spaces. That is the thing worth catching here.
    const said = await page.$eval('#toast', (el) => el.textContent.trim());
    ok(said.includes(' '), `compress reports what it did in words (${said.slice(0, 56)})`);
  }

  // -----------------------------------------------------------------------
  // Retyping the document's own words, on the page
  // -----------------------------------------------------------------------
  stage('editing existing text in place');
  {
    await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      state.ui.closePanel();
      await state.ui.setMode('select');
      document.querySelector('.stage-scroll').scrollTop = 0;
    });
    await page.waitForFunction(() => document.querySelectorAll('.text-line').length > 0, { timeout: 10000 });
    ok(true, 'the document’s own lines are clickable with the arrow');

    // Two clicks open the words where they sit, as they do for everything
    // else on the page. This was the last thing still done in a side panel.
    await page.evaluate(() => {
      const line = [...document.querySelectorAll('.text-line')].find((n) => (n.title || '').trim().length > 4);
      line.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('.line-edit') !== null, { timeout: 5000 });

    const dressed = await page.evaluate(() => {
      const field = document.querySelector('.line-edit');
      const style = getComputedStyle(field);
      return {
        focused: document.activeElement === field,
        size: parseFloat(style.fontSize),
        opaque: style.backgroundColor !== 'rgba(0, 0, 0, 0)',
      };
    });
    ok(dressed.focused, 'the caret is already in the words');
    ok(dressed.size > 6, `it is set in the size the file uses (${Math.round(dressed.size)}px)`);
    ok(dressed.opaque, 'and covers the original glyphs so only one copy shows');

    const before = await page.evaluate(async () => (await import('./assets/js/app.js')).state.session.textEditCount);
    await page.keyboard.down('Control');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Control');
    await page.keyboard.type('Retyped on the page', { delay: 8 });
    await page.keyboard.press('Enter');

    await page.waitForFunction(
      async (was) => (await import('./assets/js/app.js')).state.session.textEditCount > was,
      { timeout: 20000 },
      before,
    );
    const stored = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return Object.values(state.session.textEdits).flatMap((page) => Object.values(page));
    });
    ok(stored.includes('Retyped on the page'), `the whole line is kept (${JSON.stringify(stored)})`);

    // And the page shows it, rather than only the downloaded file doing so.
    const written = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { bytes } = await state.session.save({ flatten: false });
      return new TextDecoder('latin1').decode(bytes).includes('Retyped on the page');
    });
    ok(written, 'and it reaches the saved file');

    // A line retyped to nothing is deleted, and marked by its absence.
    await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const lines = await state.session.textLines(0);
      const target = lines.find((l) => l.editable && l.text.trim().length > 6);
      await state.ui.host.commitLine(0, target, '');
    });
    await page.waitForFunction(() => document.querySelector('.text-line[data-removed="true"]') !== null, { timeout: 20000 });
    const marker = await page.$eval('.text-line[data-removed="true"]', (el) => getComputedStyle(el).backgroundColor);
    is(marker, 'rgba(0, 0, 0, 0)', 'a deleted line leaves no coloured box behind');
  }

  // -----------------------------------------------------------------------
  // Localisation and direction
  // -----------------------------------------------------------------------
  stage('checking each locale and text direction');
  for (const [locale, dir] of [['es', 'ltr'], ['hi', 'ltr'], ['ar', 'rtl']]) {
    await page.goto(`${BASE}/${locale}/`, { waitUntil: 'networkidle2' });
    is(await page.$eval('html', (el) => el.lang), locale, `/${locale}/ sets lang`);
    is(await page.$eval('html', (el) => el.dir), dir, `/${locale}/ sets dir=${dir}`);
    is(await page.title(), await expectedTitle(locale), `/${locale}/ has its translated title`);
    // No untranslated token may reach the page.
    const body = await page.$eval('body', (el) => el.textContent);
    ok(!body.includes('{{'), `/${locale}/ has no unreplaced template tokens`);
    ok(!/\bundefined\b/.test(body), `/${locale}/ renders no "undefined"`);

    // The toolbar is built at runtime, so its words come from the inlined
    // dictionary rather than from the rendered markup — which is how all of
    // them stayed English in every locale without anything failing. Checking
    // against the dictionary file, not against a literal, is what makes this
    // assert "translated" rather than "equal to the Spanish I typed here".
    await page.click('#btn-blank');
    await page.waitForFunction(() => document.querySelector('.tool[data-tool="select"] .tool-label') !== null, {
      timeout: 15000,
    });
    const dict = await dictionaryFor(locale);
    for (const [tool, key] of [
      ['select', 'tool.select'],
      ['type-text', 'bar.text'],
      ['erase', 'bar.erase'],
      ['more', 'bar.more'],
    ]) {
      const shown = await page.$eval(`.tool[data-tool="${tool}"] .tool-label`, (el) => el.textContent.trim());
      is(shown, dict[key], `/${locale}/ labels the ${tool} tool from ${key}`);
    }
  }

  stage('checking a landing page and its structured data');
  // A landing page, which is where search traffic arrives.
  await page.goto(`${BASE}/fill-scanned-pdf-form/`, { waitUntil: 'networkidle2' });
  ok((await page.title()).length > 10, 'the landing page has a title');
  ok(await page.$('script[type="application/ld+json"]'), 'the landing page carries structured data');
  const ld = await page.$$eval('script[type="application/ld+json"]', (nodes) =>
    nodes.map((n) => n.textContent),
  );
  ok(ld.some((text) => text.includes('HowTo')), 'the landing page declares HowTo structured data');
  for (const text of ld) {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* reported below */
    }
    ok(parsed !== null, 'structured data is valid JSON');
  }

  stage('checking phone width');
  // Mobile width: the body must not scroll sideways.
  await page.setViewport({ width: 390, height: 844, isMobile: true });
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  ok(overflow <= 1, `the page does not scroll horizontally at 390px (overflow ${overflow}px)`);

  // -----------------------------------------------------------------------
  // Nothing may have been logged as an error, and nothing may have been
  // blocked — a CSP violation shows up in exactly these two lists.
  // -----------------------------------------------------------------------
  const realErrors = consoleErrors.filter(
    (text) =>
      !/favicon/i.test(text) &&
      !/Download the React DevTools/i.test(text),
  );
  is(realErrors.length, 0, `no console errors\n    ${realErrors.join('\n    ')}`);
  const realFailures = failedRequests.filter((text) => !/favicon/i.test(text));
  is(realFailures.length, 0, `no failed requests\n    ${realFailures.join('\n    ')}`);

  await browser.close();

  if (failures.length) {
    console.error(`\n${failures.length} FAILED, ${passed} passed\n`);
    for (const failure of failures) console.error(`  x ${failure}\n`);
    process.exitCode = 1;
  } else {
    console.log(`All ${passed} browser checks passed.`);
  }
}

let dictionaries = null;
/** The shipped dictionary for a locale, read once. */
async function dictionaryFor(locale) {
  if (!dictionaries) dictionaries = new Map();
  if (!dictionaries.has(locale)) {
    const dict = JSON.parse(await readFile(path.join(ROOT, 'assets', 'i18n', `${locale}.json`), 'utf8'));
    dictionaries.set(locale, dict);
  }
  return dictionaries.get(locale);
}

async function expectedTitle(locale) {
  return (await dictionaryFor(locale))['meta.title'];
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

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
import zlib from 'node:zlib';

import puppeteer from 'puppeteer-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';

import { makeType0 } from '../tests/text/type0-fixture.mjs';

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

/**
 * A composite-font document, with or without the map that makes it readable.
 *
 * Built by hand in `tests/text/type0-fixture.mjs`, shared with `check.js`:
 * pdf-lib cannot embed a custom font without fontkit, and a Type 0 font is
 * the only kind whose codes are neither bytes nor characters.
 */
async function writeType0Fixture(dir, { mapped = true } = {}) {
  const file = path.join(dir, mapped ? 'type0-fixture.pdf' : 'type0-unmapped.pdf');
  await writeFile(file, Buffer.from(makeType0({ mapped })));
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

/**
 * A three-page document for the document-wide tools.
 *
 * Deliberately not the plain fixture: that one has two pages, and — more
 * importantly — the checks before this point open it, edit it and let it
 * autosave. Work in progress is keyed by the document's own bytes, so
 * reopening the same file restores those edits, and a section that expects a
 * clean three-page document would instead get a changed two-page one. A
 * fixture nothing else touches is the whole fix.
 */
async function writeToolsFixture(dir) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of [1, 2, 3]) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Tools fixture sheet ${n}`, { x: 60, y: 700, size: 20, font });
  }
  const file = path.join(dir, 'tools-fixture.pdf');
  await writeFile(file, Buffer.from(await doc.save()));
  return file;
}

/**
 * Two pages, each with a secret in the middle of a line.
 *
 * The word sits between others on purpose: a redaction over a whole line is
 * the easy case, and the one worth checking is a box over part of a line,
 * where the surviving words have to stay where they were.
 */
async function writeRedactFixture(dir) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of [1, 2]) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Page ${n} head SECRETVALUE${n} tail`, { x: 60, y: 700, size: 16, font });
    page.drawText('keep this line', { x: 60, y: 640, size: 16, font });
  }
  const file = path.join(dir, 'redact-fixture.pdf');
  await writeFile(file, Buffer.from(await doc.save({ useObjectStreams: false })));
  return file;
}

/** A printed form with no fields of its own — what prepare-a-form is for. */
async function writePrintedFixture(dir) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('Printed form', { x: 60, y: 780, size: 16, font });
  page.drawText('Name:', { x: 60, y: 700, size: 12, font });
  const file = path.join(dir, 'printed-fixture.pdf');
  await writeFile(file, Buffer.from(await doc.save({ useObjectStreams: false })));
  return file;
}

/** Open a panel from the More menu, the way a person would. */
/**
 * A photograph of a sheet of paper, as a PNG.
 *
 * Written by hand rather than with a library because the whole of a PNG this
 * simple is a header, one deflated block of rows and a checksum, and the
 * alternative is a dependency in the test harness for sixty lines.
 *
 * What it depicts matters: a bright sheet, inset and slightly rotated, on a
 * darker desk, with dark bars on it for text. That is the case the corner
 * detection is built for, so a fixture without the dark surround would pass
 * while proving nothing — the detection would fall back to the whole frame
 * and the result would still be a PDF.
 */
async function writePhotoFixture(dir, index = 1) {
  const width = 720;
  const height = 960;
  const rgb = Buffer.alloc(width * height * 3, 45);

  // The sheet, as a rotated rectangle about the centre.
  const angle = index === 1 ? 0.06 : -0.045;
  const halfWidth = 250;
  const halfHeight = 360;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  const put = (x, y, value) => {
    const at = (y * width + x) * 3;
    rgb[at] = value;
    rgb[at + 1] = value;
    rgb[at + 2] = value;
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const u = x - width / 2;
      const v = y - height / 2;
      const sheetX = u * cos + v * sin;
      const sheetY = -u * sin + v * cos;
      if (Math.abs(sheetX) > halfWidth || Math.abs(sheetY) > halfHeight) continue;

      // Lit from the left, as a photograph taken indoors is: the enhancement
      // is what has to even this out.
      const paper = 250 - Math.round(((x / width) * 60));
      const row = Math.floor((sheetY + halfHeight) / 44);
      const isText = row % 2 === 1 && Math.abs(sheetX) < halfWidth - 40;
      put(x, y, isText ? Math.round(paper * 0.25) : paper);
    }
  }

  const file = path.join(dir, `photo-fixture-${index}.png`);
  await writeFile(file, pngFromRgb(width, height, rgb));
  return file;
}

/** RGB samples to PNG bytes: IHDR, one deflated IDAT, IEND. */
function pngFromRgb(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // no row filter
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolour
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type, body) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length, 0);
  const tagged = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc(tagged), 0);
  return Buffer.concat([length, tagged, crc]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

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

/**
 * The browser, at module scope so the failure path can close it.
 *
 * It was local to `main`, which meant an exception — a `waitForFunction` that
 * timed out, which is what every failed check here looks like — left Chrome
 * running and the connection open. Node then has a live handle and never
 * exits: the suite does not fail, it hangs, and on CI that is a job that runs
 * until the runner's own timeout with no output to say why.
 */
let browser = null;

async function main() {
  const tmp = path.join(os.tmpdir(), 'pdf-editor-browser-test');
  await mkdir(tmp, { recursive: true });
  const formFixture = await writeFormFixture(tmp);
  const plainFixture = await writePlainFixture(tmp);
  const toolsFixture = await writeToolsFixture(tmp);
  const type0Fixture = await writeType0Fixture(tmp);
  const unmappedFixture = await writeType0Fixture(tmp, { mapped: false });

  browser = await puppeteer.launch({
    executablePath: await findChrome(),
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--allow-file-access-from-files',
      // Scan to PDF asks for the camera. These make getUserMedia resolve with
      // a synthetic stream instead of prompting for a device that a test
      // machine does not have.
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
    ],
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
    // Found and read in one step, rather than waiting for the node and then
    // reading it in a second round-trip. The text layer is rebuilt whenever
    // the page re-renders, so between those two calls the node that was found
    // can be detached — and `getComputedStyle` on a detached node returns an
    // empty string, which failed here about one run in two.
    const marker = await page
      .waitForFunction(
        () => {
          const node = document.querySelector('.text-line[data-removed="true"]');
          if (!node || !node.isConnected) return null;
          return getComputedStyle(node).backgroundColor || null;
        },
        { timeout: 20000 },
      )
      .then((handle) => handle.jsonValue());
    is(marker, 'rgba(0, 0, 0, 0)', 'a deleted line leaves no coloured box behind');
  }

  // -----------------------------------------------------------------------
  // Retyping text in a composite font
  //
  // The engine half is checked in Node and against MuPDF. What only a browser
  // can show is that the **interface** now offers the line at all: the class
  // of document this refused outright — anything produced by Word, LaTeX or a
  // modern print driver — is the ordinary case, so if the line arrives locked
  // here, the feature does not exist for the people who need it.
  // -----------------------------------------------------------------------
  {
    stage('retyping text drawn with a composite font');

    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(type0Fixture);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 1, {
      timeout: 20000,
    });

    await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      state.ui.closePanel();
      await state.ui.setMode('select');
    });
    await page.waitForFunction(() => document.querySelectorAll('.text-line').length > 0, { timeout: 10000 });

    const read = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const lines = await state.session.textLines(0);
      return lines.map((line) => ({ text: line.text, editable: line.editable, locked: !line.editable }));
    });
    is(read[0].text, 'Total 2024', 'the two-byte codes arrive as words in the browser too');
    is(read[0].editable, true, 'and the line is offered for editing');
    is(
      await page.$eval('.text-line', (node) => node.dataset.locked ?? 'no'),
      'no',
      'with no padlock on it',
    );

    // Through the interface, not the session: double-click, select all, type.
    await page.evaluate(() => {
      const line = [...document.querySelectorAll('.text-line')].find((n) => (n.title || '').includes('Total'));
      line.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('.line-edit') !== null, { timeout: 5000 });

    await page.keyboard.down('Control');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Control');
    await page.keyboard.type('Total 2025', { delay: 8 });
    await page.keyboard.press('Enter');

    await page.waitForFunction(
      async () => (await import('./assets/js/app.js')).state.session.textEditCount > 0,
      { timeout: 20000 },
    );

    // Saved, reopened, and read back through the engine — the same round trip
    // the user makes, in the browser's own WebAssembly-free code path.
    const after = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { EditSession } = await import('./assets/js/pdf-edit.js');
      const { bytes } = await state.session.save({ flatten: false });
      const reopened = await EditSession.open(bytes);
      const lines = await reopened.textLines(0);
      return { text: lines.map((line) => line.text), hex: new TextDecoder('latin1').decode(bytes).includes('<0001') };
    });
    is(after.text[0], 'Total 2025', 'the saved file carries the new wording');
    is(after.text[1], 'Report “a”—', 'and the untouched line is still itself');
    ok(after.hex, 'the codes were written as a hex string');
  }

  // -----------------------------------------------------------------------
  // The one refusal left
  // -----------------------------------------------------------------------
  {
    stage('a font with no character map, refused with its reason');

    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(unmappedFixture);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 1, {
      timeout: 20000,
    });

    await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      state.ui.closePanel();
      await state.ui.setMode('select');
    });
    await page.waitForFunction(() => document.querySelectorAll('.text-line').length > 0, { timeout: 10000 });

    const locked = await page.$eval('.text-line', (node) => node.dataset.locked ?? 'no');
    is(locked, 'true', 'the line is marked as one that cannot be retyped');

    // And the sentence shown is the translated one, not a raw key — the
    // refusal is the only thing the user will ever see about this font.
    const explained = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const lines = await state.session.textLines(0);
      state.ui.host.explainLine?.(lines[0]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const node = document.getElementById('toast');
      return node && !node.hidden ? node.textContent.trim() : '';
    });
    ok(explained.length > 20, `a sentence is shown (${JSON.stringify(explained.slice(0, 60))})`);
    ok(!explained.includes('edit.refuse'), 'translated rather than a raw key');
  }

  // -----------------------------------------------------------------------
  // The document-wide tools
  //
  // Each of these builds its panel in code and writes its spec through the
  // session, so the thing worth checking in a browser is not the arithmetic
  // — check.js covers that — but that the panel appears, that moving a
  // control reaches the session, and that the renderer comes back with the
  // decoration on it. A panel whose controls are plumbed to nothing looks
  // identical to a working one in a screenshot.
  // -----------------------------------------------------------------------
  stage('page numbers, watermark, crop, split and image export');
  {
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(toolsFixture);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 3, {
      timeout: 20000,
    });

    // Each of these reads the session directly rather than evaluating a
    // string: the shipped Content-Security-Policy is `script-src 'self'`
    // with no 'unsafe-eval', so `new Function` is blocked inside the page —
    // which is the policy working, and a reason not to write a test helper
    // that depends on it.
    const pageCount = () =>
      page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.pageCount ?? 0;
      });

    const pageWidth = (index) =>
      page.evaluate(async (i) => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.geometryFor(i)?.width ?? 0;
      }, index);

    const saveSummary = () =>
      page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        const { summary } = await state.session.save();
        return {
          numbered: summary.pagesNumbered,
          watermarked: summary.pagesWatermarked,
        };
      });

    const previewGrowth = () =>
      page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        const preview = await state.session.previewBytes();
        return preview.length - state.session.original.length;
      });


    /**
     * Replace what is in a field, the way a person does.
     *
     * A triple-click did not reliably select the existing value here, so
     * typing appended to it — and the check then waited forever for a value
     * that would never appear. Select-all by keyboard is what actually
     * clears it, and it still goes through real key events.
     */
    const retype = async (selector, text) => {
      await page.click(selector);
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyA');
      await page.keyboard.up('Control');
      await page.keyboard.press('Delete');
      await page.type(selector, text);
    };

    /**
     * Wait until the editor is idle before pressing anything.
     *
     * A page command returns as soon as the model is updated, while the
     * renderer is still being reopened behind it — and the toolbar's undo
     * button is disabled for the duration. Clicking a disabled button does
     * nothing and reports nothing, so the next wait times out somewhere
     * unrelated. This is about the test's timing, not the app's: ignoring
     * input mid-rebuild is deliberate.
     */
    const idle = () =>
      page.waitForFunction(
        async () => {
          const { state } = await import('./assets/js/app.js');
          return state.busy === false && state.decorationRun === null;
        },
        { timeout: 30000 },
      );
    // --- Every new row is reachable from the More menu --------------------
    await page.click('.tool[data-tool="more"]');
    await page.waitForFunction(() => document.querySelector('.menu-item[data-more]') !== null, {
      timeout: 5000,
    });
    const rows = await page.$$eval('.menu-item[data-more]', (nodes) =>
      nodes.map((node) => node.dataset.more),
    );
    for (const row of ['numbers', 'watermark', 'crop', 'split', 'images', 'repair']) {
      ok(rows.includes(row), `the More menu offers ${row}`);
    }
    await page.keyboard.press('Escape');

    // --- Page numbers -----------------------------------------------------
    await openFromMore(page, 'numbers');
    ok(await page.$('#num-pattern'), 'the page-number panel has a pattern field');
    is(
      (await page.$$('.posbtn')).length,
      6,
      'and six positions to choose from, drawn as a page',
    );

    // Type a pattern and wait for it to reach the session. The write is
    // debounced, so this is also a check that the debounce fires at all.
    await retype('#num-pattern', 'Sheet {n} of {total}');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.decorations?.numbering?.pattern === 'Sheet {n} of {total}';
      },
      { timeout: 10000 },
    );
    ok(true, 'typing a pattern reaches the session');

    // The position picker has to move the spec, not just its own highlight.
    await page.click('.posbtn[data-position="top-right"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.decorations?.numbering?.position === 'top-right';
      },
      { timeout: 10000 },
    );
    is(
      await page.$eval('.posbtn[data-position="top-right"]', (el) =>
        el.getAttribute('aria-checked'),
      ),
      'true',
      'the chosen position is marked for a screen reader too',
    );

    // The decoration is written into the page's content stream, so the
    // renderer must have been reopened on bytes that differ from the file
    // the user opened. This is the step that would silently do nothing if
    // the preview path and the save path had drifted apart.
    ok(await previewGrowth() > 0, 'the preview the renderer shows carries the numbers');

    is((await saveSummary()).numbered, 3, 'and a save numbers every page');

    // Undo has to reach a decoration like anything else.
    await idle();
    await page.click('[data-action="undo"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.decorations?.numbering?.position === 'bottom-center';
      },
      { timeout: 10000 },
    );
    ok(true, 'undo steps back through the position change');

    // --- Watermark --------------------------------------------------------
    await openFromMore(page, 'watermark');
    ok(await page.$('#wm-text'), 'the watermark panel has a text field');
    ok(await page.$('#wm-opacity'), 'and an opacity slider');

    await retype('#wm-text', 'NOT FOR ISSUE');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.decorations?.watermark?.text === 'NOT FOR ISSUE';
      },
      { timeout: 10000 },
    );
    is((await saveSummary()).watermarked, 3, 'the watermark reaches every page on save');

    await page.click('[data-action="watermark-remove"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.decorations?.watermark === null;
      },
      { timeout: 10000 },
    );
    ok(true, 'and Remove watermark removes it');

    // --- Crop -------------------------------------------------------------
    await openFromMore(page, 'crop');
    is(
      await page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        return state.ui.mode;
      }),
      'crop',
      'opening the crop panel arms the crop tool, so the page can be dragged',
    );

    // Drag a rectangle on the first page, as a person would.
    //
    // Both ends have to stay inside the viewport: `page.mouse` dispatches at
    // window coordinates and does not scroll, so a drag aimed at the foot of
    // a 1065px page in a 1000px window ends outside the window and the
    // overlay never sees the release. The rectangle is therefore taken from
    // the page's visible part rather than from its full height.
    // Removing the watermark a moment ago reopened the renderer, and that
    // replaces every page shell — so the handle has to be taken after the
    // first page is back and drawn, not before.
    await page.waitForFunction(
      () =>
        document.querySelector('.page-shell[data-page-index="0"]')?.dataset.rendered ===
        'true',
      { timeout: 20000 },
    );
    const shell = await page.$('.page-shell[data-page-index="0"]');
    const box = await shell.boundingBox();
    const viewport = page.viewport();
    const visibleBottom = Math.min(box.y + box.height, viewport.height - 20);
    const startY = box.y + 60;
    const endY = Math.max(startY + 120, visibleBottom - 40);

    await page.mouse.move(box.x + 60, startY);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 60, endY, { steps: 12 });
    await page.mouse.up();

    ok(
      await page.$('.cropband'),
      'the rectangle stays visible after the drag, so it can be confirmed',
    );
    const selection = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.ui.cropSelection();
    });
    ok(selection && selection.width > 0, 'and the shell holds it in PDF coordinates');

    const widthBefore = await pageWidth(0);
    await page.click('[data-action="crop-apply"]');
    await page.waitForFunction(
      async (before) => {
        const { state } = await import('./assets/js/app.js');
        return (state.session?.geometryFor(0)?.width ?? before) < before - 1;
      },
      { timeout: 20000 },
      widthBefore,
    );
    ok(true, 'pressing Crop narrows the page');
    is(
      await page.$('.cropband') === null,
      true,
      'and the band is cleared, so a second press cannot reapply a stale rectangle',
    );

    // --- Split ------------------------------------------------------------
    await idle();
    await openFromMore(page, 'split');
    is(await pageCount(), 3, 'the document still has three pages');

    // "Just this page", then keep only that range here.
    await page.click('[data-action="split-this-page"]');
    await page.click('[data-action="split-keep"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.pageCount === 1;
      },
      { timeout: 20000 },
    );
    ok(true, 'keeping one page reduces the document to it');

    await idle();
    await page.click('[data-action="undo"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.pageCount === 3;
      },
      { timeout: 20000 },
    );
    ok(true, 'and it can be undone');

    await idle();

    // --- Export as images -------------------------------------------------
    //
    // The render path is the part only a browser has: it is pdf.js drawing
    // onto a canvas and `toBlob` encoding it. Driven directly rather than
    // through the download, because a download in headless Chrome proves
    // less than the bytes themselves do.
    await openFromMore(page, 'images');
    ok(await page.$('#img-format'), 'the image panel offers a format');
    ok(await page.$('#img-dpi'), 'and a resolution');

    const rendered = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { rasterisePages } = await import('./assets/js/pdf-raster.js');
      const { bytes } = await state.session.save();

      const out = [];
      for await (const entry of rasterisePages(bytes, { pages: [0, 1], dpi: 96, format: 'jpeg' })) {
        const head = new Uint8Array(await entry.blob.slice(0, 3).arrayBuffer());
        out.push({
          index: entry.index,
          width: entry.width,
          height: entry.height,
          size: entry.blob.size,
          type: entry.blob.type,
          // A JPEG begins FF D8 FF. Checking the magic number rather than the
          // MIME type the browser reports, which is whatever was asked for.
          jpeg: head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff,
        });
      }
      return out;
    });

    is(rendered.length, 2, 'two pages render to two images');
    ok(rendered.every((r) => r.jpeg), 'and each one is really a JPEG');
    ok(rendered.every((r) => r.size > 1000), 'with content in it rather than a blank canvas');
    // 595pt at 96dpi is 793px. Allow for the crop applied earlier on page 1.
    ok(rendered[1].width > 700 && rendered[1].width < 820, 'at the resolution asked for');

    const zipped = await page.evaluate(async () => {
      const { makeZip } = await import('./assets/js/zip.js');
      const archive = makeZip([
        { name: 'a.txt', bytes: new TextEncoder().encode('one') },
        { name: 'b.txt', bytes: new TextEncoder().encode('two') },
      ]);
      return { length: archive.length, pk: archive[0] === 0x50 && archive[1] === 0x4b };
    });
    ok(zipped.pk, 'the zip writer runs in the browser and produces a PK archive');
    ok(zipped.length > 100, 'of a plausible size');

    // --- Repair -----------------------------------------------------------
    await openFromMore(page, 'repair');
    await page.click('[data-action="repair-run"]');
    await page.waitForFunction(
      () => document.querySelector('[data-repair-findings]') !== null,
      { timeout: 25000 },
    );
    const findings = await page.$$eval('[data-repair-findings] li', (nodes) =>
      nodes.map((node) => node.textContent.trim()),
    );
    ok(findings.length > 0, 'the repair check reports at least one finding');
    ok(
      findings.every((text) => text.length > 2 && !text.includes('repairFinding.')),
      'and every finding is a translated sentence rather than a key',
    );
  }

  // -----------------------------------------------------------------------
  // Protect and unlock
  //
  // WebCrypto is the reason this belongs here rather than in check.js:
  // Node's implementation and the browser's are different code, and the
  // unpadded-CBC trick in `pdf-crypt.js` leans on exactly the behaviour
  // WebCrypto specifies but does not expose. The shipped
  // Content-Security-Policy is the other reason — `script-src 'self'` with no
  // 'unsafe-eval' has to permit all of this, and nothing else here would
  // notice if it did not.
  // -----------------------------------------------------------------------
  {
    stage('opening and writing protected files');

    const fixtures = path.join(ROOT, 'tests', 'fixtures', 'encrypted');
    const copyFixture = async (fileName) => {
      const target = path.join(tmp, fileName);
      await writeFile(target, await readFile(path.join(fixtures, fileName)));
      return target;
    };

    const locked = await copyFixture('aes-256-r6.pdf');
    const lockedRc4 = await copyFixture('rc4-128-r3.pdf');
    const ownerOnly = await copyFixture('owner-only-aes-256.pdf');
    const unlocked = await copyFixture('plain.pdf');

    // --- The primitives, inside the CSP ----------------------------------
    const primitives = await page.evaluate(async () => {
      const { md5, rc4 } = await import('./assets/js/crypto-legacy.js');
      const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
      const enc = new TextEncoder();
      return {
        md5: hex(md5(enc.encode('abc'))),
        rc4: hex(rc4(Uint8Array.from([1, 2, 3, 4, 5]), new Uint8Array(16))),
        subtle: typeof crypto?.subtle?.decrypt === 'function',
      };
    });
    is(primitives.md5, '900150983cd24fb0d6963f7d28e17f72', 'md5 agrees with RFC 1321 in the browser');
    is(primitives.rc4, 'b2396305f03dc027ccc3524a0a1118a8', 'rc4 agrees with RFC 6229 in the browser');
    ok(primitives.subtle, 'the CSP permits WebCrypto');

    /** Open a file, answering the password dialog if one appears. */
    const openProtected = async (file, password) => {
      await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
      await (await page.$('#file-input')).uploadFile(file);

      const dialog = await page
        .waitForSelector('[data-dialog="password"]', { timeout: 8000 })
        .catch(() => null);
      if (dialog) {
        await page.type('#pw-value', password);
        await page.click('[data-action="password-ok"]');
      }

      const opened = await page
        .waitForFunction(() => document.querySelectorAll('.page-shell').length > 0, {
          timeout: 20000,
        })
        .then(() => true)
        .catch(() => false);

      // The shells appear when layout runs; rasterising follows. Waiting for
      // the draw is what proves pdf.js was handed decrypted bytes, which is
      // the whole reason the preview path rebuilds an encrypted original.
      await page
        .waitForFunction(
          () =>
            document.querySelector('.page-shell[data-page-index="0"]')?.dataset.rendered === 'true',
          { timeout: 20000 },
        )
        .catch(() => {});

      return {
        prompted: Boolean(dialog),
        opened,
        ...(await page.evaluate(async () => {
          const { state } = await import('./assets/js/app.js');
          return {
            pages: state.session?.pageCount ?? 0,
            source: state.session?.sourceEncryption ?? null,
            rendered:
              document.querySelector('.page-shell[data-page-index="0"]')?.dataset.rendered ===
              'true',
          };
        })),
      };
    };

    for (const [file, name, password, expectPrompt, expectMethod] of [
      [locked, 'AES-256', 'up', true, 'aes256'],
      [lockedRc4, 'RC4-128', 'up', true, 'rc4'],
      // An owner-password-only file must open with no prompt at all: that is
      // most "protected" PDFs, and prompting for a password the user does not
      // have would make them unopenable here.
      [ownerOnly, 'owner-password only', '', false, 'aes256'],
      [unlocked, 'an unprotected file', '', false, null],
    ]) {
      const result = await openProtected(file, password);
      ok(result.opened, `${name}: opens`);
      is(result.pages, 2, `${name}: with both pages`);
      is(result.prompted, expectPrompt, `${name}: ${expectPrompt ? 'asks' : 'does not ask'} for a password`);
      ok(result.rendered, `${name}: the first page actually draws`);
      is(result.source?.method ?? null, expectMethod, `${name}: the source cipher is reported`);
    }

    // --- A wrong password re-asks rather than giving up ------------------
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(locked);
    await page.waitForSelector('[data-dialog="password"]', { timeout: 8000 });
    await page.type('#pw-value', 'definitely-not-it');
    await page.click('[data-action="password-ok"]');

    const reasked = await page
      .waitForFunction(
        () => {
          const box = document.querySelector('[data-dialog="password"] .text-rose-600');
          return box && box.textContent.trim().length > 0;
        },
        { timeout: 8000 },
      )
      .then(() => true)
      .catch(() => false);
    ok(reasked, 'a wrong password re-asks and says so');

    await page.click('[data-action="password-cancel"]');
    is(
      await page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session;
      }),
      null,
      'cancelling the dialog opens nothing',
    );

    // --- Protecting ------------------------------------------------------
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(unlocked);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length > 0, {
      timeout: 20000,
    });

    await openFromMore(page, 'protect');
    ok(await page.$('[data-protect-status]'), 'the protect panel reports what will happen');
    ok(await page.$('[data-permission="print"]'), 'and offers the permission flags');
    ok(!(await page.$('[data-protect-source]')), 'and says nothing about a source that was not protected');

    await page.click('[data-action="protect-choose"]');
    await page.waitForSelector('[data-dialog="password"]', { timeout: 5000 });

    // Mismatched first: a confirmation field that does not confirm is worse
    // than none, because it implies the password was checked.
    await page.type('#pw-value', 'chosen-password');
    await page.type('#pw-again', 'something-else');
    await page.click('[data-action="password-ok"]');
    const mismatch = await page.$eval('[data-dialog="password"] .text-rose-600', (el) =>
      el.textContent.trim(),
    );
    ok(mismatch.length > 0, 'two different passwords are refused');
    ok(await page.$('[data-dialog="password"]'), 'and the dialog stays open');

    await page.$eval('#pw-again', (el) => {
      el.value = '';
    });
    await page.type('#pw-again', 'chosen-password');
    await page.click('[data-action="password-ok"]');

    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session?.encryption?.userPassword === 'chosen-password';
      },
      { timeout: 8000 },
    );
    ok(true, 'a matching password reaches the session');

    const written = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { bytes, summary } = await state.session.save();

      const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4000));
      const reopened = await PdfDocument.load(bytes, { password: 'chosen-password' });

      let refused = null;
      try {
        await PdfDocument.load(bytes, { password: 'nope' });
      } catch (err) {
        refused = err.code;
      }

      return {
        encrypted: summary.encrypted,
        header: new TextDecoder().decode(bytes.subarray(0, 8)),
        aesv3: head.includes('/AESV3'),
        // The page text must not be findable in the bytes any more.
        leaked: head.includes('Plain page'),
        pages: (await reopened.pages()).length,
        revision: reopened.crypt.revision,
        refused,
      };
    });

    is(written.encrypted, true, 'the save reports an encrypted result');
    is(written.header, '%PDF-2.0', 'written as PDF 2.0, which revision 6 requires');
    ok(written.aesv3, 'with the AES-256 crypt filter');
    ok(!written.leaked, "and the page's own text is no longer in the clear");
    is(written.pages, 2, 'it reopens in the browser with the chosen password');
    is(written.revision, 6, 'at revision 6');
    is(written.refused, 'wrong-password', 'and refuses any other password');

    // --- Unlocking end to end -------------------------------------------
    //
    // Open a protected file, save it, and confirm the result needs no
    // password. This is the whole of "unlock", and the summary has to admit
    // it so nobody forwards a file believing it still protected.
    const removal = await (async () => {
      await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
      await (await page.$('#file-input')).uploadFile(locked);
      await page.waitForSelector('[data-dialog="password"]', { timeout: 8000 });
      await page.type('#pw-value', 'up');
      await page.click('[data-action="password-ok"]');
      await page.waitForFunction(() => document.querySelectorAll('.page-shell').length > 0, {
        timeout: 20000,
      });

      await openFromMore(page, 'protect');
      const toldSource = Boolean(await page.$('[data-protect-source]'));

      return {
        toldSource,
        ...(await page.evaluate(async () => {
          const { state } = await import('./assets/js/app.js');
          const { PdfDocument } = await import('./assets/js/pdf-doc.js');
          const { bytes, summary } = await state.session.save();
          const reopened = await PdfDocument.load(bytes);
          return {
            protectionRemoved: summary.protectionRemoved,
            stillEncrypted: reopened.encrypted,
            pages: (await reopened.pages()).length,
          };
        })),
      };
    })();

    ok(removal.toldSource, 'the panel says the file arrived protected');
    is(removal.protectionRemoved, true, 'and the save reports the protection was removed');
    is(removal.stillEncrypted, false, 'the downloaded copy needs no password');
    is(removal.pages, 2, 'and still has every page');
  }

  // -----------------------------------------------------------------------
  // Redaction
  //
  // The gesture is the part that only exists here: dragging on the page has
  // to reach the session as a rectangle in PDF coordinates, the mark has to
  // stay visible afterwards, and the re-rendered page has to show the content
  // actually gone. That last one is the user's only chance to check the boxes
  // are in the right place before they download.
  // -----------------------------------------------------------------------
  {
    stage('redacting content away');

    const redactFixture = await writeRedactFixture(tmp);
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(redactFixture);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 2, {
      timeout: 20000,
    });

    const idle = () =>
      page.waitForFunction(
        async () => {
          const { state } = await import('./assets/js/app.js');
          return state.busy === false && state.decorationRun === null;
        },
        { timeout: 30000 },
      );

    /** What the engine can still read off the live document. */
    const readable = () =>
      page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        const { PdfDocument } = await import('./assets/js/pdf-doc.js');
        const { extractText } = await import('./assets/js/pdf-text-extract.js');
        const { bytes } = await state.session.save();
        const doc = await PdfDocument.load(bytes);
        const pages = await doc.pages();
        const out = [];
        for (const p of pages) {
          out.push((await extractText(doc, p)).runs.map((r) => r.text).join(' '));
        }
        return { pages: out, size: bytes.length };
      });

    const before = await readable();
    ok(before.pages[0].includes('SECRETVALUE1'), 'the fixture starts with the secret readable');

    await openFromMore(page, 'redact');
    is(
      await page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        return state.ui.mode;
      }),
      'redact',
      'opening the redact panel arms the redact tool',
    );
    ok(await page.$('[data-redact-summary]'), 'and the panel says what is marked');

    // Where the secret actually is on screen, worked out from the document
    // rather than guessed at: a hard-coded rectangle would pass while
    // covering the wrong words.
    const target = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { extractText } = await import('./assets/js/pdf-text-extract.js');
      const { characterAdvances } = await import('./assets/js/pdf-redact.js');
      const { pdfRectToCanvas } = await import('./assets/js/pdf-geometry.js');

      const doc = await PdfDocument.load(state.session.original);
      const { runs } = await extractText(doc, (await doc.pages())[0]);
      const run = runs.find((r) => r.text.includes('SECRETVALUE1'));

      const index = run.text.indexOf('SECRETVALUE1');
      const advances = characterAdvances(run);
      const total = advances.reduce((a, b) => a + b, 0);
      const scale = run.width > 0 && total > 0 ? run.width / total : 1;

      let before = 0;
      for (let i = 0; i < index; i += 1) before += advances[i] * scale;
      let width = 0;
      for (let i = index; i < index + 12; i += 1) width += advances[i] * scale;

      const rect = {
        x: run.x + before,
        y: run.y - run.size * 0.22,
        width,
        height: run.size * 1.18,
      };

      const geometry = state.session.geometryFor(0);
      const box = pdfRectToCanvas(geometry, state.scale, rect);
      const shell = document.querySelector('.page-shell[data-page-index="0"]');
      const origin = shell.getBoundingClientRect();
      return {
        x: origin.x + box.x,
        y: origin.y + box.y,
        width: box.width,
        height: box.height,
      };
    });

    ok(target.width > 4 && target.height > 4, 'the secret has a findable box on screen');

    // Drag across it, as a person would. A little outside on each side,
    // because that is how anyone actually draws one of these.
    await page.mouse.move(target.x - 2, target.y - 2);
    await page.mouse.down();
    await page.mouse.move(target.x + target.width + 2, target.y + target.height + 2, { steps: 10 });
    await page.mouse.up();

    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return (state.session?.redactions?.length ?? 0) === 1;
      },
      { timeout: 10000 },
    );
    ok(true, 'the drag reaches the session as one area');

    await idle();
    ok(await page.$('.redactmark'), 'the mark stays visible after the drag');
    ok(
      await page.$('.redactmark [data-action="redaction-remove"]'),
      'and carries a way to take it back',
    );

    // The page the user is looking at must show the removal, not a cover.
    const previewText = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { extractText } = await import('./assets/js/pdf-text-extract.js');
      const preview = await state.session.previewBytes();
      const doc = await PdfDocument.load(preview);
      return (await extractText(doc, (await doc.pages())[0])).runs
        .map((r) => r.text)
        .join(' ');
    });
    ok(
      !previewText.includes('SECRETVALUE1'),
      'the previewed page genuinely no longer contains the words',
    );
    ok(previewText.includes('tail'), 'while the rest of the line survives');

    const after = await readable();
    ok(!after.pages[0].includes('SECRETVALUE1'), 'and neither does the saved file');
    ok(after.pages[0].includes('head'), 'with the words before it intact');
    ok(after.pages[1].includes('SECRETVALUE2'), 'and the unmarked page untouched');

    // Retracting a mark has to bring the content back.
    await page.click('.redactmark [data-action="redaction-remove"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return (state.session?.redactions?.length ?? 0) === 0;
      },
      { timeout: 10000 },
    );
    await idle();
    is(await page.$('.redactmark'), null, 'retracting removes the mark');

    const restored = await readable();
    ok(
      restored.pages[0].includes('SECRETVALUE1'),
      'and the content is back, because marking never deleted anything',
    );

    // The panel has to say the two tools are not the same thing: people reach
    // for white-out meaning this, and the results look identical.
    await openFromMore(page, 'redact');
    const panelText = await page.$eval('.alltools', (el) => el.textContent);
    ok(panelText.length > 200, 'the redact panel explains itself at some length');
    ok(
      !panelText.includes('redact.') && !panelText.includes('{count}'),
      'and every string in it is translated rather than a raw key',
    );
  }

  // -----------------------------------------------------------------------
  // Preparing a form
  //
  // The gesture and the panel are the browser's part: a drag has to become a
  // field in PDF coordinates, the outline has to appear, and renaming has to
  // not steal the focus out of the input being typed into — which it does if
  // the panel is rebuilt on every keystroke.
  // -----------------------------------------------------------------------
  {
    stage('preparing a form');

    const printed = await writePrintedFixture(tmp);
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(printed);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 1, {
      timeout: 20000,
    });

    const idle = () =>
      page.waitForFunction(
        async () => {
          const { state } = await import('./assets/js/app.js');
          return state.busy === false && state.decorationRun === null;
        },
        { timeout: 30000 },
      );

    await openFromMore(page, 'prepare');
    is(
      await page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        return state.ui.mode;
      }),
      'field-text',
      'opening the panel arms the text-field tool',
    );

    const chips = await page.$$eval('[data-field-kind]', (nodes) =>
      nodes.map((node) => node.dataset.fieldKind),
    );
    for (const kind of ['text', 'multiline', 'checkbox', 'radio', 'dropdown', 'signature']) {
      ok(chips.includes(kind), `the panel offers a ${kind} field`);
    }
    ok(await page.$('[data-field-empty]'), 'and says nothing has been added yet');

    // Drag a field onto the page, keeping both ends inside the window.
    const shell = await page.$('.page-shell[data-page-index="0"]');
    const box = await shell.boundingBox();
    const viewport = page.viewport();
    const top = Math.min(box.y + 200, viewport.height - 220);

    await page.mouse.move(box.x + 200, top);
    await page.mouse.down();
    await page.mouse.move(box.x + 500, top + 40, { steps: 10 });
    await page.mouse.up();

    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return (state.session?.newFields?.length ?? 0) === 1;
      },
      { timeout: 10000 },
    );
    ok(true, 'the drag becomes one pending field');

    const pending = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return state.session.newFields[0];
    });
    is(pending.kind, 'text', 'of the armed kind');
    is(pending.pageIndex, 0, 'on the page it was drawn on');
    ok(pending.rect[2] > pending.rect[0], 'with a rectangle in PDF coordinates');

    await idle();
    is((await page.$$('.fieldbox')).length, 1, 'an outline is drawn for it');
    ok(await page.$('.fieldbox-tag'), 'labelled with what it is');
    ok(await page.$('[data-field-name]'), 'and the panel offers its name');

    // Typing a name must not take the focus away mid-word.
    await page.click('[data-field-name]');
    await page.keyboard.down('Control');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Control');
    await page.type('[data-field-name]', 'Customer name');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session.newFields[0]?.name === 'Customer name';
      },
      { timeout: 10000 },
    );
    is(
      await page.evaluate(() => document.activeElement?.dataset?.fieldName !== undefined),
      true,
      'and the cursor stays in the field being typed into',
    );

    await idle();

    // The output has to be a real form, readable by the same code that reads
    // forms other tools wrote.
    const saved = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { DocumentRewriter } = await import('./assets/js/pdf-rewrite.js');
      const { readForm } = await import('./assets/js/pdf-form.js');

      const { bytes, summary } = await state.session.save({ flatten: false });
      const doc = await PdfDocument.load(bytes);
      const rewriter = new DocumentRewriter(doc);
      await rewriter.copyAll();
      const form = readForm(rewriter);

      return {
        created: summary.fieldsCreated,
        hasForm: form.hasForm,
        names: form.fields.map((f) => f.name),
        kinds: form.fields.map((f) => f.kind),
        pages: form.fields.map((f) => f.widgets[0]?.pageIndex),
        acroform: new TextDecoder('latin1').decode(bytes).includes('/AcroForm'),
      };
    });

    is(saved.created, 1, 'the save reports the field it created');
    is(saved.hasForm, true, 'the document now has a form');
    ok(saved.acroform, 'with an /AcroForm dictionary in the bytes');
    is(saved.names[0], 'Customer name', 'under the name that was typed');
    is(saved.kinds[0], 'text', 'of the right kind');
    is(saved.pages[0], 0, 'on the right page');

    // And it can be taken back off again.
    await page.click('.fieldbox [data-action="field-remove"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return (state.session?.newFields?.length ?? 0) === 0;
      },
      { timeout: 10000 },
    );
    await idle();
    is((await page.$$('.fieldbox')).length, 0, 'removing it removes the outline');

    await openFromMore(page, 'prepare');
    const panelText = await page.$eval('.alltools', (el) => el.textContent);
    ok(
      !panelText.includes('prepare.') && !panelText.includes('{count}'),
      'every string in the panel is translated rather than a raw key',
    );
  }

  // -----------------------------------------------------------------------
  // Scan to PDF
  //
  // Almost none of this exists outside a browser: the camera, the canvas a
  // frame is read out of, the JPEG encoder, and the dialog itself. `check.js`
  // can assert that the corrections are right about an array of samples and
  // that the file they end up in parses; only this can say that pressing the
  // button produces a document.
  //
  // The camera is driven with Chrome's fake capture device, which is a
  // synthetic moving pattern rather than a photograph of paper. That is
  // enough to prove the plumbing — permission, stream, frame, release — and
  // the correction itself is proved by the photo fixtures, which do contain a
  // sheet of paper.
  // -----------------------------------------------------------------------
  {
    stage('scanning photographs into a PDF');

    const photos = [await writePhotoFixture(tmp, 1), await writePhotoFixture(tmp, 2)];
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });

    // `openFromMore` waits for a side panel to appear; this tool opens a
    // dialog, because it is the one tool that has to work with nothing open.
    const openScanFromMore = async () => {
      await page.click('.tool[data-tool="more"]');
      await page.waitForFunction(
        () => document.querySelector('.menu-item[data-more="scan"]') !== null,
        { timeout: 5000 },
      );
      await page.click('.menu-item[data-more="scan"]');
      await page.waitForFunction(
        () => document.querySelector('dialog[data-dialog="scan"]') !== null,
        { timeout: 10000 },
      );
    };

    const scanIdle = () =>
      page.waitForFunction(
        () => document.querySelector('dialog[data-dialog="scan"]')?.dataset.busy !== 'true',
        { timeout: 60000 },
      );

    // --- From the drop screen, with nothing open -------------------------
    await page.click('#btn-scan');
    await page.waitForFunction(() => document.querySelector('dialog[data-dialog="scan"]') !== null, {
      timeout: 10000,
    });
    ok(true, 'the scan dialog opens with no document open');
    ok(await page.$('[data-scan-empty]'), 'and says nothing has been captured yet');
    is(
      await page.$eval('[data-action="scan-create"]', (node) => node.disabled),
      true,
      'with nothing to make a PDF out of',
    );
    ok(
      !(await page.$('[data-action="scan-append"]')),
      'and no offer to add pages to a document that is not open',
    );

    await (await page.$('[data-scan-files]')).uploadFile(...photos);
    await page.waitForFunction(() => document.querySelectorAll('[data-scan-page]').length === 2, {
      timeout: 60000,
    });
    await scanIdle();
    ok(true, 'two chosen photographs become two pages');

    const found = await page.$$eval('[data-scan-state]', (nodes) =>
      nodes.map((node) => node.dataset.scanState),
    );
    // The fixture is a bright sheet on a dark desk, which is the case the
    // detection is for. If this ever reads "whole" the corner finding has
    // stopped working on the one input it is supposed to handle.
    is(found[0], 'cropped', 'the sheet is found in the photograph and flattened');
    is((await page.$$('.scanthumb-img')).length, 2, 'each page shows what it will look like');

    const dialogText = await page.$eval('dialog[data-dialog="scan"]', (node) => node.textContent);
    ok(
      !dialogText.includes('scan.') && !dialogText.includes('{max}'),
      'every string in the dialog is translated rather than a raw key',
    );

    // --- The two manual corrections --------------------------------------
    await page.click('[data-scan-page] [data-action="scan-uncrop"]');
    await page.waitForFunction(
      () => document.querySelector('[data-scan-state]')?.dataset.scanState === 'whole',
      { timeout: 30000 },
    );
    ok(true, 'the whole photograph can be used instead of the detected crop');

    await page.click('[data-scan-page] [data-action="scan-recrop"]');
    await page.waitForFunction(
      () => document.querySelector('[data-scan-state]')?.dataset.scanState === 'cropped',
      { timeout: 30000 },
    );
    ok(true, 'and the crop can be asked for again');

    const beforeTurn = await page.$eval('.scanthumb-img', (node) => node.src);
    await page.click('[data-scan-page] [data-action="scan-rotate-right"]');
    await page.waitForFunction(
      (was) => document.querySelector('.scanthumb-img')?.src !== was,
      { timeout: 30000 },
      beforeTurn,
    );
    ok(true, 'turning a page redraws it');
    await page.click('[data-scan-page] [data-action="scan-rotate-left"]');
    await scanIdle();

    // --- The document it makes -------------------------------------------
    await page.click('[data-action="scan-create"]');
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 2, {
      timeout: 60000,
    });
    ok(true, 'the captured pages become the open document');
    ok(!(await page.$('dialog[data-dialog="scan"]')), 'and the dialog closes behind them');

    const made = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { extractText } = await import('./assets/js/pdf-text-extract.js');

      const bytes = await state.session.previewBytes();
      const doc = await PdfDocument.load(bytes);
      const pages = await doc.pages();
      const box = await Promise.all(
        (await doc.resolve(pages[0].dict.get('MediaBox'))).map((v) => doc.resolve(v).then(Number)),
      );
      const resources = await doc.resolve(pages[0].dict.get('Resources'));
      const xobjects = await doc.resolve(resources.get('XObject'));
      const image = await doc.resolve(xobjects.get('Im0'));
      const text = await extractText(doc, pages[0]).catch(() => ({ runs: [] }));

      return {
        name: state.fileName,
        pages: pages.length,
        width: Math.round(box[2]),
        height: Math.round(box[3]),
        colourSpace: String(image.dict.get('ColorSpace')?.name),
        filter: String(image.dict.get('Filter')?.name),
        samples: Number(image.dict.get('Width')) * Number(image.dict.get('Height')),
        words: (text.runs ?? []).length,
      };
    });

    is(made.pages, 2, 'the file has one page per capture');
    is(made.width, 595, 'on A4 by default');
    is(made.height, 842, 'upright, because the fixture is a portrait sheet');
    is(made.colourSpace, 'DeviceGray', 'a cleaned-up page is stored as grey');
    is(made.filter, 'FlateDecode', 'and losslessly, which JPEG would not be');
    ok(made.samples > 100000, 'at a usable resolution');
    // The promise the dialog makes about what a scan is. If this ever finds
    // words, something is pretending to do OCR.
    is(made.words, 0, 'and it is a picture of a page, with no text in it');
    ok(made.name.toLowerCase().endsWith('.pdf'), 'under a name that looks like a file');

    // --- Adding scans to a document that is already open ------------------
    await openScanFromMore();
    ok(await page.$('[data-action="scan-append"]'), 'with a document open, the pages can be added to it');

    await (await page.$('[data-scan-files]')).uploadFile(photos[0]);
    await page.waitForFunction(() => document.querySelectorAll('[data-scan-page]').length === 1, {
      timeout: 60000,
    });
    await scanIdle();

    // Leaving the photograph alone is the one mode that writes a JPEG, which
    // means the canvas encoder rather than the deflate path.
    await page.click('[data-scan-mode="photo"]');
    await scanIdle();
    is(
      await page.$eval('[data-scan-mode="photo"]', (node) => node.getAttribute('aria-pressed')),
      'true',
      'the chosen mode is shown as chosen',
    );

    await page.click('[data-action="scan-append"]');
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 3, {
      timeout: 60000,
    });
    ok(true, 'the scan is added to the end of the open document');

    const appended = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');

      const bytes = await state.session.previewBytes();
      const doc = await PdfDocument.load(bytes);
      const pages = await doc.pages();
      const last = pages[pages.length - 1];
      const resources = await doc.resolve(last.dict.get('Resources'));
      const xobjects = await doc.resolve(resources.get('XObject'));
      const names = [...xobjects.keys()];
      const image = await doc.resolve(xobjects.get(names[0]));
      return {
        pages: pages.length,
        filter: String(image.dict.get('Filter')?.name),
        colourSpace: String(image.dict.get('ColorSpace')?.name),
      };
    });

    is(appended.pages, 3, 'the merged document keeps the pages it had');
    is(appended.filter, 'DCTDecode', 'and the untouched photograph is written as a JPEG');

    // --- The camera -------------------------------------------------------
    await openScanFromMore();
    await page.click('[data-action="scan-camera"]');
    await page.waitForFunction(() => (document.querySelector('.scanvideo')?.videoWidth ?? 0) > 0, {
      timeout: 30000,
    });
    ok(true, 'the camera starts and shows what it can see');

    await page.click('[data-action="scan-shoot"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-scan-page]').length === 1, {
      timeout: 60000,
    });
    await scanIdle();
    ok(true, 'and a frame from it becomes a page');

    await page.click('[data-action="scan-camera-stop"]');
    await page.waitForFunction(() => document.querySelector('.scanvideo') === null, {
      timeout: 10000,
    });
    // The light going out is the whole promise here: the stream is released
    // when the view closes rather than held until the tab does.
    ok(true, 'turning the camera off puts the view away and releases the stream');
    ok(await page.$('[data-action="scan-camera"]'), 'and offers it again');

    await page.click('[data-action="scan-cancel"]');
    await page.waitForFunction(() => document.querySelector('dialog[data-dialog="scan"]') === null, {
      timeout: 10000,
    });
    is(
      (await page.$$('.page-shell')).length,
      3,
      'cancelling changes nothing about the open document',
    );
  }

  // -----------------------------------------------------------------------
  // Converting to Word, PowerPoint and Excel
  //
  // The conversion itself is checked in Node, and read back by python-docx,
  // python-pptx and openpyxl in `tests/office/verify.py`. What only a browser
  // can establish is that it runs *here*: `CompressionStream('deflate-raw')`
  // for the archive, the deflate in the PNG writer, and a Content-Security-
  // Policy that allows none of it to be loaded from anywhere else.
  //
  // So this drives the panel and then converts through the app's own code
  // path, reading the bytes back rather than trusting a headless download.
  // -----------------------------------------------------------------------
  {
    stage('converting to Word, PowerPoint and Excel');

    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(toolsFixture);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 3, {
      timeout: 20000,
    });

    await openFromMore(page, 'convert');
    for (const format of ['docx', 'pptx', 'xlsx']) {
      ok(await page.$(`[data-convert="${format}"]`), `the panel offers ${format}`);
    }
    ok(await page.$('[data-action="convert-docx"]'), 'each with a button');
    ok(
      !(await page.$('[data-convert-scan]')),
      'and no scan warning, because this document has text',
    );

    const panelText = await page.$eval('.alltools', (node) => node.textContent);
    ok(
      !panelText.includes('convert.') && !panelText.includes('{count}'),
      'every string in the panel is translated rather than a raw key',
    );

    // Run all three in the browser and look at what came out. The archive is
    // read back with DecompressionStream, which is the same code path a
    // reader uses and a thing Node cannot stand in for here.
    const produced = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { pdfToDocx } = await import('./assets/js/pdf-to-docx.js');
      const { pdfToPptx } = await import('./assets/js/pdf-to-pptx.js');
      const { pdfToXlsx } = await import('./assets/js/pdf-to-xlsx.js');

      const bytes = await state.session.previewBytes();
      const out = {};

      for (const [kind, convert] of [
        ['docx', pdfToDocx],
        ['pptx', pdfToPptx],
        ['xlsx', pdfToXlsx],
      ]) {
        const doc = await PdfDocument.load(bytes);
        const result = await convert(doc, { title: 'Browser probe' });
        out[kind] = { length: result.bytes.length, summary: result.summary, names: [] };

        // The central directory, as a reader would read it.
        const view = new DataView(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
        let eocd = -1;
        for (let at = result.bytes.length - 22; at >= 0; at -= 1) {
          if (view.getUint32(at, true) === 0x06054b50) {
            eocd = at;
            break;
          }
        }
        const count = view.getUint16(eocd + 10, true);
        let at = view.getUint32(eocd + 16, true);
        let deflated = 0;
        for (let i = 0; i < count; i += 1) {
          const method = view.getUint16(at + 10, true);
          if (method === 8) deflated += 1;
          const nameLength = view.getUint16(at + 28, true);
          const extraLength = view.getUint16(at + 30, true);
          const commentLength = view.getUint16(at + 32, true);
          out[kind].names.push(
            new TextDecoder().decode(result.bytes.subarray(at + 46, at + 46 + nameLength)),
          );
          at += 46 + nameLength + extraLength + commentLength;
        }
        out[kind].deflated = deflated;
      }

      return out;
    });

    for (const [kind, required] of [
      ['docx', 'word/document.xml'],
      ['pptx', 'ppt/presentation.xml'],
      ['xlsx', 'xl/workbook.xml'],
    ]) {
      ok(produced[kind].length > 1000, `the ${kind} is a real file (${produced[kind].length} bytes)`);
      ok(produced[kind].names.includes(required), `with ${required} in it`);
      ok(produced[kind].names.includes('[Content_Types].xml'), 'and its content types');
      // If deflate-raw were unavailable the writer would fall back to storing,
      // and the file would still open — this is what proves the browser did
      // the compression rather than quietly skipping it.
      ok(produced[kind].deflated > 0, `and the parts are deflated in the browser`);
    }

    is(produced.docx.summary.pages, 3, 'the Word conversion sees every page');
    is(produced.pptx.summary.slides, 3, 'and the deck gets a slide each');
    is(produced.xlsx.summary.sheets, 3, 'and the workbook a sheet each');

    // And the real button, through the app's own download path.
    await page.click('[data-action="convert-pptx"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.conversion?.kind === 'pptx';
      },
      { timeout: 60000 },
    );
    ok(await page.$('[data-convert-summary]'), 'pressing Convert reports what it wrote');

    const summaryText = await page.$eval('[data-convert-summary]', (node) => node.textContent);
    ok(/\d/.test(summaryText), 'with figures in the sentence');
    ok(!summaryText.includes('{'), 'and no unsubstituted placeholder');
  }

  // -----------------------------------------------------------------------
  // Making a scan searchable
  //
  // The whole of this only exists in a browser: a Worker, a WebAssembly
  // compile, a seven-megabyte model fetch, and a Content-Security-Policy that
  // has to permit all three. `check.js` can only check where the words are
  // put once they are known.
  //
  // So the fixture is a real scan made the hard way — a page of known words,
  // rasterised until the words are nothing but ink — and the test is whether
  // those words come back out of the file afterwards.
  // -----------------------------------------------------------------------
  {
    stage('reading a scan with OCR');

    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });

    is(
      await page.evaluate(async () => (await import('./assets/js/pdf-ocr.js')).ocrSupported()),
      true,
      'this browser can run the recognition engine',
    );

    // Build a scan of known words, in the page, and hand it back as bytes.
    const scanBytes = await page.evaluate(async () => {
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { blankDocument } = await import('./assets/js/pdf-create.js');
      const { DocumentRewriter } = await import('./assets/js/pdf-rewrite.js');
      const { ContentBuilder } = await import('./assets/js/pdf-content.js');
      const { fontDict, resourceName } = await import('./assets/js/pdf-fonts.js');
      const { rasterisePages } = await import('./assets/js/pdf-raster.js');
      const { scanToPdf } = await import('./assets/js/pdf-scan.js');

      const doc = await PdfDocument.load(blankDocument({ size: 'a4' }));
      const rewriter = new DocumentRewriter(doc);
      await rewriter.copyAll();

      const builder = new ContentBuilder();
      builder.text(['Invoice total', 'Nineteen pounds'], {
        x: 60,
        y: 700,
        face: 'helvetica',
        size: 36,
      });
      const used = rewriter.addResource(
        rewriter.pages[0],
        'Font',
        resourceName('helvetica'),
        rewriter.allocate(fontDict('helvetica')),
      );
      let content = new TextDecoder('latin1').decode(builder.wrappedBytes());
      content = content.replaceAll(`/${resourceName('helvetica')}`, `/${used}`);
      rewriter.appendContent(
        rewriter.pages[0],
        Uint8Array.from(content, (character) => character.charCodeAt(0) & 0xff),
      );

      // Flatten it to a picture, which is what makes it a scan.
      const images = [];
      for await (const raster of rasterisePages(rewriter.write(), {
        pages: [0],
        dpi: 150,
        format: 'png',
      })) {
        const bitmap = await createImageBitmap(raster.blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0);
        images.push({ image: context.getImageData(0, 0, bitmap.width, bitmap.height) });
      }

      const scan = await scanToPdf(images, { paper: 'a4', fit: 'fit' });
      return [...scan];
    });

    const scanFixture = path.join(tmp, 'scan-fixture.pdf');
    await writeFile(scanFixture, Buffer.from(scanBytes));

    await (await page.$('#file-input')).uploadFile(scanFixture);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 1, {
      timeout: 20000,
    });

    // The document really is a scan: the editor says so, and there is no text.
    const before = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { extractText } = await import('./assets/js/pdf-text-extract.js');
      const doc = await PdfDocument.load(await state.session.previewBytes());
      const { runs } = await extractText(doc, (await doc.pages())[0]);
      return { scanned: state.session.report.scanned, runs: runs.length };
    });
    is(before.scanned, true, 'the editor recognises it as a scan');
    is(before.runs, 0, 'and there is no text in it to start with');

    await openFromMore(page, 'ocr');
    ok(await page.$('[data-ocr-cost]'), 'the panel says what the download costs');
    ok(!(await page.$('[data-ocr-unsupported]')), 'and does not claim the browser cannot do it');
    ok(!(await page.$('[data-ocr-hastext]')), 'nor that the document already has text');

    const panelText = await page.$eval('.alltools', (node) => node.textContent);
    ok(
      !panelText.includes('ocr.') && !panelText.includes('{mb}'),
      'every string in the panel is translated rather than a raw key',
    );

    // The real thing: engine, model, recognition, and the layer written back
    // into the open document.
    await page.click('[data-action="ocr-page"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.ocr !== null;
      },
      { timeout: 180000 },
    );

    const after = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');
      const { extractText } = await import('./assets/js/pdf-text-extract.js');
      const doc = await PdfDocument.load(await state.session.previewBytes());
      const { runs } = await extractText(doc, (await doc.pages())[0]);
      return {
        detail: state.ocr.detail,
        summary: state.ocr.summary,
        text: runs.map((run) => run.text).join(' '),
        invisible: runs.length > 0 && runs.every((run) => run.renderMode === 3),
        first: runs[0] ? { x: Math.round(runs[0].x), y: Math.round(runs[0].y) } : null,
      };
    });

    ok(after.detail.words >= 4, `the words were recognised (${after.detail.words})`);
    ok(after.detail.confidence > 60, `with usable confidence (${after.detail.confidence}%)`);
    ok(after.text.includes('Invoice'), `and the words are in the file (${after.text})`);
    ok(after.text.includes('pounds'), 'all of them');
    is(after.invisible, true, 'written invisibly, so the page looks unchanged');

    // Near where they were drawn: 60pt from the left, baseline about 700pt up.
    ok(
      after.first && Math.abs(after.first.x - 60) < 12 && Math.abs(after.first.y - 700) < 20,
      `over the ink rather than near it (${JSON.stringify(after.first)})`,
    );

    ok(await page.$('[data-ocr-summary]'), 'the panel reports what was found');
    ok(/\d/.test(after.summary), 'with figures in the sentence');
    ok(!after.summary.includes('{'), 'and no unsubstituted placeholder');

    // And the document the user now holds is the searchable one, which is the
    // point: everything else here works on text.
    is(
      await page.evaluate(async () => {
        const { state } = await import('./assets/js/app.js');
        return state.session.report.scanned;
      }),
      false,
      'the open document is no longer a scan with no text',
    );
  }

  // -----------------------------------------------------------------------
  // The archive copy
  //
  // The conversion is pure engine and is checked in Node. What only exists
  // here is the **fetch**: the font programs come off this origin at run
  // time, under a policy that allows `connect-src 'self'` and nothing else.
  // A path that 404s or a policy that refuses it produces a file with no
  // fonts in it and a report that says it worked.
  // -----------------------------------------------------------------------
  {
    stage('writing an archive copy');

    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await (await page.$('#file-input')).uploadFile(toolsFixture);
    await page.waitForFunction(() => document.querySelectorAll('.page-shell').length === 3, {
      timeout: 20000,
    });

    await openFromMore(page, 'archive');
    ok(await page.$('[data-action="archive-make"]'), 'the panel offers to make one');

    const panelText = await page.$eval('.alltools', (node) => node.textContent);
    ok(
      !panelText.includes('archive.') && !panelText.includes('{part}'),
      'every string in the panel is translated rather than a raw key',
    );

    await page.click('[data-action="archive-make"]');
    await page.waitForFunction(
      async () => {
        const { state } = await import('./assets/js/app.js');
        return state.archive !== null;
      },
      { timeout: 60000 },
    );

    const report = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      return { detail: state.archive.detail, summary: state.archive.summary };
    });

    // The fixture names Helvetica and embeds nothing, so the fetch had to
    // work for this to be non-zero.
    ok(
      report.detail.fontsEmbedded.length > 0,
      `a font program was fetched and embedded (${JSON.stringify(report.detail.fontsEmbedded)})`,
    );
    is(report.detail.fontsUnfixable.length, 0, 'and nothing was left unfixable');
    is(report.detail.conformant, true, 'so it claims conformance');
    ok(report.summary.includes('PDF/A'), 'the summary names the format');
    ok(!report.summary.includes('{'), 'with no unsubstituted placeholder');

    ok(await page.$('[data-archive-summary]'), 'the panel reports what it wrote');
    ok(await page.$('[data-archive-fonts]'), 'and lists the fonts it substituted');

    // And the result is a real PDF/A-shaped file, built in the browser.
    const written = await page.evaluate(async () => {
      const { state } = await import('./assets/js/app.js');
      const { toPdfA } = await import('./assets/js/pdf-pdfa.js');
      const { PdfDocument } = await import('./assets/js/pdf-doc.js');

      const { bytes } = await toPdfA(await state.session.previewBytes(), { title: 'Browser probe' });
      const doc = await PdfDocument.load(bytes);
      const catalog = await doc.catalog();

      const intents = await doc.resolve(catalog.get('OutputIntents'));
      const intent = intents ? await doc.resolve(intents[0]) : null;
      const profile = intent ? await doc.resolve(intent.get('DestOutputProfile')) : null;
      const metadata = await doc.resolve(catalog.get('Metadata'));
      const xmp = metadata ? new TextDecoder().decode(await doc.decodeStream(metadata)) : '';

      const page = (await doc.pages())[0];
      const resources = await doc.resolve(page.dict.get('Resources'));
      const fonts = await doc.resolve(resources.get('Font'));
      let embedded = 0;
      for (const ref of fonts?.values() ?? []) {
        const font = await doc.resolve(ref);
        const descriptor = await doc.resolve(font.get('FontDescriptor'));
        for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
          if (await doc.resolve(descriptor?.get(key))) embedded += 1;
        }
      }

      return {
        bytes: bytes.length,
        embedded,
        profileBytes: profile ? (await doc.decodeStream(profile)).length : 0,
        declaresPart: xmp.includes('<pdfaid:part>2</pdfaid:part>'),
        hasId: Array.isArray(doc.trailer.get('ID')),
      };
    });

    ok(written.bytes > 10000, `the file carries its fonts (${written.bytes} bytes)`);
    ok(written.embedded > 0, 'which are embedded in it');
    ok(written.profileBytes > 2000, `with the colour profile (${written.profileBytes} bytes)`);
    is(written.declaresPart, true, 'the metadata declares the part');
    is(written.hasId, true, 'and the trailer carries an identifier');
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

main().catch(async (err) => {
  console.error(err);
  // Whatever had already failed, before the throw that stopped the run: the
  // timeout is usually the *symptom* of the assertion above it, and printing
  // only the timeout hides which check actually went wrong.
  for (const failure of failures) console.error(`  x ${failure}
`);
  process.exitCode = 1;
  try {
    await browser?.close();
  } catch {
    // Already gone, which is the outcome this is for.
  }
});

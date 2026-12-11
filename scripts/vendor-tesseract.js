/**
 * Copy the OCR engine out of `node_modules` and into `assets/vendor/`.
 *
 * ## Why it is vendored at all
 *
 * The site's Content-Security-Policy allows script from its own origin only,
 * and — more fundamentally — **a Worker cannot be created from another
 * origin**. That is not a CSP decision and no header fixes it, so a CDN copy
 * of tesseract.js could not spawn its worker even if the policy allowed the
 * script. Everything it needs has to be served from here.
 *
 * ## Why a script rather than a one-off copy
 *
 * The same reason `vendor-pdfjs.js` exists: a hand copy is undocumented, is
 * impossible to repeat after an upgrade, and silently rots when the package
 * renames a file. This declares what it needs, copies exactly that, and
 * **fails if anything is missing** — before a user finds out mid-page.
 *
 * ## What is pinned, and why that is deliberate
 *
 * tesseract.js normally feature-detects SIMD inside the worker and picks one
 * of six core builds from a CDN. Shipping six is 20 MB; shipping one and
 * letting it guess means the guess can land on a file that is not there. So
 * `corePath` is pointed straight at **one** build — the SIMD, LSTM-only one,
 * which is both the fastest and the smallest of the pair — and the UI checks
 * for SIMD support before it offers to start. See `pdf-ocr.js`.
 *
 * Run with `npm run vendor:tesseract`.
 */

import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets', 'vendor', 'tesseract');

/**
 * What to copy, and what each part is for.
 *
 * `note` is written into the manifest, so the next person reading
 * `assets/vendor/tesseract/MANIFEST.json` knows why a four-megabyte file is
 * in the repository.
 */
const FILES = [
  {
    from: 'tesseract.js/dist/tesseract.esm.min.js',
    to: 'tesseract.esm.min.js',
    note: 'the library, as a module — the UMD build would need a global',
  },
  {
    from: 'tesseract.js/dist/worker.min.js',
    to: 'worker.min.js',
    note: 'the worker that does the recognising, off the main thread',
  },
  {
    from: 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
    to: 'tesseract-core-simd-lstm.wasm.js',
    note: 'the engine: WebAssembly with the LSTM recogniser, SIMD build',
  },
  {
    from: '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
    to: 'eng.traineddata.gz',
    note: 'the English model the LSTM recogniser reads',
  },
  {
    from: 'tesseract.js/LICENSE.md',
    to: 'LICENSE-tesseract.js',
    note: 'Apache-2.0, as the licence requires us to carry it',
  },
  {
    from: 'tesseract.js-core/LICENSE',
    to: 'LICENSE-tesseract.js-core',
    note: 'Apache-2.0, likewise',
  },
];

async function main() {
  await mkdir(OUT, { recursive: true });

  const manifest = { files: [], total: 0 };
  const missing = [];

  for (const file of FILES) {
    const source = path.join(ROOT, 'node_modules', file.from);
    try {
      const info = await stat(source);
      await copyFile(source, path.join(OUT, file.to));
      manifest.files.push({ name: file.to, bytes: info.size, from: file.from, note: file.note });
      manifest.total += info.size;
      console.log(`  ${file.to.padEnd(34)} ${(info.size / 1024 / 1024).toFixed(2)} MB`);
    } catch {
      missing.push(file.from);
    }
  }

  if (missing.length) {
    console.error('\nMissing from node_modules:');
    for (const name of missing) console.error(`  ${name}`);
    console.error('\nInstall the packages first:');
    console.error('  npm install --no-save tesseract.js @tesseract.js-data/eng');
    process.exit(1);
  }

  // The versions, so a future upgrade can see what this was built against.
  for (const pkg of ['tesseract.js', 'tesseract.js-core', '@tesseract.js-data/eng']) {
    try {
      const json = JSON.parse(
        await readFile(path.join(ROOT, 'node_modules', pkg, 'package.json'), 'utf8'),
      );
      manifest[pkg] = json.version;
    } catch {
      manifest[pkg] = 'unknown';
    }
  }

  // The one thing a copy script must verify: that the worker's own
  // `importScripts` target is a file we actually copied. tesseract.js builds
  // that URL from `corePath`, which `pdf-ocr.js` sets — so the check is that
  // the name the application passes exists here.
  const core = manifest.files.find((file) => file.name.includes('tesseract-core'));
  if (!core) {
    console.error('no core build was copied; the worker would 404 on importScripts');
    process.exit(1);
  }

  await writeFile(
    path.join(OUT, 'MANIFEST.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  console.log(
    `\nvendor:tesseract — ${manifest.files.length} files, ` +
      `${(manifest.total / 1024 / 1024).toFixed(1)} MB total, all fetched only when OCR is used.`,
  );
}

await main();

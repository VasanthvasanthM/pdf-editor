/**
 * Copy pdf.js out of node_modules and into assets/vendor/.
 *
 * ## Why the renderer is vendored at all
 *
 * The Content-Security-Policy on this site allows script from its own origin
 * only — no CDN, no `'unsafe-inline'`. That is not incidental strictness: a
 * tool whose entire argument is that your document never leaves the browser
 * should not be loading a megabyte of executable code from somebody else's
 * server. So the renderer ships with the site.
 *
 * ## Why it is a script rather than a note in the README
 *
 * `assets/vendor/` is committed, because the deploy is the repository. That
 * means bumping `pdfjs-dist` in package.json changes nothing about what is
 * actually served until someone remembers to copy four paths by hand — and
 * forgetting leaves the site running an old renderer with a new lockfile
 * claiming otherwise. This makes the copy one command, and records the version
 * it copied so a mismatch is visible.
 *
 *   npm run vendor:pdfjs
 */

import { readFile, writeFile, mkdir, rm, cp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(ROOT, 'node_modules', 'pdfjs-dist');
const TARGET = path.join(ROOT, 'assets', 'vendor', 'pdfjs');

/**
 * What to copy, and why each one is needed.
 *
 * The minified builds are used deliberately: the unminified `pdf.mjs` is 3 MB
 * against 300 KB, and nobody debugs the renderer from the deployed site.
 */
const FILES = [
  // The library itself.
  { from: 'build/pdf.min.mjs', to: 'pdf.mjs' },
  // The worker. Without it parsing and rasterising run on the main thread and
  // every document freezes the tab — silently, with no error.
  { from: 'build/pdf.worker.min.mjs', to: 'pdf.worker.mjs' },
  // Apache-2.0 requires the licence travel with the code.
  { from: 'LICENSE', to: 'LICENSE' },
];

/**
 * Directories copied wholesale.
 *
 * `standard_fonts` is the metric-compatible substitutes pdf.js uses when a
 * document names one of the standard 14 fonts without embedding it. Serving
 * them locally is what stops such a document reaching out to a CDN — which the
 * CSP would block anyway, leaving the page rendered in the wrong font.
 */
const DIRECTORIES = [{ from: 'standard_fonts', to: 'standard_fonts' }];

async function main() {
  let version;
  try {
    version = JSON.parse(await readFile(path.join(SOURCE, 'package.json'), 'utf8')).version;
  } catch {
    console.error(
      'pdfjs-dist is not installed. Run `npm install` first — it is a dev\n' +
        'dependency, and this script copies from it into assets/vendor/.',
    );
    process.exitCode = 1;
    return;
  }

  await rm(TARGET, { recursive: true, force: true });
  await mkdir(TARGET, { recursive: true });

  let bytes = 0;
  for (const file of FILES) {
    const data = await readFile(path.join(SOURCE, file.from));
    await writeFile(path.join(TARGET, file.to), data);
    bytes += data.length;
    console.log(`  ${file.to.padEnd(20)} ${(data.length / 1024).toFixed(0)} KB`);
  }

  for (const directory of DIRECTORIES) {
    await cp(path.join(SOURCE, directory.from), path.join(TARGET, directory.to), { recursive: true });
    console.log(`  ${`${directory.to}/`.padEnd(20)} (directory)`);
  }

  // Recorded so a stale vendor directory is visible rather than guessed at.
  await writeFile(
    path.join(TARGET, 'VERSION'),
    `pdfjs-dist ${version}\ncopied ${new Date().toISOString().slice(0, 10)} by scripts/vendor-pdfjs.js\n`,
    'utf8',
  );

  console.log(`\nVendored pdfjs-dist ${version} (${(bytes / 1024 / 1024).toFixed(2)} MB of code).`);
  console.log('Commit assets/vendor/pdfjs/ — the deploy serves it from the repository.');
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});

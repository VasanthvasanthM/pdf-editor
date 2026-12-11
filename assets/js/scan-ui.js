/**
 * Scan to PDF: the part a person touches.
 *
 * ## Why a dialog rather than a side panel
 *
 * Every other document-wide tool in here is a panel beside the page, because
 * every other one acts on a document that is already open. This one makes the
 * document. Someone arriving to scan a form has nothing open and nothing to
 * put a panel next to, so the capture lives in a modal that works from the
 * drop screen as well as from the More menu — and the same dialog can add its
 * pages to an open file when there is one.
 *
 * ## What happens to a photograph here
 *
 * The maths is all in `pdf-scan.js`; this file is the plumbing around it:
 *
 *  1. A frame arrives, from the camera or from a file the user picked.
 *  2. It is downscaled to `WORKING_MAX` on its long side. A phone photograph
 *     is twelve megapixels, which is forty-eight megabytes of samples per
 *     page held in memory for no gain — 1800px on the long side is about
 *     150 dpi across A4, which is what a flatbed scanner produces.
 *  3. `findDocumentCorners` looks for the sheet. If it is confident, the page
 *     is flattened to a rectangle; if it is not, the whole frame is used and
 *     the row says so. Guessing a crop silently is how a scan loses a margin
 *     with the signature on it.
 *  4. `enhanceScan` evens out the lighting, to whatever degree the chosen
 *     mode asks for.
 *
 * Steps 3 and 4 are redone whenever the user changes the mode, rotates a
 * page, or overrides the crop, which is why the source frame is kept rather
 * than only the corrected one.
 *
 * ## The camera is not touched until it is asked for
 *
 * `getUserMedia` is called by the capture button and nowhere else, and the
 * track is stopped the moment the camera view closes or the dialog does — so
 * the indicator light goes out when the user expects it to. A tool whose
 * promise is that nothing leaves the device cannot hold a camera open in the
 * background.
 */

import {
  findDocumentCorners,
  warpToRectangle,
  enhanceScan,
  rotateImageData,
  SCAN_SIZES,
} from './pdf-scan.js';
import { labelFor } from './editor-tools.js';

/**
 * Longest side a stored frame keeps, in pixels.
 *
 * 1800 across A4 is 155 dpi, which is a scanner's usual setting and plenty
 * for print. Above this the corrections slow down noticeably on a phone and
 * the file grows for detail nobody can see on paper.
 */
const WORKING_MAX = 1800;

/** How many pages one go can hold, and why the limit is said out loud. */
const MAX_PAGES = 40;

/** Longest side of a row's thumbnail. */
const THUMB_MAX = 112;

/** Quality for the JPEG written when the photograph is left alone. */
const PHOTO_QUALITY = 0.82;

/**
 * Quality the captured frame itself is kept at.
 *
 * The frame is held as a JPEG rather than as samples, because forty captures
 * of 1800x1350 RGBA is about seven hundred megabytes and the phone that took
 * them does not have it. High enough that the generation of loss is invisible
 * and the corrections — which work on brightness, not detail — cannot tell.
 */
const SOURCE_QUALITY = 0.95;

/** Below this, a detected quadrilateral is not trusted enough to crop to. */
const CROP_CONFIDENCE = 0.4;

/** How far the correction is taken. */
const MODES = [
  ['mono', ['scan.modeMono', 'Black and white']],
  ['grey', ['scan.modeGrey', 'Cleaned up']],
  ['photo', ['scan.modePhoto', 'Leave the photo alone']],
];

/** Build an element in one call. A local copy; see the note in editor-ui.js. */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
}

/** A canvas of a given size, with a context that will be read back. */
function canvasOf(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/**
 * Draw something drawable into samples, at a chosen size.
 *
 * `willReadFrequently` is set because every one of these is followed by a
 * `getImageData`, and without it Chrome keeps the canvas on the GPU and each
 * read costs a stall.
 */
function samplesFrom(source, width, height) {
  const canvas = canvasOf(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/** Samples back onto a canvas, for a data URL or a JPEG. */
function canvasFrom(image) {
  const canvas = canvasOf(image.width, image.height);
  canvas.getContext('2d').putImageData(image, 0, 0);
  return canvas;
}

/** The size something fits in, with its long side capped. */
function fitWithin({ width, height }, longest) {
  const scale = Math.min(1, longest / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** A small JPEG data URL for the row. */
function thumbnailOf(image) {
  const size = fitWithin(image, THUMB_MAX);
  const canvas = canvasOf(size.width, size.height);
  canvas.getContext('2d').drawImage(canvasFrom(image), 0, 0, size.width, size.height);
  return canvas.toDataURL('image/jpeg', 0.7);
}

/** Samples to a JPEG blob. */
function blobOf(image, quality) {
  return new Promise((resolve, reject) => {
    canvasFrom(image).toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('scan: the browser could not encode the page as a JPEG'));
      },
      'image/jpeg',
      quality,
    );
  });
}

/** JPEG bytes for samples, for the mode that keeps the photograph. */
async function jpegOf(image) {
  const blob = await blobOf(image, PHOTO_QUALITY);
  return new Uint8Array(await blob.arrayBuffer());
}

/** The samples of a stored frame, decoded again. */
async function samplesOf(blob) {
  const bitmap = await createImageBitmap(blob);
  const image = samplesFrom(bitmap, bitmap.width, bitmap.height);
  bitmap.close?.();
  return image;
}

/** Let the browser paint between pages of a slow pass. */
const yieldToPaint = () =>
  new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });

let nextId = 1;

/**
 * Open the capture dialog.
 *
 * Resolves with what the caller needs to write a file — the finished pages
 * and the page-size choice — or `null` if the dialog was closed without
 * making anything.
 *
 * @param {{t: Function, canAppend?: boolean}} options
 * @returns {Promise<{pages: object[], paper: string, fit: string,
 *                    mode: string, target: 'new'|'append'}|null>}
 */
export function openScanDialog({ t, canAppend = false }) {
  return new Promise((resolve) => {
    const label = (key, english) => labelFor([key, english], t);

    /** Everything the dialog holds. Pages keep their source frame; see above. */
    const state = {
      pages: [],
      mode: 'grey',
      paper: 'a4',
      fit: 'fit',
      /** @type {MediaStream|null} */
      stream: null,
      busy: false,
      error: '',
    };

    const dialog = el('dialog', { class: 'done-dialog scan-dialog', 'data-dialog': 'scan' });

    // --- The capture half, which keeps its own nodes -----------------------
    //
    // Rebuilt by `renderCapture` rather than by the whole-dialog render,
    // because the video element must not be replaced while it is playing: a
    // fresh element means a fresh stream and a black frame on every change.
    const video = el('video', {
      class: 'scanvideo',
      playsinline: '',
      muted: '',
      'aria-label': label('scan.cameraView', 'What the camera can see'),
    });
    video.muted = true;

    const captureArea = el('div', { class: 'mt-3', 'data-scan-capture': '' });
    const list = el('div', { class: 'mt-4', 'data-scan-list': '' });
    const footer = el('div', { class: 'done-actions', 'data-scan-footer': '' });
    const status = el('p', { class: 'hint mt-2', 'data-scan-status': '', role: 'status' });

    const fileInput = el('input', {
      type: 'file',
      accept: 'image/*',
      multiple: '',
      class: 'sr-only',
      'data-scan-files': '',
      onchange: () => {
        const files = [...(fileInput.files ?? [])];
        fileInput.value = '';
        if (files.length) addFiles(files);
      },
    });

    // -- Housekeeping -------------------------------------------------------

    function stopCamera() {
      if (!state.stream) return;
      for (const track of state.stream.getTracks()) track.stop();
      state.stream = null;
      video.srcObject = null;
    }

    function finish(result) {
      stopCamera();
      dialog.close();
      dialog.remove();
      resolve(result);
    }

    function setStatus(message, { error = false } = {}) {
      state.error = error ? message : '';
      status.textContent = message;
      status.classList.toggle('text-rose-600', error);
      status.classList.toggle('dark:text-rose-400', error);
    }

    function setBusy(busy, message = '') {
      state.busy = busy;
      dialog.dataset.busy = busy ? 'true' : 'false';
      for (const button of dialog.querySelectorAll('button')) {
        if (button.dataset.alwaysOn === undefined) button.disabled = busy;
      }
      // Leaving a busy pass re-enables every button, so the footer is rebuilt
      // to put back the rule that it has nothing to make a PDF out of yet.
      if (!busy) renderFooter();
      if (message) setStatus(message);
    }

    // -- Captures -----------------------------------------------------------

    /**
     * Take a frame, correct it, and add it as a page.
     *
     * The source is stored at working size and the correction is derived, so
     * changing the mode later does not mean re-cropping a frame that has
     * already been through a contrast stretch — which would compound.
     */
    async function addFrame(source) {
      if (state.pages.length >= MAX_PAGES) {
        setStatus(
          label('scan.full', 'That is as many pages as one go can hold ({max}).').replace(
            '{max}',
            String(MAX_PAGES),
          ),
          { error: true },
        );
        return;
      }

      const detected = findDocumentCorners(source);
      const page = {
        id: `scan-${nextId++}`,
        // The frame is kept compressed and the correction is derived from it
        // on demand. See SOURCE_QUALITY: holding forty pages of samples is
        // most of a gigabyte, and re-decoding one to turn it costs
        // milliseconds.
        blob: await blobOf(source, SOURCE_QUALITY),
        corners: detected.corners,
        confidence: detected.confidence,
        cropped: detected.confidence >= CROP_CONFIDENCE,
        quarters: 0,
        thumbnail: '',
      };

      await correct(page);
      state.pages.push(page);
      renderList();
      renderFooter();
      setStatus(
        label('scan.added', 'Page {n} captured.').replace('{n}', String(state.pages.length)),
      );
    }

    /**
     * Apply the crop, the rotation and the mode to one page.
     *
     * Returns the corrected samples rather than storing them: the thumbnail
     * is kept, the samples are not, and the caller is the only thing holding
     * them while it needs them.
     */
    async function correct(page) {
      const source = await samplesOf(page.blob);
      let image = source;

      if (page.cropped) {
        const flattened = warpToRectangle(source, page.corners, capFor(page.corners));
        // A refusal here means the four corners collapsed, which the
        // confidence should have caught. The whole frame is the honest
        // fallback rather than an exception the user cannot act on.
        if (flattened) image = flattened;
        else page.cropped = false;
      }

      if (page.quarters % 4 !== 0) image = rotateImageData(image, page.quarters);

      const corrected = enhanceScan(image, { mode: state.mode });
      page.thumbnail = thumbnailOf(corrected);
      return corrected;
    }

    /** Keep the flattened page within the working size as well. */
    function capFor(corners) {
      const width = Math.max(
        Math.hypot(corners[1].x - corners[0].x, corners[1].y - corners[0].y),
        Math.hypot(corners[2].x - corners[3].x, corners[2].y - corners[3].y),
      );
      const height = Math.max(
        Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y),
        Math.hypot(corners[2].x - corners[1].x, corners[2].y - corners[1].y),
      );
      return fitWithin({ width, height }, WORKING_MAX);
    }

    /** Re-correct every page, after a change that affects all of them. */
    async function recorrectAll() {
      if (!state.pages.length) return;
      setBusy(true, label('scan.working', 'Working…'));
      try {
        for (const page of state.pages) {
          await correct(page);
          renderList();
          await yieldToPaint();
        }
        setStatus('');
      } finally {
        setBusy(false);
      }
    }

    /** Photographs the user already has. */
    async function addFiles(files) {
      setBusy(true, label('scan.reading', 'Reading the photos…'));
      let failed = 0;
      try {
        for (const file of files) {
          if (state.pages.length >= MAX_PAGES) break;
          try {
            const bitmap = await createImageBitmap(file);
            const size = fitWithin(bitmap, WORKING_MAX);
            const samples = samplesFrom(bitmap, size.width, size.height);
            bitmap.close?.();
            await addFrame(samples);
          } catch {
            // One unreadable file must not lose the others. HEIC is the usual
            // cause: Chrome cannot decode it, and the browser gives no reason
            // beyond a failed decode.
            failed += 1;
          }
          await yieldToPaint();
        }
      } finally {
        setBusy(false);
      }

      if (failed) {
        setStatus(
          label(
            'scan.unreadable',
            '{count} of those could not be read. A photo saved as HEIC has to be converted to JPEG first.',
          ).replace('{count}', String(failed)),
          { error: true },
        );
      }
    }

    // -- The camera ---------------------------------------------------------

    async function startCamera() {
      if (state.stream) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        setStatus(
          label(
            'scan.noCamera',
            'This browser will not give a page access to the camera. Take the photos with the camera app and choose them instead.',
          ),
          { error: true },
        );
        return;
      }

      setBusy(true, label('scan.cameraStarting', 'Asking for the camera…'));
      try {
        // The back camera, where there is a choice: nobody photographs a
        // document with the selfie camera, and `ideal` rather than `exact`
        // means a laptop with one camera still works.
        state.stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1440 },
          },
          audio: false,
        });
        video.srcObject = state.stream;
        await video.play();
        setStatus(
          label('scan.cameraReady', 'Fill the frame with the page and keep the camera straight on.'),
        );
      } catch (err) {
        const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
        setStatus(
          denied
            ? label(
                'scan.cameraDenied',
                'The camera was not allowed. Permit it in the address bar, or choose photos instead.',
              )
            : label(
                'scan.cameraFailed',
                'The camera could not be started. Something else may be using it.',
              ),
          { error: true },
        );
        state.stream = null;
      } finally {
        setBusy(false);
        renderCapture();
      }
    }

    /** One frame from the live camera. */
    async function shoot() {
      if (!state.stream || !video.videoWidth) return;
      setBusy(true, label('scan.working', 'Working…'));
      try {
        const size = fitWithin({ width: video.videoWidth, height: video.videoHeight }, WORKING_MAX);
        await addFrame(samplesFrom(video, size.width, size.height));
      } finally {
        setBusy(false);
      }
    }

    // -- Finishing ----------------------------------------------------------

    /**
     * Hand the finished pages back.
     *
     * The mode decides the encoding: a cleaned-up page is grey and deflates
     * losslessly, while an untouched photograph is a photograph and belongs
     * in a JPEG. Doing this here rather than in `scanToPdf` keeps the canvas
     * out of the engine, which has to run in Node to be tested.
     */
    async function build(target) {
      if (!state.pages.length) return;
      setBusy(true, label('scan.building', 'Making the PDF…'));
      try {
        const pages = [];
        for (const page of state.pages) {
          if (state.mode === 'photo') {
            const corrected = await correct(page);
            pages.push({
              jpeg: await jpegOf(corrected),
              width: corrected.width,
              height: corrected.height,
            });
            await yieldToPaint();
          } else {
            // A provider, so the engine resolves one page at a time and
            // deflates it before asking for the next. Pushing the samples
            // themselves would hold every page at once, which is the thing
            // this file is careful not to do.
            pages.push({ image: () => correct(page) });
          }
        }
        finish({ pages, paper: state.paper, fit: state.fit, mode: state.mode, target });
      } catch (err) {
        console.error(err);
        setBusy(false);
        setStatus(label('scan.buildFailed', 'The pages could not be turned into a PDF.'), {
          error: true,
        });
      }
    }

    // -- Rendering ----------------------------------------------------------

    function renderCapture() {
      captureArea.textContent = '';

      if (state.stream) {
        captureArea.append(
          el('div', { class: 'scanshot' }, [video]),
          el('div', { class: 'mt-2 flex flex-wrap gap-2' }, [
            el('button', {
              type: 'button',
              class: 'btn-primary',
              'data-action': 'scan-shoot',
              text: label('scan.shoot', 'Capture this page'),
              onclick: shoot,
            }),
            el('button', {
              type: 'button',
              class: 'btn-ghost',
              'data-action': 'scan-camera-stop',
              text: label('scan.cameraStop', 'Turn the camera off'),
              onclick: () => {
                stopCamera();
                setStatus(label('scan.cameraStopped', 'The camera is off.'));
                renderCapture();
              },
            }),
          ]),
        );
        return;
      }

      captureArea.append(
        el('div', { class: 'flex flex-wrap gap-2' }, [
          el('button', {
            type: 'button',
            class: 'btn-primary',
            'data-action': 'scan-camera',
            text: label('scan.useCamera', 'Use the camera'),
            onclick: startCamera,
          }),
          el('button', {
            type: 'button',
            class: 'btn-secondary',
            'data-action': 'scan-files',
            text: label('scan.usePhotos', 'Choose photos'),
            onclick: () => fileInput.click(),
          }),
        ]),
        el('p', {
          class: 'hint mt-2',
          text: label(
            'scan.cameraNote',
            'The camera is only reached when you press the button, and the picture never leaves this device.',
          ),
        }),
      );
    }

    function renderList() {
      list.textContent = '';
      if (!state.pages.length) {
        list.append(
          el('p', {
            class: 'hint',
            'data-scan-empty': '',
            text: label('scan.none', 'Nothing captured yet.'),
          }),
        );
        return;
      }

      list.append(
        el('div', { class: 'flex flex-wrap items-center justify-between gap-2' }, [
          el('h3', {
            class: 'text-sm font-semibold',
            text: label('scan.pages', 'Pages captured'),
          }),
          el('button', {
            type: 'button',
            class: 'btn-ghost',
            'data-action': 'scan-clear',
            text: label('scan.clear', 'Discard them all'),
            onclick: () => {
              state.pages = [];
              renderList();
              renderFooter();
              setStatus('');
            },
          }),
        ]),
        el(
          'ul',
          { class: 'scangrid mt-2', role: 'list', 'data-scan-pages': '' },
          state.pages.map((page, index) => pageRow(page, index)),
        ),
      );
    }

    /** One captured page: what it looks like, how it was read, what can be done. */
    function pageRow(page, index) {
      const act = (key, english, hook, run) =>
        el('button', {
          type: 'button',
          class: 'chip',
          'data-action': hook,
          text: label(key, english),
          onclick: run,
          disabled: state.busy || null,
        });

      const change = async (mutate) => {
        mutate();
        setBusy(true, label('scan.working', 'Working…'));
        try {
          await correct(page);
        } finally {
          setBusy(false);
        }
        renderList();
      };

      return el('li', { class: 'card card-pad', dataset: { scanPage: page.id } }, [
        el('div', { class: 'flex items-start gap-3' }, [
          el('div', { class: 'scanthumb' }, [
            page.thumbnail
              ? el('img', {
                  src: page.thumbnail,
                  class: 'scanthumb-img',
                  alt: label('scan.thumbAlt', 'Captured page {n}').replace(
                    '{n}',
                    String(index + 1),
                  ),
                })
              : null,
          ]),
          el('div', { class: 'min-w-0 flex-1' }, [
            el('p', {
              class: 'text-sm font-medium',
              text: label('scan.pageLabel', 'Page {n}').replace('{n}', String(index + 1)),
            }),
            // Said per page, because it is what decides whether the crop can
            // be trusted — and a wrong crop is the one failure here that
            // loses part of the document.
            el('p', {
              class: 'hint mt-0.5',
              dataset: { scanState: page.cropped ? 'cropped' : 'whole' },
              text: page.cropped
                ? label('scan.edgesFound', 'The page edges were found and flattened.')
                : page.confidence >= CROP_CONFIDENCE
                  ? label('scan.wholeChosen', 'Using the whole photo, as you asked.')
                  : label('scan.edgesUnsure', 'The edges were unclear, so the whole photo is used.'),
            }),
            el('div', { class: 'mt-2 flex flex-wrap gap-1.5' }, [
              act('scan.rotateLeft', 'Turn left', 'scan-rotate-left', () =>
                change(() => {
                  page.quarters = (page.quarters + 3) % 4;
                }),
              ),
              act('scan.rotateRight', 'Turn right', 'scan-rotate-right', () =>
                change(() => {
                  page.quarters = (page.quarters + 1) % 4;
                }),
              ),
              page.cropped
                ? act('scan.useWhole', 'Use the whole photo', 'scan-uncrop', () =>
                    change(() => {
                      page.cropped = false;
                    }),
                  )
                : act('scan.findEdges', 'Find the page edges', 'scan-recrop', () =>
                    change(() => {
                      page.cropped = true;
                    }),
                  ),
              index > 0
                ? act('scan.moveUp', 'Move earlier', 'scan-up', () => {
                    const [moved] = state.pages.splice(index, 1);
                    state.pages.splice(index - 1, 0, moved);
                    renderList();
                  })
                : null,
              index < state.pages.length - 1
                ? act('scan.moveDown', 'Move later', 'scan-down', () => {
                    const [moved] = state.pages.splice(index, 1);
                    state.pages.splice(index + 1, 0, moved);
                    renderList();
                  })
                : null,
              act('scan.remove', 'Remove', 'scan-remove', () => {
                state.pages = state.pages.filter((other) => other !== page);
                renderList();
                renderFooter();
              }),
            ]),
          ]),
        ]),
      ]);
    }

    function renderFooter() {
      footer.textContent = '';
      const ready = state.pages.length > 0;

      footer.append(
        el('button', {
          type: 'button',
          class: 'btn-primary done-primary',
          'data-action': 'scan-create',
          text: label('scan.createNew', 'Make the PDF'),
          onclick: () => build('new'),
          disabled: ready ? null : true,
        }),
        canAppend
          ? el('button', {
              type: 'button',
              class: 'btn-secondary',
              'data-action': 'scan-append',
              text: label('scan.appendHere', 'Add to the open document'),
              onclick: () => build('append'),
              disabled: ready ? null : true,
            })
          : null,
        el('button', {
          type: 'button',
          class: 'btn-ghost',
          'data-action': 'scan-cancel',
          dataset: { alwaysOn: 'true' },
          text: label('action.cancel', 'Cancel'),
          onclick: () => finish(null),
        }),
      );
    }

    // --- The settings, which apply to every page --------------------------

    const modeChips = el(
      'div',
      { class: 'mt-2 flex flex-wrap gap-1.5', role: 'group' },
      MODES.map(([mode, text]) =>
        el('button', {
          type: 'button',
          class: 'chip',
          'data-scan-mode': mode,
          'aria-pressed': String(state.mode === mode),
          text: labelFor(text, t),
          onclick: async () => {
            if (state.mode === mode) return;
            state.mode = mode;
            for (const chip of modeChips.querySelectorAll('[data-scan-mode]')) {
              chip.setAttribute('aria-pressed', String(chip.dataset.scanMode === mode));
            }
            await recorrectAll();
          },
        }),
      ),
    );

    const paperSelect = el('select', {
      id: 'scan-paper',
      class: 'select mt-1',
      onchange: (event) => {
        const value = event.target.value;
        if (value === 'image') {
          state.fit = 'image';
        } else {
          state.fit = 'fit';
          state.paper = value;
        }
      },
    });
    for (const [value, size] of Object.entries(SCAN_SIZES)) {
      paperSelect.append(el('option', { value, text: size.label }));
    }
    paperSelect.append(
      el('option', {
        value: 'image',
        text: label('scan.paperAsPhoto', 'The same shape as the photo'),
      }),
    );
    paperSelect.value = state.paper;

    dialog.append(
      el('div', { class: 'done-head' }, [
        el('h2', { class: 'done-title', text: label('scan.heading', 'Scan to PDF') }),
        el('p', {
          class: 'done-sub',
          text: label(
            'scan.hint',
            'Photograph a sheet of paper, or choose photos you have already taken. The edges of the page are found, the perspective is flattened and the lighting evened out.',
          ),
        }),
      ]),
      captureArea,
      status,
      list,
      el('div', { class: 'mt-4 grid gap-3 sm:grid-cols-2' }, [
        el('div', {}, [
          el('span', { class: 'label', text: label('scan.howItLooks', 'How it should look') }),
          modeChips,
        ]),
        el('div', {}, [
          el('label', {
            class: 'label',
            for: 'scan-paper',
            text: label('scan.paperHeading', 'Page size'),
          }),
          paperSelect,
          el('p', {
            class: 'hint mt-1',
            text: label(
              'scan.paperHint',
              'A fixed size prints correctly, with white margins where the photo is a different shape. The photo’s own shape crops nothing.',
            ),
          }),
        ]),
      ]),
      el('div', { class: 'card card-pad mt-4' }, [
        el('h3', { class: 'text-sm font-semibold', text: label('scan.notesHeading', 'Worth knowing') }),
        el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
          el('li', {
            text: label(
              'scan.noteOcr',
              'The result is a picture of a page, not text — it cannot be searched or copied from until you make it searchable, which the More menu will do to the file once it is open.',
            ),
          }),
          el('li', {
            text: label(
              'scan.noteEdges',
              'The page edges are found by looking for a bright sheet against a darker background, so a dark desk helps and a white table does not.',
            ),
          }),
          el('li', {
            text: label(
              'scan.noteUnsure',
              'Where the edges cannot be made out the whole photo is used and the page says so, rather than cropping at a guess.',
            ),
          }),
          el('li', {
            text: label('scan.noteLimit', 'Up to {max} pages in one go.').replace(
              '{max}',
              String(MAX_PAGES),
            ),
          }),
        ]),
      ]),
      footer,
      fileInput,
    );

    renderCapture();
    renderList();
    renderFooter();

    // Escape closes a dialog natively, and the camera has to be released
    // whichever way it is closed.
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(null);
    });

    document.body.append(dialog);
    dialog.showModal();
  });
}

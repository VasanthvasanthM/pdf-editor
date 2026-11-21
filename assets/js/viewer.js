/**
 * Page rendering, built on pdf.js.
 *
 * ## Why pdf.js rather than our own renderer
 *
 * The engine in this folder writes PDFs; it does not draw them. Drawing them
 * correctly means shading patterns, blend modes, Type 3 fonts, CID encodings,
 * JBIG2 and JPX — years of work whose only purpose here is to show the user
 * where they are clicking. pdf.js is Apache-2.0, has been hardened against a
 * decade of real-world files, and ships as a module that needs no build step.
 * It is vendored into `assets/vendor/pdfjs/` rather than loaded from a CDN
 * because the Content-Security-Policy on this site allows script from its own
 * origin only.
 *
 * The division of labour is strict and worth keeping: **pdf.js renders, our
 * engine writes.** Nothing pdf.js produces is ever used to decide what goes
 * into the output file, which matters because its coordinate conventions are
 * its own. The one place the two must agree is the viewport transform, and
 * `pdf-geometry.js` reproduces it deliberately so a click maps to the same
 * point the writer will use.
 *
 * ## Why pages are rendered one at a time
 *
 * A rendered page is `width * height * 4` bytes of canvas. An A4 page at a
 * readable zoom on a high-density screen is comfortably 30 MB, so a 200-page
 * document rendered eagerly is several gigabytes and the tab dies with no
 * message at all — which is the single worst failure mode, because the user
 * loses everything and has no idea why. So pages render when they scroll into
 * view, canvases are released when they scroll far out of it, and there is a
 * budget above which the viewer refuses to render at full density and says so.
 */

/** Module-level handle on pdf.js, imported on first use. */
let pdfjs = null;

/** How much canvas is allowed at once, in pixels. ~4 A4 pages at 2x. */
const PIXEL_BUDGET = 36_000_000;

/** Pages this far outside the viewport stay rendered; beyond it, released. */
const KEEP_MARGIN = 1;

/**
 * Load pdf.js and point it at its worker.
 *
 * The worker is where parsing and rasterising happen, and without it both run
 * on the main thread — the page then freezes for seconds at a time on any real
 * document, which users read as the tool being broken.
 */
export async function loadPdfjs() {
  if (pdfjs) return pdfjs;

  const module = await import('../vendor/pdfjs/pdf.mjs');
  module.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.mjs', import.meta.url).href;
  pdfjs = module;
  return pdfjs;
}

/**
 * Device pixel ratio, capped.
 *
 * A phone reporting 3 or 4 triples the memory for a sharpness nobody can see
 * at that size, and these are the devices with the least memory to spare.
 */
export function renderRatio() {
  const ratio = Number(window.devicePixelRatio) || 1;
  return Math.min(2, Math.max(1, ratio));
}

export class Viewer {
  /**
   * @param {HTMLElement} container element the page canvases are appended to
   */
  constructor(container) {
    this.container = container;
    this.doc = null;
    /** Per page: { index, wrapper, canvas, overlay, viewport, rendering, task } */
    this.pages = [];
    this.scale = 1;
    this.rendered = new Set();
    this.observer = null;
    this.onPageRendered = null;
    this.degraded = false;
  }

  /**
   * Open a document.
   *
   * The bytes are copied before being handed over, because pdf.js transfers
   * the buffer to its worker and neuters the original — and our engine needs
   * the same bytes to write the output from. This is a genuinely confusing
   * bug when it happens: saving fails with a zero-length file and the viewer
   * looks fine.
   */
  async open(bytes) {
    const lib = await loadPdfjs();
    await this.close();

    const task = lib.getDocument({
      data: bytes.slice(),
      // Serving these locally keeps a document that names a standard font
      // from reaching out to a CDN, which the CSP would block anyway.
      standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
      // The editor never runs a document's own script, and a PDF that asks to
      // is a PDF trying to do something other than be read.
      isEvalSupported: false,
      enableXfa: false,
    });

    this.doc = await task.promise;
    return this.doc.numPages;
  }

  async close() {
    this.observer?.disconnect();
    this.observer = null;

    for (const page of this.pages) {
      page.task?.cancel();
      releaseCanvas(page.canvas);
    }
    this.pages = [];
    this.rendered.clear();
    this.container.replaceChildren();

    if (this.doc) {
      const doc = this.doc;
      this.doc = null;
      try {
        await doc.destroy();
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * Build the page shells at a given scale and start rendering what is visible.
   *
   * Shells are created for every page immediately — they are two empty
   * elements each, which is cheap — so the scroll bar is the right length and
   * jumping to page 180 works before page 2 has rendered.
   */
  async layout(scale) {
    if (!this.doc) return;
    this.scale = scale;

    this.observer?.disconnect();
    for (const page of this.pages) {
      page.task?.cancel();
      releaseCanvas(page.canvas);
    }
    this.pages = [];
    this.rendered.clear();
    this.container.replaceChildren();

    const ratio = renderRatio();
    let budget = 0;

    for (let index = 0; index < this.doc.numPages; index += 1) {
      const proxy = await this.doc.getPage(index + 1);
      const viewport = proxy.getViewport({ scale });

      const wrapper = document.createElement('div');
      wrapper.className = 'page-shell';
      wrapper.dataset.pageIndex = String(index);
      wrapper.style.width = `${Math.floor(viewport.width)}px`;
      wrapper.style.height = `${Math.floor(viewport.height)}px`;

      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      canvas.setAttribute('aria-hidden', 'true');

      const overlay = document.createElement('div');
      overlay.className = 'page-overlay';
      overlay.dataset.pageIndex = String(index);

      wrapper.append(canvas, overlay);
      this.container.append(wrapper);

      budget += viewport.width * ratio * viewport.height * ratio;
      this.pages.push({ index, proxy, wrapper, canvas, overlay, viewport, task: null });
    }

    // Past the budget, drop to 1x rather than refusing to open the document.
    this.degraded = budget > PIXEL_BUDGET;

    this.#observe();
    return this.pages;
  }

  #observe() {
    if (!('IntersectionObserver' in window)) {
      // Without the observer there is no way to know what is visible, so
      // render everything and accept the cost. Only very old browsers.
      for (const page of this.pages) this.render(page.index);
      return;
    }

    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const index = Number(entry.target.dataset.pageIndex);
          if (entry.isIntersecting) this.render(index);
        }
        this.#releaseDistant();
      },
      {
        root: this.container.closest('[data-viewer-scroll]') ?? null,
        rootMargin: `${KEEP_MARGIN * 100}% 0px`,
      },
    );

    for (const page of this.pages) this.observer.observe(page.wrapper);
  }

  /** Free canvases well outside the viewport, keeping memory bounded. */
  #releaseDistant() {
    if (this.rendered.size <= 2 * KEEP_MARGIN + 3) return;

    const visible = this.pages
      .filter((page) => this.rendered.has(page.index))
      .map((page) => ({ index: page.index, rect: page.wrapper.getBoundingClientRect() }));

    const height = window.innerHeight || 800;
    for (const { index, rect } of visible) {
      const distance = rect.top > height ? rect.top - height : rect.bottom < 0 ? -rect.bottom : 0;
      if (distance > height * (KEEP_MARGIN + 1.5)) this.release(index);
    }
  }

  /** Render one page into its canvas. Safe to call repeatedly. */
  async render(index) {
    const page = this.pages[index];
    if (!page || this.rendered.has(index) || page.task) return;

    const ratio = this.degraded ? 1 : renderRatio();
    const canvas = page.canvas;
    canvas.width = Math.floor(page.viewport.width * ratio);
    canvas.height = Math.floor(page.viewport.height * ratio);
    canvas.style.width = `${Math.floor(page.viewport.width)}px`;
    canvas.style.height = `${Math.floor(page.viewport.height)}px`;

    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return;

    // White behind the page: a PDF's own background is "whatever the paper
    // is", and leaving it transparent shows the app's dark theme through.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);

    const task = page.proxy.render({
      canvasContext: context,
      viewport: page.viewport,
      transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0],
    });
    page.task = task;

    try {
      await task.promise;
      this.rendered.add(index);
      page.wrapper.dataset.rendered = 'true';
      this.onPageRendered?.(index);
    } catch (err) {
      // A cancelled render is the normal result of scrolling fast or
      // re-laying out; it is not an error worth surfacing.
      if (err?.name !== 'RenderingCancelledException') {
        page.wrapper.dataset.failed = 'true';
      }
    } finally {
      page.task = null;
    }
  }

  release(index) {
    const page = this.pages[index];
    if (!page) return;
    page.task?.cancel();
    page.task = null;
    releaseCanvas(page.canvas);
    this.rendered.delete(index);
    delete page.wrapper.dataset.rendered;
  }

  /** The overlay element placements are positioned inside, for one page. */
  overlayFor(index) {
    return this.pages[index]?.overlay ?? null;
  }

  /** CSS-pixel size of a page at the current scale. */
  sizeOf(index) {
    const viewport = this.pages[index]?.viewport;
    return viewport ? { width: viewport.width, height: viewport.height } : null;
  }

  /** Scroll a page into view without the jump a direct anchor would cause. */
  scrollTo(index) {
    this.pages[index]?.wrapper.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  /**
   * Scale that fits the widest page into `width` CSS pixels.
   *
   * Measured across every page rather than from the first: a document whose
   * first page is a portrait cover and whose second is a landscape table would
   * otherwise render the table cut off.
   */
  fitScale(width) {
    if (!this.pages.length) return 1;
    const widest = Math.max(...this.pages.map((p) => p.viewport.width / this.scale));
    if (!(widest > 0)) return 1;
    return Math.max(0.1, Math.min(4, width / widest));
  }

  /** A page rendered to an image, for the thumbnail grid. */
  async thumbnail(index, maxWidth = 120) {
    if (!this.doc) return null;
    const proxy = this.pages[index]?.proxy ?? (await this.doc.getPage(index + 1));
    const base = proxy.getViewport({ scale: 1 });
    const scale = Math.max(0.05, maxWidth / base.width);
    const viewport = proxy.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return null;

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    await proxy.render({ canvasContext: context, viewport }).promise;
    return canvas;
  }
}

/**
 * Release a canvas's memory.
 *
 * Setting width and height to zero is what actually frees the backing store;
 * removing the element alone leaves it allocated until the garbage collector
 * gets round to it, which on iOS is routinely too late.
 */
function releaseCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Rough memory estimate for a document, so the UI can warn before opening it.
 *
 * Deliberately pessimistic. Being told "this may be slow" and having it be
 * fine is a much better outcome than a tab that disappears.
 */
export function memoryEstimate(pageCount, width, height, ratio = renderRatio()) {
  const perPage = width * ratio * height * ratio * 4;
  return { perPage, visible: perPage * (2 * KEEP_MARGIN + 1), total: perPage * pageCount };
}

export { PIXEL_BUDGET };

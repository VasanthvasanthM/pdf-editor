/**
 * The editor shell and the live object layer.
 *
 * ## What this replaces, and why
 *
 * The first version of this editor was a **task form**: panels on the left
 * holding a text box, a size, a colour and an Apply button, beside a viewer
 * that only displayed. To put a word on a page you filled in a form about the
 * word. That is a perfectly sound way to build a converter and the wrong way
 * to build an editor, because the thing being edited was never the thing being
 * touched.
 *
 * This module inverts it. **The page is the interface.** A tool is picked from
 * a strip, the gesture happens on the document, and what it produces stays
 * live — selectable, draggable, resizable, restyleable, deletable, undoable —
 * until the file is saved.
 *
 * ## The one rule that keeps it honest
 *
 * `EditSession.placements` is the truth; everything here is a **view** of it.
 * No element on screen holds state the session does not have. A drag writes
 * through to the session and re-renders from it, which is why undo can be a
 * pointer into a list rather than a pile of DOM repairs, and why a reopened
 * document comes back exactly as it was left.
 *
 * The cost is that a drag re-renders one object per frame. The benefit is that
 * there is no second source of truth to drift — the failure mode that makes
 * most canvas editors subtly lose work.
 *
 * ## Coordinates
 *
 * The session stores **PDF user space, y upwards**. The browser works in CSS
 * pixels, y downwards, at whatever zoom the user chose. Every crossing goes
 * through `pdf-geometry.js` — `pdfRectToCanvas` to draw, `canvasRectToPdf` to
 * store — and never through arithmetic invented here. That module already
 * handles the quarter-turned pages where the naive version breaks, and having
 * one place that knows is what makes a click and a written mark land together.
 *
 * Geometry *inside* an object (a polygon's vertices, an arrow's ends) is
 * normalised to 0..1 of its own box, y upwards, matching what `pdf-shapes.js`
 * expects to draw. The flip from the browser's y-down happens once, here, at
 * capture — never twice, and never at draw time.
 *
 * ## What the host must provide
 *
 * This module owns the chrome and the page interaction. It does not open
 * files, save them, or run the signature pad — those stay in `app.js`, and
 * reach this module through the `host` object:
 *
 *   save() print() share() close() openFile() pickImage() signatureStamp(kind)
 *   panel(id) toast(message, options) announce(message) changed()
 *   scale() setScale(value) fitScale() textLines(pageIndex)
 */

import { pdfRectToCanvas, canvasRectToPdf } from './pdf-geometry.js';
import { PdfError } from './pdf-doc.js';
import { tableTextSize } from './pdf-shapes.js';
import { measure, wrap, listLayout, LINE_HEIGHT_RATIO } from './pdf-fonts.js';
import {
  ICONS,
  MODES,
  GROUPS,
  TOOLBAR,
  MORE_MENU,
  STAMPS,
  SWATCHES,
  WEIGHTS,
  MODE_INDEX,
  SHORTCUTS,
  labelFor,
} from './editor-tools.js';

/**
 * Mode -> the toolbar button it belongs to.
 *
 * A tool is reachable either as a button of its own or from one menu, so this
 * is what lets the bar show which tool is live however it was picked.
 */
const TOOLBAR_OWNER = new Map(
  TOOLBAR.flatMap((row) =>
    row.menu ? row.items.map((mode) => [mode, row.menu]) : [[row.mode, row.mode]],
  ),
);

/** Minimum drag, in CSS pixels, before a press counts as a drag. */
const DRAG_THRESHOLD = 4;

/** How near the first corner a click must be to close a vertex shape. */
const CLOSE_RADIUS = 12;

/** How close two ink samples may be before one is dropped, in CSS pixels. */
const INK_SAMPLE_GAP = 1.6;

/** Zoom steps the in and out buttons walk through. */
const ZOOM_STEPS = [0.25, 0.4, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4];

/** Build an element in one call. */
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

/** An icon from the catalogue, as an inline SVG. */
function icon(name, { size = 20 } = {}) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.width = `${size}px`;
  svg.style.height = `${size}px`;

  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.cursor);
  svg.append(path);
  return svg;
}

/** An SVG element in the SVG namespace, for object previews. */
function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  return node;
}

export class EditorUI {
  /**
   * @param {object} options
   * @param {HTMLElement} options.root where the shell is mounted
   * @param {object} options.host the callbacks listed in the module comment
   * @param {(key: string, vars?: object) => string} options.t translator
   */
  constructor({ root, host, t }) {
    this.root = root;
    this.host = host;
    this.t = t;

    this.session = null;
    this.viewer = null;

    /** The active tool, and the last tool chosen within each group. */
    this.mode = 'select';
    this.groupMode = new Map(GROUPS.map((group) => [group.id, group.items[0].mode]));

    /** Shared drawing style, so a colour chosen once applies to the next shape. */
    this.style = { color: '#d92b2b', strokeWidth: 2, opacity: 1, size: 12 };

    /**
     * Keep the tool active after one use, as the strip's pin does.
     *
     * Off by default. With it on — and nothing in the interface turned it off
     * — a tool stayed armed for ever, so the click meant to select the box
     * you had just made created a second box on top of it, and there was no
     * way to reach anything you had placed in order to delete it. Tools that
     * are genuinely used in runs say so themselves with `sticky`.
     */
    this.pinned = false;

    this.selectedId = null;
    /** The table cell last edited: {id, row, col}. */
    this.lastCell = null;
    this.openFlyout = null;
    this.panelOpen = false;
    this.activePanel = null;
    this.pendingPoints = null;
    this.drag = null;
    /** Closes whatever is being typed into, if anything. */
    this.openEditor = null;

    /** pageIndex -> extracted text lines, for markup snapping. */
    this.lineCache = new Map();

    this.nodes = {};
    this.onKeyDown = this.onKeyDown.bind(this);
    this.onDocumentPointerDown = this.onDocumentPointerDown.bind(this);
  }

  // =========================================================================
  // Mounting
  // =========================================================================

  /**
   * Build the chrome and move the document view into it.
   *
   * The viewer's scroll container is *moved* rather than rebuilt, because the
   * viewer resolved its IntersectionObserver root from that element's
   * ancestry. Recreating it here would leave the observer watching a detached
   * node and pages would silently stop rendering as they scrolled in.
   */
  mount({ viewerScroll }) {
    this.nodes.shell = el('div', { class: 'app-shell', hidden: true });

    this.nodes.shell.append(
      this.buildTopbar(),
      this.buildToolbar(),
      this.buildCatalogue(),
      this.buildStage(viewerScroll),
    );

    this.root.append(this.nodes.shell);
    document.addEventListener('keydown', this.onKeyDown);
    document.addEventListener('pointerdown', this.onDocumentPointerDown, true);
    return this.nodes.shell;
  }

  destroy() {
    document.removeEventListener('keydown', this.onKeyDown);
    document.removeEventListener('pointerdown', this.onDocumentPointerDown, true);
    this.nodes.shell?.remove();
  }

  show(show) {
    if (this.nodes.shell) this.nodes.shell.hidden = !show;
    document.body.style.overflow = show ? 'hidden' : '';
  }

  setSession(session, viewer) {
    this.session = session;
    this.viewer = viewer;
    this.selectedId = null;
    this.lineCache.clear();
    this.setMode('select');
    this.syncBars();
  }

  // -------------------------------------------------------------------------
  // Command bar
  // -------------------------------------------------------------------------

  buildTopbar() {
    const t = this.t;
    const barButton = (name, label, onclick, props = {}) =>
      el(
        'button',
        {
          type: 'button',
          class: 'bar-btn',
          title: label,
          'aria-label': label,
          onclick,
          ...props,
        },
        [icon(name)],
      );

    this.nodes.undo = barButton(
      'undo',
      labelFor(['action.undo', 'Undo'], t),
      () => this.undo(),
      { 'data-mirror': '', 'data-action': 'undo', disabled: true },
    );
    this.nodes.redo = barButton(
      'redo',
      labelFor(['action.redo', 'Redo'], t),
      () => this.redo(),
      { 'data-mirror': '', 'data-action': 'redo', disabled: true },
    );

    this.nodes.fileName = el('p', { class: 'bar-file-name' });
    this.nodes.fileMeta = el('p', { class: 'bar-file-meta' });

    return el('header', { class: 'topbar' }, [
      el('div', { class: 'bar-file' }, [this.nodes.fileName, this.nodes.fileMeta]),
      el('div', { class: 'topbar-spacer' }),
      el('div', { class: 'topbar-group' }, [
        this.nodes.undo,
        this.nodes.redo,
        el('span', { class: 'topbar-divider' }),
        barButton(
          'upload',
          labelFor(['action.openAnother', 'Open another file'], t),
          () => this.host.openFile?.(),
          { 'data-action': 'open' },
        ),
        barButton('print', labelFor(['action.print', 'Print'], t), () => this.host.print?.(), {
          'data-action': 'print',
        }),
        barButton('share', labelFor(['action.share', 'Share'], t), () => this.host.share?.(), {
          'data-action': 'share',
        }),
        el('span', { class: 'topbar-divider' }),
        el(
          'button',
          {
            type: 'button',
            class: 'bar-cta bar-cta-primary',
            dataset: { action: 'save' },
            onclick: () => this.host.save?.(),
          },
          [icon('download', { size: 16 }), document.createTextNode(labelFor(['action.download', 'Download'], t))],
        ),
        barButton('close', labelFor(['action.closeFile', 'Close'], t), () => this.host.close?.(), {
          'data-action': 'close',
        }),
      ]),
    ]);
  }

  // -------------------------------------------------------------------------
  // Tool catalogue
  // -------------------------------------------------------------------------

  /**
   * The column a tool opens when it needs room.
   *
   * It used to hold a list of every tool as well, which was the same tools a
   * second time: the toolbar is the place to find a tool, and a column
   * repeating it took a sixth of the window to say nothing new. Now it is
   * empty until something asks for it, and it closes when that thing is done.
   */
  buildCatalogue() {
    const t = this.t;
    this.nodes.panelBody = el('div', { class: 'alltools-list' });

    this.nodes.panelTitle = el('span', {
      class: 'alltools-title',
      text: labelFor(['nav.allTools', 'Tools'], t),
    });

    this.nodes.panelBack = el(
      'button',
      {
        type: 'button',
        class: 'bar-btn',
        hidden: true,
        'data-action': 'panel-back',
        title: labelFor(['action.closePanel', 'Close panel'], t),
        'aria-label': labelFor(['action.closePanel', 'Close panel'], t),
        onclick: () => this.closePanel(),
      },
      [icon('chevronUp', { size: 18 })],
    );

    this.nodes.panel = el('aside', { class: 'alltools', hidden: true }, [
      el('div', { class: 'alltools-head' }, [
        this.nodes.panelTitle,
        el(
          'button',
          {
            type: 'button',
            class: 'bar-btn',
            'data-action': 'close-panel',
            'aria-label': labelFor(['action.closePanel', 'Close panel'], t),
            onclick: () => this.closePanel(),
          },
          [icon('close', { size: 18 })],
        ),
      ]),
      this.nodes.panelBody,
    ]);

    return this.nodes.panel;
  }

  togglePanel(force) {
    this.panelOpen = force === undefined ? !this.panelOpen : force;
    this.nodes.panel.hidden = !this.panelOpen;
  }

  // -------------------------------------------------------------------------
  // Stage and tool strip
  // -------------------------------------------------------------------------

  buildStage(viewerScroll) {
    viewerScroll.classList.add('stage-scroll');
    this.nodes.viewerScroll = viewerScroll;

    this.nodes.flyout = el('div', { class: 'flyout', hidden: true, role: 'menu' });
    this.nodes.objbar = el('div', {
      class: 'objbar',
      /**
       * Pressing a button on this bar must not move focus off the text.
       *
       * Without this, mousedown blurred whatever was being typed into, the
       * blur committed the wording, committing re-rendered the page, and the
       * re-render replaced the button between mousedown and mouseup — so no
       * click ever landed and Bold and Italic appeared to do nothing while
       * the very text they apply to was open for editing. A `<select>` is
       * left alone: suppressing its mousedown would stop the menu opening.
       */
      onmousedown: (event) => {
        if (event.target.closest('select, input, textarea')) return;
        event.preventDefault();
      },
      hidden: true,
    });
    this.nodes.selpopup = el('div', { class: 'selpopup', hidden: true });

    this.nodes.stage = el('div', { class: 'stage' }, [
      viewerScroll,
      this.buildBottomBar(),
      this.nodes.flyout,
      this.nodes.objbar,
      this.nodes.selpopup,
    ]);
    return this.nodes.stage;
  }

  /**
   * The toolbar, across the top of the document.
   *
   * A horizontal row of words, not a floating column of symbols. The tools
   * someone reaches for are all on it; the rest are under More. Each button
   * says what it does, because an icon on its own is a quiz.
   */
  buildToolbar() {
    const t = this.t;
    const bar = el('div', { class: 'toolbar', role: 'toolbar' });
    this.nodes.toolButtons = new Map();

    for (const row of TOOLBAR) {
      const button = el(
        'button',
        {
          type: 'button',
          class: 'tool',
          'aria-pressed': 'false',
          dataset: { tool: row.mode ?? row.menu, menu: row.menu ? 'true' : null },
          onclick: (event) => {
            if (row.menu) this.openToolMenu(row, event.currentTarget);
            else this.setMode(row.mode);
          },
        },
        [
          icon(row.icon, { size: 19 }),
          el('span', { class: 'tool-label', text: labelFor(row.label, t) }),
        ],
      );
      this.nodes.toolButtons.set(row.mode ?? row.menu, button);
      bar.append(button);
    }

    bar.append(el('span', { class: 'toolbar-gap' }));

    // The live colour, beside the tools it applies to rather than hidden
    // underneath them.
    this.nodes.swatch = el('input', {
      type: 'color',
      class: 'tool-swatch',
      value: this.style.color,
      title: labelFor(['tool.colour', 'Colour'], t),
      'aria-label': labelFor(['tool.colour', 'Colour'], t),
      oninput: (event) => {
        this.style.color = event.target.value;
        this.applyStyleToSelection({ color: event.target.value });
      },
    });

    this.nodes.weight = el(
      'button',
      {
        type: 'button',
        class: 'tool tool-compact',
        dataset: { tool: 'weight' },
        title: labelFor(['tool.weight', 'Thickness'], t),
        'aria-label': labelFor(['tool.weight', 'Thickness'], t),
        onclick: (event) => this.openWeightMenu(event.currentTarget),
      },
      [icon('line', { size: 18 })],
    );

    this.nodes.more = el(
      'button',
      {
        type: 'button',
        class: 'tool',
        dataset: { tool: 'more' },
        onclick: (event) => this.openMoreMenu(event.currentTarget),
      },
      [
        icon('menu', { size: 18 }),
        el('span', { class: 'tool-label', text: labelFor(['bar.more', 'More'], t) }),
      ],
    );

    bar.append(this.nodes.swatch, this.nodes.weight, this.nodes.more);
    this.nodes.toolbar = bar;
    return bar;
  }

  /**
   * Page and zoom, in a pill at the foot of the document.
   *
   * These follow the eye downwards in every reader people already use, and a
   * rail of twelve identical squares made the two anyone needs as hard to
   * find as the ten they do not.
   */
  buildBottomBar() {
    const t = this.t;
    const round = (name, label, onclick, props = {}) =>
      el(
        'button',
        { type: 'button', class: 'pill-btn', title: label, 'aria-label': label, onclick, ...props },
        [icon(name, { size: 17 })],
      );

    this.nodes.pageBox = el('input', {
      class: 'pill-page',
      type: 'text',
      inputmode: 'numeric',
      value: '1',
      'aria-label': labelFor(['rail.page', 'Page number'], t),
      onchange: (event) => this.goToPage(Number(event.target.value)),
    });
    this.nodes.pageCount = el('span', { class: 'pill-count', text: '/ 1' });
    this.nodes.zoomLabel = el('span', { class: 'pill-zoom', text: '100%' });

    this.nodes.bottom = el('div', { class: 'pill' }, [
      round('chevronUp', labelFor(['rail.previous', 'Previous page'], t), () => this.stepPage(-1), {
        'data-action': 'page-prev',
      }),
      this.nodes.pageBox,
      this.nodes.pageCount,
      round('chevronDown', labelFor(['rail.next', 'Next page'], t), () => this.stepPage(1), {
        'data-action': 'page-next',
      }),
      el('span', { class: 'pill-sep' }),
      round('zoomOut', labelFor(['action.zoomOut', 'Zoom out'], t), () => this.zoom(-1)),
      el(
        'button',
        {
          type: 'button',
          class: 'pill-zoom-btn',
          title: labelFor(['action.fit', 'Fit width'], t),
          onclick: () => this.host.fitScale?.(),
        },
        [this.nodes.zoomLabel],
      ),
      round('zoomIn', labelFor(['action.zoomIn', 'Zoom in'], t), () => this.zoom(1)),
      el('span', { class: 'pill-sep' }),
      round('pages', labelFor(['rail.thumbnails', 'Pages'], t), () => this.showPagesPanel(), {
        'data-action': 'pages-panel',
      }),
    ]);
    return this.nodes.bottom;
  }

  /** The variants behind one toolbar button. */
  openToolMenu(row, anchor) {
    const items = row.items.map((mode) => {
      const entry = MODE_INDEX.get(mode);
      return el(
        'button',
        {
          type: 'button',
          class: 'menu-item',
          role: 'menuitemradio',
          'aria-checked': String(mode === this.mode),
          dataset: { mode },
          onclick: () => {
            this.closeFlyout();
            this.setMode(mode);
          },
        },
        [
          icon(entry?.icon ?? row.icon, { size: 17 }),
          el('span', { class: 'menu-label', text: labelFor(entry?.label ?? [mode, mode], this.t) }),
          el('span', { class: 'menu-check' }, [icon('check', { size: 14 })]),
        ],
      );
    });
    this.showFlyout(items, anchor);
  }

  /** Everything that is not an everyday tool. */
  openMoreMenu(anchor) {
    const items = MORE_MENU.map((row) => {
      if (row.separator) return el('div', { class: 'menu-sep' });
      return el(
        'button',
        {
          type: 'button',
          class: 'menu-item',
          role: 'menuitem',
          dataset: { more: row.mode ?? row.panel ?? row.action ?? row.command },
          onclick: () => {
            this.closeFlyout();
            if (row.command) this.host.pageCommand?.(row.command, this.currentPage());
            else if (row.mode) this.setMode(row.mode);
            else if (row.panel === 'pages') this.showPagesPanel();
            else if (row.panel) this.host.panel?.(row.panel);
            else if (row.action) this.host.action?.(row.action);
          },
        },
        [
          icon(row.icon, { size: 17 }),
          el('span', { class: 'menu-label', text: labelFor(row.label, this.t) }),
        ],
      );
    });
    this.showFlyout(items, anchor);
  }

  // =========================================================================
  // Tool selection
  // =========================================================================

  openGroupFlyout(group, anchor) {
    const items = group.items.map((item) =>
      el(
        'button',
        {
          type: 'button',
          class: 'flyout-item',
          role: 'menuitemradio',
          'aria-checked': String(item.mode === this.mode),
          onclick: () => {
            this.closeFlyout();
            this.setMode(item.mode);
          },
        },
        [
          icon(item.icon, { size: 17 }),
          el('span', { class: 'flyout-label', text: labelFor(item.label, this.t) }),
          el('span', { class: 'flyout-check' }, [icon('check', { size: 14 })]),
        ],
      ),
    );

    if (group.id === 'draw') {
      items.push(el('div', { class: 'flyout-sep' }));
      items.push(
        el(
          'button',
          {
            type: 'button',
            class: 'flyout-item',
            role: 'menuitem',
            onclick: () => {
              this.closeFlyout();
              this.deleteSelected();
            },
          },
          [
            icon('eraser', { size: 17 }),
            el('span', { class: 'flyout-label', text: labelFor(['tool.erase', 'Erase selected'], this.t) }),
          ],
        ),
      );
    }

    this.showFlyout(items, anchor);
  }

  openWeightMenu(anchor) {
    const items = WEIGHTS.map((weight) =>
      el(
        'button',
        {
          type: 'button',
          class: 'flyout-item',
          role: 'menuitemradio',
          'aria-checked': String(weight === this.style.strokeWidth),
          onclick: () => {
            this.closeFlyout();
            this.style.strokeWidth = weight;
            this.applyStyleToSelection({ strokeWidth: weight });
          },
        },
        [
          el('span', {
            class: 'flyout-label',
            text: labelFor(['tool.weightValue', `${weight} pt`], this.t, { weight }),
          }),
          el('span', { class: 'flyout-check' }, [icon('check', { size: 14 })]),
        ],
      ),
    );
    this.showFlyout(items, anchor);
  }

  openStampPalette(onPick, anchor = this.nodes.more) {
    const items = STAMPS.map((stamp) =>
      el(
        'button',
        {
          type: 'button',
          class: 'flyout-item',
          role: 'menuitem',
          onclick: () => {
            this.closeFlyout();
            onPick(stamp);
          },
        },
        [
          icon('stamp', { size: 17 }),
          el('span', { class: 'flyout-label', text: stamp.text }),
        ],
      ),
    );
    this.showFlyout(items, anchor);
  }

  showFlyout(items, anchor) {
    const flyout = this.nodes.flyout;
    flyout.replaceChildren(...items);
    flyout.hidden = false;

    // Positioned against the stage, which is the flyout's offset parent, so
    // the strip can be anywhere on it and the menu still lands beside it.
    const stage = this.nodes.stage.getBoundingClientRect();
    const box = anchor.getBoundingClientRect();
    const rtl = document.documentElement.dir === 'rtl';
    const width = flyout.offsetWidth;

    const left = rtl ? box.left - stage.left - width - 8 : box.right - stage.left + 8;
    flyout.style.left = `${Math.max(4, Math.min(left, stage.width - width - 4))}px`;
    flyout.style.top = `${Math.max(4, Math.min(box.top - stage.top, stage.height - flyout.offsetHeight - 4))}px`;

    this.openFlyout = anchor;
    anchor.setAttribute('aria-expanded', 'true');
  }

  closeFlyout() {
    if (!this.openFlyout) return;
    this.nodes.flyout.hidden = true;
    this.openFlyout.removeAttribute('aria-expanded');
    this.openFlyout = null;
  }

  /**
   * Make a tool active.
   *
   * Tools that cannot place anything — a signature with nothing saved, an
   * image with no file chosen — resolve what they need *here*, before the
   * cursor changes, so a click on the page never fails silently.
   */
  async setMode(mode) {
    const spec = MODES[mode];
    if (!spec) return;

    if (spec.unavailable) {
      this.host.toast?.(
        labelFor(['tool.unavailable', 'That tool is not in this release.'], this.t),
      );
      return;
    }

    this.finishPoints();

    if (spec.stamp) {
      const stamp = await this.host.signatureStamp?.(spec.stamp);
      if (!stamp) return;
      this.pendingStamp = stamp;
    }

    // A snapshot arms the image tool itself, so only ask for a file when
    // there is nothing waiting to be placed.
    if (spec.picksFile && !this.pendingImage) {
      const picked = await this.host.pickImage?.();
      if (!picked) return;
      this.pendingImage = picked;
    }

    if (spec.palette) {
      this.openStampPalette((stamp) => {
        this.pendingStamp = null;
        this.style.color = stamp.color;
        this.nodes.swatch.value = stamp.color;
        this.pendingStampText = stamp;
        this.commitMode(mode);
      });
      return;
    }

    this.commitMode(mode);
  }

  commitMode(mode) {
    this.commitOpenEditor();
    this.mode = mode;
    const entry = MODE_INDEX.get(mode);
    if (entry) this.groupMode.set(entry.group.id, mode);

    // Light up the button this tool belongs to — its own, or the menu it was
    // chosen from — and give a menu button the icon of the live variant so
    // the toolbar says what is active without being opened.
    const owner = TOOLBAR_OWNER.get(mode) ?? null;
    for (const [key, button] of this.nodes.toolButtons) {
      button.setAttribute('aria-pressed', String(key === owner));
    }

    const row = TOOLBAR.find((item) => (item.mode ?? item.menu) === owner);
    const button = owner ? this.nodes.toolButtons.get(owner) : null;
    if (row?.menu && button && entry) {
      button.replaceChildren(
        icon(entry.icon, { size: 19 }),
        el('span', { class: 'tool-label', text: labelFor(entry.label, this.t) }),
      );
    }

    const spec = MODES[mode];
    const drawing = spec.gesture !== 'select' && spec.gesture !== 'pan';
    for (const page of this.viewer?.pages ?? []) {
      page.overlay.dataset.drawing = String(drawing);
      page.wrapper.dataset.drawing = String(drawing);
      page.overlay.dataset.pan = String(spec.gesture === 'pan');
    }

    if (spec.gesture !== 'select') this.select(null);
    this.hideSelectionPopup();

    // The document's own words are only live under the arrow, so the layer
    // that carries them is the one thing a mode change has to rebuild.
    this.host.modeChanged?.(mode);
  }

  // =========================================================================
  // Page wiring
  // =========================================================================

  /**
   * Attach interaction to a page, once it has been laid out.
   *
   * Called for every page on layout rather than on render, because an object
   * placed on page 40 must come back when page 40 scrolls into view, and the
   * overlay exists from layout onwards even while the canvas does not.
   */
  attachPage(pageIndex) {
    const overlay = this.viewer?.overlayFor(pageIndex);
    if (!overlay || overlay.dataset.wired === 'true') return;
    overlay.dataset.wired = 'true';
    overlay.addEventListener('pointerdown', (event) => this.onPagePointerDown(event, pageIndex));
    overlay.addEventListener('dblclick', (event) => this.onPageDoubleClick(event, pageIndex));
  }

  /**
   * The object under a point on the screen, if any.
   *
   * Two passes, because neither alone is right. Painted geometry first: that
   * is what lets a click inside a hollow circle reach whatever is underneath
   * rather than grabbing the circle. Then the bounding boxes, smallest first,
   * because a 14pt tick is a target a few pixels across and demanding a hit
   * on its painted stroke makes it practically unselectable.
   */
  objectAt(clientX, clientY) {
    const painted = document.elementsFromPoint(clientX, clientY);
    for (const node of painted) {
      const obj = node.closest?.('.obj');
      if (obj) return obj.dataset.id;
    }

    let best = null;
    let bestArea = Infinity;
    for (const page of this.viewer?.pages ?? []) {
      for (const node of page.overlay.querySelectorAll('.obj')) {
        const box = node.getBoundingClientRect();
        if (clientX < box.left || clientX > box.right) continue;
        if (clientY < box.top || clientY > box.bottom) continue;
        const area = box.width * box.height;
        if (area < bestArea) {
          bestArea = area;
          best = node.dataset.id;
        }
      }
    }
    return best;
  }

  /** Re-draw every object on every laid-out page. */
  renderAll() {
    for (const page of this.viewer?.pages ?? []) {
      this.attachPage(page.index);
      this.renderPage(page.index);
    }
    // After the overlays, because rendering a page replaces its children and
    // would take the band with it. A zoom comes through here, which is what
    // keeps the band over the same part of the page at every scale.
    this.drawCropBand();
    this.drawRedactionMarks();
    this.drawFieldOutlines();
    // Not redrawn, dropped: the mask was computed against the page as it was
    // rendered, and a re-render means it may no longer line up.
    this.clearDiffMask();
    this.syncBars();
  }

  renderPage(pageIndex) {
    const overlay = this.viewer?.overlayFor(pageIndex);
    const geometry = this.session?.geometryFor(pageIndex);
    if (!overlay || !geometry) return;

    for (const node of overlay.querySelectorAll('.obj')) node.remove();

    const scale = this.host.scale?.() ?? 1;
    for (const placement of this.session.placements) {
      if (placement.pageIndex !== pageIndex) continue;
      const box = pdfRectToCanvas(geometry, scale, placement);
      overlay.append(this.buildObject(placement, box));
    }
  }

  /** One object, positioned and drawn. */
  buildObject(placement, box) {
    const selected = placement.id === this.selectedId;
    const node = el('div', {
      class: 'obj',
      dataset: { id: placement.id, kind: placement.kind, selected: String(selected) },
      tabindex: '0',
    });
    node.style.left = `${box.x}px`;
    node.style.top = `${box.y}px`;
    node.style.width = `${Math.max(2, box.width)}px`;
    node.style.height = `${Math.max(2, box.height)}px`;

    // A mark made before the page was turned keeps the orientation it was
    // drawn in, exactly as the saved file will. Showing it upright here while
    // writing it turned would break the one promise the preview makes.
    const pageRotation = this.session?.geometryFor(placement.pageIndex)?.rotation ?? 0;
    const spin = (((pageRotation - (placement.rotation ?? pageRotation)) % 360) + 360) % 360;

    if (spin === 0) {
      node.append(this.buildPreview(placement, box));
    } else {
      const quarter = spin === 90 || spin === 270;
      const inner = quarter
        ? { width: box.height, height: box.width }
        : { width: box.width, height: box.height };

      const holder = el('div', { class: 'obj-spin' });
      holder.style.width = `${Math.max(2, inner.width)}px`;
      holder.style.height = `${Math.max(2, inner.height)}px`;
      holder.style.transform = `translate(-50%, -50%) rotate(${spin}deg)`;
      holder.append(this.buildPreview(placement, inner));
      node.append(holder);
    }

    if (selected) {
      const handles = placement.kind === 'line' || placement.kind === 'arrow'
        ? ['p1', 'p2']
        : ['nw', 'ne', 'sw', 'se'];
      for (const handle of handles) {
        node.append(el('span', { class: 'obj-handle', dataset: { handle } }));
      }
    }

    node.addEventListener('pointerdown', (event) => this.onObjectPointerDown(event, placement));
    node.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      if (placement.kind === 'table') {
        const cell = event.target.closest?.('.obj-cell');
        const [row, col] = (cell?.dataset.cell ?? '0,0').split(',').map(Number);
        this.beginCellEdit(placement, row, col);
        return;
      }
      this.beginTextEdit(placement);
    });
    return node;
  }

  /**
   * A preview of what the saved file will contain.
   *
   * Drawn as SVG rather than as a styled div wherever the shape is not a
   * rectangle, because the preview and the written output must agree about
   * geometry. A CSS border-radius approximating an ellipse is exactly the kind
   * of near-enough that makes a user move something twice.
   */
  buildPreview(placement, box) {
    const width = Math.max(1, box.width);
    const height = Math.max(1, box.height);
    const color = placement.color ?? this.style.color;
    const stroke = Number(placement.strokeWidth) || 2;
    const scale = this.host.scale?.() ?? 1;
    const px = (points) => points * scale;

    // Normalised 0..1, y-up in the model -> y-down for SVG.
    const toSvg = (point) => `${point.x * width},${(1 - point.y) * height}`;

    switch (placement.kind) {
      case 'text':
      case 'callout':
      case 'stamp':
      case 'note':
      case 'caret': {
        const wrapper = placement.kind === 'text' ? null : this.shapeSvg(placement, width, height);
        const text = el('div', {
          class: 'obj-text',
          text: placement.text ?? '',
          dataset: { role: 'text' },
        });
        text.style.fontFamily = faceStack(placement.face);
        // The face names a weight and a slant as well as a family, and the
        // preview has to show all three or Bold and Italic look inert even
        // once they have been applied to the model.
        text.style.fontWeight = isBold(String(placement.face ?? '')) ? '700' : '400';
        text.style.fontStyle = isItalic(String(placement.face ?? '')) ? 'italic' : 'normal';
        text.style.fontSize = `${px(Number(placement.size) || 12)}px`;
        text.style.color = placement.textColor ?? (placement.kind === 'stamp' ? color : '#101010');
        text.style.textAlign = placement.align ?? 'left';

        // A list shows its markers in a column of their own, so the wording
        // stays exactly what the user typed — one item per line, with no
        // bullets or numbers inside the text to be edited by accident. The
        // positions come from the same layout the writer uses.
        const listKind = placement.list === 'bullet' || placement.list === 'number' ? placement.list : null;
        if (listKind && TEXT_KINDS.has(placement.kind)) {
          const points = Number(placement.size) || 12;
          const layout = listLayout(placement.text ?? '', String(placement.face ?? 'helvetica'), points, width / scale, listKind);
          text.style.paddingInlineStart = `${px(layout.indent)}px`;
          text.dataset.list = listKind;
          text.__listLayout = layout;
        }
        if (placement.kind === 'note' || placement.kind === 'caret') {
          // The icon takes a leading square and the words sit beside it, which
          // is exactly how `drawMarkText` writes them into the file.
          const side = Math.min(height, width);
          const gap = Math.max(2, side * 0.25);
          text.style.position = 'absolute';
          text.style.insetInlineStart = `${side + gap}px`;
          text.style.insetInlineEnd = '0';
          text.style.top = '0';
          text.style.display = 'flex';
          text.style.alignItems = 'center';
          text.style.minHeight = `${height}px`;
          text.style.color = placement.textColor ?? '#111111';
        } else if (placement.kind !== 'text') {
          text.style.position = 'absolute';
          text.style.inset = `${px(3)}px`;
          text.style.pointerEvents = 'none';
        }
        // The marker column rides alongside the words rather than inside
        // them, so the text stays editable as plain lines.
        const markers = text.__listLayout
          ? this.buildListMarkers(placement, text.__listLayout, px, scale)
          : null;

        if (markers) {
          return el('div', { style: 'position:relative;width:100%;height:100%' }, [
            ...(wrapper ? [wrapper] : []),
            markers,
            text,
          ]);
        }
        return wrapper ? el('div', { style: 'position:relative;width:100%;height:100%' }, [wrapper, text]) : text;
      }

      case 'table': {
        // The grid is SVG; the wording is one element per cell over the top.
        //
        // Drawing the text into the SVG would have meant reimplementing the
        // engine's wrapping to keep the two in step, and the cells have to be
        // real elements anyway — they are what a double-click edits.
        const holder = el('div', { style: 'position:relative;width:100%;height:100%' });
        holder.append(this.shapeSvg(placement, width, height, toSvg, px));
        holder.append(this.buildCells(placement, width, height));
        // Only the selected table offers grips, so an unselected one is not
        // covered in targets that swallow clicks meant for the page.
        if (placement.id === this.selectedId) {
          holder.append(this.buildTrackGrips(placement, width, height));
        }
        return holder;
      }

      case 'whiteout': {
        const fill = el('div', { class: 'obj-canvas' });
        fill.style.background = placement.color ?? '#ffffff';
        return fill;
      }

      case 'image':
      case 'stamped': {
        const canvas = el('canvas', { class: 'obj-canvas' });
        paintBitmap(canvas, placement.bitmap);
        return canvas;
      }

      case 'highlight': {
        const fill = el('div', { class: 'obj-canvas' });
        fill.style.background = placement.color ?? '#ffd400';
        fill.style.opacity = String(placement.opacity ?? 0.4);
        fill.style.mixBlendMode = 'multiply';
        return fill;
      }

      default:
        return this.shapeSvg(placement, width, height, toSvg, px);
    }
  }

  /**
   * One element per table cell, laid out over the grid.
   *
   * The geometry has to match `drawTable` in `pdf-shapes.js` exactly — the
   * same track fractions, the same padding, rows counted from the top — or
   * what is typed lands somewhere else in the saved file.
   */
  buildCells(placement, width, height) {
    const cols = tracks(placement.columns);
    const rows = tracks(placement.rows);
    const scale = this.host.scale?.() ?? 1;
    const weight = Number(placement.strokeWidth) || 0.75;
    const padding = Math.max(1.5, Number(placement.padding) || weight * 3) * scale;
    // The same shrink-to-fit the writer applies, computed from the same box
    // in points and then brought up to the current zoom. Calling it here
    // rather than reimplementing it is what keeps the preview honest: a cell
    // that fits on screen is a cell that fits in the file.
    const size = tableTextSize(placement) * scale;
    const values = Array.isArray(placement.cells) ? placement.cells : [];

    const layer = el('div', { class: 'obj-cells' });

    let top = 0;
    for (let row = 0; row < rows.length; row += 1) {
      const rowHeight = rows[row] * height;
      let left = 0;
      for (let col = 0; col < cols.length; col += 1) {
        const colWidth = cols[col] * width;
        const cell = el('div', {
          class: 'obj-cell',
          dataset: { cell: `${row},${col}` },
          text: values[row * cols.length + col] ?? '',
        });
        // A shaded first row is a header and is set in bold, matching what
        // `drawTable` writes into the file.
        const header = row === 0 && Boolean(placement.headerFill);
        Object.assign(cell.style, {
          left: `${left + padding}px`,
          top: `${top + padding}px`,
          width: `${Math.max(1, colWidth - padding * 2)}px`,
          maxHeight: `${Math.max(1, rowHeight - padding * 2)}px`,
          fontSize: `${size}px`,
          color: placement.textColor ?? '#111111',
          textAlign: placement.align ?? 'left',
          fontFamily: faceStack(placement.face),
          fontWeight: header || isBold(String(placement.face ?? '')) ? '700' : '400',
          fontStyle: isItalic(String(placement.face ?? '')) ? 'italic' : 'normal',
        });
        layer.append(cell);
        left += colWidth;
      }
      top += rowHeight;
    }
    return layer;
  }


  /**
   * Draggable grips on a selected table's internal rules.
   *
   * Widths are stored as fractions of the table's own box, so resizing a
   * column is moving weight from one track to the one beside it: the table
   * keeps its outline and only the rule between two columns moves, which is
   * what dragging a rule in a word processor does. The grip is wider than the
   * rule it sits on because a 1pt line is an impossible pointer target.
   */
  buildTrackGrips(placement, width, height) {
    const layer = el('div', { class: 'obj-grips' });
    const title = labelFor(['table.resize', 'Drag to resize'], this.t);

    const add = (axis, list, span) => {
      let offset = 0;
      for (let index = 0; index < list.length - 1; index += 1) {
        offset += list[index] * span;
        const grip = el('div', {
          class: `obj-grip obj-grip-${axis}`,
          title,
          dataset: { track: String(index) },
        });
        if (axis === 'col') {
          grip.style.left = `${offset}px`;
          grip.style.height = `${height}px`;
        } else {
          grip.style.top = `${offset}px`;
          grip.style.width = `${width}px`;
        }
        grip.addEventListener('pointerdown', (event) =>
          this.dragTrack(event, placement, axis, index, axis === 'col' ? width : height),
        );
        layer.append(grip);
      }
    };

    add('col', tracks(placement.columns), width);
    add('row', tracks(placement.rows), height);
    return layer;
  }

  /**
   * Move the rule between two tracks, and write the new split on release.
   *
   * The grip follows the pointer on its own while the drag is live and the
   * model is written once at the end. Updating the placement on every move
   * would re-render the grid per frame and leave one undo entry per pixel
   * travelled, so a single nudge would take fifty presses of undo to take
   * back.
   */
  dragTrack(event, placement, axis, index, span) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    const grip = event.currentTarget;
    const list = tracks(axis === 'col' ? placement.columns : placement.rows).slice();
    const start = axis === 'col' ? event.clientX : event.clientY;
    const origin = parseFloat(axis === 'col' ? grip.style.left : grip.style.top) || 0;
    const pair = list[index] + list[index + 1];

    // A track narrower than this cannot hold anything, and one dragged past
    // its neighbour would invert the grid.
    const minimum = 0.04;
    const lowest = origin - (list[index] - minimum) * span;
    const highest = origin + (list[index + 1] - minimum) * span;

    grip.dataset.dragging = 'true';
    grip.setPointerCapture?.(event.pointerId);
    let fraction = list[index];

    const move = (moveEvent) => {
      const at = axis === 'col' ? moveEvent.clientX : moveEvent.clientY;
      const next = Math.max(lowest, Math.min(highest, origin + (at - start)));
      if (axis === 'col') grip.style.left = `${next}px`;
      else grip.style.top = `${next}px`;
      fraction = Math.max(minimum, Math.min(pair - minimum, list[index] + (next - origin) / span));
    };

    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      delete grip.dataset.dragging;

      const next = list.slice();
      next[index] = fraction;
      next[index + 1] = pair - fraction;
      this.update(placement.id, axis === 'col' ? { columns: next } : { rows: next });
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  /**
   * The bullets or numbers down the left of a list, as their own layer.
   *
   * Kept out of the editable text so that what is typed stays one item per
   * line: a bullet that is part of the wording is a bullet the user can
   * delete with a backspace and a number that stops counting when an item is
   * inserted above it.
   */
  buildListMarkers(placement, layout, px, scale) {
    const size = Number(placement.size) || 12;
    const lineHeight = (placement.lineHeight ?? LINE_HEIGHT_RATIO) * size;
    const column = el('div', { class: 'obj-list-markers' });

    for (const [index, row] of layout.rows.entries()) {
      if (!row.marker) continue;
      const mark = el('span', { text: row.marker });
      Object.assign(mark.style, {
        position: 'absolute',
        top: `${px(index * lineHeight)}px`,
        left: '0',
        width: `${px(layout.indent)}px`,
        fontFamily: faceStack(placement.face),
        fontSize: `${px(size)}px`,
        lineHeight: String(placement.lineHeight ?? LINE_HEIGHT_RATIO),
        color: placement.textColor ?? placement.color ?? '#101010',
      });
      column.append(mark);
    }
    return column;
  }

  /** The SVG body of a shape preview. */
  shapeSvg(placement, width, height, toSvg, px = (n) => n) {
    const svg = svgEl('svg', {
      class: 'obj-svg',
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: 'none',
    });
    const color = placement.color ?? this.style.color;
    const stroke = px(Number(placement.strokeWidth) || 2);
    const fill = placement.fill && placement.fill !== 'none' ? placement.fill : 'none';
    const common = { stroke: color, 'stroke-width': stroke, fill, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };

    const point = (p) => ({ x: (p?.x ?? 0) * width, y: (1 - (p?.y ?? 0)) * height });
    const list = (points) =>
      (points ?? []).map((p) => `${(p.x * width).toFixed(2)},${((1 - p.y) * height).toFixed(2)}`).join(' ');

    switch (placement.kind) {
      case 'rect':
      case 'callout':
      case 'stamp':
        svg.append(
          svgEl('rect', {
            x: stroke / 2,
            y: stroke / 2,
            width: Math.max(0, width - stroke),
            height: Math.max(0, height - stroke),
            rx: px(Number(placement.radius) || 0),
            ...common,
          }),
        );
        if (placement.kind === 'callout' && placement.origin) {
          const from = point(placement.origin);
          svg.append(
            svgEl('line', {
              x1: from.x,
              y1: from.y,
              x2: width / 2,
              y2: height / 2,
              stroke: color,
              'stroke-width': stroke,
            }),
          );
        }
        break;

      case 'ellipse':
      case 'circle-around':
        svg.append(
          svgEl('ellipse', {
            cx: width / 2,
            cy: height / 2,
            rx: Math.max(0, width / 2 - stroke / 2),
            ry: Math.max(0, height / 2 - stroke / 2),
            ...common,
            fill: placement.kind === 'circle-around' ? 'none' : fill,
          }),
        );
        break;

      case 'line':
      case 'arrow': {
        const a = point(placement.from ?? { x: 0, y: 1 });
        const b = point(placement.to ?? { x: 1, y: 0 });
        svg.append(svgEl('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: color, 'stroke-width': stroke, 'stroke-linecap': 'round' }));
        if (placement.kind === 'arrow') {
          const angle = Math.atan2(b.y - a.y, b.x - a.x);
          const head = Math.max(stroke * 3.2, 7);
          const spread = 0.42;
          const p1 = `${b.x - head * Math.cos(angle - spread)},${b.y - head * Math.sin(angle - spread)}`;
          const p2 = `${b.x - head * Math.cos(angle + spread)},${b.y - head * Math.sin(angle + spread)}`;
          svg.append(svgEl('polygon', { points: `${b.x},${b.y} ${p1} ${p2}`, fill: color }));
        }
        break;
      }

      case 'polygon':
      case 'cloud':
        svg.append(svgEl('polygon', { points: list(placement.points), ...common }));
        break;

      case 'polyline':
        svg.append(svgEl('polyline', { points: list(placement.points), ...common, fill: 'none' }));
        break;

      case 'ink': {
        for (const strokePoints of placement.strokes ?? []) {
          svg.append(
            svgEl('polyline', {
              points: list(strokePoints),
              fill: 'none',
              stroke: placement.color ?? '#101010',
              'stroke-width': Math.max(1, (placement.inkWidth ?? 0.014) * Math.min(width, height)),
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
            }),
          );
        }
        break;
      }

      // The same baseline arithmetic as `pdf-shapes.js`, expressed as
      // fractions of the line box so the preview and the written page agree.
      // A line box is 1.18 em tall with the baseline 0.22 em up from the
      // bottom, so an underline 0.12 em below the baseline sits at 0.085 of
      // the box and a strike 0.26 em above it at 0.407 — measured from the
      // bottom, hence the subtraction for the screen's downward y.
      case 'underline':
        svg.append(svgEl('line', { x1: 0, y1: height * 0.915, x2: width, y2: height * 0.915, stroke: color, 'stroke-width': Math.max(1, height * 0.055) }));
        break;

      case 'strike':
        svg.append(svgEl('line', { x1: 0, y1: height * 0.593, x2: width, y2: height * 0.593, stroke: color, 'stroke-width': Math.max(1, height * 0.055) }));
        break;

      case 'cross-out':
        svg.append(svgEl('line', { x1: 0, y1: height / 2, x2: width, y2: height / 2, stroke: color, 'stroke-width': Math.max(1, height * 0.1) }));
        break;

      case 'check':
        svg.append(svgEl('polyline', { points: `${width * 0.2},${height * 0.5} ${width * 0.42},${height * 0.74} ${width * 0.82},${height * 0.24}`, fill: 'none', stroke: color, 'stroke-width': Math.max(1.2, Math.min(width, height) * 0.13), 'stroke-linecap': 'round' }));
        break;

      case 'cross':
        svg.append(svgEl('path', { d: `M${width * 0.18},${height * 0.18} L${width * 0.82},${height * 0.82} M${width * 0.82},${height * 0.18} L${width * 0.18},${height * 0.82}`, fill: 'none', stroke: color, 'stroke-width': Math.max(1.2, Math.min(width, height) * 0.13), 'stroke-linecap': 'round' }));
        break;

      case 'dot':
        svg.append(svgEl('circle', { cx: width / 2, cy: height / 2, r: Math.min(width, height) * 0.22, fill: color }));
        break;

      case 'note':
        svg.append(
          svgEl('path', {
            d: `M${width * 0.04},${height * 0.08} h${width * 0.92} v${height * 0.6} h-${width * 0.5} l-${width * 0.18},${height * 0.24} v-${height * 0.24} h-${width * 0.24} z`,
            fill: placement.color ?? '#ffc83d',
            stroke: placement.outline ?? '#8a6100',
            'stroke-width': Math.max(0.5, Math.min(width, height) * 0.06),
            'stroke-linejoin': 'round',
          }),
        );
        break;

      case 'table': {
        const cols = tracks(placement.columns);
        const rows = tracks(placement.rows);
        svg.append(svgEl('rect', { x: 0, y: 0, width, height, fill: placement.fill ?? 'none', stroke: 'none' }));
        if (placement.headerFill && rows.length) {
          svg.append(svgEl('rect', { x: 0, y: 0, width, height: rows[0] * height, fill: placement.headerFill }));
        }
        let x = 0;
        for (const fraction of cols) {
          svg.append(svgEl('line', { x1: x, y1: 0, x2: x, y2: height, stroke: color, 'stroke-width': 1 }));
          x += fraction * width;
        }
        svg.append(svgEl('line', { x1: width, y1: 0, x2: width, y2: height, stroke: color, 'stroke-width': 1 }));
        let y = 0;
        for (const fraction of rows) {
          svg.append(svgEl('line', { x1: 0, y1: y, x2: width, y2: y, stroke: color, 'stroke-width': 1 }));
          y += fraction * height;
        }
        svg.append(svgEl('line', { x1: 0, y1: height, x2: width, y2: height, stroke: color, 'stroke-width': 1 }));
        break;
      }

      default:
        break;
    }

    return this.#addHitAreas(svg, stroke);
  }

  /**
   * Give every drawn shape a fat, invisible copy of itself to be clicked on.
   *
   * An object's element is a rectangle, and most shapes are not. A circle
   * drawn round a paragraph has a bounding box covering the whole paragraph,
   * so while that box took the pointer, nothing underneath it could be
   * selected — draw a few overlapping marks and the older ones become
   * unreachable, which is exactly how it felt.
   *
   * So the box takes no pointer at all and the geometry takes it instead.
   * Hit-testing SVG geometry only counts where it is painted, which means a
   * hollow shape is clickable on its outline and transparent in the middle.
   * The copy exists because a 1pt line is an impossible target: it carries the
   * same path at a generous width, painted in nothing.
   */
  #addHitAreas(svg, stroke) {
    const width = Math.max(14, (Number(stroke) || 1) * 3);
    for (const node of [...svg.children]) {
      const hit = node.cloneNode(false);
      hit.setAttribute('class', 'obj-hit');
      hit.setAttribute('fill', node.getAttribute('fill') === 'none' ? 'none' : 'transparent');
      hit.setAttribute('stroke', 'transparent');
      hit.setAttribute('stroke-width', String(width));
      hit.removeAttribute('stroke-dasharray');
      svg.insertBefore(hit, svg.firstChild);
    }
    return svg;
  }

  // =========================================================================
  // Pointer interaction
  // =========================================================================

  onPagePointerDown(event, pageIndex) {
    if (event.button !== 0) return;
    const spec = MODES[this.mode];
    const overlay = event.currentTarget;

    // A press that landed on an object is that object's business — but only
    // while a pointing tool is live. Now that a shape's ink takes the pointer
    // rather than its bounding box, a press on a drawn line is a perfectly
    // ordinary place to start drawing or erasing, and bailing out here meant
    // neither gesture ever began over existing marks.
    const pointing = spec.gesture === 'select' || spec.gesture === 'pan';
    if (pointing && event.target.closest?.('.obj')) return;

    this.closeFlyout();
    this.hideSelectionPopup();
    this.commitOpenEditor();

    if (spec.gesture === 'select') {
      this.select(this.objectAt(event.clientX, event.clientY));
      return;
    }
    if (spec.gesture === 'pan') {
      this.startPan(event);
      return;
    }
    if (spec.gesture === 'erase') {
      this.startErasing(event, overlay);
      return;
    }

    // Stop the browser moving focus to the page on mouse-down. Without this a
    // box created by this very click is blurred by it a moment later, which
    // commits an empty string over whatever the user was about to type — the
    // text tool appears to do nothing at all.
    //
    // Not for the vertex tools. Calling preventDefault on pointerdown also
    // suppresses the compatibility mouse events the browser would synthesise
    // from it — including dblclick, which is how a polygon is closed. With it
    // on, every vertex was captured and the shape could never be finished.
    if (spec.gesture !== 'points') event.preventDefault();

    const local = localPoint(event, overlay);

    if (spec.gesture === 'click') {
      this.placeAt(pageIndex, local, spec);
      return;
    }
    if (spec.gesture === 'points') {
      this.addPoint(pageIndex, local, spec);
      return;
    }

    this.startBand(event, pageIndex, overlay, spec, local);
  }

  onPageDoubleClick(event, pageIndex) {
    if (MODES[this.mode].gesture === 'points') this.finishPoints();
  }

  /**
   * Rub out whatever the pointer passes over.
   *
   * Everything erased in one sweep is one undo, because one sweep is one
   * action — having to press undo eleven times to recover from a slip is the
   * reason people stop trusting an eraser.
   */
  startErasing(event, overlay) {
    const removed = [];

    const rubOut = (moveEvent) => {
      const id = this.objectAt(moveEvent.clientX, moveEvent.clientY);
      if (!id || removed.includes(id)) return;
      removed.push(id);
      // Taken off the screen at once so the sweep feels immediate; the model
      // catches up in one batch when the pointer is lifted.
      for (const page of this.viewer?.pages ?? []) {
        page.overlay.querySelector(`.obj[data-id="${id}"]`)?.remove();
      }
    };

    const up = () => {
      overlay.removeEventListener('pointermove', rubOut);
      window.removeEventListener('pointerup', up);
      if (!removed.length) return;

      const session = this.session;
      session.batch(() => {
        for (const id of removed) session.remove(id);
      });
      this.selectedId = null;
      this.showObjbar(null);
      this.renderAll();
      this.host.changed?.();
    };

    rubOut(event);
    overlay.addEventListener('pointermove', rubOut);
    window.addEventListener('pointerup', up);
  }

  /** Dragging the page itself, with the pan tool. */
  startPan(event) {
    const scroller = this.nodes.viewerScroll;
    const start = { x: event.clientX, y: event.clientY, left: scroller.scrollLeft, top: scroller.scrollTop };
    const move = (moveEvent) => {
      scroller.scrollLeft = start.left - (moveEvent.clientX - start.x);
      scroller.scrollTop = start.top - (moveEvent.clientY - start.y);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  /**
   * Drag out a new object — a box, a line, a freehand path or a markup run.
   *
   * One routine covers all four because the only thing that differs is what is
   * built from the gesture at the end, which keeps the rubber band, the
   * threshold and the pointer capture in a single place rather than four.
   */
  startBand(event, pageIndex, overlay, spec, origin) {
    const band = el('div', { class: 'drawband' });
    const samples = [origin];
    let moved = false;

    overlay.setPointerCapture?.(event.pointerId);

    const move = (moveEvent) => {
      const point = localPoint(moveEvent, overlay);
      if (!moved && Math.hypot(point.x - origin.x, point.y - origin.y) < DRAG_THRESHOLD) return;
      if (!moved) {
        moved = true;
        overlay.append(band);
      }

      if (spec.gesture === 'path') {
        const last = samples[samples.length - 1];
        if (Math.hypot(point.x - last.x, point.y - last.y) >= INK_SAMPLE_GAP) samples.push(point);
        this.previewInk(band, samples);
        return;
      }

      samples[1] = point;
      const box = boxOf(origin, point);
      Object.assign(band.style, {
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
    };

    const up = (upEvent) => {
      overlay.removeEventListener('pointermove', move);
      overlay.removeEventListener('pointerup', up);
      overlay.removeEventListener('pointercancel', up);
      band.remove();

      const end = localPoint(upEvent, overlay);
      if (!moved) {
        // A press that never moved is a click: place at a sensible size so a
        // tap still does something rather than nothing.
        if (spec.gesture !== 'path') this.placeAt(pageIndex, origin, spec);
        return;
      }
      this.commitBand(pageIndex, spec, { origin, end, samples, overlay });
    };

    overlay.addEventListener('pointermove', move);
    overlay.addEventListener('pointerup', up);
    overlay.addEventListener('pointercancel', up);
  }

  /**
   * Show the stroke while it is being made, not the box around it.
   *
   * A freehand pen that draws a dashed rectangle as you move tells you
   * nothing about the line you are drawing — the mark only appears when the
   * pointer comes up, which reads as the tool having done nothing until then.
   * The preview is padded exactly as `commitBand` pads, so what appears under
   * the pointer is what gets placed.
   */
  previewInk(band, samples) {
    const box = padded(bounds(samples), 4);
    band.dataset.ink = 'true';
    Object.assign(band.style, {
      left: `${box.x}px`,
      top: `${box.y}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
    });

    let svg = band.firstElementChild;
    if (!svg) {
      svg = svgEl('svg', { preserveAspectRatio: 'none' });
      svg.append(svgEl('polyline', { fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      band.append(svg);
    }
    svg.setAttribute('viewBox', `0 0 ${Math.max(1, box.width)} ${Math.max(1, box.height)}`);

    const line = svg.firstElementChild;
    const thickness = MODES[this.mode]?.defaults?.inkWidth ?? 0.014;
    line.setAttribute('stroke', this.style.color ?? '#d92b2b');
    line.setAttribute('stroke-width', String(Math.max(1, thickness * Math.min(box.width, box.height))));
    line.setAttribute(
      'points',
      samples.map((p) => `${(p.x - box.x).toFixed(2)},${(p.y - box.y).toFixed(2)}`).join(' '),
    );
  }

  /** Turn a finished gesture into one or more placements. */
  commitBand(pageIndex, spec, { origin, end, samples, overlay }) {
    const geometry = this.session?.geometryFor(pageIndex);
    if (!geometry) return;
    const scale = this.host.scale?.() ?? 1;

    if (spec.gesture === 'text') {
      this.markupRun(pageIndex, boxOf(origin, end), spec);
      return;
    }

    if (spec.gesture === 'path') {
      const box = padded(bounds(samples), 4);
      const rect = canvasRectToPdf(geometry, scale, box);
      this.place({
        kind: 'ink',
        pageIndex,
        ...rect,
        strokes: [normalisePoints(samples, box)],
        color: this.style.color,
        inkWidth: spec.defaults?.inkWidth ?? 0.014,
      });
      return;
    }

    if (spec.gesture === 'line') {
      const box = padded(boxOf(origin, end), Math.max(6, this.style.strokeWidth * 2));
      const rect = canvasRectToPdf(geometry, scale, box);
      const [from, to] = normalisePoints([origin, end], box);
      this.place({
        kind: spec.kind,
        pageIndex,
        ...rect,
        from,
        to,
        color: this.style.color,
        strokeWidth: this.style.strokeWidth,
      });
      return;
    }

    // Everything else is a box.
    const box = atLeast(boxOf(origin, end), spec.minSize, scale);
    const rect = canvasRectToPdf(geometry, scale, box);
    const added = this.place(this.boxPlacement(spec, pageIndex, rect));
    if (added) this.openForTyping(added, spec);
  }

  /**
   * Put the caret in whatever the new object expects to be typed into.
   *
   * Only the click gesture did this before, so a callout or a text comment —
   * both dragged out — appeared as an empty box with no sign that it wanted
   * words. A table opens on its first cell for the same reason.
   */
  openForTyping(added, spec) {
    if (added.kind === 'table') {
      this.beginCellEdit(added, 0, 0);
      return;
    }
    if (spec.editOnCreate) this.beginTextEdit(added);
  }

  /** The placement a box-shaped tool produces. */
  boxPlacement(spec, pageIndex, rect) {
    const base = {
      kind: spec.kind,
      pageIndex,
      ...rect,
      ...(spec.defaults ?? {}),
    };

    if (spec.kind === 'image' && this.pendingImage) {
      return { ...base, bitmap: this.pendingImage.bitmap };
    }
    if (spec.kind === 'stamp') {
      const stamp = this.pendingStampText ?? STAMPS[0];
      return { ...base, text: stamp.text, color: stamp.color };
    }
    if (spec.kind === 'whiteout') return base;
    if (spec.kind === 'snapshot') {
      this.takeSnapshot(pageIndex, rect);
      return null;
    }
    if (spec.kind === 'crop') {
      this.setCropSelection(pageIndex, rect);
      return null;
    }
    if (spec.kind === 'redact') {
      // Straight to the session: a redaction is not a placement, and the
      // overlay marks below are drawn from `session.redactions` rather than
      // from anything this returns.
      this.host.markRedaction?.(pageIndex, rect);
      return null;
    }
    if (spec.kind === 'field') {
      // Also not a placement: a form field is document structure. The outline
      // on screen is drawn from `session.newFields`.
      this.host.addFormField?.(pageIndex, rect, spec.fieldKind ?? 'text');
      return null;
    }

    // Drawn shapes take the live colour and weight rather than their defaults,
    // so the swatch means what it says.
    return { ...base, color: this.style.color, strokeWidth: this.style.strokeWidth };
  }

  /** Place a fixed-size object at a point. */
  /**
   * Keep a click-placed box on the page it was aimed at.
   *
   * Centring a mark on the pointer means half of it sits left of and above
   * the click, so a signature dropped near an edge used to hang off the page
   * — unreachable to drag, and clipped in the written file. Nudging it back
   * inside is what every editor does and costs nothing when there is room.
   */
  clampToPage(pageIndex, box) {
    const overlay = this.viewer?.overlayFor(pageIndex);
    const maxX = overlay?.clientWidth ?? 0;
    const maxY = overlay?.clientHeight ?? 0;
    if (!(maxX > 0) || !(maxY > 0)) return box;
    return {
      ...box,
      x: Math.max(0, Math.min(box.x, maxX - box.width)),
      y: Math.max(0, Math.min(box.y, maxY - box.height)),
    };
  }

  placeAt(pageIndex, local, spec) {
    const geometry = this.session?.geometryFor(pageIndex);
    if (!geometry) return;
    const scale = this.host.scale?.() ?? 1;

    if (spec.stamp) {
      const stamp = this.pendingStamp;
      if (!stamp) {
        this.host.toast?.(labelFor(['sign.pickFirst', 'Choose a signature first.'], this.t));
        return;
      }
      const height = 48;
      const width = Math.max(40, Math.min(360, height * (stamp.aspect || 3)));
      // Centred on the click, not hung from it. A signature is aimed at a
      // line on the page, so treating the pointer as the top-left corner
      // drops it down and to the right of wherever the user was pointing —
      // by most of its own width, which for a wide signature is a long way.
      const rect = canvasRectToPdf(
        geometry,
        scale,
        this.clampToPage(pageIndex, {
          x: local.x - (width * scale) / 2,
          y: local.y - (height * scale) / 2,
          width: width * scale,
          height: height * scale,
        }),
      );
      this.place(
        stamp.kind === 'ink'
          ? { kind: 'ink', pageIndex, ...rect, strokes: stamp.strokes, color: '#101010', inkWidth: 0.016 }
          : { kind: 'image', pageIndex, ...rect, bitmap: stamp.bitmap },
      );
      return;
    }

    const size = spec.size ?? spec.minSize ?? { width: 120, height: 24 };
    const height = spec.kind === 'text' ? Math.max(size.height, (this.style.size ?? 12) * 1.5) : size.height;

    // A tick, a cross or a dot is aimed at a box on the form, so it belongs
    // under the pointer. Anything that is typed into keeps its top-left
    // corner there instead, because that is where the first character goes.
    const centred = CENTRED_KINDS.has(spec.kind);
    const rect = canvasRectToPdf(
      geometry,
      scale,
      this.clampToPage(pageIndex, {
        x: centred ? local.x - (size.width * scale) / 2 : local.x,
        y: centred ? local.y - (height * scale) / 2 : local.y,
        width: size.width * scale,
        height: height * scale,
      }),
    );

    const placement = this.boxPlacement(spec, pageIndex, rect);
    if (!placement) return;
    if (spec.kind === 'text') placement.text = '';
    if (spec.kind === 'note') placement.color = spec.defaults?.color ?? '#ffc83d';

    const added = this.place(placement);
    if (added) this.openForTyping(added, spec);
  }

  /**
   * Markup over the document's own text.
   *
   * A highlight is not a rectangle the user dragged — it is the words under
   * that rectangle. Snapping to the extracted line boxes is what makes a
   * sloppy drag across three lines produce three tidy marks that sit on the
   * text, which is the whole difference between this and a coloured box.
   */
  async markupRun(pageIndex, band, spec) {
    const geometry = this.session?.geometryFor(pageIndex);
    if (!geometry) return;
    const scale = this.host.scale?.() ?? 1;

    let lines = this.lineCache.get(pageIndex);
    if (!lines) {
      lines = (await this.host.textLines?.(pageIndex)) ?? [];
      this.lineCache.set(pageIndex, lines);
    }

    // Lines the drag passes through, top to bottom.
    //
    // The test is "does the band cross this line at all", not "does it cover
    // a quarter of it": swiping along a line of text is a band a few pixels
    // tall against a line box that may be forty, so a proportional threshold
    // rejects the most ordinary gesture there is.
    // A swipe along a line of text is often exactly horizontal, and that is a
    // band of zero height. Tested literally it overlaps nothing at all, so
    // the mark stops snapping to the words and falls back to following the
    // drag — the steadier the hand, the worse the result. Give the probe a
    // minimum thickness; the mark itself still uses the line's own box.
    const probe = band.height >= 2 ? band : { ...band, y: band.y - 1, height: 2 };

    const crossed = [];
    for (const line of lines) {
      const box = pdfRectToCanvas(geometry, scale, line.rect);
      const overlapX = Math.min(probe.x + probe.width, box.x + box.width) - Math.max(probe.x, box.x);
      const overlapY = Math.min(probe.y + probe.height, box.y + box.height) - Math.max(probe.y, box.y);
      // The line's own metrics ride along with its box. A rule under or
      // through words has to be placed against the baseline and the font
      // size; derived from the box alone it drifts, because the box includes
      // the descender and the leading and those are not the same fraction of
      // every line. Both are PDF points, so the zoom does not enter into it.
      if (overlapX > 1 && overlapY > 0.5) {
        crossed.push({ ...box, fontSize: line.size, baseline: line.size * 0.22 });
      }
    }
    crossed.sort((a, b) => a.y - b.y);

    // Merge fragments that belong to the same line.
    //
    // The extractor splits a line wherever the font or spacing changes, so a
    // two-line paragraph can arrive as eight boxes. Marking each one
    // separately looks the same but leaves eight objects to select, restyle
    // and delete where the user made one mark.
    const rows = [];
    for (const box of crossed) {
      const row = rows[rows.length - 1];
      const sameRow =
        row && Math.min(row.y + row.height, box.y + box.height) - Math.max(row.y, box.y) > box.height * 0.5;
      if (!sameRow) {
        rows.push({ ...box });
        continue;
      }
      const left = Math.min(row.x, box.x);
      const right = Math.max(row.x + row.width, box.x + box.width);
      const top = Math.min(row.y, box.y);
      const bottom = Math.max(row.y + row.height, box.y + box.height);
      row.x = left;
      row.width = right - left;
      row.y = top;
      row.height = bottom - top;
      // A row built from fragments of mixed sizes takes the largest, so the
      // rule clears the tallest words in it rather than cutting through them.
      if ((box.fontSize ?? 0) > (row.fontSize ?? 0)) {
        row.fontSize = box.fontSize;
        row.baseline = box.baseline;
      }
    }
    crossed.length = 0;
    crossed.push(...rows);

    // Shaped like a text selection rather than a rectangle: the first line is
    // marked from where the drag began to its end, the last to where the drag
    // stopped, and anything between them in full. A drag that stays on one
    // line is just that line, clipped to the span.
    const bandEnd = band.x + band.width;
    const hits = crossed.map((box, index) => {
      const boxEnd = box.x + box.width;
      const first = index === 0;
      const last = index === crossed.length - 1;
      const from = first ? Math.max(band.x, box.x) : box.x;
      const to = last ? Math.min(bandEnd, boxEnd) : boxEnd;
      return {
        x: from,
        y: box.y,
        width: Math.max(1, to - from),
        height: box.height,
        fontSize: box.fontSize,
        baseline: box.baseline,
      };
    });

    // No text under the drag — a scan, or an empty area. Mark the band itself
    // rather than doing nothing, and say why it is not snapped.
    if (!hits.length) {
      hits.push(band);
      this.host.toast?.(
        labelFor(['markup.noText', 'No selectable text there, so the mark follows your drag.'], this.t),
      );
    }

    // One drag is one undo, however many lines it crossed.
    const session = this.session;
    let last = null;
    session.batch(() => {
      for (const hit of hits) {
        const rect = canvasRectToPdf(geometry, scale, hit);
        try {
          last = session.place({
            kind: spec.kind,
            pageIndex,
            ...rect,
            ...(spec.defaults ?? {}),
            color: this.style.color,
            // Absent when the drag found no text and marked itself; the
            // drawing routines fall back to box proportions in that case.
            ...(hit.fontSize ? { fontSize: hit.fontSize, baseline: hit.baseline } : {}),
          });
        } catch (err) {
          this.reportPlacementError(err);
        }
      }
    });

    if (!last) return;
    this.selectedId = last.id;
    this.renderPage(pageIndex);
    this.showObjbar(last);
    this.host.changed?.();
    this.syncBars();
    if (!this.pinned && !MODES[this.mode]?.sticky) this.setMode('select');
  }

  /** Vertex-by-vertex shapes: polygon, cloud and connected lines. */
  addPoint(pageIndex, local, spec) {
    if (!this.pendingPoints || this.pendingPoints.pageIndex !== pageIndex) {
      this.finishPoints();
      this.pendingPoints = { pageIndex, points: [], spec };
      // Say how to finish. A tool where every click does something invisible
      // and the shape only appears on a gesture nobody mentioned reads as
      // broken — which is exactly how it was reported.
      this.host.toast?.(
        labelFor(
          ['tool.pointsHint', 'Click each corner, then click the first one again — or press Enter — to finish.'],
          this.t,
        ),
      );
    }

    // Clicking the first corner again closes the shape, which is what every
    // polygon tool does and what a hand reaches for before a double-click.
    const first = this.pendingPoints.points[0];
    if (first && this.pendingPoints.points.length >= 2) {
      if (Math.hypot(local.x - first.x, local.y - first.y) <= CLOSE_RADIUS) {
        this.finishPoints();
        return;
      }
    }

    this.pendingPoints.points.push(local);

    const overlay = this.viewer?.overlayFor(pageIndex);
    if (!overlay) return;
    let marker = overlay.querySelector('.drawband[data-points]');
    if (!marker) {
      marker = el('div', { class: 'drawband', dataset: { points: 'true' } });
      overlay.append(marker);
    }
    const points = this.pendingPoints.points;
    const box = padded(bounds(points), 12);
    marker.dataset.ink = 'true';
    Object.assign(marker.style, {
      left: `${box.x}px`,
      top: `${box.y}px`,
      width: `${box.width}px`,
      height: `${box.height}px`,
    });

    // Draw the edges as they are placed, and mark every corner.
    //
    // Showing only the bounding rectangle is why these tools were reported as
    // not working: each click moved an empty dashed box, so there was no sign
    // that the clicks were connected to anything until the shape was closed.
    // The first corner is drawn larger because clicking it again is what
    // finishes the shape.
    let svg = marker.firstElementChild;
    if (!svg) {
      svg = svgEl('svg', { preserveAspectRatio: 'none' });
      marker.append(svg);
    }
    svg.setAttribute('viewBox', `0 0 ${Math.max(1, box.width)} ${Math.max(1, box.height)}`);
    svg.replaceChildren();

    const at = (p) => ({ x: p.x - box.x, y: p.y - box.y });
    const vertices = points.map(at);
    const colour = this.style.color ?? '#d92b2b';

    svg.append(
      svgEl(this.pendingPoints.spec?.closed ? 'polygon' : 'polyline', {
        points: vertices.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' '),
        fill: 'none',
        stroke: colour,
        'stroke-width': String(Math.max(1, this.style.strokeWidth ?? 2)),
        'stroke-linejoin': 'round',
        'stroke-dasharray': this.pendingPoints.spec?.closed ? '5 4' : 'none',
      }),
    );

    for (const [index, p] of vertices.entries()) {
      svg.append(
        svgEl('circle', {
          cx: p.x.toFixed(2),
          cy: p.y.toFixed(2),
          r: index === 0 ? 5 : 3,
          fill: index === 0 ? '#ffffff' : colour,
          stroke: colour,
          'stroke-width': '2',
        }),
      );
    }
  }

  /** Close an in-progress vertex shape, if there is one worth keeping. */
  finishPoints() {
    const pending = this.pendingPoints;
    this.pendingPoints = null;
    for (const page of this.viewer?.pages ?? []) {
      page.overlay.querySelector('.drawband[data-points]')?.remove();
    }
    if (!pending || pending.points.length < 2) return;

    const geometry = this.session?.geometryFor(pending.pageIndex);
    if (!geometry) return;
    const scale = this.host.scale?.() ?? 1;
    const box = padded(bounds(pending.points), Math.max(6, this.style.strokeWidth * 2));
    const rect = canvasRectToPdf(geometry, scale, box);

    this.place({
      kind: pending.spec.kind,
      pageIndex: pending.pageIndex,
      ...rect,
      ...(pending.spec.defaults ?? {}),
      points: normalisePoints(pending.points, box),
      color: this.style.color,
      strokeWidth: this.style.strokeWidth,
    });
  }

  /** A region of the rendered page, captured as an image placement. */
  takeSnapshot(pageIndex, rect) {
    const page = this.viewer?.pages[pageIndex];
    const geometry = this.session?.geometryFor(pageIndex);
    if (!page || !geometry || !page.canvas.width) {
      this.host.toast?.(labelFor(['snapshot.notReady', 'Let the page finish drawing first.'], this.t));
      return;
    }

    const scale = this.host.scale?.() ?? 1;
    const box = pdfRectToCanvas(geometry, scale, rect);
    const ratio = page.canvas.width / page.viewport.width;

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(box.width * ratio));
    canvas.height = Math.max(1, Math.round(box.height * ratio));
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(
      page.canvas,
      box.x * ratio,
      box.y * ratio,
      canvas.width,
      canvas.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );

    // Hand it straight to the image tool and say so.
    //
    // It used to capture the region, put it in a variable and toast "copied",
    // which from the outside is indistinguishable from the tool doing
    // nothing at all. Now the next drag places what was just captured.
    canvas.toBlob(async (blob) => {
      if (!blob) return;
      await this.host.snapshotTaken?.(blob, canvas);
      await this.setMode('image');
      this.host.toast?.(
        labelFor(['snapshot.taken', 'Snapshot taken — now drag on the page to place it.'], this.t),
      );
    });
  }

  // =========================================================================
  // The picture-comparison mask
  //
  // An overlay rather than anything written into the document: a comparison
  // is a view. It is cleared on any re-render, because the mask was computed
  // against the page as it was and a changed page would show it in the wrong
  // place — stale by a hundred pixels is worse than absent.
  // =========================================================================

  /** Draw a difference mask over one page. */
  showDiffMask(pageIndex, imageData) {
    this.clearDiffMask();

    const overlay = this.viewer?.overlayFor(pageIndex);
    if (!overlay || !imageData) return;

    const canvas = document.createElement('canvas');
    canvas.width = imageData.width;
    canvas.height = imageData.height;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.putImageData(imageData, 0, 0);

    canvas.className = 'diffmask';
    canvas.setAttribute('aria-hidden', 'true');
    overlay.append(canvas);
    this.nodes.diffMask = canvas;
    this.diffMaskPage = pageIndex;
  }

  clearDiffMask() {
    this.nodes.diffMask?.remove();
    this.nodes.diffMask = null;
    this.diffMaskPage = null;
  }

  // =========================================================================
  // Pending form fields
  //
  // Drawn from `session.newFields`, like the redaction marks and for the same
  // reason: a field is written into the document at save time, so an element
  // holding its own copy of the rectangle could drift from what will be
  // written. The outline is the only thing that says a field is there before
  // the page is re-rendered with its real appearance.
  // =========================================================================

  drawFieldOutlines() {
    for (const node of this.nodes.fieldOutlines ?? []) node.remove();
    this.nodes.fieldOutlines = [];

    const fields = this.session?.newFields ?? [];
    if (!fields.length) return;

    const scale = this.host.scale?.() ?? 1;
    for (const field of fields) {
      const overlay = this.viewer?.overlayFor(field.pageIndex);
      const geometry = this.session?.geometryFor(field.pageIndex);
      if (!overlay || !geometry) continue;

      const [x0, y0, x1, y1] = field.rect;
      const box = pdfRectToCanvas(geometry, scale, {
        x: x0,
        y: y0,
        width: x1 - x0,
        height: y1 - y0,
      });

      const label = field.name || field.group || field.kind;
      const outline = el('div', {
        class: 'fieldbox',
        dataset: { field: field.id, kind: field.kind },
        title: label,
        // The press is stopped here rather than on click: the field tools are
        // drag gestures on the overlay beneath, so a click handler would run
        // after a new field had already been started. The same mistake the
        // redaction marks had.
        onpointerdown: (event) => event.stopPropagation(),
      });
      outline.style.left = `${box.x}px`;
      outline.style.top = `${box.y}px`;
      outline.style.width = `${Math.max(2, box.width)}px`;
      outline.style.height = `${Math.max(2, box.height)}px`;

      outline.append(
        el('span', { class: 'fieldbox-tag', text: label }),
        el('button', {
          type: 'button',
          class: 'fieldbox-x',
          'data-action': 'field-remove',
          title: labelFor(['prepare.remove', 'Remove this field'], this.t),
          'aria-label': labelFor(['prepare.remove', 'Remove this field'], this.t),
          onclick: (event) => {
            event.stopPropagation();
            this.host.removeFormField?.(field.id);
          },
        }, ['×']),
      );

      overlay.append(outline);
      this.nodes.fieldOutlines.push(outline);
    }
  }

  // =========================================================================
  // Redaction marks
  //
  // Drawn from `session.redactions` rather than kept as elements of their
  // own, so what is on screen cannot drift from what the save path will
  // remove. Each mark carries a delete button, because a redaction drawn in
  // the wrong place has to be retractable without resorting to undo.
  // =========================================================================

  /** Redraw every mark on every rendered page. */
  drawRedactionMarks() {
    for (const node of this.nodes.redactionMarks ?? []) node.remove();
    this.nodes.redactionMarks = [];

    const areas = this.session?.redactions ?? [];
    if (!areas.length) return;

    const scale = this.host.scale?.() ?? 1;
    for (const area of areas) {
      const overlay = this.viewer?.overlayFor(area.pageIndex);
      const geometry = this.session?.geometryFor(area.pageIndex);
      if (!overlay || !geometry) continue;

      const box = pdfRectToCanvas(geometry, scale, area);
      const mark = el('div', {
        class: 'redactmark',
        dataset: { redaction: area.id },
        title: labelFor(['redact.markTitle', 'Marked for removal'], this.t),

        // The press has to be stopped here, not the click.
        //
        // The redact tool is a drag gesture driven by `pointerdown` on the
        // page overlay, so a `click` handler that calls `stopPropagation`
        // runs long after the gesture has already begun — pressing the
        // retract button both removed one area and marked a new one, leaving
        // the count going up when the user meant it to go down.
        onpointerdown: (event) => event.stopPropagation(),
      });
      mark.style.left = `${box.x}px`;
      mark.style.top = `${box.y}px`;
      mark.style.width = `${Math.max(2, box.width)}px`;
      mark.style.height = `${Math.max(2, box.height)}px`;

      mark.append(
        el('button', {
          type: 'button',
          class: 'redactmark-x',
          'data-action': 'redaction-remove',
          title: labelFor(['redact.unmark', 'Remove this mark'], this.t),
          'aria-label': labelFor(['redact.unmark', 'Remove this mark'], this.t),
          onclick: (event) => {
            event.stopPropagation();
            this.host.unmarkRedaction?.(area.id);
          },
        }, ['×']),
      );

      overlay.append(mark);
      this.nodes.redactionMarks.push(mark);
    }
  }

  // =========================================================================
  // The crop rectangle
  //
  // Not a placement: it never becomes an object in the document, it is an
  // argument to a page command. So it lives here as one value with a marquee
  // over the page, and the panel reads it when the user presses Crop.
  // =========================================================================

  /** Remember what was dragged, draw it, and tell the panel. */
  setCropSelection(pageIndex, rect) {
    this.cropBox = { pageIndex, ...rect };
    this.drawCropBand();
    this.cropWatcher?.();
  }

  /** The rectangle in PDF user space, or null. */
  cropSelection() {
    return this.cropBox ? { ...this.cropBox } : null;
  }

  /** Called whenever the rectangle changes, so the panel can restate it. */
  onCropSelection(callback) {
    this.cropWatcher = callback;
  }

  clearCropSelection() {
    this.cropBox = null;
    this.cropBand?.remove();
    this.cropBand = null;
    this.cropWatcher?.();
  }

  /**
   * Show the rectangle after the drag has ended.
   *
   * Without this the band vanishes on pointer-up, and the user is left
   * looking at the panel being asked to confirm a crop they can no longer
   * see. Positioned in canvas pixels from the stored PDF-space rectangle, so
   * it stays correct across a zoom and a page rotation.
   */
  drawCropBand() {
    this.cropBand?.remove();
    this.cropBand = null;
    if (!this.cropBox) return;

    const overlay = this.viewer?.overlayFor(this.cropBox.pageIndex);
    const geometry = this.session?.geometryFor(this.cropBox.pageIndex);
    if (!overlay || !geometry) return;

    const box = pdfRectToCanvas(geometry, this.host.scale?.() ?? 1, this.cropBox);
    const band = el('div', { class: 'cropband', 'aria-hidden': 'true' });
    band.style.left = `${box.x}px`;
    band.style.top = `${box.y}px`;
    band.style.width = `${Math.max(2, box.width)}px`;
    band.style.height = `${Math.max(2, box.height)}px`;
    overlay.append(band);
    this.cropBand = band;
  }

  // =========================================================================
  // Selection, moving and resizing
  // =========================================================================

  onObjectPointerDown(event, placement) {
    if (event.button !== 0) return;
    const spec = MODES[this.mode];
    const pointing = spec.gesture === 'select' || spec.gesture === 'pan';

    // While a drawing tool is live, a press over an existing object draws on
    // top of it rather than grabbing it — that is what makes it possible to
    // tick a box you have already highlighted.
    //
    // The exception is whatever is currently selected, which is almost always
    // the thing just placed. Keeping that draggable is what allows the normal
    // rhythm of place it, then nudge it onto the line, without having to go
    // back to the strip and return.
    if (!pointing && placement.id !== this.selectedId) return;

    event.stopPropagation();

    // A click on a cell of a table that is already selected opens that cell.
    //
    // Double-click alone was not discoverable: the first cell opens itself
    // when the table is made, so people type into it, press Enter, then click
    // the next cell — and nothing happens. One click on a selected table is
    // what every grid they have used does.
    if (
      pointing &&
      placement.kind === 'table' &&
      placement.id === this.selectedId &&
      !event.target.closest?.('.obj-handle')
    ) {
      const cell = event.target.closest?.('.obj-cell');
      if (cell) {
        const [row, col] = cell.dataset.cell.split(',').map(Number);
        this.beginCellEdit(placement, row, col);
        return;
      }
    }

    this.select(placement.id);

    const handle = event.target.closest?.('.obj-handle');
    const overlay = this.viewer?.overlayFor(placement.pageIndex);
    if (!overlay) return;

    const geometry = this.session.geometryFor(placement.pageIndex);
    const scale = this.host.scale?.() ?? 1;
    const startBox = pdfRectToCanvas(geometry, scale, placement);
    const start = localPoint(event, overlay);
    const node = event.currentTarget;
    let moved = false;

    const move = (moveEvent) => {
      const point = localPoint(moveEvent, overlay);
      const dx = point.x - start.x;
      const dy = point.y - start.y;
      if (!moved && Math.hypot(dx, dy) < 2) return;
      moved = true;

      let box = { ...startBox };
      if (!handle) {
        box.x += dx;
        box.y += dy;
      } else if (handle.dataset.handle === 'p1' || handle.dataset.handle === 'p2') {
        // Endpoint drags move a point inside the box, then re-fit the box
        // around both ends, so a line can be swung without its box lagging.
        this.dragEndpoint(placement, handle.dataset.handle, point, overlay, geometry, scale);
        return;
      } else {
        box = resizeBox(startBox, handle.dataset.handle, dx, dy);
      }

      // The element follows the pointer directly; the model is written on
      // release. A session update per frame would fill the undo stack with
      // one entry per mouse movement.
      node.style.left = `${box.x}px`;
      node.style.top = `${box.y}px`;
      node.style.width = `${Math.max(2, box.width)}px`;
      node.style.height = `${Math.max(2, box.height)}px`;
      this.positionObjbar(node);
      this.dragBox = box;
    };

    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!moved || !this.dragBox) return;
      const rect = canvasRectToPdf(geometry, scale, this.dragBox);
      this.dragBox = null;
      // Dragging a handle is the user saying what size the box should be, so
      // a text object stops sizing itself from then on. Moving it is not:
      // that says where, not how big.
      this.update(placement.id, handle ? { ...rect, autoFit: false } : rect);
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  dragEndpoint(placement, which, point, overlay, geometry, scale) {
    const box = pdfRectToCanvas(geometry, scale, placement);
    const other = which === 'p1' ? placement.to : placement.from;
    const otherPoint = {
      x: box.x + (other?.x ?? 0) * box.width,
      y: box.y + (1 - (other?.y ?? 0)) * box.height,
    };

    const nextBox = padded(bounds([point, otherPoint]), Math.max(6, this.style.strokeWidth * 2));
    const [movedPoint, keptPoint] = normalisePoints([point, otherPoint], nextBox);
    const rect = canvasRectToPdf(geometry, scale, nextBox);

    this.update(placement.id, {
      ...rect,
      from: which === 'p1' ? movedPoint : keptPoint,
      to: which === 'p1' ? keptPoint : movedPoint,
    });
  }

  select(id) {
    if (this.selectedId === id) return;
    this.selectedId = id;
    for (const page of this.viewer?.pages ?? []) {
      for (const node of page.overlay.querySelectorAll('.obj')) {
        const isSelected = node.dataset.id === id;
        node.dataset.selected = String(isSelected);
      }
    }
    // Handles are built with the object, so a newly selected one is redrawn.
    const placement = this.session?.placements.find((p) => p.id === id);
    if (placement) this.renderPage(placement.pageIndex);
    this.showObjbar(placement ?? null);
  }

  deleteSelected() {
    if (!this.selectedId) return;
    const placement = this.session.placements.find((p) => p.id === this.selectedId);
    this.session.remove(this.selectedId);
    this.selectedId = null;
    this.showObjbar(null);
    if (placement) this.renderPage(placement.pageIndex);
    this.host.changed?.();
    this.syncBars();
  }

  applyStyleToSelection(patch) {
    if (!this.selectedId) return;
    this.update(this.selectedId, patch);
  }

  // -------------------------------------------------------------------------
  // The options bar for the selected object
  // -------------------------------------------------------------------------

  showObjbar(placement) {
    const bar = this.nodes.objbar;
    if (!placement) {
      bar.hidden = true;
      return;
    }

    const t = this.t;
    const controls = [];
    const kind = placement.kind;

    const colorful = kind !== 'whiteout' && kind !== 'image' && kind !== 'snapshot';
    if (colorful) {
      controls.push(
        el('input', {
          type: 'color',
          value: placement.color ?? this.style.color,
          'aria-label': labelFor(['tool.colour', 'Colour'], t),
          oninput: (event) => this.update(placement.id, { color: event.target.value }),
        }),
      );
    }

    if (['rect', 'ellipse', 'line', 'arrow', 'polygon', 'polyline', 'cloud', 'callout', 'circle-around'].includes(kind)) {
      const select = el('select', {
        'aria-label': labelFor(['tool.weight', 'Thickness'], t),
        onchange: (event) => this.update(placement.id, { strokeWidth: Number(event.target.value) }),
      });
      for (const weight of WEIGHTS) {
        select.append(el('option', { value: weight, text: `${weight} pt`, selected: Number(placement.strokeWidth) === weight ? true : null }));
      }
      controls.push(select);
    }

    // The formatting people expect on text: family, weight, slant, alignment.
    //
    // Deliberately the short list. The standard-14 faces are what a PDF can
    // carry without embedding a font, so family, bold and italic are not a
    // free-text choice — they pick one of ten real faces, and offering a
    // hundred names that silently fall back to Helvetica would be worse than
    // offering three that are true.
    if (TEXT_KINDS.has(kind)) {
      const current = String(placement.face ?? 'helvetica');
      const family = FAMILY_OF(current);

      const picker = el('select', {
        'aria-label': labelFor(['text.face', 'Font'], t),
        onchange: (event) => this.update(placement.id, { face: faceFor(event.target.value, current) }),
      });
      for (const [value, label] of FAMILIES) {
        picker.append(el('option', { value, text: label, selected: value === family ? true : null }));
      }
      controls.push(picker);

      const toggle = (label, test, apply) =>
        el(
          'button',
          {
            type: 'button',
            class: 'objbar-btn',
            'aria-pressed': String(test),
            title: label,
            'aria-label': label,
            onclick: () => this.update(placement.id, { face: apply }),
          },
          [el('span', { text: label.slice(0, 1) })],
        );

      controls.push(
        toggle(labelFor(['text.bold', 'Bold'], t), isBold(current), toggleWeight(current, 'bold')),
        toggle(labelFor(['text.italic', 'Italic'], t), isItalic(current), toggleWeight(current, 'italic')),
      );

      // Lists, on the kinds whose wording is more than a label. A stamp or a
      // caret is a single phrase, so bulleting it would mean nothing.
      if (['text', 'callout', 'note'].includes(kind)) {
        const listButton = (mode, iconName, label) =>
          el(
            'button',
            {
              type: 'button',
              class: 'objbar-btn',
              'aria-pressed': String(placement.list === mode),
              title: labelFor(label, t),
              'aria-label': labelFor(label, t),
              // Pressing it again turns the list off, which is what a toggle
              // in every editor does and what stops the only way out being
              // undo.
              onclick: () => this.update(placement.id, { list: placement.list === mode ? null : mode }),
            },
            [icon(iconName, { size: 15 })],
          );

        controls.push(
          listButton('bullet', 'listBullet', ['text.listBullet', 'Bulleted list']),
          listButton('number', 'listNumber', ['text.listNumber', 'Numbered list']),
        );
      }

      const align = el('select', {
        'aria-label': labelFor(['text.align', 'Alignment'], t),
        onchange: (event) => this.update(placement.id, { align: event.target.value }),
      });
      for (const [value, label] of [
        ['left', labelFor(['text.alignLeft', 'Left'], t)],
        ['center', labelFor(['text.alignCentre', 'Centre'], t)],
        ['right', labelFor(['text.alignRight', 'Right'], t)],
      ]) {
        align.append(el('option', { value, text: label, selected: (placement.align ?? 'left') === value ? true : null }));
      }
      controls.push(align);
    }

    if (TEXT_KINDS.has(kind)) {
      const size = el('input', {
        type: 'number',
        min: '4',
        max: '96',
        step: '1',
        value: String(Number(placement.size) || 12),
        style: 'width:3.5rem',
        'aria-label': labelFor(['text.size', 'Text size'], t),
        onchange: (event) => this.update(placement.id, { size: Number(event.target.value) }),
      });
      controls.push(size);
    }

    if (kind === 'highlight') {
      const select = el('select', {
        'aria-label': labelFor(['markup.opacity', 'Strength'], t),
        onchange: (event) => this.update(placement.id, { opacity: Number(event.target.value) }),
      });
      for (const value of [0.25, 0.4, 0.6, 0.8]) {
        select.append(el('option', { value, text: `${Math.round(value * 100)}%`, selected: Number(placement.opacity) === value ? true : null }));
      }
      controls.push(select);
    }

    if (kind === 'table') {
      // Row and column operations act on the cell last edited when there is
      // one, so "remove a row" takes out the row being looked at rather than
      // always the last. With nothing chosen it falls back to the end, which
      // is what the add buttons did before and what an empty grid wants.
      const spot = this.lastCell?.id === placement.id ? this.lastCell : null;
      const btn = (label, iconName, axis, delta, at) =>
        el(
          'button',
          {
            type: 'button',
            class: 'objbar-btn',
            title: labelFor(label, t),
            'aria-label': labelFor(label, t),
            onclick: () => this.changeTable(placement, axis, delta, at),
          },
          [icon(iconName, { size: 15 })],
        );

      controls.push(
        btn(['table.addRow', 'Add a row'], 'rowAdd', 'row', 1, spot?.row),
        btn(['table.removeRow', 'Remove a row'], 'rowRemove', 'row', -1, spot?.row),
        btn(['table.addColumn', 'Add a column'], 'colAdd', 'col', 1, spot?.col),
        btn(['table.removeColumn', 'Remove a column'], 'colRemove', 'col', -1, spot?.col),
        el('span', { class: 'objbar-sep' }),
        el(
          'button',
          {
            type: 'button',
            class: 'objbar-btn',
            'aria-pressed': String(Boolean(placement.headerFill)),
            title: labelFor(['table.header', 'Header row'], t),
            'aria-label': labelFor(['table.header', 'Header row'], t),
            onclick: () =>
              this.update(placement.id, {
                headerFill: placement.headerFill ? null : '#eceef2',
              }),
          },
          [el('span', { text: 'H' })],
        ),
      );
    }

    controls.push(el('span', { class: 'objbar-sep' }));
    controls.push(
      el('button', { type: 'button', class: 'objbar-btn', title: labelFor(['action.duplicate', 'Duplicate'], t), onclick: () => this.duplicateSelected() }, [icon('duplicateObj', { size: 15 })]),
      el('button', { type: 'button', class: 'objbar-btn', title: labelFor(['action.delete', 'Delete'], t), onclick: () => this.deleteSelected() }, [icon('trash', { size: 15 })]),
    );

    bar.replaceChildren(...controls);
    bar.hidden = false;

    const node = this.viewer?.overlayFor(placement.pageIndex)?.querySelector(`.obj[data-id="${placement.id}"]`);
    if (node) this.positionObjbar(node);
  }

  positionObjbar(node) {
    const bar = this.nodes.objbar;
    if (bar.hidden) return;
    const stage = this.nodes.stage.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const top = box.top - stage.top - bar.offsetHeight - 8;
    bar.style.top = `${Math.max(4, top < 4 ? box.bottom - stage.top + 8 : top)}px`;
    bar.style.left = `${Math.max(4, Math.min(box.left - stage.left, stage.width - bar.offsetWidth - 4))}px`;
  }

  duplicateSelected() {
    const placement = this.session?.placements.find((p) => p.id === this.selectedId);
    if (!placement) return;
    const copy = { ...placement, x: placement.x + 12, y: placement.y - 12 };
    delete copy.id;
    this.place(copy);
  }

  /**
   * Add or remove one row or one column, keeping each cell's wording.
   *
   * `cells` is a flat array indexed `row * columns + col`, so changing the
   * number of columns re-points every entry after the first row. Adding a
   * column used to leave that array untouched and replace the track list with
   * a plain count, which did two visible things at once: the wording shuffled
   * diagonally through the grid, and every column that had been given its own
   * width snapped back to equal. Both are fixed by remapping the contents
   * cell by cell and rebuilding the tracks rather than discarding them.
   *
   * @param {'row'|'col'} axis
   * @param {1|-1} delta  add or remove
   * @param {number} [at] which index to add after / remove; defaults to last
   */
  changeTable(placement, axis, delta, at) {
    const cols = tracks(placement.columns);
    const rows = tracks(placement.rows);
    const colCount = cols.length;
    const rowCount = rows.length;
    const list = axis === 'col' ? cols : rows;
    const count = list.length;

    // A table needs at least one of each, and there is no sense in a grid so
    // fine that no wording fits in a cell.
    if (delta < 0 && count <= 1) return;
    if (delta > 0 && count >= 32) return;

    const index = Number.isInteger(at) ? Math.max(0, Math.min(at, count - 1)) : count - 1;

    // Rebuild the track list. A new track takes the average of the existing
    // ones so the table keeps its shape; `tracks` renormalises either way.
    const nextList = list.slice();
    if (delta > 0) nextList.splice(index + 1, 0, 1 / count);
    else nextList.splice(index, 1);

    const nextCols = axis === 'col' ? nextList.length : colCount;
    const nextRows = axis === 'row' ? nextList.length : rowCount;

    // Where each cell of the new grid reads from in the old one. A track that
    // has just been inserted reads from nowhere and starts empty.
    const sourceOf = (position) => {
      if (delta > 0) {
        if (position <= index) return position;
        if (position === index + 1) return null;
        return position - 1;
      }
      return position < index ? position : position + 1;
    };

    const values = Array.isArray(placement.cells) ? placement.cells : [];
    const read = (row, col) =>
      row < 0 || col < 0 || row >= rowCount || col >= colCount ? '' : values[row * colCount + col] ?? '';

    const cells = [];
    for (let row = 0; row < nextRows; row += 1) {
      for (let col = 0; col < nextCols; col += 1) {
        const fromRow = axis === 'row' ? sourceOf(row) : row;
        const fromCol = axis === 'col' ? sourceOf(col) : col;
        cells.push(fromRow === null || fromCol === null ? '' : read(fromRow, fromCol));
      }
    }

    this.update(placement.id, {
      columns: axis === 'col' ? nextList : placement.columns,
      rows: axis === 'row' ? nextList : placement.rows,
      cells,
    });
  }

  // -------------------------------------------------------------------------
  // Editing text in place
  // -------------------------------------------------------------------------

  /**
   * Turn a text-bearing object into an editable box on the page.
   *
   * This is the heart of "real time": the words are typed where they will
   * appear, in the face and size they will be written at, rather than into a
   * panel that previews them somewhere else.
   */
  /**
   * Type into a table cell.
   *
   * A table you cannot type in is a picture of a table. This is the same
   * in-place editing the text tool uses, scoped to one cell: Tab commits and
   * steps to the next one, which is the only way filling a grid is bearable.
   */
  beginCellEdit(placement, row, col) {
    const cols = tracks(placement.columns).length;
    const rows = tracks(placement.rows).length;
    if (row < 0 || col < 0 || row >= rows || col >= cols) return;

    // Remembered so the row and column buttons act where the user is working.
    this.lastCell = { id: placement.id, row, col };

    const overlay = this.viewer?.overlayFor(placement.pageIndex);
    const node = overlay?.querySelector(`.obj[data-id="${placement.id}"]`);
    const cell = node?.querySelector(`.obj-cell[data-cell="${row},${col}"]`);
    if (!cell) return;

    this.select(placement.id);
    node.dataset.editing = 'true';
    cell.dataset.editing = 'true';
    cell.setAttribute('contenteditable', 'plaintext-only');
    cell.focus({ preventScroll: true });

    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    const original = Array.isArray(placement.cells) ? placement.cells.slice() : [];
    let next = null;

    const finish = () => {
      cell.removeEventListener('blur', finish);
      cell.removeEventListener('keydown', onKey);
      cell.removeAttribute('contenteditable');
      delete cell.dataset.editing;
      node.dataset.editing = 'false';

      const text = cell.textContent ?? '';
      const index = row * cols + col;
      if ((original[index] ?? '') !== text) {
        // Padded to the full grid, because a short array means "the rest are
        // empty" and writing index 7 of a 3-item array would leave holes.
        const cells = Array.from({ length: rows * cols }, (_, i) => original[i] ?? '');
        cells[index] = text;
        if (!this.update(placement.id, { cells })) {
          // Refused — an unwritable script. Put the cell back to what the
          // model still holds rather than leaving text that will not be saved.
          this.renderPage(placement.pageIndex);
          return;
        }
      }

      if (next) this.beginCellEdit(this.session.placements.find((p) => p.id === placement.id), next.row, next.col);
    };

    const onKey = (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        cell.textContent = original[row * cols + col] ?? '';
        this.commitOpenEditor();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        const flat = row * cols + col + (event.shiftKey ? -1 : 1);
        if (flat >= 0 && flat < rows * cols) {
          next = { row: Math.floor(flat / cols), col: flat % cols };
        }
        cell.blur();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        cell.blur();
      }
    };

    cell.addEventListener('blur', finish, { once: true });
    cell.addEventListener('keydown', onKey);
    this.openEditor = () => {
      cell.removeEventListener('blur', finish);
      finish();
    };
  }

  /**
   * The box a run of text needs, in points.
   *
   * The text tool places words, not a column: a fixed 180pt box meant a short
   * line sat in a wide invisible rectangle and a long one wrapped in the
   * middle of a sentence for no reason the user could see. The box follows
   * the wording instead, stopping at the page edge, which is the point at
   * which wrapping is something the page is doing rather than the tool.
   *
   * Only ever applied while `autoFit` is set, so a box the user has sized by
   * hand is left exactly as they left it.
   */
  textFitBox(placement, text) {
    const size = Number(placement.size) || 12;
    const face = String(placement.face ?? 'helvetica');
    const geometry = this.session?.geometryFor(placement.pageIndex);

    // Room from the box's left edge to the page edge, less a small margin.
    const pageWidth = Number(geometry?.width) || 0;
    const room = pageWidth > 0 ? Math.max(24, pageWidth - placement.x - 12) : Infinity;

    const paragraphs = String(text ?? '').split(NEWLINES);
    const widest = paragraphs.reduce((most, line) => Math.max(most, measure(line, face, size)), 0);

    // A list needs room for its markers as well as its wording, or turning a
    // paragraph into a list would push the text straight out of the box.
    const listKind = placement.list === 'bullet' || placement.list === 'number' ? placement.list : null;
    const indent = listKind ? listLayout(text ?? '', face, size, room, listKind).indent : 0;

    // A trailing allowance so the caret after the last character is inside
    // the box rather than against its edge.
    const width = Math.max(size * 2, Math.min(room, widest + indent + size * 0.6));

    // Wrapping is what decides the height, so it is counted at the width the
    // box has actually ended up with.
    let lines = 0;
    for (const paragraph of paragraphs) {
      lines += paragraph ? wrap(paragraph, face, size, width - indent - size * 0.6).length : 1;
    }
    const height = Math.max(size * LINE_HEIGHT_RATIO, lines * size * LINE_HEIGHT_RATIO);

    return { width, height };
  }

  beginTextEdit(placement) {
    if (!['text', 'callout', 'stamp', 'note', 'caret'].includes(placement.kind)) return;
    const overlay = this.viewer?.overlayFor(placement.pageIndex);
    const node = overlay?.querySelector(`.obj[data-id="${placement.id}"]`);
    const field = node?.querySelector('[data-role="text"]');
    if (!field) return;

    node.dataset.editing = 'true';
    field.setAttribute('contenteditable', 'plaintext-only');

    // `preventScroll` matters: focusing a box near the top of a tall page
    // otherwise scrolls the document, and the user ends up typing somewhere
    // they can no longer see.
    field.focus({ preventScroll: true });

    // Caret to the end, so typing continues rather than overwrites.
    const range = document.createRange();
    range.selectNodeContents(field);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    const finish = () => {
      field.removeEventListener('blur', finish);
      field.removeEventListener('keydown', onKey);
      field.removeEventListener('input', onInput);
      node.dataset.editing = 'false';
      field.removeAttribute('contenteditable');
      const text = field.textContent ?? '';

      // A text box left empty was never an edit — it was a click somewhere the
      // user changed their mind about. Dropping it is what stops a document
      // accumulating invisible empty boxes that still have to be dragged past.
      // Forgetting both halves — the create and the remove — is what makes
      // undo step back to before the click rather than restoring an invisible
      // empty box.
      if (placement.kind === 'text' && !text.trim()) {
        this.discard(placement);
        return;
      }

      if (text === (placement.text ?? '')) return;

      // A text object that has never been resized by hand takes the size of
      // its own wording, so the invisible box is exactly the words and not a
      // fixed column they happen to sit in.
      const fitted =
        placement.kind === 'text' && placement.autoFit !== false ? this.textFitBox(placement, text) : null;

      // A refusal — text in a script the built-in fonts cannot draw — leaves
      // a box that never held anything. Dropping it is the difference between
      // "that cannot be written" and "that cannot be written, and now there
      // is an invisible empty box where you tried".
      const applied = this.update(placement.id, fitted ? { text, ...fitted } : { text });
      if (!applied && placement.kind === 'text' && !(placement.text ?? '').trim()) {
        this.discard(placement);
      }
    };

    const onKey = (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        field.textContent = placement.text ?? '';
        this.commitOpenEditor();
        return;
      }
      // Enter commits a single-line mark; Shift+Enter adds a line, which is
      // the convention every form field on the web already uses. Notes and
      // carets are single-line too — Enter used to insert a newline in them
      // and the wording was never committed at all.
      if (event.key === 'Enter' && !event.shiftKey && placement.kind !== 'callout') {
        event.preventDefault();
        this.commitOpenEditor();
      }
    };

    // Grow the box under the pointer as the words arrive, rather than only on
    // commit. Done to the element rather than to the model: the model is
    // written once when typing finishes, so a sentence is one undo entry and
    // not one per keystroke.
    const onInput = () => {
      if (placement.kind !== 'text' || placement.autoFit === false) return;
      const scale = this.host.scale?.() ?? 1;
      const box = this.textFitBox(placement, field.textContent ?? '');
      node.style.width = `${box.width * scale}px`;
      node.style.height = `${box.height * scale}px`;
      this.positionObjbar(node);
    };
    if (placement.kind === 'text') field.addEventListener('input', onInput);

    field.addEventListener('blur', finish, { once: true });
    field.addEventListener('keydown', onKey);

    // Remembered so the next action can close it deliberately.
    //
    // Relying on `blur` alone is not enough: a press on the page calls
    // preventDefault to stop focus moving — which is what keeps a new text
    // box from blurring itself the instant it is made — and that same call
    // stops an already-open editor losing focus, so its wording was never
    // saved.
    this.openEditor = () => {
      field.removeEventListener('blur', finish);
      finish();
    };
  }

  /** Close whatever is being typed into, keeping what was typed. */
  commitOpenEditor() {
    const commit = this.openEditor;
    if (!commit) return;
    this.openEditor = null;
    commit();
  }

  // -------------------------------------------------------------------------
  // The popup over selected document text
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Editing the document's own words, on the page
  // -------------------------------------------------------------------------

  /**
   * Retype a line of the document where it sits.
   *
   * This was the last thing still done in a side panel: click a line, find a
   * textarea somewhere else, type, press Apply, and watch the page not
   * change. Everything else in this editor is direct, and the one operation
   * people most expect to be direct was not.
   *
   * The line is covered with a box the colour of the paper around it and the
   * words are retyped into that box, in the face and size the file uses. The
   * cover is necessary: the original glyphs are painted into the page canvas
   * and cannot be hidden, so editing on top of them without it shows both at
   * once. Paper and ink colours are sampled from the canvas rather than
   * assumed white-on-black, which is what makes this work on a coloured page.
   */
  async beginLineEdit(pageIndex, line) {
    if (!line) return;

    // A line this release cannot re-encode is refused here, with the reason,
    // rather than opening a box that cannot be committed.
    if (!line.editable) {
      this.host.explainLine?.(line);
      return;
    }

    const overlay = this.viewer?.overlayFor(pageIndex);
    const geometry = this.session?.geometryFor(pageIndex);
    if (!overlay || !geometry) return;

    this.commitOpenEditor();
    this.hideSelectionPopup();

    const scale = this.host.scale?.() ?? 1;
    const box = pdfRectToCanvas(geometry, scale, line.rect);
    const colours = this.sampleColours(pageIndex, box);
    const current = this.session.textEdits?.[pageIndex]?.[line.id] ?? line.text;

    const field = el('div', {
      class: 'line-edit',
      text: current,
      contenteditable: 'plaintext-only',
      spellcheck: 'false',
      // Deliberately not `data-line-id`: the text layer clears everything
      // carrying that attribute whenever a page re-renders, which deleted
      // this box mid-sentence and committed the two letters typed so far.
      dataset: { editingLine: line.id },
    });

    // A little wider than the line: retyped words are usually longer, and a
    // box that stops at the last glyph looks like it has run out of room.
    Object.assign(field.style, {
      left: `${box.x - 2}px`,
      top: `${box.y - 1}px`,
      minWidth: `${Math.max(24, box.width + 6)}px`,
      minHeight: `${box.height + 2}px`,
      background: colours.paper,
      color: colours.ink,
      fontFamily: faceStack(line.font?.face),
      fontSize: `${Math.max(6, (line.size ?? 11) * scale * 0.94)}px`,
      fontWeight: /bold/i.test(line.font?.face ?? '') ? '700' : '400',
      fontStyle: /italic|oblique/i.test(line.font?.face ?? '') ? 'italic' : 'normal',
    });

    // Hide the clickable strip for this line so it cannot be re-opened from
    // underneath the box that is already open on it.
    const strip = overlay.querySelector(`[data-line-id="${line.id}"]`);
    if (strip) strip.hidden = true;

    overlay.append(field);
    field.focus({ preventScroll: true });

    const range = document.createRange();
    range.selectNodeContents(field);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    let cancelled = false;

    const finish = async () => {
      field.removeEventListener('blur', finish);
      field.removeEventListener('keydown', onKey);
      const text = field.textContent ?? '';
      field.remove();
      if (strip) strip.hidden = false;

      if (cancelled || text === current) return;
      await this.host.commitLine?.(pageIndex, line, text);
    };

    const onKey = (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        cancelled = true;
        this.commitOpenEditor();
        return;
      }
      // A PDF line has no wrap, so Enter means "done" rather than "new line".
      if (event.key === 'Enter') {
        event.preventDefault();
        this.commitOpenEditor();
      }
    };

    field.addEventListener('blur', finish, { once: true });
    field.addEventListener('keydown', onKey);
    this.openEditor = () => {
      field.removeEventListener('blur', finish);
      return finish();
    };
  }

  /**
   * The paper and ink colours around a line, read off the rendered page.
   *
   * Assuming black on white is wrong on a shaded table row, a coloured
   * heading band or a dark theme export, and the cover box would then be a
   * white scar across the page. The brightest and darkest pixels in the line
   * box are a good enough stand-in for both, and cost one small read.
   */
  sampleColours(pageIndex, box) {
    const fallback = { paper: '#ffffff', ink: '#111111' };
    const page = this.viewer?.pages[pageIndex];
    if (!page?.canvas?.width) return fallback;

    const ratio = page.canvas.width / page.viewport.width;
    const context = page.canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return fallback;

    const x = Math.max(0, Math.round(box.x * ratio));
    const y = Math.max(0, Math.round(box.y * ratio));
    const width = Math.max(1, Math.min(Math.round(box.width * ratio), page.canvas.width - x));
    const height = Math.max(1, Math.min(Math.round(box.height * ratio), page.canvas.height - y));

    let data;
    try {
      data = context.getImageData(x, y, width, height).data;
    } catch {
      return fallback;
    }

    let lightest = -1;
    let darkest = 1e9;
    let paper = fallback.paper;
    let ink = fallback.ink;

    for (let i = 0; i < data.length; i += 4) {
      const luma = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      if (luma > lightest) {
        lightest = luma;
        paper = `rgb(${data[i]},${data[i + 1]},${data[i + 2]})`;
      }
      if (luma < darkest) {
        darkest = luma;
        ink = `rgb(${data[i]},${data[i + 1]},${data[i + 2]})`;
      }
    }

    // A line of pale text on pale paper gives two near-identical colours;
    // falling back keeps the typed words readable rather than invisible.
    return lightest - darkest < 40 ? { paper, ink: fallback.ink } : { paper, ink };
  }

  /**
   * Show the markup menu against a run of the document's own text.
   *
   * Called by the host when a line is clicked with the select tool active, so
   * the popup appears where Acrobat's does and offers the same first two
   * actions — copy the words, or edit them.
   */
  showSelectionPopup({ pageIndex, line, box }) {
    const t = this.t;
    const popup = this.nodes.selpopup;

    const markup = (mode) =>
      el(
        'button',
        {
          type: 'button',
          class: 'selpopup-btn',
          title: labelFor(MODE_INDEX.get(mode)?.label ?? [mode, mode], t),
          onclick: () => {
            this.hideSelectionPopup();
            const spec = MODES[mode];
            this.markupRun(pageIndex, box, spec);
          },
        },
        [icon(MODE_INDEX.get(mode)?.icon ?? 'highlight', { size: 17 })],
      );

    const row = el('div', { class: 'selpopup-row' }, [
      markup('highlight'),
      markup('underline'),
      markup('strike'),
      el(
        'button',
        {
          type: 'button',
          class: 'selpopup-btn',
          title: labelFor(['tool.note', 'Add a comment'], t),
          onclick: () => {
            this.hideSelectionPopup();
            this.setMode('note');
          },
        },
        [icon('commentPlus', { size: 17 })],
      ),
    ]);

    const item = (iconName, label, onclick) =>
      el('button', { type: 'button', class: 'flyout-item', onclick }, [
        icon(iconName, { size: 16 }),
        el('span', { class: 'flyout-label', text: label }),
      ]);

    popup.replaceChildren(
      row,
      item(
        'copy',
        labelFor(['selection.copy', 'Copy text'], t),
        async () => {
          this.hideSelectionPopup();
          try {
            await navigator.clipboard.writeText(line.text ?? '');
            this.host.toast?.(labelFor(['selection.copied', 'Copied.'], t));
          } catch {
            this.host.toast?.(labelFor(['selection.copyFailed', 'Could not copy.'], t), { error: true });
          }
        },
      ),
      item('edit', labelFor(['selection.edit', 'Edit these words'], t), () => {
        this.hideSelectionPopup();
        this.beginLineEdit(pageIndex, line);
      }),
      item('share', labelFor(['selection.share', 'Share text'], t), async () => {
        this.hideSelectionPopup();
        if (navigator.share) {
          try {
            await navigator.share({ text: line.text ?? '' });
          } catch {
            /* dismissed */
          }
        } else {
          this.host.toast?.(labelFor(['selection.noShare', 'Sharing is not available here.'], t));
        }
      }),
    );

    popup.hidden = false;
    const overlay = this.viewer?.overlayFor(pageIndex);
    const stage = this.nodes.stage.getBoundingClientRect();
    const anchor = overlay?.getBoundingClientRect();
    if (!anchor) return;
    popup.style.left = `${Math.max(4, Math.min(anchor.left - stage.left + box.x, stage.width - popup.offsetWidth - 4))}px`;
    popup.style.top = `${Math.max(4, anchor.top - stage.top + box.y + box.height + 6)}px`;
  }

  hideSelectionPopup() {
    if (this.nodes.selpopup) this.nodes.selpopup.hidden = true;
  }

  // =========================================================================
  // Model writes — the only four places the session is touched
  // =========================================================================

  place(placement) {
    if (!placement || !this.session) return null;
    try {
      const added = this.session.place(placement);
      this.selectedId = added.id;
      this.renderPage(placement.pageIndex);
      this.showObjbar(added);
      this.host.changed?.();
      this.syncBars();
      if (!this.pinned && !MODES[this.mode]?.sticky) this.setMode('select');
      return added;
    } catch (err) {
      this.reportPlacementError(err);
      return null;
    }
  }

  /** @returns {object|null} the updated placement, or null if it was refused */
  update(id, patch) {
    if (!this.session) return null;
    try {
      const entry = this.session.update(id, patch);
      if (entry) {
        this.renderPage(entry.pageIndex);
        this.showObjbar(entry);
        this.host.changed?.();
        this.syncBars();
      }
      return entry;
    } catch (err) {
      this.reportPlacementError(err);
      return null;
    }
  }

  /** Drop a placement without leaving either half of it in the history. */
  discard(placement) {
    this.session?.remove(placement.id);
    this.session?.forgetLast(2);
    if (this.selectedId === placement.id) {
      this.selectedId = null;
      this.showObjbar(null);
    }
    this.renderPage(placement.pageIndex);
    this.syncBars();
  }

  undo() {
    this.#history(() => this.session?.undo());
  }

  redo() {
    this.#history(() => this.session?.redo());
  }

  /**
   * Step the history, and reopen the document if the step moved a page.
   *
   * A placement step only needs the overlays redrawn. A page step changed the
   * document itself, and the renderer is still holding the structure from
   * before — so the host has to hand it a rebuilt file. Counting the
   * operations either side is how that is told apart without the history
   * having to describe itself.
   */
  #history(step) {
    const before = this.session?.pageOps.length ?? 0;
    step();
    const after = this.session?.pageOps.length ?? 0;

    this.selectedId = null;
    this.showObjbar(null);

    if (before !== after) {
      this.host.structureChanged?.();
      return;
    }

    this.renderAll();
    this.host.changed?.();
  }

  /**
   * The document was reopened on a new structure.
   *
   * Everything keyed by page index is dropped: the extracted lines cached for
   * markup belong to pages that may no longer be in the same place.
   */
  structureChanged(viewer) {
    if (viewer) this.viewer = viewer;
    this.selectedId = null;
    this.lineCache.clear();
    this.showObjbar(null);
    this.hideSelectionPopup();
    this.renderAll();
    // The rectangle named a page index, and the pages have just moved. Keeping
    // it would let a second press of Crop apply yesterday's rectangle to
    // whatever page now holds that index.
    this.clearCropSelection();
    // Every thumbnail is of a page that may now be somewhere else, or gone.
    if (this.activePanel === 'pages') this.showPagesPanel();
    this.host.changed?.();
  }

  reportPlacementError(err) {
    if (err instanceof PdfError && err.code === 'unsupported-script') {
      this.host.toast?.(
        this.t('error.script-in-text', {
          script: this.t(`script.${err.script}`),
          characters: (err.characters ?? []).slice(0, 6).join(' '),
        }),
        { error: true },
      );
      return;
    }
    this.host.toast?.(labelFor(['error.place-failed', 'That could not be placed.'], this.t), { error: true });
  }

  // =========================================================================
  // Page commands
  // =========================================================================

  /**
   * The page the reader is looking at.
   *
   * Measured with `getBoundingClientRect` against the scroller rather than
   * with `offsetTop` against `scrollTop`: a page's offset parent is whichever
   * positioned ancestor it happens to have, which is the stage rather than the
   * scroller, so the two numbers are not in the same coordinate space and the
   * rail reports the wrong page as soon as the layout gains a wrapper.
   */
  currentPage() {
    const scroller = this.nodes.viewerScroll;
    if (!scroller || !this.viewer?.pages.length) return 0;

    const view = scroller.getBoundingClientRect();
    const middle = view.top + view.height / 2;
    let best = 0;
    let bestDistance = Infinity;

    for (const page of this.viewer.pages) {
      const box = page.wrapper.getBoundingClientRect();
      // Distance from the viewport's middle to the page, zero while it spans
      // the middle — so a page taller than the window still wins outright.
      const distance = box.top > middle ? box.top - middle : box.bottom < middle ? middle - box.bottom : 0;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = page.index;
      }
    }
    return best;
  }

  goToPage(number) {
    const index = Math.max(1, Math.min(this.viewer?.pages.length ?? 1, Math.round(number))) - 1;
    this.viewer?.scrollTo(index);
    this.syncBars();
  }

  stepPage(delta) {
    this.goToPage(this.currentPage() + 1 + delta);
  }

  zoom(direction) {
    const current = this.host.scale?.() ?? 1;
    const steps = direction > 0 ? ZOOM_STEPS : [...ZOOM_STEPS].reverse();
    const next = steps.find((step) => (direction > 0 ? step > current + 0.001 : step < current - 0.001));
    if (next) this.host.setScale?.(next);
  }

  rotatePage() {
    this.host.pageCommand?.('rotate', this.currentPage());
  }

  insertPage() {
    this.host.pageCommand?.('insert', this.currentPage());
  }

  deletePage() {
    this.host.pageCommand?.('delete', this.currentPage());
  }

  duplicatePage() {
    this.host.pageCommand?.('duplicate', this.currentPage());
  }

  extractPage() {
    this.host.pageCommand?.('extract', this.currentPage());
  }

  // =========================================================================
  // Chrome state
  // =========================================================================

  /** Push the model's state onto the bar, rail and swatch. */
  syncBars() {
    const session = this.session;
    if (this.nodes.undo) this.nodes.undo.disabled = !session?.canUndo;
    if (this.nodes.redo) this.nodes.redo.disabled = !session?.canRedo;
    if (this.nodes.pageCount) {
      this.nodes.pageCount.textContent = `/ ${session?.pageCount ?? 1}`;
    }
    if (this.nodes.pageBox) {
      this.nodes.pageBox.value = String(this.currentPage() + 1);
    }
    if (this.nodes.zoomLabel) {
      this.nodes.zoomLabel.textContent = `${Math.round((this.host.scale?.() ?? 1) * 100)}%`;
    }
    this.refreshThumbs();
  }

  setFileInfo(name, meta) {
    if (this.nodes.fileName) this.nodes.fileName.textContent = name ?? '';
    if (this.nodes.fileMeta) this.nodes.fileMeta.textContent = meta ?? '';
  }

  // -------------------------------------------------------------------------
  // The page panel
  //
  // A column of thumbnails, which is the only place the document's shape is
  // visible as a whole. Everything the rail does to one page can be done here
  // to any page, and the one thing only this panel can do is reorder.
  // -------------------------------------------------------------------------

  /** Build the page panel and put it in the tool column. */
  showPagesPanel() {
    this.showPanel('pages', this.buildPagesPanel());
  }

  buildPagesPanel() {
    const t = this.t;
    const list = el('ol', { class: 'thumb-list', role: 'list' });
    this.nodes.thumbList = list;

    const count = this.session?.pageCount ?? 0;
    for (let index = 0; index < count; index += 1) list.append(this.buildThumb(index));

    // Thumbnails are rendered as they scroll into view. A 200-page document
    // would otherwise rasterise 200 pages the moment the panel opens, which
    // is the same mistake the main viewer already avoids.
    this.#observeThumbs(list);

    // Inserting a blank page and keeping only one page lived on the rail that
    // the toolbar replaced. They belong here anyway: this is the only place
    // the document is visible as a sequence of pages.
    const add = el(
      'button',
      {
        type: 'button',
        class: 'pages-add',
        'data-action': 'page-insert',
        onclick: () => this.host.pageCommand?.('insert', this.currentPage()),
      },
      [
        icon('addPage', { size: 16 }),
        el('span', { text: labelFor(['rail.addPage', 'Add a blank page'], t) }),
      ],
    );

    return el('div', { class: 'pages-panel' }, [
      el('p', { class: 'pages-hint', text: labelFor(['pages.hint', 'Drag a page to move it.'], t) }),
      list,
      add,
    ]);
  }

  buildThumb(index) {
    const t = this.t;
    const current = index === this.currentPage();

    const face = el('button', {
      type: 'button',
      class: 'thumb-face',
      'aria-label': labelFor(['pages.goTo', `Go to page ${index + 1}`], t).replace('{page}', index + 1),
      onclick: () => {
        this.viewer?.scrollTo(index);
        this.refreshThumbs();
      },
    });

    const action = (iconName, label, run, hook) =>
      el(
        'button',
        {
          type: 'button',
          class: 'thumb-act',
          'data-action': hook,
          title: labelFor(label, t),
          'aria-label': labelFor(label, t),
          onclick: (event) => {
            event.stopPropagation();
            run();
          },
        },
        [icon(iconName, { size: 14 })],
      );

    const item = el('li', {
      class: 'thumb',
      dataset: { index: String(index), current: String(current) },
    }, [
      face,
      el('div', { class: 'thumb-bar' }, [
        el('span', { class: 'thumb-num', text: String(index + 1) }),
        action('rotate', ['rail.rotate', 'Rotate page'], () =>
          this.host.pageCommand?.('rotate', index), 'page-rotate',
        ),
        action('duplicate', ['rail.duplicate', 'Duplicate page'], () =>
          this.host.pageCommand?.('duplicate', index), 'page-duplicate',
        ),
        action('extract', ['rail.extract', 'Keep only this page'], () =>
          this.host.pageCommand?.('extract', index), 'page-extract',
        ),
        action('deletePage', ['rail.deletePage', 'Delete page'], () =>
          this.host.pageCommand?.('delete', index), 'page-delete',
        ),
      ]),
    ]);

    face.addEventListener('pointerdown', (event) => this.#startThumbDrag(event, item, index));
    return item;
  }

  #observeThumbs(list) {
    this.thumbObserver?.disconnect();

    const draw = async (item) => {
      if (item.dataset.drawn === 'true') return;
      item.dataset.drawn = 'true';
      const index = Number(item.dataset.index);
      const canvas = await this.viewer?.thumbnail(index, 150);
      // The panel may have been rebuilt while this was rasterising.
      if (!canvas || !item.isConnected) return;
      canvas.className = 'thumb-canvas';
      item.querySelector('.thumb-face')?.replaceChildren(canvas);
    };

    if (!('IntersectionObserver' in window)) {
      for (const item of list.querySelectorAll('.thumb')) draw(item);
      return;
    }

    this.thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) draw(entry.target);
        }
      },
      // The viewport, because the list itself no longer scrolls — the panel
      // column around it does, and naming the wrong root means every
      // thumbnail counts as visible at once.
      { rootMargin: '200px 0px' },
    );
    for (const item of list.querySelectorAll('.thumb')) this.thumbObserver.observe(item);
  }

  /** Mark which thumbnail is the page being read. */
  refreshThumbs() {
    const list = this.nodes.thumbList;
    if (!list?.isConnected) return;
    const current = this.currentPage();
    for (const item of list.querySelectorAll('.thumb')) {
      item.dataset.current = String(Number(item.dataset.index) === current);
    }
  }

  /**
   * Drag a thumbnail to a new position.
   *
   * Pointer events rather than HTML drag-and-drop: the same gesture then works
   * with a finger, and the panel is as likely to be used on a phone as the
   * page is. The drop line is drawn between items rather than on them, because
   * "between page 2 and page 3" is the thing being chosen.
   */
  #startThumbDrag(event, item, index) {
    if (event.button !== 0) return;
    const list = this.nodes.thumbList;
    if (!list || (this.session?.pageCount ?? 0) < 2) return;

    const startY = event.clientY;
    let dragging = false;
    let target = index;

    const line = el('div', { class: 'thumb-drop' });

    const move = (moveEvent) => {
      if (!dragging) {
        if (Math.abs(moveEvent.clientY - startY) < DRAG_THRESHOLD) return;
        dragging = true;
        item.dataset.dragging = 'true';
        list.append(line);
      }

      target = this.#dropIndexAt(moveEvent.clientY, list);
      const items = [...list.querySelectorAll('.thumb')];
      const anchor = items[target];
      const box = (anchor ?? items[items.length - 1]).getBoundingClientRect();
      const listBox = list.getBoundingClientRect();
      line.style.top = `${(anchor ? box.top : box.bottom) - listBox.top + list.scrollTop}px`;
    };

    const up = async () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      line.remove();
      if (!dragging) return;
      delete item.dataset.dragging;

      // `target` is where the page should land once it has been lifted out,
      // so a move further down the list shifts by one.
      const to = target > index ? target - 1 : target;
      if (to === index) return;

      const order = [...Array(this.session.pageCount).keys()];
      order.splice(index, 1);
      order.splice(to, 0, index);
      await this.host.pageCommand?.('reorder', to, { order });
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  /** The gap the pointer is nearest, as an index into the list. */
  #dropIndexAt(clientY, list) {
    const items = [...list.querySelectorAll('.thumb')];
    for (let i = 0; i < items.length; i += 1) {
      const box = items[i].getBoundingClientRect();
      if (clientY < box.top + box.height / 2) return i;
    }
    return items.length;
  }

  /** Host-owned side panels are shown inside the catalogue column. */
  showPanel(id, element) {
    if (!element) return;
    this.togglePanel(true);
    this.activePanel = id;
    this.nodes.panelBody.replaceChildren(element);

    const row = MORE_MENU.find((entry) => entry.panel === id);
    this.nodes.panelTitle.textContent = row
      ? labelFor(row.label, this.t)
      : labelFor(['nav.allTools', 'Tools'], this.t);
  }

  /** Put the column away. There is nothing behind it any more. */
  closePanel() {
    this.activePanel = null;
    this.nodes.panelBody.replaceChildren();
    this.togglePanel(false);
  }

  // =========================================================================
  // Keyboard
  // =========================================================================

  onKeyDown(event) {
    if (this.nodes.shell?.hidden) return;
    const target = event.target;
    const typing =
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

    const meta = event.ctrlKey || event.metaKey;

    if (meta && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (meta && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      this.redo();
      return;
    }
    if (meta && event.key.toLowerCase() === 's') {
      event.preventDefault();
      this.host.save?.();
      return;
    }

    if (typing) return;

    if (event.key === 'Escape') {
      this.closeFlyout();
      this.finishPoints();
      this.hideSelectionPopup();
      this.select(null);
      // Back to the arrow. Escape that only deselects leaves a drawing tool
      // live, so the next click draws again when what was wanted was to pick
      // something up — and the way back to Select is not obvious.
      if (MODES[this.mode].gesture !== 'select') this.setMode('select');
      return;
    }

    if ((event.key === 'Delete' || event.key === 'Backspace') && this.selectedId) {
      event.preventDefault();
      this.deleteSelected();
      return;
    }

    if (event.key === 'Enter' && MODES[this.mode].gesture === 'points') {
      event.preventDefault();
      this.finishPoints();
      return;
    }

    // Arrow keys nudge the selection: one point, or ten with shift. This is
    // the only way to place something precisely with a trackpad.
    if (this.selectedId && event.key.startsWith('Arrow')) {
      const placement = this.session?.placements.find((p) => p.id === this.selectedId);
      if (!placement) return;
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const dx = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
      const dy = event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0;
      this.update(this.selectedId, { x: placement.x + dx, y: placement.y + dy });
      return;
    }

    if (!meta && !event.altKey) {
      const mode = SHORTCUTS.get(event.key.toLowerCase());
      if (mode) {
        event.preventDefault();
        this.setMode(mode);
      }
    }
  }

  onDocumentPointerDown(event) {
    if (!this.openFlyout) return;
    if (this.nodes.flyout.contains(event.target) || this.openFlyout.contains(event.target)) return;
    this.closeFlyout();
  }
}

// ===========================================================================
// Geometry helpers
// ===========================================================================

/** Pointer position relative to an element, in CSS pixels. */
function localPoint(event, element) {
  const rect = element.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

/** The box two points describe, whichever order they came in. */
function boxOf(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

/** The bounding box of a list of points. */
function bounds(points) {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(1, Math.max(...xs) - Math.min(...xs)),
    height: Math.max(1, Math.max(...ys) - Math.min(...ys)),
  };
}

/** Grow a box on every side, so a stroke is not clipped by its own bounds. */
function padded(box, amount) {
  return {
    x: box.x - amount,
    y: box.y - amount,
    width: box.width + amount * 2,
    height: box.height + amount * 2,
  };
}

/** Enforce a tool's minimum size, measured in points at the current zoom. */
function atLeast(box, minimum, scale) {
  if (!minimum) return box;
  return {
    x: box.x,
    y: box.y,
    width: Math.max(box.width, minimum.width * scale),
    height: Math.max(box.height, minimum.height * scale),
  };
}

/**
 * Canvas points -> 0..1 of a box, y flipped to point up.
 *
 * The flip lives here and nowhere else. `pdf-shapes.js` draws in PDF space
 * where y rises, the browser hands over coordinates where y falls, and a
 * second flip anywhere else in the chain puts every polygon upside down.
 */
function normalisePoints(points, box) {
  return points.map((point) => ({
    x: box.width ? (point.x - box.x) / box.width : 0,
    y: box.height ? 1 - (point.y - box.y) / box.height : 0,
  }));
}

/** A resized box, given which corner is being dragged. */
function resizeBox(box, handle, dx, dy) {
  const next = { ...box };
  if (handle.includes('w')) {
    next.x = box.x + dx;
    next.width = box.width - dx;
  }
  if (handle.includes('e')) next.width = box.width + dx;
  if (handle.includes('n')) {
    next.y = box.y + dy;
    next.height = box.height - dy;
  }
  if (handle.includes('s')) next.height = box.height + dy;

  // A box dragged through itself flips rather than inverting, which is what
  // every drawing tool does and what stops a negative width reaching the model.
  if (next.width < 0) {
    next.x += next.width;
    next.width = Math.abs(next.width);
  }
  if (next.height < 0) {
    next.y += next.height;
    next.height = Math.abs(next.height);
  }
  next.width = Math.max(4, next.width);
  next.height = Math.max(4, next.height);
  return next;
}

/** Track fractions, matching what `pdf-shapes.js` will draw. */
function tracks(value) {
  if (typeof value === 'number' && value > 0) {
    const count = Math.min(64, Math.round(value));
    return Array.from({ length: count }, () => 1 / count);
  }
  const list = (Array.isArray(value) ? value : []).map(Number).filter((n) => n > 0);
  if (!list.length) return [0.5, 0.5];
  const total = list.reduce((sum, n) => sum + n, 0);
  return list.map((n) => n / total);
}

/** Kinds whose wording can be formatted. */
const TEXT_KINDS = new Set(['text', 'callout', 'stamp', 'table', 'note', 'caret']);

/** Paragraph breaks, in either convention. */
const NEWLINES = /\r\n|[\r\n]/;

/** Click-placed marks that sit under the pointer rather than hanging from it. */
const CENTRED_KINDS = new Set(['check', 'cross', 'dot']);

/** The three families the standard-14 set actually provides. */
const FAMILIES = [
  ['helvetica', 'Helvetica'],
  ['times', 'Times'],
  ['courier', 'Courier'],
];

const FAMILY_OF = (face) => (face.startsWith('times') ? 'times' : face.startsWith('courier') ? 'courier' : 'helvetica');
const isBold = (face) => face.includes('bold');
const isItalic = (face) => face.includes('italic') || face.includes('oblique');

/**
 * Build a face name from a family, a weight and a slant.
 *
 * Helvetica and Courier call their slanted cuts "oblique" and Times calls its
 * "italic"; there is no Courier-BoldOblique in the standard set under any
 * other spelling. Assembling the name here rather than at each call site is
 * what keeps a bold Times from asking for a face that does not exist.
 */
function buildFace(family, bold, italic) {
  const slant = family === 'times' ? 'italic' : 'oblique';
  if (family === 'times') {
    if (bold && italic) return 'times-bold-italic';
    if (bold) return 'times-bold';
    if (italic) return 'times-italic';
    return 'times';
  }
  if (bold && italic) return `${family}-bold-${slant}`;
  if (bold) return `${family}-bold`;
  if (italic) return `${family}-${slant}`;
  return family;
}

/** Keep the weight and slant, change the family. */
const faceFor = (family, current) => buildFace(family, isBold(current), isItalic(current));

/** Flip one of the two switches, keeping everything else. */
function toggleWeight(current, which) {
  const family = FAMILY_OF(current);
  const bold = which === 'bold' ? !isBold(current) : isBold(current);
  const italic = which === 'italic' ? !isItalic(current) : isItalic(current);
  return buildFace(family, bold, italic);
}

/** A CSS stack approximating a standard-14 face, for the in-place preview. */
function faceStack(face) {
  if (!face) return 'Helvetica, Arial, sans-serif';
  if (face.startsWith('times')) return 'Times New Roman, Times, serif';
  if (face.startsWith('courier')) return 'Courier New, Courier, monospace';
  if (face === 'symbol' || face === 'zapfdingbats') return 'serif';
  return 'Helvetica, Arial, sans-serif';
}

/** Draw a stored bitmap into an object's canvas. */
function paintBitmap(canvas, bitmap) {
  if (!bitmap) return;
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d');
  if (!context) return;
  if (bitmap.data) {
    context.putImageData(new ImageData(new Uint8ClampedArray(bitmap.data), bitmap.width, bitmap.height), 0, 0);
  } else if (bitmap instanceof HTMLCanvasElement || bitmap instanceof ImageBitmap) {
    context.drawImage(bitmap, 0, 0);
  }
}

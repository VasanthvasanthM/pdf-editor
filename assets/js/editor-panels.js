/**
 * The side panels for the document-wide tools.
 *
 * ## Why these are not in editor-ui.js
 *
 * `editor-ui.js` owns the editing surface: the toolbar, the live object
 * layer, selection, handles, every gesture. These five panels own none of
 * that. They are forms that read a spec, let the user change it, and hand it
 * back — page numbers, watermark, crop, split, export as images, repair.
 * Putting them in the shell would add a thousand lines to a file that is
 * already the largest here, in service of code that never touches a
 * placement.
 *
 * ## The one rule they all follow
 *
 * **Nothing in here mutates the session.** Every panel calls back through
 * `host`, so the undo stack, the autosave and the live preview stay in one
 * place. A panel that wrote to `session.decorations` directly would work
 * perfectly and silently break undo, which is the kind of bug that is found
 * three features later.
 *
 * ## Why the previews are live rather than behind an Apply button
 *
 * This is the point of the rebuild (see `docs/ACROBAT-REBUILD-PLAN.md`): the
 * page is the interface. A watermark whose opacity can only be judged after
 * pressing Apply, looking, pressing Undo and pressing Apply again is a
 * settings dialogue, not an editor. So the controls are debounced and write
 * through on change — which is affordable because `previewBytes()` rebuilds
 * from the original and the renderer reopens on the result.
 */

import {
  NUMBER_POSITIONS,
  NUMBER_STYLES,
  NUMBER_PATTERNS,
  WATERMARK_LAYOUTS,
  NUMBER_DEFAULTS,
  WATERMARK_DEFAULTS,
  numberingPlan,
  fillPattern,
} from './pdf-decorate.js';
import { RASTER_DPI, RASTER_FORMATS, rasterEstimate } from './pdf-raster.js';
import { FACES } from './pdf-fonts.js';
import { labelFor } from './editor-tools.js';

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

/** A labelled control, which is the shape of nearly every row below. */
function field(labelText, control, hint) {
  return el('div', { class: 'mt-3' }, [
    el('label', { class: 'label', for: control.id || null, text: labelText }),
    control,
    hint ? el('p', { class: 'hint mt-1', text: hint }) : null,
  ]);
}

function card(titleText, children) {
  return el('div', { class: 'card card-pad' }, [
    el('h2', { class: 'text-sm font-semibold', text: titleText }),
    ...[].concat(children),
  ]);
}

function select(id, options, value, onChange) {
  const node = el('select', { id, class: 'select mt-1', onchange: (e) => onChange(e.target.value) });
  for (const option of options) {
    node.append(
      el('option', { value: option.value, text: option.label, selected: option.value === value || null }),
    );
  }
  node.value = value;
  return node;
}

/**
 * Debounce a write-through.
 *
 * Dragging an opacity slider fires on every pixel, and each write rebuilds
 * the document and reopens the renderer. Without this the tab is doing fifty
 * full rewrites a second and the slider stops tracking the finger.
 */
function debounce(fn, delay = 220) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delay);
  };
}

/** Faces offered where a decoration needs one. */
function faceOptions() {
  return Object.entries(FACES).map(([value, face]) => ({ value, label: face.label }));
}

/** A 1-based page range control, used by three of the panels. */
function rangeRow(t, state, pageCount, onChange) {
  const from = el('input', {
    type: 'number',
    class: 'input mt-1',
    min: '1',
    max: String(pageCount),
    value: String(state.from ?? 1),
    oninput: () => onChange({ from: clampPage(from.value, pageCount), to: clampPage(to.value, pageCount) }),
  });
  const to = el('input', {
    type: 'number',
    class: 'input mt-1',
    min: '1',
    max: String(pageCount),
    value: String(state.to ?? pageCount),
    oninput: () => onChange({ from: clampPage(from.value, pageCount), to: clampPage(to.value, pageCount) }),
  });

  return el('div', { class: 'mt-3 grid grid-cols-2 gap-3' }, [
    el('div', {}, [el('label', { class: 'label', text: labelFor(['range.from', 'From page'], t) }), from]),
    el('div', {}, [el('label', { class: 'label', text: labelFor(['range.to', 'To page'], t) }), to]),
  ]);
}

function clampPage(value, pageCount) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(pageCount, n));
}

// ===========================================================================
// Page numbers
// ===========================================================================

export function buildNumberPanel({ t, session, host }) {
  const pageCount = session?.pageCount ?? 1;
  const state = { ...NUMBER_DEFAULTS, ...(session?.decorations?.numbering ?? {}) };
  if (state.to === null || state.to === undefined) state.to = pageCount;

  const sample = el('p', { class: 'hint mt-1' });
  const push = debounce(() => host.setDecoration?.('numbering', state));

  const update = (patch) => {
    Object.assign(state, patch);
    refreshSample();
    push();
  };

  function refreshSample() {
    // What the first numbered page will actually say. Pattern fields are the
    // one control people get wrong — "{n} of {total}" typed as "n of total"
    // produces a page numbered "n of total" on all forty pages — and showing
    // the result is cheaper than explaining the syntax.
    const plan = numberingPlan(state, pageCount);
    const first = plan.values().next().value;
    sample.textContent = first
      ? labelFor(['number.sample', 'First numbered page will read: {text}'], t, {
          text: fillPattern(state.pattern, { ...first, style: state.style }),
        }).replace('{text}', fillPattern(state.pattern, { ...first, style: state.style }))
      : labelFor(['number.sampleNone', 'That range covers no pages.'], t);
  }

  const patternInput = el('input', {
    type: 'text',
    id: 'num-pattern',
    class: 'input mt-1',
    maxlength: '60',
    value: state.pattern,
    oninput: (e) => update({ pattern: e.target.value }),
  });

  const presets = el(
    'div',
    { class: 'mt-2 flex flex-wrap gap-1.5' },
    NUMBER_PATTERNS.map((pattern) =>
      el('button', {
        type: 'button',
        class: 'chip',
        text: pattern,
        onclick: () => {
          patternInput.value = pattern;
          update({ pattern });
        },
      }),
    ),
  );

  // A 3x2 grid of positions, drawn as a page. A dropdown reading
  // "bottom-center" is a list of words; this is the thing being chosen.
  const positionGrid = el(
    'div',
    { class: 'mt-1 grid grid-cols-3 gap-1', role: 'radiogroup' },
    NUMBER_POSITIONS.map((position) =>
      el('button', {
        type: 'button',
        class: 'posbtn',
        role: 'radio',
        'aria-checked': String(position === state.position),
        'aria-label': labelFor([`position.${position}`, position.replace('-', ' ')], t),
        title: labelFor([`position.${position}`, position.replace('-', ' ')], t),
        dataset: { position },
        onclick: (event) => {
          for (const sibling of positionGrid.children) sibling.setAttribute('aria-checked', 'false');
          event.currentTarget.setAttribute('aria-checked', 'true');
          update({ position });
        },
      }, [el('span', { class: 'posdot' })]),
    ),
  );

  const sizeValue = el('span', { class: 'font-mono', text: `${state.size} pt` });
  const sizeInput = el('input', {
    type: 'range',
    id: 'num-size',
    class: 'mt-2 w-full accent-indigo-600',
    min: '6',
    max: '36',
    step: '1',
    value: String(state.size),
    oninput: (e) => {
      sizeValue.textContent = `${e.target.value} pt`;
      update({ size: Number(e.target.value) });
    },
  });

  refreshSample();

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['number.heading', 'Page numbers'], t), [
      field(labelFor(['number.pattern', 'What each number says'], t), patternInput),
      presets,
      sample,
      field(
        labelFor(['number.style', 'Numbering'], t),
        select(
          'num-style',
          NUMBER_STYLES.map((value) => ({
            value,
            label: labelFor([`numberStyle.${value}`, value], t),
          })),
          state.style,
          (value) => update({ style: value }),
        ),
      ),
      field(labelFor(['number.position', 'Position'], t), positionGrid),
      el('div', { class: 'mt-3 grid gap-3 sm:grid-cols-2' }, [
        el('div', {}, [
          el('label', { class: 'label', for: 'num-face', text: labelFor(['number.face', 'Typeface'], t) }),
          select('num-face', faceOptions(), state.face, (value) => update({ face: value })),
        ]),
        el('div', {}, [
          el('label', { class: 'label', for: 'num-color', text: labelFor(['number.color', 'Colour'], t) }),
          el('input', {
            id: 'num-color',
            type: 'color',
            class: 'mt-1 h-11 w-full cursor-pointer rounded-xl border border-ink-300 bg-white p-1 dark:border-ink-700 dark:bg-ink-900',
            value: state.color,
            oninput: (e) => update({ color: e.target.value }),
          }),
        ]),
      ]),
      el('label', { class: 'label mt-3', for: 'num-size' }, [
        el('span', { text: labelFor(['number.size', 'Size'], t) }),
        sizeValue,
      ]),
      sizeInput,
      field(
        labelFor(['number.margin', 'Distance from the edge'], t),
        el('input', {
          id: 'num-margin',
          type: 'number',
          class: 'input mt-1',
          min: '0',
          max: '200',
          value: String(state.margin),
          oninput: (e) => update({ margin: Number(e.target.value) }),
        }),
        labelFor(['number.marginHint', 'In points. 28 is about 1 cm.'], t),
      ),
    ]),

    card(labelFor(['number.whichPages', 'Which pages'], t), [
      rangeRow(t, state, pageCount, (patch) => update(patch)),
      field(
        labelFor(['number.startAt', 'Start counting at'], t),
        el('input', {
          id: 'num-start',
          type: 'number',
          class: 'input mt-1',
          min: '0',
          value: String(state.startAt),
          oninput: (e) => update({ startAt: Number(e.target.value) }),
        }),
        labelFor(
          ['number.startAtHint', 'So a report whose cover is unnumbered can still begin at 1.'],
          t,
        ),
      ),
      el('label', { class: 'mt-3 flex min-h-[2.75rem] cursor-pointer items-start gap-2 text-sm' }, [
        el('input', {
          type: 'checkbox',
          class: 'mt-1 h-4 w-4 rounded border-ink-300 text-indigo-600 focus:ring-indigo-500',
          checked: state.totalIsNumbered || null,
          onchange: (e) => update({ totalIsNumbered: e.target.checked }),
        }),
        el('span', {}, [
          el('span', {
            class: 'font-medium',
            text: labelFor(['number.totalNumbered', 'Count only numbered pages in {total}'], t),
          }),
          el('span', {
            class: 'hint block',
            text: labelFor(
              ['number.totalNumberedHint', 'Otherwise {total} is every page in the document.'],
              t,
            ),
          }),
        ]),
      ]),
    ]),

    el('div', { class: 'flex gap-2' }, [
      el('button', {
        type: 'button',
        class: 'btn-secondary flex-1',
        'data-action': 'numbers-remove',
        text: labelFor(['number.remove', 'Remove numbers'], t),
        onclick: () => host.setDecoration?.('numbering', null),
      }),
    ]),
  ]);
}

// ===========================================================================
// Watermark
// ===========================================================================

export function buildWatermarkPanel({ t, session, host }) {
  const pageCount = session?.pageCount ?? 1;
  const stored = session?.decorations?.watermark ?? {};
  const state = { ...WATERMARK_DEFAULTS, ...stored };
  if (state.to === null || state.to === undefined) state.to = pageCount;

  const push = debounce(() => host.setDecoration?.('watermark', state));
  const update = (patch) => {
    Object.assign(state, patch);
    push();
  };

  const opacityValue = el('span', {
    class: 'font-mono',
    text: `${Math.round(state.opacity * 100)}%`,
  });

  const imageNote = el('p', { class: 'hint mt-1' });
  function refreshImageNote() {
    imageNote.textContent = state.image
      ? labelFor(['watermark.imageSet', 'Using an image. The text above is ignored.'], t)
      : '';
  }
  refreshImageNote();

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['watermark.heading', 'Watermark'], t), [
      field(
        labelFor(['watermark.text', 'Text'], t),
        el('input', {
          id: 'wm-text',
          type: 'text',
          class: 'input mt-1',
          maxlength: '80',
          value: state.text,
          oninput: (e) => update({ text: e.target.value }),
        }),
      ),
      imageNote,
      field(
        labelFor(['watermark.layout', 'Arrangement'], t),
        select(
          'wm-layout',
          WATERMARK_LAYOUTS.map((value) => ({
            value,
            label: labelFor([`watermarkLayout.${value}`, value], t),
          })),
          state.layout,
          (value) => update({ layout: value }),
        ),
      ),
      el('div', { class: 'mt-3 grid gap-3 sm:grid-cols-2' }, [
        el('div', {}, [
          el('label', { class: 'label', for: 'wm-face', text: labelFor(['watermark.face', 'Typeface'], t) }),
          select('wm-face', faceOptions(), state.face, (value) => update({ face: value })),
        ]),
        el('div', {}, [
          el('label', { class: 'label', for: 'wm-color', text: labelFor(['watermark.color', 'Colour'], t) }),
          el('input', {
            id: 'wm-color',
            type: 'color',
            class: 'mt-1 h-11 w-full cursor-pointer rounded-xl border border-ink-300 bg-white p-1 dark:border-ink-700 dark:bg-ink-900',
            value: state.color,
            oninput: (e) => update({ color: e.target.value }),
          }),
        ]),
      ]),
      el('label', { class: 'label mt-3', for: 'wm-opacity' }, [
        el('span', { text: labelFor(['watermark.opacity', 'Opacity'], t) }),
        opacityValue,
      ]),
      el('input', {
        id: 'wm-opacity',
        type: 'range',
        class: 'mt-2 w-full accent-indigo-600',
        min: '5',
        max: '100',
        step: '5',
        value: String(Math.round(state.opacity * 100)),
        oninput: (e) => {
          opacityValue.textContent = `${e.target.value}%`;
          update({ opacity: Number(e.target.value) / 100 });
        },
      }),
      field(
        labelFor(['watermark.coverage', 'How much of the page it spans'], t),
        el('input', {
          id: 'wm-coverage',
          type: 'range',
          class: 'mt-1 w-full accent-indigo-600',
          min: '20',
          max: '100',
          step: '5',
          value: String(Math.round((state.coverage ?? 0.72) * 100)),
          oninput: (e) => update({ coverage: Number(e.target.value) / 100, size: null }),
        }),
      ),
      el('div', { class: 'mt-3 flex gap-2' }, [
        el('button', {
          type: 'button',
          class: 'btn-secondary flex-1',
          'data-action': 'watermark-image',
          text: state.image
            ? labelFor(['watermark.changeImage', 'Change image'], t)
            : labelFor(['watermark.useImage', 'Use an image instead'], t),
          onclick: async () => {
            const picked = await host.pickImage?.();
            if (!picked) return;
            update({ image: picked });
            refreshImageNote();
          },
        }),
        state.image
          ? el('button', {
              type: 'button',
              class: 'btn-secondary',
              'data-action': 'watermark-drop-image',
              text: labelFor(['watermark.dropImage', 'Back to text'], t),
              onclick: () => {
                update({ image: null });
                refreshImageNote();
              },
            })
          : null,
      ]),
    ]),

    card(labelFor(['watermark.whichPages', 'Which pages'], t), [
      rangeRow(t, state, pageCount, (patch) => update(patch)),
    ]),

    el('p', {
      class: 'hint',
      text: labelFor(
        [
          'watermark.overContent',
          'The mark is drawn over the page, blended so the text underneath stays readable.',
        ],
        t,
      ),
    }),

    el('button', {
      type: 'button',
      class: 'btn-secondary w-full',
      'data-action': 'watermark-remove',
      text: labelFor(['watermark.remove', 'Remove watermark'], t),
      onclick: () => host.setDecoration?.('watermark', null),
    }),
  ]);
}

// ===========================================================================
// Crop
// ===========================================================================

export function buildCropPanel({ t, session, host }) {
  const pageCount = session?.pageCount ?? 1;
  const current = host.currentPage?.() ?? 0;
  const state = { scope: 'page', media: false };

  const status = el('p', { class: 'hint mt-1' });
  function refreshStatus() {
    const box = host.cropSelection?.();
    status.textContent = box
      ? labelFor(['crop.selected', 'Selected {w} x {h} pt'], t)
          .replace('{w}', Math.round(box.width))
          .replace('{h}', Math.round(box.height))
      : labelFor(['crop.dragFirst', 'Drag a rectangle on the page to choose what to keep.'], t);
  }
  refreshStatus();
  host.onCropSelection?.(refreshStatus);

  const apply = () => {
    const box = host.cropSelection?.();
    if (!box) {
      host.toast?.(labelFor(['crop.dragFirst', 'Drag a rectangle on the page to choose what to keep.'], t));
      return;
    }

    // The page the rectangle was drawn on, not the one currently scrolled
    // into view. Drawing a crop on page two and then scrolling to page three
    // before pressing this used to crop page three to page two's rectangle —
    // and the coordinates come from page two's geometry, so the result was
    // not even the rectangle the user saw.
    const anchor = Number.isInteger(box.pageIndex) ? box.pageIndex : current;
    const every = Array.from({ length: pageCount }, (_, i) => i);
    const pages =
      state.scope === 'all'
        ? every
        : state.scope === 'odd'
          ? every.filter((i) => i % 2 === 0)
          : state.scope === 'even'
            ? every.filter((i) => i % 2 === 1)
            : [anchor];

    host.pageCommand?.('crop', anchor, {
      box: [box.x, box.y, box.x + box.width, box.y + box.height],
      pages,
      media: state.media,
    });
  };

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['crop.heading', 'Crop'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          ['crop.hint', 'Pick the crop tool, drag on the page, then apply it here.'],
          t,
        ),
      }),
      status,
      field(
        labelFor(['crop.scope', 'Apply to'], t),
        select(
          'crop-scope',
          [
            { value: 'page', label: labelFor(['crop.thisPage', 'This page only'], t) },
            { value: 'all', label: labelFor(['crop.allPages', 'Every page'], t) },
            { value: 'odd', label: labelFor(['crop.oddPages', 'Odd pages'], t) },
            { value: 'even', label: labelFor(['crop.evenPages', 'Even pages'], t) },
          ],
          state.scope,
          (value) => {
            state.scope = value;
          },
        ),
        labelFor(
          ['crop.scopeHint', 'Odd and even are useful for a scan with a gutter on alternating sides.'],
          t,
        ),
      ),
      el('label', { class: 'mt-3 flex min-h-[2.75rem] cursor-pointer items-start gap-2 text-sm' }, [
        el('input', {
          type: 'checkbox',
          class: 'mt-1 h-4 w-4 rounded border-ink-300 text-indigo-600 focus:ring-indigo-500',
          onchange: (e) => {
            state.media = e.target.checked;
          },
        }),
        el('span', {}, [
          el('span', {
            class: 'font-medium',
            text: labelFor(['crop.media', 'Also shrink the paper size'], t),
          }),
          el('span', {
            class: 'hint block',
            text: labelFor(
              [
                'crop.mediaHint',
                'Needed for printers that ignore the crop box. Harder to undo in another editor.',
              ],
              t,
            ),
          }),
        ]),
      ]),
      el('button', {
        type: 'button',
        class: 'btn-primary mt-3 w-full',
        'data-action': 'crop-apply',
        text: labelFor(['crop.apply', 'Crop'], t),
        onclick: apply,
      }),
    ]),

    // Said here, in the panel, rather than only in the documentation. Someone
    // cropping their address off a bank statement before emailing it has to
    // know that the address is still in the file.
    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['crop.warnHeading', 'What cropping does not do'], t),
      }),
      el('p', {
        class: 'hint mt-1.5',
        text: labelFor(
          [
            'crop.warnBody',
            'Cropping hides the edges of the page; it does not delete what was there. Anyone can restore it. To remove something for good, white it out or delete the picture instead.',
          ],
          t,
        ),
      }),
    ]),
  ]);
}

// ===========================================================================
// Split and extract
// ===========================================================================

export function buildSplitPanel({ t, session, host }) {
  const pageCount = session?.pageCount ?? 1;
  const state = { from: 1, to: pageCount, mode: 'keep' };

  const summary = el('p', { class: 'hint mt-1' });
  function refreshSummary() {
    const kept = pagesFor(state, pageCount);
    summary.textContent = kept.length
      ? labelFor(['split.summary', '{count} of {total} pages'], t)
          .replace('{count}', String(kept.length))
          .replace('{total}', String(pageCount))
      : labelFor(['split.summaryNone', 'That range covers no pages.'], t);
  }

  const update = (patch) => {
    Object.assign(state, patch);
    refreshSummary();
  };
  refreshSummary();

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['split.heading', 'Split'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          ['split.hint', 'Choose a range, then keep it in this document or save it as a new file.'],
          t,
        ),
      }),
      rangeRow(t, state, pageCount, (patch) => update(patch)),
      summary,
      el('div', { class: 'mt-3 flex flex-wrap gap-1.5' }, [
        el('button', {
          type: 'button',
          class: 'chip',
          'data-action': 'split-first-half',
          text: labelFor(['split.firstHalf', 'First half'], t),
          onclick: () => setRange(1, Math.ceil(pageCount / 2)),
        }),
        el('button', {
          type: 'button',
          class: 'chip',
          'data-action': 'split-second-half',
          text: labelFor(['split.secondHalf', 'Second half'], t),
          onclick: () => setRange(Math.ceil(pageCount / 2) + 1, pageCount),
        }),
        el('button', {
          type: 'button',
          class: 'chip',
          'data-action': 'split-this-page',
          text: labelFor(['split.thisPage', 'Just this page'], t),
          onclick: () => {
            const page = (host.currentPage?.() ?? 0) + 1;
            setRange(page, page);
          },
        }),
      ]),
      el('div', { class: 'mt-4 space-y-2' }, [
        el('button', {
          type: 'button',
          class: 'btn-primary w-full',
          'data-action': 'split-download',
          text: labelFor(['split.saveAsNew', 'Save the range as a new file'], t),
          onclick: () => host.action?.('split-download', { pages: pagesFor(state, pageCount) }),
        }),
        el('button', {
          type: 'button',
          class: 'btn-secondary w-full',
          'data-action': 'split-keep',
          text: labelFor(['split.keepHere', 'Keep only this range here'], t),
          onclick: () => host.pageCommand?.('keep', 0, { pages: pagesFor(state, pageCount) }),
        }),
      ]),
      el('p', {
        class: 'hint mt-2',
        text: labelFor(
          [
            'split.keepHereHint',
            'Saving as a new file leaves this document alone. Keeping the range here can be undone.',
          ],
          t,
        ),
      }),
    ]),
  ]);

  function setRange(from, to) {
    const panel = summary.closest('.card');
    const inputs = panel?.querySelectorAll('input[type="number"]') ?? [];
    if (inputs[0]) inputs[0].value = String(clampPage(from, pageCount));
    if (inputs[1]) inputs[1].value = String(clampPage(to, pageCount));
    update({ from: clampPage(from, pageCount), to: clampPage(to, pageCount) });
  }
}

/** The 0-based page indices a range covers. */
function pagesFor(state, pageCount) {
  const from = clampPage(state.from, pageCount);
  const to = clampPage(state.to, pageCount);
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  const out = [];
  for (let page = low; page <= high; page += 1) out.push(page - 1);
  return out;
}

// ===========================================================================
// Export as images
// ===========================================================================

export function buildImagePanel({ t, session, host }) {
  const pageCount = session?.pageCount ?? 1;
  const geometry = session?.geometryFor?.(0);
  const state = { format: 'jpeg', dpi: 150, quality: 0.9, from: 1, to: pageCount };

  const estimate = el('p', { class: 'hint mt-1' });
  function refreshEstimate() {
    const pages = pagesFor(state, pageCount).length;
    if (!geometry || !pages) {
      estimate.textContent = '';
      return;
    }
    const { perPagePixels, totalFileBytes } = rasterEstimate(
      pages,
      geometry.displayWidth,
      geometry.displayHeight,
      state.dpi,
    );
    const side = Math.round(Math.sqrt(perPagePixels * (geometry.displayWidth / geometry.displayHeight)));
    estimate.textContent = labelFor(
      ['image.estimate', '{pages} images, about {px} px wide, roughly {size}'],
      t,
    )
      .replace('{pages}', String(pages))
      .replace('{px}', String(side))
      .replace('{size}', formatSize(totalFileBytes));
  }

  const update = (patch) => {
    Object.assign(state, patch);
    refreshEstimate();
  };

  const qualityValue = el('span', {
    class: 'font-mono',
    text: `${Math.round(state.quality * 100)}%`,
  });
  const qualityRow = el('div', { class: 'mt-3' }, [
    el('label', { class: 'label', for: 'img-quality' }, [
      el('span', { text: labelFor(['image.quality', 'Quality'], t) }),
      qualityValue,
    ]),
    el('input', {
      id: 'img-quality',
      type: 'range',
      class: 'mt-2 w-full accent-indigo-600',
      min: '40',
      max: '100',
      step: '5',
      value: String(Math.round(state.quality * 100)),
      oninput: (e) => {
        qualityValue.textContent = `${e.target.value}%`;
        update({ quality: Number(e.target.value) / 100 });
      },
    }),
  ]);

  refreshEstimate();

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['image.heading', 'Export as images'], t), [
      field(
        labelFor(['image.format', 'Format'], t),
        select(
          'img-format',
          Object.keys(RASTER_FORMATS).map((value) => ({
            value,
            label: labelFor([`imageFormat.${value}`, value.toUpperCase()], t),
          })),
          state.format,
          (value) => {
            update({ format: value });
            // PNG is lossless, so a quality slider for it would be a control
            // that does nothing — worse than no control.
            qualityRow.hidden = !RASTER_FORMATS[value]?.lossy;
          },
        ),
      ),
      field(
        labelFor(['image.dpi', 'Resolution'], t),
        select(
          'img-dpi',
          RASTER_DPI.map((value) => ({
            value: String(value),
            label: labelFor([`imageDpi.${value}`, `${value} dpi`], t),
          })),
          String(state.dpi),
          (value) => update({ dpi: Number(value) }),
        ),
        labelFor(['image.dpiHint', '150 for reading on screen, 300 for printing.'], t),
      ),
      qualityRow,
      rangeRow(t, state, pageCount, (patch) => update(patch)),
      estimate,
      el('button', {
        type: 'button',
        class: 'btn-primary mt-3 w-full',
        'data-action': 'images-export',
        text: labelFor(['image.export', 'Export images'], t),
        onclick: () =>
          host.action?.('export-images', {
            ...state,
            pages: pagesFor(state, pageCount),
          }),
      }),
      el('p', {
        class: 'hint mt-2',
        text:
          pageCount > 1
            ? labelFor(['image.zipNote', 'More than one page arrives as a ZIP.'], t)
            : '',
      }),
    ]),
  ]);
}

function formatSize(bytes) {
  if (!(bytes > 0)) return '0 kB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ===========================================================================
// Repair
// ===========================================================================

export function buildRepairPanel({ t, host }) {
  const results = el('div', { class: 'mt-3' });

  const run = async () => {
    results.replaceChildren(
      el('p', { class: 'hint', text: labelFor(['repair.checking', 'Checking the file…'], t) }),
    );
    const report = await host.action?.('repair');
    if (!report) {
      results.replaceChildren(
        el('p', { class: 'hint', text: labelFor(['repair.failed', 'The file could not be read.'], t) }),
      );
      return;
    }
    results.replaceChildren(renderReport(report, t, host));
  };

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['repair.heading', 'Repair'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'repair.hint',
            'Checks the file’s structure and rebuilds it: the cross-reference table, the page tree, and anything left behind by the tool that wrote it.',
          ],
          t,
        ),
      }),
      el('button', {
        type: 'button',
        class: 'btn-primary mt-3 w-full',
        'data-action': 'repair-run',
        text: labelFor(['repair.run', 'Check this file'], t),
        onclick: run,
      }),
      results,
    ]),
  ]);
}

function renderReport(report, t, host) {
  const rows = report.findings.map((finding) =>
    el('li', { class: 'flex gap-2' }, [
      el('span', {
        class:
          finding.severity === 'fixed'
            ? 'text-emerald-600 dark:text-emerald-400'
            : finding.severity === 'warning'
              ? 'text-amber-600 dark:text-amber-400'
              : 'text-ink-400',
        text: finding.severity === 'fixed' ? '✓' : finding.severity === 'warning' ? '!' : '·',
      }),
      el('span', {
        text: labelFor([`repairFinding.${finding.code}`, finding.code], t, finding.detail ?? {}),
      }),
    ]),
  );

  return el('div', {}, [
    el('p', {
      class: 'text-sm font-medium',
      text: report.repaired
        ? labelFor(['repair.foundProblems', 'Problems found and fixed.'], t)
        : labelFor(['repair.looksFine', 'Nothing was wrong with this file.'], t),
    }),
    el('ul', { class: 'hint mt-2 space-y-1', role: 'list', 'data-repair-findings': '' }, rows),
    el('button', {
      type: 'button',
      class: report.repaired ? 'btn-primary mt-3 w-full' : 'btn-secondary mt-3 w-full',
      'data-action': 'repair-download',
      text: report.repaired
        ? labelFor(['repair.download', 'Download the repaired file'], t)
        : labelFor(['repair.downloadAnyway', 'Download the rebuilt file anyway'], t),
      onclick: () => host.action?.('repair-download'),
    }),
  ]);
}

// ===========================================================================
// Protect: a password on the way out, and the prompt on the way in
// ===========================================================================

/**
 * Ask for a password, as a real dialog rather than `window.prompt`.
 *
 * `prompt()` would be four lines instead of forty, and it shows what is typed
 * in the clear, offers no confirmation field, and cannot be translated or
 * styled. A password is the one input where none of that is acceptable.
 *
 * Built and destroyed per use, so nothing holding a password is left in the
 * DOM after the dialog closes.
 *
 * @returns {Promise<string|null>} null when cancelled
 */
export function askPassword({ t, title, hint, confirm = false, error: initialError = '' }) {
  return new Promise((resolve) => {
    const field = el('input', {
      type: 'password',
      id: 'pw-value',
      class: 'input mt-1',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const again = confirm
      ? el('input', {
          type: 'password',
          id: 'pw-again',
          class: 'input mt-1',
          autocomplete: 'off',
          spellcheck: 'false',
        })
      : null;

    const error = el('p', {
      class: 'hint mt-1 text-rose-600 dark:text-rose-400',
      text: initialError,
    });
    const dialog = el('dialog', { class: 'done-dialog', 'data-dialog': 'password' });

    const finish = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };

    const submit = () => {
      if (again && field.value !== again.value) {
        error.textContent = labelFor(['protect.mismatch', 'Those two do not match.'], t);
        again.focus();
        return;
      }
      if (confirm && !field.value) {
        error.textContent = labelFor(['protect.needPassword', 'Choose a password first.'], t);
        field.focus();
        return;
      }
      finish(field.value);
    };

    dialog.append(
      el('div', { class: 'done-head' }, [
        el('h2', { class: 'done-title', text: title }),
        hint ? el('p', { class: 'done-sub', text: hint }) : null,
      ]),
      el('div', { class: 'mt-3' }, [
        el('label', {
          class: 'label',
          for: 'pw-value',
          text: labelFor(['protect.password', 'Password'], t),
        }),
        field,
      ]),
      again
        ? el('div', { class: 'mt-3' }, [
            el('label', {
              class: 'label',
              for: 'pw-again',
              text: labelFor(['protect.passwordAgain', 'Type it again'], t),
            }),
            again,
          ])
        : null,
      error,
      el('div', { class: 'done-actions' }, [
        el('button', {
          type: 'button',
          class: 'btn-primary done-primary',
          'data-action': 'password-ok',
          text: labelFor(['action.ok', 'OK'], t),
          onclick: submit,
        }),
        el('button', {
          type: 'button',
          class: 'btn-ghost',
          'data-action': 'password-cancel',
          text: labelFor(['action.cancel', 'Cancel'], t),
          onclick: () => finish(null),
        }),
      ]),
    );

    for (const input of [field, again].filter(Boolean)) {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          submit();
        }
      });
    }

    // Escape closes a dialog natively. Treated as a cancellation so the
    // promise can never be left unresolved.
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(null);
    });

    document.body.append(dialog);
    dialog.showModal();
    field.focus();
  });
}

/** How a cipher name reads in the interface. */
function cipherLabel(method) {
  if (method === 'rc4') return 'RC4';
  if (method === 'aes128') return 'AES-128';
  return 'AES-256';
}

export function buildProtectPanel({ t, session, host }) {
  const source = session?.sourceEncryption ?? null;
  const state = {
    userPassword: session?.encryption?.userPassword ?? '',
    ownerPassword: session?.encryption?.ownerPassword ?? '',
    permissions: { ...(session?.encryption?.permissions ?? {}) },
  };

  const status = el('p', { class: 'hint mt-1', 'data-protect-status': '' });
  function refreshStatus() {
    status.textContent = session?.encryption
      ? labelFor(['protect.willProtect', 'The download will be protected with AES-256.'], t)
      : labelFor(['protect.willNotProtect', 'The download will not be protected.'], t);
  }
  refreshStatus();

  const apply = () => {
    if (!state.userPassword && !state.ownerPassword) {
      host.setEncryption?.(null);
    } else {
      host.setEncryption?.({
        userPassword: state.userPassword,
        ownerPassword: state.ownerPassword,
        permissions: state.permissions,
      });
    }
    refreshStatus();
  };

  const choose = async () => {
    const value = await askPassword({
      t,
      title: labelFor(['protect.chooseHeading', 'Password to open the file'], t),
      hint: labelFor(
        [
          'protect.chooseHint',
          'Anyone without this cannot read the document, and it cannot be recovered if it is lost.',
        ],
        t,
      ),
      confirm: true,
    });
    if (value === null) return;
    state.userPassword = value;
    apply();
    host.reopenPanel?.('protect');
  };

  const permissionRow = (key, label) =>
    el('label', { class: 'mt-2 flex min-h-[2.75rem] cursor-pointer items-start gap-2 text-sm' }, [
      el('input', {
        type: 'checkbox',
        class: 'mt-1 h-4 w-4 rounded border-ink-300 text-indigo-600 focus:ring-indigo-500',
        'data-permission': key,
        checked: state.permissions[key] !== false || null,
        onchange: (event) => {
          state.permissions[key] = event.target.checked;
          apply();
        },
      }),
      el('span', {}, [el('span', { class: 'font-medium', text: label })]),
    ]);

  const children = [];

  // What the file arrived as comes first: someone who opened a protected
  // document needs to know that saving it writes an unprotected copy.
  if (source) {
    children.push(
      el('div', { class: 'card card-pad', 'data-protect-source': '' }, [
        el('h2', {
          class: 'text-sm font-semibold',
          text: labelFor(['protect.wasProtected', 'This file arrived protected'], t),
        }),
        el('p', {
          class: 'hint mt-1.5',
          text: labelFor(
            [
              'protect.wasProtectedBody',
              'It opened with the password you gave. Unless you set a new password below, the copy you download will have no password on it.',
            ],
            t,
          ),
        }),
        el('p', {
          class: 'hint mt-1.5',
          text: labelFor(['protect.sourceDetail', 'Encryption: {method}, revision {revision}.'], t)
            .replace('{method}', cipherLabel(source.method))
            .replace('{revision}', String(source.revision)),
        }),
        source.openedAsOwner
          ? el('p', {
              class: 'hint mt-1.5',
              text: labelFor(
                [
                  'protect.ownerOnlyNote',
                  'That was the owner password, which only asks readers to restrict what you can do. It never prevented anyone from reading the file.',
                ],
                t,
              ),
            })
          : null,
      ]),
    );
  }

  children.push(
    card(labelFor(['protect.heading', 'Protect'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'protect.hint',
            'Sets a password using AES-256. There is deliberately no weaker option, so a reader older than PDF 2.0 may not open the result.',
          ],
          t,
        ),
      }),
      status,
      el('button', {
        type: 'button',
        class: 'btn-primary mt-3 w-full',
        'data-action': 'protect-choose',
        text: state.userPassword
          ? labelFor(['protect.changePassword', 'Change the password'], t)
          : labelFor(['protect.setPassword', 'Set a password'], t),
        onclick: choose,
      }),
      session?.encryption
        ? el('button', {
            type: 'button',
            class: 'btn-secondary mt-2 w-full',
            'data-action': 'protect-remove',
            text: labelFor(['protect.remove', 'Do not protect the download'], t),
            onclick: () => {
              state.userPassword = '';
              state.ownerPassword = '';
              host.setEncryption?.(null);
              refreshStatus();
              host.reopenPanel?.('protect');
            },
          })
        : null,
    ]),
  );

  children.push(
    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['protect.permissions', 'What readers are asked to allow'], t),
      }),
      el('p', {
        class: 'hint mt-1.5',
        text: labelFor(
          [
            'protect.permissionsHint',
            'These are a request, not a lock. Readers honour them voluntarily and any PDF tool can ignore them, including this one. Only the password itself protects the content.',
          ],
          t,
        ),
      }),
      permissionRow('print', labelFor(['protect.allowPrint', 'Printing'], t)),
      permissionRow('copy', labelFor(['protect.allowCopy', 'Copying text'], t)),
      permissionRow('modify', labelFor(['protect.allowModify', 'Changing the document'], t)),
      permissionRow('annotate', labelFor(['protect.allowAnnotate', 'Adding comments'], t)),
      permissionRow('fillForms', labelFor(['protect.allowFillForms', 'Filling in forms'], t)),
    ]),
  );

  return el('div', { class: 'space-y-4' }, children);
}

// ===========================================================================
// Redact
// ===========================================================================

export function buildRedactPanel({ t, session, host }) {
  const areas = session?.redactions ?? [];

  const summary = el('p', { class: 'hint mt-1', 'data-redact-summary': '' });
  const detail = el('ul', { class: 'hint mt-2 space-y-1', role: 'list', 'data-redact-detail': '' });

  /**
   * Say what will actually go, counted from the document rather than guessed.
   *
   * Planning is a walk of every marked page's content stream, so it is done
   * once when the panel opens rather than on every keystroke. "4 areas" is
   * not useful; "2 lines of text and a picture, across 2 pages" is what tells
   * someone whether their box is in the right place.
   */
  async function refresh() {
    summary.textContent = areas.length
      ? labelFor(['redact.counting', 'Working out what that would remove…'], t)
      : labelFor(['redact.none', 'Nothing is marked yet.'], t);
    detail.replaceChildren();

    if (!areas.length || !session) return;

    let plan;
    try {
      plan = await session.redactionPlan();
    } catch {
      summary.textContent = labelFor(
        ['redact.planFailed', 'This document could not be examined.'],
        t,
      );
      return;
    }

    summary.textContent = labelFor(
      ['redact.summary', '{areas} areas marked, across {pages} pages.'],
      t,
    )
      .replace('{areas}', String(areas.length))
      .replace('{pages}', String(plan.pages));

    const rows = [
      plan.text + plan.partial > 0
        ? labelFor(['redact.willText', '{count} runs of text will be deleted.'], t).replace(
            '{count}',
            String(plan.text + plan.partial),
          )
        : null,
      plan.images > 0
        ? labelFor(['redact.willImages', '{count} pictures will be deleted.'], t).replace(
            '{count}',
            String(plan.images),
          )
        : null,
      plan.fallback > 0
        ? labelFor(
            [
              'redact.willFallback',
              '{count} runs can only be removed whole, so a little more than the box may go.',
            ],
            t,
          ).replace('{count}', String(plan.fallback))
        : null,
      plan.text + plan.partial + plan.images === 0
        ? labelFor(
            ['redact.willNothing', 'No text or pictures lie under those boxes.'],
            t,
          )
        : null,
    ].filter(Boolean);

    for (const row of rows) detail.append(el('li', { text: row }));
  }

  refresh();

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['redact.heading', 'Redact'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'redact.hint',
            'Pick the redact tool and drag over anything that must go. The content under each box is deleted from the file when you download, not covered over.',
          ],
          t,
        ),
      }),
      summary,
      detail,
      areas.length
        ? el('button', {
            type: 'button',
            class: 'btn-secondary mt-3 w-full',
            'data-action': 'redact-clear',
            text: labelFor(['redact.clear', 'Remove all the marks'], t),
            onclick: () => host.clearRedactions?.(),
          })
        : null,
    ]),

    // The difference between this and the whiteout tool, said plainly. People
    // reach for whiteout meaning this, and the result looks identical.
    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['redact.vsWhiteout', 'Not the same as white-out'], t),
      }),
      el('p', {
        class: 'hint mt-1.5',
        text: labelFor(
          [
            'redact.vsWhiteoutBody',
            'White-out draws a block over the page and the words stay underneath, where they can be selected, copied or read in a text editor. Redaction deletes them. Both look the same on screen, which is why this is a separate tool.',
          ],
          t,
        ),
      }),
    ]),

    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['redact.limitsHeading', 'What it cannot reach'], t),
      }),
      el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
        el('li', {
          text: labelFor(
            [
              'redact.limitScan',
              'A scanned page is one picture with no words in it, so the whole picture under the box goes rather than part of it.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'redact.limitRotated',
              'Text set at an angle is removed whole rather than letter by letter, so a little more than the box may go.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'redact.limitMetadata',
              'The title, author and any comments over a marked area are removed too — these are the places a redaction is usually missed.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'redact.limitSignature',
              'A digital signature on the document stops being valid, as it has to: the bytes have changed.',
            ],
            t,
          ),
        }),
      ]),
    ]),
  ]);
}

// ===========================================================================
// Prepare a form
// ===========================================================================

/** The tool each field kind is drawn with, and how it is labelled. */
const FIELD_KINDS = [
  ['text', 'field-text', ['tool.fieldText', 'Text field']],
  ['multiline', 'field-multiline', ['tool.fieldMultiline', 'Multi-line field']],
  ['checkbox', 'field-checkbox', ['tool.fieldCheckbox', 'Tick box']],
  ['radio', 'field-radio', ['tool.fieldRadio', 'Radio button']],
  ['dropdown', 'field-dropdown', ['tool.fieldDropdown', 'Dropdown']],
  ['signature', 'field-signature', ['tool.fieldSignature', 'Signature field']],
];

export function buildPreparePanel({ t, session, host }) {
  const fields = session?.newFields ?? [];
  const existing = session?.form?.fields?.length ?? 0;

  /** Pick which kind the next drag will draw. */
  const kindRow = el(
    'div',
    { class: 'mt-2 flex flex-wrap gap-1.5', role: 'radiogroup' },
    FIELD_KINDS.map(([kind, mode, label]) =>
      el('button', {
        type: 'button',
        class: 'chip',
        'data-field-kind': kind,
        'aria-pressed': String(host.currentMode?.() === mode),
        text: labelFor(label, t),
        onclick: () => host.setMode?.(mode),
      }),
    ),
  );

  /**
   * One row per pending field, with its name editable in place.
   *
   * The name is the only property that really has to be right: it is what a
   * recipient's software uses to tell the answers apart, and what appears in
   * any exported data. Everything else has a sane default.
   */
  const list = el('ul', { class: 'mt-2 space-y-2', role: 'list', 'data-field-list': '' });

  for (const field of fields) {
    const nameInput = el('input', {
      type: 'text',
      class: 'input',
      value: field.name ?? '',
      placeholder: labelFor(['prepare.namePlaceholder', 'Field name'], t),
      'data-field-name': field.id,
      oninput: (event) => host.updateFormField?.(field.id, { name: event.target.value }),
    });

    const row = el('li', { class: 'card card-pad', dataset: { fieldRow: field.id } }, [
      el('div', { class: 'flex items-center justify-between gap-2' }, [
        el('span', {
          class: 'text-xs font-medium uppercase tracking-wide text-ink-500',
          text: labelFor(
            FIELD_KINDS.find(([kind]) => kind === field.kind)?.[2] ?? ['prepare.field', 'Field'],
            t,
          ),
        }),
        el('span', {
          class: 'hint',
          text: labelFor(['prepare.onPage', 'page {page}'], t).replace(
            '{page}',
            String(field.pageIndex + 1),
          ),
        }),
      ]),
      nameInput,
    ]);

    // A radio button's group is what makes a set of them exclusive, so it is
    // worth asking for rather than defaulting silently.
    if (field.kind === 'radio') {
      row.append(
        el('label', { class: 'label mt-2', text: labelFor(['prepare.group', 'Group'], t) }),
        el('input', {
          type: 'text',
          class: 'input',
          value: field.group ?? '',
          'data-field-group': field.id,
          placeholder: labelFor(['prepare.groupPlaceholder', 'Buttons sharing a name'], t),
          oninput: (event) => host.updateFormField?.(field.id, { group: event.target.value }),
        }),
        el('p', {
          class: 'hint mt-1',
          text: labelFor(
            [
              'prepare.groupHint',
              'Buttons with the same group are one question: choosing one clears the others.',
            ],
            t,
          ),
        }),
      );
    }

    if (field.kind === 'dropdown') {
      row.append(
        el('label', {
          class: 'label mt-2',
          text: labelFor(['prepare.options', 'Choices, one per line'], t),
        }),
        el('textarea', {
          class: 'textarea',
          rows: '3',
          'data-field-options': field.id,
          text: (field.options ?? []).join('\n'),
          oninput: (event) =>
            host.updateFormField?.(field.id, {
              options: event.target.value
                .split('\n')
                .map((line) => line.trim())
                .filter(Boolean),
            }),
        }),
      );
    }

    row.append(
      el('label', { class: 'mt-2 flex min-h-[2.25rem] cursor-pointer items-center gap-2 text-sm' }, [
        el('input', {
          type: 'checkbox',
          class: 'h-4 w-4 rounded border-ink-300 text-indigo-600 focus:ring-indigo-500',
          'data-field-required': field.id,
          checked: field.required === true || null,
          onchange: (event) => host.updateFormField?.(field.id, { required: event.target.checked }),
        }),
        el('span', { text: labelFor(['prepare.required', 'Must be filled in'], t) }),
      ]),
      el('button', {
        type: 'button',
        class: 'btn-secondary mt-2 w-full',
        'data-action': 'field-remove-row',
        text: labelFor(['prepare.remove', 'Remove this field'], t),
        onclick: () => host.removeFormField?.(field.id),
      }),
    );

    list.append(row);
  }

  return el('div', { class: 'space-y-4' }, [
    card(labelFor(['prepare.heading', 'Prepare a form'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'prepare.hint',
            'Pick a kind, then drag on the page where the answer should go. The result is a real form: anyone can fill it in, in any reader.',
          ],
          t,
        ),
      }),
      kindRow,
      existing
        ? el('p', {
            class: 'hint mt-2',
            text: labelFor(
              ['prepare.alreadyHas', 'This document already has {count} fields of its own.'],
              t,
            ).replace('{count}', String(existing)),
          })
        : null,
    ]),

    fields.length
      ? el('div', {}, [
          el('h3', {
            class: 'text-sm font-semibold',
            text: labelFor(['prepare.added', 'Fields you have added'], t),
          }),
          list,
          el('button', {
            type: 'button',
            class: 'btn-secondary mt-2 w-full',
            'data-action': 'fields-clear',
            text: labelFor(['prepare.clear', 'Remove them all'], t),
            onclick: () => host.clearFormFields?.(),
          }),
        ])
      : el('p', {
          class: 'hint',
          'data-field-empty': '',
          text: labelFor(['prepare.none', 'No fields added yet.'], t),
        }),

    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['prepare.notesHeading', 'Worth knowing'], t),
      }),
      el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
        el('li', {
          text: labelFor(
            [
              'prepare.noteAppearance',
              'Each field is given its own drawn appearance, so it shows up in readers that do not generate one — which is most of them on a phone.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'prepare.noteNames',
              'Two fields cannot share a name: a repeated name is one field shown twice, and typing in either fills both. A clash is renamed rather than refused.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'prepare.noteFlatten',
              'Leave flattening off when you download, or the fields are drawn onto the page and stop being fillable.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'prepare.noteSignature',
              'A signature field is a place for someone else to sign with their own software. It does not sign anything here.',
            ],
            t,
          ),
        }),
      ]),
    ]),
  ]);
}

// ===========================================================================
// Compare
//
// The one panel that does not change the document. It needs a *second* file
// and produces a report, so nothing here goes near the session's save path —
// which is also why it has no undo step: there is nothing to undo.
// ===========================================================================

export function buildComparePanel({ t, session, host }) {
  const report = host.comparison?.() ?? null;

  const pick = el('button', {
    type: 'button',
    class: 'btn-primary mt-3 w-full',
    'data-action': 'compare-pick',
    text: report
      ? labelFor(['compare.pickAgain', 'Compare with a different file'], t)
      : labelFor(['compare.pick', 'Choose the other file'], t),
    onclick: () => host.action?.('compare-pick'),
  });

  const children = [
    card(labelFor(['compare.heading', 'Compare'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'compare.hint',
            'Choose a second PDF and this one is compared against it, word by word and page by page. Neither file is changed and neither is uploaded.',
          ],
          t,
        ),
      }),
      pick,
      report
        ? el('p', {
            class: 'hint mt-2',
            'data-compare-other': '',
            text: labelFor(['compare.against', 'Compared against {name}'], t).replace(
              '{name}',
              report.name,
            ),
          })
        : null,
    ]),
  ];

  if (report) {
    children.push(
      el('div', { class: 'card card-pad', 'data-compare-summary': '' }, [
        el('h2', {
          class: 'text-sm font-semibold',
          text: labelFor(['compare.whatChanged', 'What changed'], t),
        }),
        el('p', { class: 'mt-1.5 text-sm font-medium', text: report.summary }),
        el('dl', { class: 'mt-2 grid grid-cols-2 gap-2' }, [
          stat(labelFor(['compare.pagesBefore', 'Pages here'], t), report.result.pagesBefore),
          stat(labelFor(['compare.pagesAfter', 'Pages there'], t), report.result.pagesAfter),
          stat(labelFor(['compare.wordsAdded', 'Words added'], t), report.result.addedWords),
          stat(labelFor(['compare.wordsRemoved', 'Words removed'], t), report.result.removedWords),
        ]),
      ]),
    );

    // One row per changed page, with the words that differ. Unchanged pages
    // are counted rather than listed: a forty-page contract with one changed
    // clause should show that clause, not thirty-nine "no change" rows.
    const changed = report.result.pages.filter((page) => page.changed);

    if (changed.length) {
      children.push(
        el('div', {}, [
          el('h3', {
            class: 'text-sm font-semibold',
            text: labelFor(['compare.changedPagesHeading', 'Pages that differ'], t),
          }),
          el(
            'ul',
            { class: 'mt-2 space-y-2', role: 'list', 'data-compare-pages': '' },
            changed.map((page) => comparePageRow(page, t, host)),
          ),
        ]),
      );
    } else if (!report.result.textless) {
      children.push(
        el('p', {
          class: 'hint',
          'data-compare-nochange': '',
          text: labelFor(['compare.sameWords', 'Every page has the same words.'], t),
        }),
      );
    }

    // The pixel comparison is the only answer available for a scan, and the
    // only one that catches a swapped logo or a moved line.
    children.push(
      el('div', { class: 'card card-pad' }, [
        el('h2', {
          class: 'text-sm font-semibold',
          text: labelFor(['compare.pixelHeading', 'Compare the pictures'], t),
        }),
        el('p', {
          class: 'hint mt-1.5',
          text: labelFor(
            [
              'compare.pixelHint',
              'Draws both versions of a page and marks every pixel that differs. This is what to use for a scan, and what catches a changed logo or a line moved a fraction.',
            ],
            t,
          ),
        }),
        el('button', {
          type: 'button',
          class: 'btn-secondary mt-3 w-full',
          'data-action': 'compare-pixels',
          text: labelFor(['compare.pixelRun', 'Compare this page as a picture'], t),
          onclick: () => host.action?.('compare-pixels'),
        }),
        report.pixels
          ? el('div', { class: 'mt-3', 'data-compare-pixels': '' }, [
              el('p', {
                class: 'text-sm font-medium',
                text: labelFor(['compare.pixelResult', '{percent}% of page {page} differs'], t)
                  .replace('{percent}', report.pixels.percent)
                  .replace('{page}', String(report.pixels.pageIndex + 1)),
              }),
              el('p', {
                class: 'hint mt-1',
                text: labelFor(
                  [
                    'compare.pixelLegend',
                    'Red is what the other file has and this one does not; blue is the reverse.',
                  ],
                  t,
                ),
              }),
            ])
          : null,
      ]),
    );
  }

  children.push(
    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['compare.limitsHeading', 'What it can and cannot see'], t),
      }),
      el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
        el('li', {
          text: labelFor(
            [
              'compare.limitReflow',
              'The word comparison sees through a reflow: an inserted paragraph shows as one insertion rather than every later page changing.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'compare.limitScan',
              'A scan has no words in it, so only the picture comparison can say anything about one.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'compare.limitPages',
              'Pages are compared in order, one against one. Pages added or removed are reported as such rather than guessed at.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'compare.limitMerge',
              'This reports differences; it does not merge them. There is no sound way to write a change back into a PDF whose fonts may not contain the letters.',
            ],
            t,
          ),
        }),
      ]),
    ]),
  );

  return el('div', { class: 'space-y-4' }, children);
}

/** A small labelled figure, for the summary grid. */
function stat(label, value) {
  return el('div', { class: 'stat' }, [
    el('span', { class: 'stat-value', text: String(value) }),
    el('span', { class: 'stat-label', text: label }),
  ]);
}

/**
 * One changed page, with the differing words shown inline.
 *
 * Unchanged runs are shown too, but trimmed: context is what makes a diff
 * readable, and the whole page would drown the change. Three words either
 * side is enough to find the sentence.
 */
function comparePageRow(page, t, host) {
  const parts = [];
  const blocks = page.blocks;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block.kind === 'same') {
      const tokens = block.tokens;
      // Only the words nearest a change are worth showing.
      const head = i === 0 ? [] : tokens.slice(0, 3);
      const tail = i === blocks.length - 1 ? [] : tokens.slice(-3);
      const elided = tokens.length > head.length + tail.length;

      if (head.length) parts.push(el('span', { text: `${head.join(' ')} ` }));
      if (elided) parts.push(el('span', { class: 'opacity-50', text: '… ' }));
      if (tail.length && (elided || !head.length)) {
        parts.push(el('span', { text: `${tail.join(' ')} ` }));
      }
      continue;
    }

    parts.push(
      el('span', {
        class: block.kind === 'added' ? 'diff-added' : 'diff-removed',
        dataset: { diff: block.kind },
        text: block.tokens.join(' '),
      }),
      el('span', { text: ' ' }),
    );
  }

  return el('li', { class: 'card card-pad', dataset: { comparePage: String(page.index) } }, [
    el('div', { class: 'flex items-center justify-between gap-2' }, [
      el('button', {
        type: 'button',
        class: 'text-sm font-semibold underline-offset-2 hover:underline',
        'data-action': 'compare-goto',
        text: labelFor(['compare.pageLabel', 'Page {page}'], t).replace(
          '{page}',
          String(page.index + 1),
        ),
        onclick: () => host.goToPage?.(page.index),
      }),
      el('span', {
        class: 'hint',
        text: labelFor(['compare.pageCounts', '+{added} / -{removed}'], t)
          .replace('{added}', String(page.added))
          .replace('{removed}', String(page.removed)),
      }),
    ]),
    el('p', { class: 'mt-1.5 text-sm leading-relaxed' }, parts),
  ]);
}

// ===========================================================================
// Convert to Word, Excel or PowerPoint
// ===========================================================================

/** The three formats, with what each is actually for. */
const CONVERSIONS = [
  {
    id: 'docx',
    action: 'convert-docx',
    label: ['convert.word', 'Word (.docx)'],
    hint: [
      'convert.wordHint',
      'Paragraphs, headings and lists you can edit and reflow. The layout is an approximation; the words, fonts and pictures are not.',
    ],
  },
  {
    id: 'pptx',
    action: 'convert-pptx',
    label: ['convert.powerpoint', 'PowerPoint (.pptx)'],
    hint: [
      'convert.powerpointHint',
      'One slide per page, with the text in editable boxes where it was. The closest of the three to the original page.',
    ],
  },
  {
    id: 'xlsx',
    action: 'convert-xlsx',
    label: ['convert.excel', 'Excel (.xlsx)'],
    hint: [
      'convert.excelHint',
      'Tables into real cells, with figures as numbers you can sum. A page that is not a table is written out line by line and says so.',
    ],
  },
];

export function buildConvertPanel({ t, session, host }) {
  const report = host.conversion?.() ?? null;
  const scanned = session?.report?.scanned === true;

  const children = [
    card(labelFor(['convert.heading', 'Convert'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'convert.hint',
            'The document is read in this tab and the Office file is built here. Nothing is uploaded, and the PDF is not changed.',
          ],
          t,
        ),
      }),
    ]),
  ];

  // A scan has no text in it, so there is nothing for any of the three to
  // convert. Said before the button rather than after the empty file.
  if (scanned) {
    children.push(
      el('div', { class: 'card card-pad border-amber-300 dark:border-amber-700', 'data-convert-scan': '' }, [
        el('h3', {
          class: 'text-sm font-semibold',
          text: labelFor(['convert.scanHeading', 'This looks like a scan'], t),
        }),
        el('p', {
          class: 'hint mt-1',
          text: labelFor(
            [
              'convert.scanBody',
              'The pages are pictures with no text in them, so a converted file would hold the pictures and no words. Make it searchable first — that is in this menu — and then convert it.',
            ],
            t,
          ),
        }),
      ]),
    );
  }

  for (const conversion of CONVERSIONS) {
    children.push(
      el('div', { class: 'card card-pad', dataset: { convert: conversion.id } }, [
        el('h3', { class: 'text-sm font-semibold', text: labelFor(conversion.label, t) }),
        el('p', { class: 'hint mt-1', text: labelFor(conversion.hint, t) }),
        el('button', {
          type: 'button',
          class: 'btn-secondary mt-3 w-full',
          'data-action': conversion.action,
          text: labelFor(['convert.make', 'Convert and download'], t),
          onclick: () => host.action?.(conversion.action),
        }),
      ]),
    );
  }

  if (report) {
    children.push(
      el('div', { class: 'card card-pad', 'data-convert-summary': '' }, [
        el('h3', {
          class: 'text-sm font-semibold',
          text: labelFor(['convert.whatHappened', 'What was written'], t),
        }),
        el('p', { class: 'mt-1.5 text-sm font-medium', text: report.summary }),
        report.skipped.length
          ? el('p', {
              class: 'hint mt-2',
              text: labelFor(
                [
                  'convert.skipped',
                  '{count} pictures could not be converted: {reasons}. Those are image formats that need their own decoder.',
                ],
                t,
              )
                .replace('{count}', String(report.skipped.length))
                .replace('{reasons}', [...new Set(report.skipped.map((s) => s.reason))].join(', ')),
            })
          : null,
        // The characters nothing could read. `convert.limitEncoding` below
        // has always said "the count below says how many"; this is it.
        report.detail?.unreadable
          ? el('p', {
              class: 'hint mt-2',
              text: labelFor(
                [
                  'convert.unreadable',
                  '{count} characters could not be read: their font carries no map of its characters, so nothing in the file says which letter each shape is. They are missing from the converted file rather than wrong in it.',
                ],
                t,
              ).replace('{count}', String(report.detail.unreadable)),
            })
          : null,
      ]),
    );
  }

  children.push(
    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['convert.limitsHeading', 'What converts and what does not'], t),
      }),
      el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
        el('li', {
          text: labelFor(
            [
              'convert.limitFonts',
              'A PDF carries fonts, not font files you can install, so the closest font on your machine is named instead — Helvetica becomes Arial, and an embedded font keeps its name for your reader to substitute.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'convert.limitColumns',
              'Columns are not detected. A two-column page converts as one column after the other, in the order the page draws them.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'convert.limitTables',
              'Only the Excel conversion looks for tables. In Word a table arrives as paragraphs.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'convert.limitVector',
              'A chart or a drawing is a picture in a PDF and stays a picture — the numbers behind it were never in the file.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'convert.limitEncoding',
              'Text in a font with no readable character map cannot be recovered. Where that happens the words are missing rather than wrong, and the count below says how many.',
            ],
            t,
          ),
        }),
      ]),
    ]),
  );

  return el('div', { class: 'space-y-4' }, children);
}

// ===========================================================================
// Make a scan searchable
// ===========================================================================

export function buildOcrPanel({ t, session, host }) {
  const report = host.ocr?.() ?? null;
  const supported = host.ocrSupported?.() ?? true;
  const scanned = session?.report?.scanned === true;
  const partly = session?.report?.partiallyScanned === true;

  const children = [
    card(labelFor(['ocr.heading', 'Make this searchable'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'ocr.hint',
            'The words on the pages are recognised and written back into the file invisibly, behind the picture. The page looks exactly the same and can then be searched, selected and copied.',
          ],
          t,
        ),
      }),
    ]),
  ];

  if (!supported) {
    children.push(
      el('div', { class: 'card card-pad border-amber-300 dark:border-amber-700', 'data-ocr-unsupported': '' }, [
        el('p', {
          class: 'text-sm',
          text: labelFor(
            [
              'ocr.unsupported',
              'This browser cannot run the recognition engine — it needs a recent version. Everything else here still works.',
            ],
            t,
          ),
        }),
      ]),
    );
    return el('div', { class: 'space-y-4' }, children);
  }

  // The download is the thing to say before the button, not after it.
  children.push(
    el('div', { class: 'card card-pad', 'data-ocr-cost': '' }, [
      el('h3', {
        class: 'text-sm font-semibold',
        text: labelFor(['ocr.costHeading', 'What it costs the first time'], t),
      }),
      el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
        el('li', {
          text: labelFor(
            [
              'ocr.costDownload',
              'About {mb} MB downloads once and is then cached by your browser: the recognition engine and the English model.',
            ],
            t,
          ).replace('{mb}', String(host.ocrSizeMb?.() ?? 7)),
        }),
        el('li', {
          text: labelFor(
            [
              'ocr.costEnglish',
              'English only. One language model is nearly three megabytes, so a dozen of them is not a download worth making anyone wait for.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'ocr.costTime',
              'A few seconds a page, on this device. Nothing is uploaded — that is what the download is for.',
            ],
            t,
          ),
        }),
      ]),
    ]),
  );

  // Whether this document needs it at all.
  if (!scanned) {
    children.push(
      el('p', {
        class: 'hint',
        'data-ocr-hastext': '',
        text: partly
          ? labelFor(
              ['ocr.partlyText', 'Some pages here already have text. Recognising them again adds a second copy of the words, so a page range is usually the better choice.'],
              t,
            )
          : labelFor(
              ['ocr.alreadyText', 'This document already has text in it, so there is probably nothing here to recognise. It will work anyway if you want it.'],
              t,
            ),
      }),
    );
  }

  children.push(
    el('div', { class: 'grid gap-2' }, [
      el('button', {
        type: 'button',
        class: 'btn-primary w-full',
        'data-action': 'ocr-page',
        text: labelFor(['ocr.thisPage', 'Read this page'], t),
        onclick: () => host.action?.('ocr-page'),
      }),
      el('button', {
        type: 'button',
        class: 'btn-secondary w-full',
        'data-action': 'ocr-all',
        text: labelFor(['ocr.everyPage', 'Read every page ({count})'], t).replace(
          '{count}',
          String(session?.pageCount ?? 1),
        ),
        onclick: () => host.action?.('ocr-all'),
      }),
    ]),
  );

  if (report) {
    children.push(
      el('div', { class: 'card card-pad', 'data-ocr-summary': '' }, [
        el('h3', {
          class: 'text-sm font-semibold',
          text: labelFor(['ocr.whatHappened', 'What was found'], t),
        }),
        el('p', { class: 'mt-1.5 text-sm font-medium', text: report.summary }),
        report.detail.unwritable
          ? el('p', {
              class: 'hint mt-2',
              text: labelFor(
                [
                  'ocr.someUnwritable',
                  '{count} words were recognised in letters this release cannot write into a PDF, so they are not in the text layer. They are still in the picture.',
                ],
                t,
              ).replace('{count}', String(report.detail.unwritable)),
            })
          : null,
      ]),
    );
  }

  children.push(
    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['ocr.limitsHeading', 'Worth knowing'], t),
      }),
      el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
        el('li', {
          text: labelFor(
            [
              'ocr.limitPicture',
              'The picture is kept and the text goes behind it. Nothing is redrawn, so the page cannot come out looking worse than it went in.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'ocr.limitGuess',
              'Recognition is a guess. Words it is unsure of are still written, because a search that finds a slightly wrong word beats a page with holes in it — the average confidence is reported so you can judge it.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'ocr.limitLatin',
              'The text layer is written with a built-in font, so a recognised character outside the Latin alphabet cannot go in it. Those words are counted rather than written wrong.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'ocr.limitThen',
              'Once a scan has text, everything else here works on it: searching, comparing, and converting to Word or Excel.',
            ],
            t,
          ),
        }),
      ]),
    ]),
  );

  return el('div', { class: 'space-y-4' }, children);
}

// ===========================================================================
// PDF/A, for archiving
// ===========================================================================

export function buildArchivePanel({ t, session, host }) {
  const report = host.archive?.() ?? null;

  const children = [
    card(labelFor(['archive.heading', 'Save for archiving (PDF/A)'], t), [
      el('p', {
        class: 'hint mt-1',
        text: labelFor(
          [
            'archive.hint',
            'PDF/A is the version of PDF meant to still open correctly in fifty years. Everything the file was relying on the reader to supply — chiefly the fonts — is put inside it, and anything that would have to be executed is taken out.',
          ],
          t,
        ),
      }),
      el('button', {
        type: 'button',
        class: 'btn-primary mt-3 w-full',
        'data-action': 'archive-make',
        text: labelFor(['archive.make', 'Make an archive copy'], t),
        onclick: () => host.action?.('archive-make'),
      }),
      el('p', {
        class: 'hint mt-2',
        text: labelFor(
          [
            'archive.copyNote',
            'It downloads as a separate file. The document you are working on is not changed, because an archive copy has different fonts in it.',
          ],
          t,
        ),
      }),
    ]),
  ];

  if (report) {
    const detail = report.detail;
    children.push(
      el(
        'div',
        {
          class: `card card-pad ${detail.conformant ? '' : 'border-amber-300 dark:border-amber-700'}`,
          'data-archive-summary': '',
        },
        [
          el('h3', {
            class: 'text-sm font-semibold',
            text: detail.conformant
              ? labelFor(['archive.doneHeading', 'Written as PDF/A-2b'], t)
              : labelFor(['archive.partialHeading', 'Written, but not conformant'], t),
          }),
          el('p', { class: 'mt-1.5 text-sm font-medium', text: report.summary }),

          detail.fontsEmbedded.length
            ? el('div', { class: 'mt-3' }, [
                el('p', {
                  class: 'hint',
                  text: labelFor(
                    [
                      'archive.substituted',
                      'These fonts were only named by the document, so a font with the same letter widths was embedded in its place. Nothing moves on the page; a letter may be drawn a hair differently.',
                    ],
                    t,
                  ),
                }),
                el(
                  'ul',
                  { class: 'hint mt-1.5 list-disc space-y-0.5 ps-4', role: 'list', 'data-archive-fonts': '' },
                  detail.fontsEmbedded.map((font) =>
                    el('li', { text: `${font.was} → ${font.now}` }),
                  ),
                ),
              ])
            : null,

          detail.fontsUnfixable.length
            ? el('div', { class: 'mt-3', 'data-archive-unfixable': '' }, [
                el('p', {
                  class: 'text-sm font-medium',
                  text: labelFor(['archive.unfixableHeading', 'What could not be fixed'], t),
                }),
                el(
                  'ul',
                  { class: 'hint mt-1 list-disc space-y-0.5 ps-4', role: 'list' },
                  detail.fontsUnfixable.map((font) =>
                    el('li', {
                      text: labelFor(
                        [
                          'archive.unfixableFont',
                          '{name} is a font with no program in the file and no substitute this release can make. Its glyphs cannot be recovered.',
                        ],
                        t,
                      ).replace('{name}', font.baseFont || '(unnamed font)'),
                    }),
                  ),
                ),
              ])
            : null,

          detail.removed.length
            ? el('p', {
                class: 'hint mt-3',
                'data-archive-removed': '',
                text: labelFor(['archive.removed', 'Taken out: {list}.'], t).replace(
                  '{list}',
                  detail.removed.join(', '),
                ),
              })
            : null,
        ],
      ),
    );
  }

  children.push(
    el('div', { class: 'card card-pad' }, [
      el('h2', {
        class: 'text-sm font-semibold',
        text: labelFor(['archive.limitsHeading', 'What this does and does not claim'], t),
      }),
      el('ul', { class: 'hint mt-1.5 list-disc space-y-1 ps-4', role: 'list' }, [
        el('li', {
          text: labelFor(
            [
              'archive.limitLevel',
              'PDF/A-2b. Part 2 rather than 1 because part 1 forbids transparency, which most real documents contain. Level B promises the page looks the same; level A additionally promises a tagged reading order, which cannot be invented for a document that has none.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'archive.limitValidator',
              'This is a converter, not a validator. It fixes what it can identify and says what it could not. If the file has to be certified, check the result with veraPDF — that is what a validator is for.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'archive.limitFonts',
              'A font the document only named is replaced by one with the same widths, not the same drawing. That is what every converter does, and it is the only way to make such a file self-contained.',
            ],
            t,
          ),
        }),
        el('li', {
          text: labelFor(
            [
              'archive.limitScripts',
              'Scripts, launch actions and attachments are removed rather than refused — an archive cannot depend on code running.',
            ],
            t,
          ),
        }),
      ]),
    ]),
  );

  void session;
  return el('div', { class: 'space-y-4' }, children);
}

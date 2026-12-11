/**
 * AcroForm reading, filling, appearance generation and flattening.
 *
 * ## What a PDF form actually is
 *
 * Two overlapping structures that have to be kept in step:
 *
 *  - A **field tree** hanging off `/AcroForm /Fields`, which holds names and
 *    values. Fields nest, and a child inherits `/FT`, `/Ff`, `/DA` and `/V`
 *    from its parent, so reading only the leaf dictionary gets the type wrong
 *    on any form built by a real authoring tool.
 *  - **Widget annotations** in each page's `/Annots`, which hold the
 *    rectangle and the appearance. A field with one widget usually has the two
 *    dictionaries *merged into one object*; a field with several — the same
 *    question on every page, or a radio group — has a parent field with
 *    `/Kids` pointing at separate widgets.
 *
 * Both shapes are common, so every routine here treats "field" and "widget"
 * as separate things that sometimes happen to be the same object.
 *
 * ## Why appearance streams are regenerated rather than left to the reader
 *
 * A field's value lives in `/V`, but what is *drawn* comes from its `/AP /N`
 * appearance stream. Setting `/V` alone changes nothing on screen. There is a
 * flag for this — `/NeedAppearances true` asks the reader to regenerate them —
 * and Acrobat honours it, but plenty of viewers do not: Preview on macOS,
 * Chrome's and Firefox's built-in viewers, and most phone viewers show the old
 * appearance or nothing at all.
 *
 * The practical consequence is the one complaint that matters: the user fills
 * the form, sends it, and the recipient opens an empty form. So the appearance
 * stream is built here for every field that is written, and
 * `/NeedAppearances` is left off.
 *
 * ## Why flattening is offered
 *
 * A filled form is still a form — the recipient can edit the answers, and some
 * viewers will helpfully offer to. Flattening draws each appearance into the
 * page itself and removes the field, which is what people mean by "so they
 * can't change it". It is a one-way operation, which is why it is a choice
 * rather than the default.
 */

import { Ref, Name, PdfStream, PdfString, name, latin1, textString, toBytes } from './pdf-lex.js';
import { PdfError } from './pdf-doc.js';
import { ContentBuilder, num, literalString } from './pdf-content.js';
import {
  encodeWinAnsi,
  encodable,
  fontDict,
  resourceName,
  measure,
  wrap,
  fitSize,
  CAP_HEIGHT_RATIO,
  LINE_HEIGHT_RATIO,
  DEFAULT_FACE,
} from './pdf-fonts.js';
import { normaliseBox } from './pdf-geometry.js';

/** Field flag bits, 1-based as the specification numbers them. */
const FLAG = {
  readOnly: 1 << 0,
  required: 1 << 1,
  noExport: 1 << 2,
  // Text
  multiline: 1 << 12,
  password: 1 << 13,
  fileSelect: 1 << 20,
  doNotSpellCheck: 1 << 22,
  doNotScroll: 1 << 23,
  comb: 1 << 24,
  richText: 1 << 25,
  // Button
  noToggleToOff: 1 << 14,
  radio: 1 << 15,
  pushButton: 1 << 16,
  radiosInUnison: 1 << 25,
  // Choice
  combo: 1 << 17,
  edit: 1 << 18,
  sort: 1 << 19,
  multiSelect: 1 << 21,
  commitOnSelChange: 1 << 26,
};

/** Inner padding between a field's border and its text, in points. */
const PADDING = 2;

const asName = (value) => (value instanceof Name ? value.name : undefined);

/**
 * A PDF string's text.
 *
 * The decoder itself lives in `pdf-lex.js`, beside the string type: the PDF/A
 * writer needs the same thing for a document title, and two copies of a
 * character-encoding rule is one copy too many.
 */
const stringText = textString;

/**
 * Encode text for a `/V` value.
 *
 * Latin-1 where it fits, UTF-16BE otherwise. The appearance stream can only
 * *draw* Latin-1, but the stored value should still be correct for a reader
 * that re-renders it — losing the real value as well as the drawing would make
 * the field wrong in two places instead of one.
 */
function pdfText(text) {
  const source = String(text ?? '');
  let latin = true;
  for (const ch of source) {
    if (ch.codePointAt(0) > 0xff) {
      latin = false;
      break;
    }
  }
  if (latin) {
    const bytes = new Uint8Array(source.length);
    for (let i = 0; i < source.length; i += 1) bytes[i] = source.charCodeAt(i) & 0xff;
    return new PdfString(bytes, false);
  }

  const units = [];
  for (const ch of source) {
    const point = ch.codePointAt(0);
    if (point > 0xffff) {
      const adjusted = point - 0x10000;
      units.push(0xd800 + (adjusted >> 10), 0xdc00 + (adjusted & 0x3ff));
    } else {
      units.push(point);
    }
  }
  const bytes = new Uint8Array(2 + units.length * 2);
  bytes[0] = 0xfe;
  bytes[1] = 0xff;
  units.forEach((unit, i) => {
    bytes[2 + i * 2] = unit >> 8;
    bytes[3 + i * 2] = unit & 0xff;
  });
  return new PdfString(bytes, true);
}

/**
 * Walk up the /Parent chain for an inheritable key.
 *
 * `/FT` on a radio group lives on the parent while the widgets carry only
 * `/AP`; `/DA` is usually only on `/AcroForm`. Reading the leaf alone is how a
 * radio group gets misdetected as a text field.
 */
function inherited(rewriter, dict, key, depth = 0) {
  if (!(dict instanceof Map) || depth > 32) return undefined;
  if (dict.has(key)) return rewriter.deref(dict.get(key));
  return inherited(rewriter, rewriter.deref(dict.get('Parent')), key, depth + 1);
}

/** Fully qualified field name: the /T values from the root down, dot-joined. */
function qualifiedName(rewriter, dict, depth = 0) {
  if (!(dict instanceof Map) || depth > 32) return '';
  const own = stringText(rewriter.deref(dict.get('T')));
  const parent = qualifiedName(rewriter, rewriter.deref(dict.get('Parent')), depth + 1);
  if (!parent) return own;
  return own ? `${parent}.${own}` : parent;
}

/** Which /AP /N state turns a checkbox or radio widget on. */
function onStateFor(rewriter, widget) {
  const normal = rewriter.lookup(widget, 'AP', 'N');
  if (normal instanceof Map) {
    for (const key of normal.keys()) {
      if (key !== 'Off') return key;
    }
  }
  // No appearance dictionary to read a state from: /Yes is the near-universal
  // convention, and a generated appearance will use it.
  return 'Yes';
}

/** Choice field options as { value, label } pairs. */
function choiceOptions(rewriter, dict) {
  const opt = inherited(rewriter, dict, 'Opt');
  if (!Array.isArray(opt)) return [];

  return opt
    .map((entry) => {
      const resolved = rewriter.deref(entry);
      if (Array.isArray(resolved)) {
        return {
          value: stringText(rewriter.deref(resolved[0])),
          label: stringText(rewriter.deref(resolved[1])) || stringText(rewriter.deref(resolved[0])),
        };
      }
      const text = stringText(resolved);
      return { value: text, label: text };
    })
    .filter((entry) => entry.value !== '' || entry.label !== '');
}

/**
 * Read the form.
 *
 * Returns one entry per *field*, each listing the widgets that draw it, so the
 * UI can show a question once even when it appears on four pages.
 */
export function readForm(rewriter) {
  const form = rewriter.acroForm();
  const pageOf = new Map();

  // Widget -> page index, built from the pages rather than from the widget's
  // own /P, which is optional and frequently missing or stale.
  rewriter.pages.forEach((page, index) => {
    const annots = rewriter.deref(page.dict.get('Annots'));
    if (!Array.isArray(annots)) return;
    for (const ref of annots) {
      if (ref instanceof Ref) pageOf.set(ref.num, index);
    }
  });

  if (!form) {
    return { hasForm: false, fields: [], needAppearances: false, defaultAppearance: null };
  }

  const fields = [];
  const seen = new Set();

  const visit = (ref, depth = 0) => {
    if (depth > 32) return;
    const dict = rewriter.deref(ref);
    if (!(dict instanceof Map)) return;

    const key = ref instanceof Ref ? ref.num : null;
    if (key !== null) {
      if (seen.has(key)) return;
      seen.add(key);
    }

    const kids = rewriter.deref(dict.get('Kids'));
    const kidDicts = Array.isArray(kids) ? kids.map((k) => ({ ref: k, dict: rewriter.deref(k) })) : [];

    // A kid is a widget (not a nested field) when it has no name of its own.
    const kidsAreWidgets =
      kidDicts.length > 0 && kidDicts.every((k) => k.dict instanceof Map && !k.dict.has('T'));

    if (kidDicts.length && !kidsAreWidgets) {
      for (const kid of kidDicts) visit(kid.ref, depth + 1);
      return;
    }

    const type = asName(inherited(rewriter, dict, 'FT'));
    if (!type) {
      // Not a terminal field and not a recognisable one: a container with no
      // /FT anywhere. Descend in case it holds real fields.
      for (const kid of kidDicts) visit(kid.ref, depth + 1);
      return;
    }

    const flags = Number(inherited(rewriter, dict, 'Ff') ?? 0) || 0;
    const widgets = kidsAreWidgets
      ? kidDicts.map((k) => ({ ref: k.ref, dict: k.dict }))
      : [{ ref, dict }];

    const field = {
      ref,
      dict,
      name: qualifiedName(rewriter, dict),
      label: stringText(rewriter.deref(dict.get('TU'))) || qualifiedName(rewriter, dict),
      kind: kindOf(type, flags),
      flags: {
        readOnly: Boolean(flags & FLAG.readOnly),
        required: Boolean(flags & FLAG.required),
        multiline: Boolean(flags & FLAG.multiline),
        password: Boolean(flags & FLAG.password),
        comb: Boolean(flags & FLAG.comb),
        combo: Boolean(flags & FLAG.combo),
        edit: Boolean(flags & FLAG.edit),
        multiSelect: Boolean(flags & FLAG.multiSelect),
        radio: Boolean(flags & FLAG.radio),
        pushButton: Boolean(flags & FLAG.pushButton),
      },
      maxLen: Number(inherited(rewriter, dict, 'MaxLen') ?? 0) || 0,
      quadding: Number(inherited(rewriter, dict, 'Q') ?? 0) || 0,
      options: [],
      value: '',
      widgets: widgets.map((widget) => ({
        ref: widget.ref,
        dict: widget.dict,
        rect: normaliseBox(
          (rewriter.deref(widget.dict.get('Rect')) ?? []).map((v) => Number(rewriter.deref(v))),
        ),
        pageIndex: widget.ref instanceof Ref ? (pageOf.get(widget.ref.num) ?? 0) : 0,
        onState: onStateFor(rewriter, widget.dict),
      })),
    };

    const rawValue = inherited(rewriter, dict, 'V');
    if (field.kind === 'checkbox' || field.kind === 'radio') {
      field.value = asName(rawValue) ?? stringText(rawValue) ?? 'Off';
      if (field.value === '') field.value = 'Off';
      field.options = field.widgets.map((w) => w.onState);
    } else if (field.kind === 'choice') {
      field.options = choiceOptions(rewriter, dict);
      field.value = Array.isArray(rawValue)
        ? rawValue.map((v) => stringText(rewriter.deref(v))).join(', ')
        : stringText(rawValue);
    } else {
      field.value = stringText(rawValue);
    }

    field.pageIndex = field.widgets[0]?.pageIndex ?? 0;
    fields.push(field);
  };

  const roots = rewriter.deref(form.get('Fields'));
  if (Array.isArray(roots)) {
    for (const ref of roots) visit(ref);
  }

  // Document order, so the list reads the way the form does.
  fields.sort((a, b) => {
    if (a.pageIndex !== b.pageIndex) return a.pageIndex - b.pageIndex;
    const ra = a.widgets[0]?.rect ?? [0, 0, 0, 0];
    const rb = b.widgets[0]?.rect ?? [0, 0, 0, 0];
    if (Math.abs(rb[3] - ra[3]) > 4) return rb[3] - ra[3]; // higher on the page first
    return ra[0] - rb[0];
  });

  fields.forEach((field, index) => {
    field.id = `f${index}`;
  });

  return {
    hasForm: fields.some((f) => f.kind !== 'button'),
    fields,
    needAppearances: Boolean(rewriter.deref(form.get('NeedAppearances'))),
    defaultAppearance: stringText(rewriter.deref(form.get('DA'))),
  };
}

function kindOf(type, flags) {
  if (type === 'Tx') return 'text';
  if (type === 'Ch') return 'choice';
  if (type === 'Sig') return 'signature';
  if (type === 'Btn') {
    if (flags & FLAG.pushButton) return 'button';
    if (flags & FLAG.radio) return 'radio';
    return 'checkbox';
  }
  return 'text';
}

// ---------------------------------------------------------------------------
// Appearance streams
// ---------------------------------------------------------------------------

/** Background and border colours from a widget's /MK appearance dictionary. */
function widgetColors(rewriter, widget) {
  const mk = rewriter.deref(widget.dict.get('MK'));
  const read = (key) => {
    const arr = mk instanceof Map ? rewriter.deref(mk.get(key)) : null;
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const parts = arr.map((v) => Number(rewriter.deref(v)) || 0);
    if (parts.length === 1) return { gray: parts[0] };
    if (parts.length === 3) return { r: parts[0], g: parts[1], b: parts[2] };
    if (parts.length === 4) {
      // CMYK, converted the naive way: these are flat UI colours, not imagery.
      const [c, m, y, k] = parts;
      return { r: (1 - c) * (1 - k), g: (1 - m) * (1 - k), b: (1 - y) * (1 - k) };
    }
    return null;
  };
  return { background: read('BG'), border: read('BC') };
}

/** Border width from /BS, defaulting to the specification's 1 point. */
function borderWidth(rewriter, widget) {
  const bs = rewriter.deref(widget.dict.get('BS'));
  if (!(bs instanceof Map)) return 1;
  const w = Number(rewriter.deref(bs.get('W')));
  return Number.isFinite(w) ? Math.max(0, w) : 1;
}

/**
 * Parse a `/DA` default-appearance string for size and colour.
 *
 * It is a fragment of content stream — `/Helv 9 Tf 0 g` — so it is read as
 * tokens rather than with a regular expression per key. The font *name* is
 * deliberately ignored: it refers to the form's `/DR` resources, and the
 * generated appearance carries its own font instead, which is what keeps the
 * output readable in viewers whose `/DR` handling is incomplete.
 */
function parseDefaultAppearance(da) {
  const result = { size: 0, color: '#000000' };
  if (!da) return result;

  const tokens = String(da).trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === 'Tf' && i >= 1) {
      const size = Number(tokens[i - 1]);
      if (Number.isFinite(size) && size >= 0) result.size = size;
    } else if (token === 'g' && i >= 1) {
      const g = Number(tokens[i - 1]);
      if (Number.isFinite(g)) result.color = grayHex(g);
    } else if (token === 'rg' && i >= 3) {
      const [r, g, b] = [tokens[i - 3], tokens[i - 2], tokens[i - 1]].map(Number);
      if ([r, g, b].every(Number.isFinite)) result.color = rgbHex(r, g, b);
    }
  }
  return result;
}

const byteHex = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
const grayHex = (g) => `#${byteHex(g).repeat(3)}`;
const rgbHex = (r, g, b) => `#${byteHex(r)}${byteHex(g)}${byteHex(b)}`;

/**
 * Build a form XObject for a widget's normal appearance.
 *
 * The `/Tx BMC … EMC` bracket is the convention Acrobat uses to mark the part
 * of the stream it may regenerate. Keeping it means a reader that *does*
 * rebuild appearances replaces our drawing cleanly instead of drawing over it.
 */
function appearanceXObject(rewriter, { width, height, draw, face }) {
  const builder = new ContentBuilder();
  builder.raw('/Tx BMC');
  builder.save();
  draw(builder);
  builder.restore();
  builder.raw('EMC');

  const resources = new Map();
  if (face) {
    resources.set('Font', new Map([[resourceName(face), rewriter.allocate(fontDict(face))]]));
  }

  return new PdfStream(
    new Map([
      ['Type', name('XObject')],
      ['Subtype', name('Form')],
      ['FormType', 1],
      ['BBox', [0, 0, width, height]],
      ['Resources', resources],
    ]),
    builder.bytes(),
  );
}

/** Draw the widget's background and border inside its own box. */
function drawChrome(builder, { width, height, colors, border }) {
  if (colors.background) {
    builder.fillColor(colors.background).rect(0, 0, width, height).fill();
  }
  if (colors.border && border > 0) {
    builder
      .strokeColor(colors.border)
      .lineWidth(border)
      .rect(border / 2, border / 2, width - border, height - border)
      .stroke();
  }
}

/**
 * Appearance stream for a text or choice field.
 *
 * Three layouts, because one does not serve all three cases:
 *  - **comb** fields space each character across `/MaxLen` equal cells, which
 *    is how a form asks for one digit per box. Drawing such a field as plain
 *    left-aligned text puts the whole number in the first box.
 *  - **multiline** fields wrap and run from the top down.
 *  - everything else is one line, vertically centred on its cap height rather
 *    than on the full line height, which is what stops the text sitting
 *    visibly low in the box.
 */
/**
 * The largest font size that still looks like a form field.
 *
 * Auto-sized fields must not scale with the box: a notes box 90 points tall is
 * tall because it holds ten lines, not because its text should be 70 points.
 * Capping auto-size here is what keeps a one-word answer from being set in
 * display type.
 */
const AUTO_MAX_SIZE = 11;

/** Nothing smaller than this is worth drawing; below it, clip instead. */
const MIN_SIZE = 4;

/**
 * Decide the font size for a field's appearance.
 *
 * ## Why a requested size is not simply obeyed
 *
 * `/DA` carries the size, and honouring an author's explicit choice is the
 * right default. But the value found there is frequently not a choice at all:
 * when a field is auto-sized (`0 Tf`), many producers — pdf-lib among them —
 * compute a size to fill the *empty* box and write that number back into
 * `/DA`. The result is a 25-point field carrying "18" and a 91-point notes
 * box carrying "78", neither of which any human picked.
 *
 * Obeying those produces exactly what it sounds like: a one-word answer set in
 * 78-point type, clipped by the field border. That is the defect this
 * function exists to prevent.
 *
 * ## The rule
 *
 * A requested size is trusted only if it is *physically plausible* for the box
 * it is in — that is, if one line of it actually fits between the field's
 * insets. A size that cannot fit even a single line was never an authoring
 * decision; it is stale or computed data, so it is discarded and the field is
 * auto-sized instead.
 *
 * Auto-sizing then takes the smallest of three bounds: a readable maximum, the
 * height available for one line, and — for multiline — whatever is needed to
 * fit the actual text. Single-line text is also shrunk to fit the width, so a
 * long email address is made smaller rather than cut in half.
 */
function chooseSize({ requested, text, face, innerWidth, innerHeight, multiline }) {
  // The tallest a single line can be and still sit inside the box.
  const byHeight = innerHeight / LINE_HEIGHT_RATIO;

  const plausible = Number.isFinite(requested) && requested >= MIN_SIZE && requested <= byHeight;
  if (plausible) return requested;

  let size = Math.min(AUTO_MAX_SIZE, byHeight);

  if (multiline) {
    // Shrink further if the text needs more lines than the box has room for.
    size = fitSize(text, face, innerWidth, innerHeight, size, MIN_SIZE);
  } else if (text) {
    // Shrink to fit the width, so a long value is made smaller rather than
    // clipped halfway through a word.
    const needed = measure(text, face, size);
    if (needed > innerWidth && needed > 0) {
      size = Math.max(MIN_SIZE, (size * innerWidth) / needed);
    }
  }

  return Math.max(MIN_SIZE, size);
}

function textAppearance(rewriter, field, widget, text, appearance) {
  const [x0, y0, x1, y1] = widget.rect;
  const width = x1 - x0;
  const height = y1 - y0;
  const border = borderWidth(rewriter, widget);
  const colors = widgetColors(rewriter, widget);
  const inset = border + PADDING;
  const innerWidth = Math.max(1, width - inset * 2);
  const innerHeight = Math.max(1, height - inset * 2);

  const face = DEFAULT_FACE;
  const align = field.quadding === 1 ? 'center' : field.quadding === 2 ? 'right' : 'left';

  const multiline = field.flags.multiline;
  const size = chooseSize({ requested: appearance.size, text, face, innerWidth, innerHeight, multiline });

  return appearanceXObject(rewriter, {
    width,
    height,
    face,
    draw(builder) {
      drawChrome(builder, { width, height, colors, border });
      if (!text) return;

      // Clip to the box: a value longer than the field must be cut off, not
      // drawn across the rest of the page.
      builder.rect(inset, inset, innerWidth, innerHeight).clip().endPath();

      if (field.flags.comb && field.maxLen > 0 && !multiline) {
        drawComb(builder, text, { face, size, innerWidth, height, inset, maxLen: field.maxLen, color: appearance.color });
        return;
      }

      if (multiline) {
        const lines = wrap(text, face, size, innerWidth);
        const first = height - inset - size * CAP_HEIGHT_RATIO;
        builder.text(lines, { x: inset, y: first, face, size, color: appearance.color, align, width: innerWidth });
        return;
      }

      const single = text.replace(/[\r\n]+/g, ' ');
      const baseline = (height - size * CAP_HEIGHT_RATIO) / 2;
      builder.text([single], {
        x: inset,
        y: baseline,
        face,
        size,
        color: appearance.color,
        align,
        width: innerWidth,
      });
    },
  });
}

/** One character per cell, centred, as a comb field requires. */
function drawComb(builder, text, { face, size, innerWidth, height, inset, maxLen, color }) {
  const cell = innerWidth / maxLen;
  const baseline = (height - size * CAP_HEIGHT_RATIO) / 2;
  const chars = [...text].slice(0, maxLen);

  builder.raw('BT');
  builder.fillColor(color);
  builder.op(`/${resourceName(face)}`, num(size), 'Tf');
  chars.forEach((ch, index) => {
    const { bytes } = encodeWinAnsi(ch);
    if (!bytes.length) return;
    const centred = inset + cell * index + (cell - measure(ch, face, size)) / 2;
    builder.op('1 0 0 1', num(centred), num(baseline), 'Tm');
    builder.op(literalString(bytes), 'Tj');
  });
  builder.raw('ET');
}

/**
 * Appearance states for a checkbox or radio widget.
 *
 * Both states are drawn, because `/AS` selects between them and a missing
 * `/Off` makes an unticked box render as nothing — including the border, which
 * then appears to vanish when the user unticks it.
 *
 * The tick and the dot are drawn as vector paths rather than ZapfDingbats
 * characters. Acrobat uses the font, but that means the appearance depends on
 * the reader having it, and a missing glyph leaves a ticked box looking empty —
 * the worst possible failure for a checkbox.
 */
function buttonAppearances(rewriter, field, widget, appearance) {
  const [x0, y0, x1, y1] = widget.rect;
  const width = x1 - x0;
  const height = y1 - y0;
  const border = borderWidth(rewriter, widget);
  const colors = widgetColors(rewriter, widget);
  const radio = field.kind === 'radio';
  const mark = appearance.color;

  const off = appearanceXObject(rewriter, {
    width,
    height,
    draw(builder) {
      drawChrome(builder, { width, height, colors, border });
    },
  });

  const on = appearanceXObject(rewriter, {
    width,
    height,
    draw(builder) {
      drawChrome(builder, { width, height, colors, border });
      const cx = width / 2;
      const cy = height / 2;

      if (radio) {
        // A filled circle at 40% of the smaller side, drawn as four Béziers.
        const r = Math.min(width, height) * 0.2;
        const k = r * 0.5523;
        builder
          .fillColor(mark)
          .moveTo(cx + r, cy)
          .curveTo(cx + r, cy + k, cx + k, cy + r, cx, cy + r)
          .curveTo(cx - k, cy + r, cx - r, cy + k, cx - r, cy)
          .curveTo(cx - r, cy - k, cx - k, cy - r, cx, cy - r)
          .curveTo(cx + k, cy - r, cx + r, cy - k, cx + r, cy)
          .closePath()
          .fill();
        return;
      }

      // A tick, stroked with round caps so it reads as a pen mark.
      const s = Math.min(width, height);
      builder
        .strokeColor(mark)
        .lineWidth(Math.max(0.7, s * 0.12))
        .lineCap(1)
        .lineJoin(1)
        .moveTo(cx - s * 0.26, cy + s * 0.02)
        .lineTo(cx - s * 0.07, cy - s * 0.2)
        .lineTo(cx + s * 0.28, cy + s * 0.22)
        .stroke();
    },
  });

  return { off, on };
}

// ---------------------------------------------------------------------------
// Filling
// ---------------------------------------------------------------------------

/**
 * Write values into the form and regenerate the affected appearances.
 *
 * `values` is keyed by the field `id` from `readForm`, not by field name:
 * names are not reliably unique in real files, and two fields sharing a name
 * is exactly the case where writing by name fills the wrong one.
 *
 * Returns what happened per field so the UI can report honestly — in
 * particular, which values could not be drawn because the standard-14 fonts do
 * not cover the script they were typed in.
 */
export function fillForm(rewriter, form, values) {
  const written = [];
  const rejected = [];

  const formDict = rewriter.acroForm();
  const documentAppearance = parseDefaultAppearance(form.defaultAppearance);

  for (const field of form.fields) {
    if (!Object.hasOwn(values, field.id)) continue;
    if (field.kind === 'button' || field.kind === 'signature') continue;
    if (field.flags.readOnly) {
      rejected.push({ field, reason: 'read-only' });
      continue;
    }

    const raw = values[field.id];
    const fieldAppearance = parseDefaultAppearance(
      stringText(inherited(rewriter, field.dict, 'DA')) || form.defaultAppearance,
    );
    const appearance = {
      size: fieldAppearance.size || documentAppearance.size,
      color: fieldAppearance.color || documentAppearance.color,
    };

    if (field.kind === 'checkbox' || field.kind === 'radio') {
      applyButtonValue(rewriter, field, raw, appearance);
      written.push({ field, value: raw });
      continue;
    }

    const text = String(raw ?? '');
    const check = encodable(text);
    if (!check.ok) {
      // Store the real value so it is not lost, but say plainly that it cannot
      // be drawn. Writing a row of question marks instead would look like the
      // tool had mangled the text.
      field.dict.set('V', pdfText(text));
      rejected.push({ field, reason: 'unsupported-script', script: check.script, characters: check.missing });
      continue;
    }

    if (field.maxLen > 0 && text.length > field.maxLen) {
      rejected.push({ field, reason: 'too-long', limit: field.maxLen });
      continue;
    }

    field.dict.set('V', pdfText(text));
    field.dict.delete('DV');

    if (field.kind === 'choice') {
      // A combo box that is not editable must hold one of its own options, or
      // readers show the field as empty.
      const match = field.options.find((o) => o.value === text || o.label === text);
      if (match) field.dict.set('V', pdfText(match.value));
      else if (!field.flags.edit && field.options.length) {
        rejected.push({ field, reason: 'not-an-option' });
        continue;
      }
      field.dict.set('I', []);
    }

    for (const widget of field.widgets) {
      const stream = textAppearance(rewriter, field, widget, text, appearance);
      setNormalAppearance(rewriter, widget, stream);
    }
    written.push({ field, value: text });
  }

  // The appearances are now correct, so asking readers to rebuild them would
  // only invite them to undo this work with their own, worse, layout.
  formDict?.delete('NeedAppearances');

  return { written, rejected };
}

/** Set /V, /AS and the two appearance states for a checkbox or radio. */
function applyButtonValue(rewriter, field, raw, appearance) {
  const wanted = raw === true ? field.widgets[0]?.onState ?? 'Yes' : raw === false ? 'Off' : String(raw);

  field.dict.set('V', name(wanted === 'Off' ? 'Off' : wanted));

  for (const widget of field.widgets) {
    const isOn = wanted !== 'Off' && widget.onState === wanted;

    // Keep an appearance the document already provides: it was drawn to match
    // the rest of the form, and ours would stand out.
    const existing = rewriter.lookup(widget.dict, 'AP', 'N');
    const hasBoth = existing instanceof Map && existing.has('Off') && existing.has(widget.onState);

    if (!hasBoth) {
      const { off, on } = buttonAppearances(rewriter, field, widget, appearance);
      const states = new Map([
        ['Off', rewriter.allocate(off)],
        [widget.onState, rewriter.allocate(on)],
      ]);
      const ap = ensureMap(widget.dict, 'AP');
      ap.set('N', states);
      ap.delete('D');
    }

    widget.dict.set('AS', name(isOn ? widget.onState : 'Off'));
  }
}

function ensureMap(dict, key) {
  const existing = dict.get(key);
  if (existing instanceof Map) return existing;
  const created = new Map();
  dict.set(key, created);
  return created;
}

/** Replace a widget's normal appearance with a single stream. */
function setNormalAppearance(rewriter, widget, stream) {
  const ap = ensureMap(widget.dict, 'AP');
  ap.set('N', rewriter.allocate(stream));
  // A down appearance showing the old value would flash on click.
  ap.delete('D');
  widget.dict.delete('AS');
}

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

/**
 * Draw every field's appearance into its page and remove the form.
 *
 * The appearance is a form XObject with its own `/BBox` and optional
 * `/Matrix`, and it has to be fitted to the widget's `/Rect`. The algorithm is
 * the one the specification gives for annotation appearances: transform the
 * BBox corners by the Matrix, take the bounding box of the result, and scale
 * that to the Rect. Skipping it — just translating to the Rect's corner —
 * works for the common case where BBox and Rect are the same size and fails
 * visibly for everything else, which is why it is written out here.
 */
export function flattenForm(rewriter, form) {
  let drawn = 0;

  for (const field of form.fields) {
    for (const widget of field.widgets) {
      const page = rewriter.pages[widget.pageIndex];
      if (!page) continue;

      const stream = resolveAppearance(rewriter, widget);
      if (stream) {
        drawAppearance(rewriter, page, widget, stream);
        drawn += 1;
      }
      removeAnnotation(rewriter, page, widget.ref);
    }
  }

  rewriter.removeAcroForm();
  return { drawn };
}

/** The stream /AP /N currently resolves to, honouring /AS. */
function resolveAppearance(rewriter, widget) {
  const normal = rewriter.lookup(widget.dict, 'AP', 'N');
  if (normal instanceof PdfStream) return normal;

  if (normal instanceof Map) {
    const state = asName(rewriter.deref(widget.dict.get('AS')));
    const chosen = state ? rewriter.deref(normal.get(state)) : null;
    if (chosen instanceof PdfStream) return chosen;

    // No /AS: a state dictionary with one entry is unambiguous. With several,
    // drawing an arbitrary one would tick a box the user left blank, so draw
    // nothing.
    if (!state && normal.size === 1) {
      const only = rewriter.deref([...normal.values()][0]);
      if (only instanceof PdfStream) return only;
    }
  }
  return null;
}

function drawAppearance(rewriter, page, widget, stream) {
  const rect = widget.rect;
  const rectWidth = rect[2] - rect[0];
  const rectHeight = rect[3] - rect[1];
  if (!(rectWidth > 0) || !(rectHeight > 0)) return;

  const bbox = normaliseBox((rewriter.deref(stream.dict.get('BBox')) ?? []).map((v) => Number(rewriter.deref(v))));
  const matrix = rewriter.deref(stream.dict.get('Matrix'));
  const m = Array.isArray(matrix) && matrix.length === 6 ? matrix.map((v) => Number(rewriter.deref(v)) || 0) : [1, 0, 0, 1, 0, 0];

  // Bounding box of the transformed BBox.
  const corners = [
    [bbox[0], bbox[1]],
    [bbox[2], bbox[1]],
    [bbox[2], bbox[3]],
    [bbox[0], bbox[3]],
  ].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);

  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);

  const scaleX = spanX > 0 ? rectWidth / spanX : 1;
  const scaleY = spanY > 0 ? rectHeight / spanY : 1;

  const resourceKey = rewriter.addResource(page, 'XObject', 'FlatFld', rewriter.allocate(stream));

  const builder = new ContentBuilder();
  builder.save();
  builder.transform([
    scaleX,
    0,
    0,
    scaleY,
    rect[0] - Math.min(...xs) * scaleX,
    rect[1] - Math.min(...ys) * scaleY,
  ]);
  builder.drawXObject(resourceKey);
  builder.restore();

  rewriter.appendContent(page, builder.wrappedBytes());
}

/** Remove one annotation reference from a page's /Annots. */
function removeAnnotation(rewriter, page, ref) {
  const annots = rewriter.deref(page.dict.get('Annots'));
  if (!Array.isArray(annots)) return;

  const filtered = annots.filter((entry) => !(entry instanceof Ref && ref instanceof Ref && entry.num === ref.num));
  if (filtered.length === annots.length) return;

  if (filtered.length) page.dict.set('Annots', filtered);
  else page.dict.delete('Annots');
}


// ===========================================================================
// Creating fields — "prepare a form"
//
// The other direction from everything above. `readForm` discovers fields a
// document already has; this adds ones it does not, which is what turns a
// printed-and-scanned form into one somebody can type into.
//
// ## Why the field and the widget are one object
//
// The specification allows a field dictionary and its widget annotation to be
// separate objects joined by `/Parent` and `/Kids`, and that is what a field
// appearing on several pages needs. For a field created here there is exactly
// one widget, and the specification explicitly permits merging the two into a
// single dictionary. Doing that is not a shortcut: a parent-and-kid pair for
// one widget is the shape that most often confuses readers, because the type
// and the default appearance are inherited rather than present, and a reader
// that looks only at the leaf gets them wrong.
//
// `readForm` above handles both shapes, so a document that mixes fields this
// tool created with fields an authoring tool created still reads correctly.
// ===========================================================================

/** Field kinds that can be created, and the `/FT` each one needs. */
export const CREATABLE_KINDS = {
  text: { type: 'Tx', flags: 0 },
  multiline: { type: 'Tx', flags: FLAG.multiline },
  checkbox: { type: 'Btn', flags: 0 },
  radio: { type: 'Btn', flags: FLAG.radio | FLAG.noToggleToOff },
  dropdown: { type: 'Ch', flags: FLAG.combo },
  list: { type: 'Ch', flags: 0 },
  signature: { type: 'Sig', flags: 0 },
};

/**
 * The default appearance string every new field carries.
 *
 * `/Helv 0 Tf 0 g` — the zero is the specification's "size it to fit", which
 * is what a field someone will type an unknown amount into wants. The font
 * has to exist in `/AcroForm /DR`, which `ensureAcroForm` guarantees.
 */
const DEFAULT_DA = '/Helv 0 Tf 0 g';

/**
 * Make sure the document has an `/AcroForm`, and return it.
 *
 * A document with no form at all is the common case here — that is the whole
 * point of the tool — so the dictionary, its field list and its default
 * resources all have to be created. `/DR` is the one people forget: without a
 * font resource in it, a reader asked to regenerate an appearance has no font
 * to do it with, and some refuse to render the field at all.
 */
export function ensureAcroForm(rewriter) {
  const catalog = rewriter.get(rewriter.catalogRef);
  if (!(catalog instanceof Map)) throw new PdfError('no-catalog');

  let form = rewriter.deref(catalog.get('AcroForm'));
  if (!(form instanceof Map)) {
    form = new Map();
    catalog.set('AcroForm', rewriter.allocate(form));
  }

  if (!Array.isArray(rewriter.deref(form.get('Fields')))) form.set('Fields', []);
  if (!form.has('DA')) form.set('DA', new PdfString(toBytes(DEFAULT_DA)));
  if (!form.has('Q')) form.set('Q', 0);

  // The resource dictionary, with Helvetica under the name /DA refers to.
  const resources = ensureMap(form, 'DR');
  const fonts = ensureMap(resources, 'Font');
  if (!fonts.has('Helv')) fonts.set('Helv', rewriter.allocate(fontDict(DEFAULT_FACE)));

  // Signature fields need this, and it is harmless otherwise: it tells a
  // reader the document's appearance streams are ours and complete.
  form.delete('NeedAppearances');

  return form;
}

/**
 * A field name that is not already taken.
 *
 * Two fields with the same fully qualified name are *one* field with two
 * widgets as far as a reader is concerned — type in one and the other fills
 * in too. That is occasionally wanted and never wanted by accident, so a
 * requested name that collides gets a numeric suffix.
 */
export function uniqueFieldName(rewriter, form, preferred) {
  const taken = new Set();
  const walk = (ref, depth = 0) => {
    if (depth > 32) return;
    const dict = rewriter.deref(ref);
    if (!(dict instanceof Map)) return;
    const own = stringText(rewriter.deref(dict.get('T')));
    if (own) taken.add(own);
    const kids = rewriter.deref(dict.get('Kids'));
    if (Array.isArray(kids)) for (const kid of kids) walk(kid, depth + 1);
  };
  const roots = rewriter.deref(form.get('Fields'));
  if (Array.isArray(roots)) for (const ref of roots) walk(ref);

  const base = String(preferred ?? '').trim() || 'Field';
  if (!taken.has(base)) return base;

  let n = 2;
  while (taken.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

/**
 * Add one fillable field to a page.
 *
 * `rect` is `[x0, y0, x1, y1]` in PDF user space, which is what the widget's
 * `/Rect` wants and what the geometry module produces from a drag.
 *
 * @param {DocumentRewriter} rewriter
 * @param {object} page a page record from the rewriter
 * @param {{
 *   kind: keyof CREATABLE_KINDS,
 *   rect: number[],
 *   name?: string,
 *   tooltip?: string,
 *   required?: boolean,
 *   readOnly?: boolean,
 *   maxLen?: number,
 *   options?: string[],
 *   value?: string,
 *   group?: string,
 *   align?: 0 | 1 | 2,
 * }} spec
 */
export function addField(rewriter, page, spec) {
  const kind = CREATABLE_KINDS[spec?.kind] ? spec.kind : 'text';
  const shape = CREATABLE_KINDS[kind];

  const rect = normaliseWidgetRect(spec?.rect);
  if (!rect) return null;

  const form = ensureAcroForm(rewriter);

  // A radio button belongs to a group: every button sharing a group is one
  // field with several widgets, which is the only arrangement that makes them
  // mutually exclusive. So a radio goes through a different path entirely.
  if (kind === 'radio') return addRadioButton(rewriter, page, form, rect, spec);

  let flags = shape.flags;
  if (spec?.required) flags |= FLAG.required;
  if (spec?.readOnly) flags |= FLAG.readOnly;

  const fieldName = uniqueFieldName(rewriter, form, spec?.name || defaultNameFor(kind));

  const dict = new Map([
    // Both the field and the annotation, in one object. See the note above.
    ['Type', name('Annot')],
    ['Subtype', name('Widget')],
    ['FT', name(shape.type)],
    ['T', pdfText(fieldName)],
    ['Rect', rect],
    ['F', 4], // print — a field that does not print is invisible on paper
    ['P', page.ref],
    ['DA', new PdfString(toBytes(DEFAULT_DA))],
  ]);

  if (flags) dict.set('Ff', flags);
  if (spec?.tooltip) dict.set('TU', pdfText(spec.tooltip));
  if (Number.isInteger(spec?.align) && spec.align > 0) dict.set('Q', spec.align);

  if (shape.type === 'Tx') {
    const maxLen = Math.floor(Number(spec?.maxLen) || 0);
    if (maxLen > 0) dict.set('MaxLen', maxLen);
    dict.set('V', pdfText(spec?.value ?? ''));
  }

  if (shape.type === 'Ch') {
    const options = (Array.isArray(spec?.options) ? spec.options : [])
      .map((option) => String(option ?? '').trim())
      .filter(Boolean);
    dict.set('Opt', options.map((option) => pdfText(option)));
    const value = options.includes(spec?.value) ? spec.value : '';
    dict.set('V', pdfText(value));
  }

  if (kind === 'checkbox') {
    // `/AS` selects which appearance is showing, and must name a state that
    // exists in `/AP /N`. A checkbox with `/AS /Off` and no `/Off` appearance
    // renders as nothing at all in several readers.
    const on = spec?.exportValue ? String(spec.exportValue) : 'Yes';
    dict.set('V', name(spec?.value ? on : 'Off'));
    dict.set('AS', name(spec?.value ? on : 'Off'));
    dict.set('DV', name('Off'));
  }

  const ref = rewriter.allocate(dict);

  // Both lists, because they are two independent paths to the same widget: a
  // reader finds the field through /AcroForm and draws it through /Annots. A
  // field in only one of them either does not appear or does not work.
  appendToFields(rewriter, form, ref);
  appendToAnnots(rewriter, page, ref);

  const created = {
    ref,
    dict,
    name: fieldName,
    kind,
    rect,
    exportValue: kind === 'checkbox' ? (spec?.exportValue ?? 'Yes') : undefined,
  };

  refreshNewFieldAppearance(rewriter, created);
  return created;
}

/**
 * Add one button to a radio group, creating the group's parent if needed.
 *
 * The parent holds the name, the type and the value; each kid holds a
 * rectangle and an appearance whose "on" state is that kid's export value.
 * Selecting one is a matter of the parent's `/V` naming that state, which is
 * what makes the group exclusive without any script.
 */
function addRadioButton(rewriter, page, form, rect, spec) {
  // `group` is what ties buttons together, but a caller that passed only a
  // name meant that to be the group — a radio's name *is* its group, since
  // the buttons share one field.
  const group = String(spec?.group ?? spec?.name ?? '').trim() || 'Choice';
  const parentRef = findRadioGroup(rewriter, form, group) ?? createRadioGroup(rewriter, form, group, spec);
  const parent = rewriter.deref(parentRef);
  if (!(parent instanceof Map)) return null;

  const kids = Array.isArray(rewriter.deref(parent.get('Kids')))
    ? rewriter.deref(parent.get('Kids'))
    : [];

  // Export values have to differ within a group, or two buttons answer to the
  // same state and both light up together.
  const used = new Set();
  for (const kid of kids) {
    const dict = rewriter.deref(kid);
    const appearances = dict instanceof Map ? rewriter.deref(dict.get('AP')) : null;
    const normal = appearances instanceof Map ? rewriter.deref(appearances.get('N')) : null;
    if (normal instanceof Map) for (const key of normal.keys()) if (key !== 'Off') used.add(key);
  }

  let exportValue = String(spec?.exportValue ?? '').trim() || `Option${kids.length + 1}`;
  let n = kids.length + 1;
  while (used.has(exportValue)) {
    n += 1;
    exportValue = `Option${n}`;
  }

  const dict = new Map([
    ['Type', name('Annot')],
    ['Subtype', name('Widget')],
    ['Rect', rect],
    ['F', 4],
    ['P', page.ref],
    ['Parent', parentRef],
    ['AS', name('Off')],
  ]);

  const ref = rewriter.allocate(dict);
  parent.set('Kids', [...kids, ref]);
  appendToAnnots(rewriter, page, ref);

  const created = { ref, dict, name: group, kind: 'radio', rect, exportValue, parentRef };
  refreshNewFieldAppearance(rewriter, created);
  return created;
}

function findRadioGroup(rewriter, form, group) {
  const roots = rewriter.deref(form.get('Fields'));
  if (!Array.isArray(roots)) return null;

  for (const ref of roots) {
    const dict = rewriter.deref(ref);
    if (!(dict instanceof Map)) continue;
    if (asName(rewriter.deref(dict.get('FT'))) !== 'Btn') continue;
    const flags = Number(rewriter.deref(dict.get('Ff'))) || 0;
    if (!(flags & FLAG.radio)) continue;
    if (stringText(rewriter.deref(dict.get('T'))) === group) return ref;
  }
  return null;
}

function createRadioGroup(rewriter, form, group, spec) {
  const unique = uniqueFieldName(rewriter, form, group);
  let flags = FLAG.radio | FLAG.noToggleToOff;
  if (spec?.required) flags |= FLAG.required;
  if (spec?.readOnly) flags |= FLAG.readOnly;

  const parent = new Map([
    ['FT', name('Btn')],
    ['T', pdfText(unique)],
    ['Ff', flags],
    ['V', name('Off')],
    ['DV', name('Off')],
    ['DA', new PdfString(toBytes(DEFAULT_DA))],
    ['Kids', []],
  ]);
  if (spec?.tooltip) parent.set('TU', pdfText(spec.tooltip));

  const ref = rewriter.allocate(parent);
  appendToFields(rewriter, form, ref);
  return ref;
}

/**
 * Draw the appearance a brand-new field starts with.
 *
 * An empty text field still needs an `/AP /N`: without one, readers that do
 * not regenerate appearances draw nothing, so the field is invisible and
 * unclickable — which looks exactly like the tool having failed. The chrome
 * (border and background) is the whole of what an empty field shows, and it
 * is also the only cue that there is something here to type in.
 */
function refreshNewFieldAppearance(rewriter, created) {
  const [x0, y0, x1, y1] = created.rect;
  const width = x1 - x0;
  const height = y1 - y0;
  const colors = { background: '#ffffff', border: '#5b6472' };
  const border = 1;

  if (created.kind === 'checkbox' || created.kind === 'radio') {
    const radio = created.kind === 'radio';
    const off = appearanceXObject(rewriter, {
      width,
      height,
      draw(builder) {
        drawFieldChrome(builder, { width, height, colors, border, round: radio });
      },
    });
    const on = appearanceXObject(rewriter, {
      width,
      height,
      draw(builder) {
        drawFieldChrome(builder, { width, height, colors, border, round: radio });
        drawFieldMark(builder, { width, height, radio, color: '#101010' });
      },
    });

    const appearances = ensureMap(created.dict, 'AP');
    appearances.set(
      'N',
      new Map([
        ['Off', rewriter.allocate(off)],
        [created.exportValue ?? 'Yes', rewriter.allocate(on)],
      ]),
    );
    return;
  }

  const stream = appearanceXObject(rewriter, {
    width,
    height,
    face: DEFAULT_FACE,
    draw(builder) {
      drawFieldChrome(builder, { width, height, colors, border, round: false });
    },
  });
  const appearances = ensureMap(created.dict, 'AP');
  appearances.set('N', rewriter.allocate(stream));
}

/** A field's own border and background, round for a radio button. */
function drawFieldChrome(builder, { width, height, colors, border, round }) {
  if (round) {
    const r = Math.min(width, height) / 2;
    const cx = width / 2;
    const cy = height / 2;
    const k = r * 0.5523;
    builder.fillColor(colors.background);
    builder.moveTo(cx - r, cy);
    builder.curveTo(cx - r, cy + k, cx - k, cy + r, cx, cy + r);
    builder.curveTo(cx + k, cy + r, cx + r, cy + k, cx + r, cy);
    builder.curveTo(cx + r, cy - k, cx + k, cy - r, cx, cy - r);
    builder.curveTo(cx - k, cy - r, cx - r, cy - k, cx - r, cy);
    builder.closePath();
    builder.fill();

    builder.strokeColor(colors.border).lineWidth(border);
    builder.moveTo(cx - r + border / 2, cy);
    builder.curveTo(cx - r + border / 2, cy + k, cx - k, cy + r - border / 2, cx, cy + r - border / 2);
    builder.curveTo(cx + k, cy + r - border / 2, cx + r - border / 2, cy + k, cx + r - border / 2, cy);
    builder.curveTo(cx + r - border / 2, cy - k, cx + k, cy - r + border / 2, cx, cy - r + border / 2);
    builder.curveTo(cx - k, cy - r + border / 2, cx - r + border / 2, cy - k, cx - r + border / 2, cy);
    builder.closePath();
    builder.stroke();
    return;
  }

  drawChrome(builder, { width, height, colors, border });
}

/**
 * The tick or the dot, as vector paths.
 *
 * The same choice as `buttonAppearances` makes, for the same reason: drawing
 * these from ZapfDingbats means a reader without the font shows a ticked box
 * as empty, which is the worst way for a checkbox to fail.
 */
function drawFieldMark(builder, { width, height, radio, color }) {
  const cx = width / 2;
  const cy = height / 2;

  if (radio) {
    const r = Math.min(width, height) * 0.22;
    const k = r * 0.5523;
    builder.fillColor(color);
    builder.moveTo(cx - r, cy);
    builder.curveTo(cx - r, cy + k, cx - k, cy + r, cx, cy + r);
    builder.curveTo(cx + k, cy + r, cx + r, cy + k, cx + r, cy);
    builder.curveTo(cx + r, cy - k, cx + k, cy - r, cx, cy - r);
    builder.curveTo(cx - k, cy - r, cx - r, cy - k, cx - r, cy);
    builder.closePath();
    builder.fill();
    return;
  }

  const s = Math.min(width, height) * 0.3;
  builder
    .strokeColor(color)
    .lineWidth(Math.max(1, s * 0.3))
    .lineCap(1)
    .lineJoin(1)
    .moveTo(cx - s, cy)
    .lineTo(cx - s * 0.2, cy - s * 0.7)
    .lineTo(cx + s, cy + s * 0.6)
    .stroke();
}

/** `[x0, y0, x1, y1]`, corners ordered, big enough to click. */
function normaliseWidgetRect(rect) {
  if (!Array.isArray(rect) || rect.length < 4) return null;
  const nums = rect.slice(0, 4).map(Number);
  if (!nums.every(Number.isFinite)) return null;

  const [a, b, c, d] = nums;
  const out = [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  // Below about this size a field cannot be hit with a mouse, let alone a
  // finger, and a zero-height one is invisible.
  if (out[2] - out[0] < MIN_FIELD_SIDE || out[3] - out[1] < MIN_FIELD_SIDE) return null;
  return out;
}

/** Smallest field side, in points. Roughly 4mm: a touchable target. */
const MIN_FIELD_SIDE = 8;

function defaultNameFor(kind) {
  const labels = {
    text: 'Text',
    multiline: 'Notes',
    checkbox: 'Tick',
    dropdown: 'Choice',
    list: 'List',
    signature: 'Signature',
  };
  return labels[kind] ?? 'Field';
}

function appendToFields(rewriter, form, ref) {
  const fields = rewriter.deref(form.get('Fields'));
  form.set('Fields', Array.isArray(fields) ? [...fields, ref] : [ref]);
}

function appendToAnnots(rewriter, page, ref) {
  const annots = rewriter.deref(page.dict.get('Annots'));
  page.dict.set('Annots', Array.isArray(annots) ? [...annots, ref] : [ref]);
}

export { FLAG, stringText, pdfText, parseDefaultAppearance };

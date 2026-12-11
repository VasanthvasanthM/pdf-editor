/**
 * Drawing routines for the markup, shape and fill-and-sign tools.
 *
 * ## Why these live in their own module
 *
 * `pdf-edit.js` owns the editing *session* — what the user has done and how it
 * becomes a file. It already carried the four original placement kinds inline,
 * which was fine at four. The Acrobat-style tool strip adds nineteen more, and
 * inlining those would have turned a 650-line session into a 1,500-line one
 * whose subject was no longer the session. So the session keeps the dispatch
 * and this module keeps the ink.
 *
 * ## The coordinate contract — read this before adding a kind
 *
 * Every routine here is called **inside an already-applied placement matrix**,
 * so it draws in plain upright coordinates from `(0, 0)` to
 * `(box.width, box.height)`, in points. The page's own rotation and the
 * placement's offset have been handled by the caller.
 *
 * Within that box, **y points up**, as it does everywhere in PDF user space.
 * The browser's y points down. Geometry captured from a pointer is therefore
 * flipped once, in the UI, before it is stored — never here, or it would be
 * flipped again on every redraw.
 *
 * Point geometry is stored **normalised to 0..1 of the placement box**, the
 * same convention `drawInk` established for signatures. That is what lets an
 * arrow or a polygon be dragged to a new size without re-sampling its path,
 * and what lets a stored edit survive being reopened at a different zoom.
 *
 * ## Why shapes are content streams rather than annotations
 *
 * Acrobat writes most of these as `/Annot` objects, which stay editable in
 * Acrobat afterwards. Written into the page content stream instead, they are
 * part of the page: every viewer shows them identically, printing is exactly
 * what is seen, and nothing can be deleted by a recipient who opens the file
 * in a reader with a comment panel. For an editor whose promise is "what you
 * downloaded is what you get", that is the right trade — but it is a trade,
 * and the comment tools that are *meant* to stay reviewable (`note`) are the
 * place to revisit it.
 */

import { strokePath } from './pdf-content.js';
import { wrap, fitSize, DEFAULT_FACE, boldFace, CAP_HEIGHT_RATIO, LINE_HEIGHT_RATIO } from './pdf-fonts.js';

/** Below this, a cell's wording is unreadable; it is clipped instead. */
const TABLE_MIN_SIZE = 4;

/** Kinds this module knows how to draw. */
export const SHAPE_KINDS = new Set([
  'rect',
  'ellipse',
  'line',
  'arrow',
  'polyline',
  'polygon',
  'cloud',
  'callout',
  'highlight',
  'underline',
  'strike',
  'cross',
  'dot',
  'circle-around',
  'cross-out',
  'caret',
  'stamp',
  'table',
  'note',
]);

/** Bézier constant for approximating a quarter circle. */
const KAPPA = 0.5522847498;

/**
 * Stroke width in points.
 *
 * Stored as a plain number of points rather than a fraction of the box,
 * because a border is a border: scaling a rectangle should not thicken its
 * outline, which is what a normalised width would do. Ink is the exception
 * and keeps its own normalised width, because a signature enlarged *should*
 * get a proportionally heavier stroke.
 */
function strokeWidth(placement, fallback = 1.5) {
  const value = Number(placement.strokeWidth);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Normalised points -> box points. Pass `close` for a closed path. */
function pathFrom(placement, box, { key = 'points' } = {}) {
  const raw = Array.isArray(placement[key]) ? placement[key] : [];
  return raw
    .filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))
    .map((p) => ({ x: p.x * box.width, y: p.y * box.height }));
}

/** Apply stroke colour, width and joins in one go. */
function setStroke(builder, placement, fallbackWidth) {
  return builder
    .strokeColor(placement.color ?? '#d92b2b')
    .lineWidth(strokeWidth(placement, fallbackWidth))
    .lineCap(1)
    .lineJoin(1);
}

/**
 * Translucency, as the `GS<percent>` name `pdf-edit.js` decodes.
 *
 * Clamped to whole percents because the name *is* the value: `GS40` is the
 * only record that the state meant 0.4, so a fractional percent would be
 * silently rounded on the way back and the two would disagree.
 */
function applyOpacity(builder, placement, fallback = 1) {
  const raw = Number(placement.opacity);
  const value = Number.isFinite(raw) ? raw : fallback;
  if (value >= 1) return builder;
  const percent = Math.max(1, Math.min(99, Math.round(value * 100)));
  return builder.graphicsState(`GS${percent}`);
}

/** True when the shape asks for a filled interior. */
function hasFill(placement) {
  return Boolean(placement.fill) && placement.fill !== 'none';
}

/** Emit the right painting operator for the fill/stroke combination. */
function paint(builder, placement) {
  const filled = hasFill(placement);
  const stroked = placement.stroke !== false;
  if (filled && stroked) return builder.fillAndStroke();
  if (filled) return builder.fill();
  if (stroked) return builder.stroke();
  return builder.endPath();
}

// ---------------------------------------------------------------------------
// Closed shapes
// ---------------------------------------------------------------------------

/**
 * A rectangle, optionally with rounded corners.
 *
 * Inset by half the stroke width so the drawn outline sits inside the box the
 * user dragged. Without it a 6pt border straddles the edge and the shape ends
 * up 3pt larger than the handles implied in every direction — small, but it is
 * exactly the kind of drift that makes a tool feel imprecise.
 */
function drawRect(builder, placement, box) {
  const half = placement.stroke === false ? 0 : strokeWidth(placement) / 2;
  const x = half;
  const y = half;
  const width = Math.max(0, box.width - half * 2);
  const height = Math.max(0, box.height - half * 2);
  if (width <= 0 || height <= 0) return;

  applyOpacity(builder, placement);
  if (hasFill(placement)) builder.fillColor(placement.fill);
  if (placement.stroke !== false) setStroke(builder, placement);
  if (Array.isArray(placement.dash) && placement.dash.length) {
    builder.dash(placement.dash.map((n) => n * strokeWidth(placement)));
  }

  const radius = Math.min(Number(placement.radius) || 0, width / 2, height / 2);
  if (radius > 0) {
    const k = radius * KAPPA;
    builder
      .moveTo(x + radius, y)
      .lineTo(x + width - radius, y)
      .curveTo(x + width - radius + k, y, x + width, y + radius - k, x + width, y + radius)
      .lineTo(x + width, y + height - radius)
      .curveTo(
        x + width,
        y + height - radius + k,
        x + width - radius + k,
        y + height,
        x + width - radius,
        y + height,
      )
      .lineTo(x + radius, y + height)
      .curveTo(x + radius - k, y + height, x, y + height - radius + k, x, y + height - radius)
      .lineTo(x, y + radius)
      .curveTo(x, y + radius - k, x + radius - k, y, x + radius, y)
      .closePath();
  } else {
    builder.rect(x, y, width, height);
  }
  paint(builder, placement);
}

/** An ellipse inscribed in the box, as four Bézier quadrants. */
function drawEllipse(builder, placement, box) {
  const half = placement.stroke === false ? 0 : strokeWidth(placement) / 2;
  const rx = Math.max(0, box.width / 2 - half);
  const ry = Math.max(0, box.height / 2 - half);
  if (rx <= 0 || ry <= 0) return;

  const cx = box.width / 2;
  const cy = box.height / 2;
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;

  applyOpacity(builder, placement);
  if (hasFill(placement)) builder.fillColor(placement.fill);
  if (placement.stroke !== false) setStroke(builder, placement);

  builder
    .moveTo(cx - rx, cy)
    .curveTo(cx - rx, cy + ky, cx - kx, cy + ry, cx, cy + ry)
    .curveTo(cx + kx, cy + ry, cx + rx, cy + ky, cx + rx, cy)
    .curveTo(cx + rx, cy - ky, cx + kx, cy - ry, cx, cy - ry)
    .curveTo(cx - kx, cy - ry, cx - rx, cy - ky, cx - rx, cy)
    .closePath();
  paint(builder, placement);
}

/** A closed polygon through the stored points. */
function drawPolygon(builder, placement, box) {
  const points = pathFrom(placement, box);
  if (points.length < 2) return;

  applyOpacity(builder, placement);
  if (hasFill(placement)) builder.fillColor(placement.fill);
  if (placement.stroke !== false) setStroke(builder, placement);

  builder.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i += 1) builder.lineTo(points[i].x, points[i].y);
  builder.closePath();
  paint(builder, placement);
}

/**
 * Connected straight lines — an open polygon.
 *
 * Deliberately not smoothed. `strokePath` would curve it, which is right for
 * freehand ink and wrong here: the user clicked those vertices and expects the
 * corners they placed.
 */
function drawPolyline(builder, placement, box) {
  const points = pathFrom(placement, box);
  if (points.length < 2) return;

  applyOpacity(builder, placement);
  setStroke(builder, placement);
  builder.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i += 1) builder.lineTo(points[i].x, points[i].y);
  builder.stroke();
}

/**
 * A revision cloud: the polygon's outline replaced by outward scallops.
 *
 * Each edge is walked in steps of roughly the scallop diameter and every step
 * becomes a semicircular bulge on the outside of the path. The arc is drawn
 * with two Béziers because a PDF has no arc operator.
 */
function drawCloud(builder, placement, box) {
  const points = pathFrom(placement, box);
  if (points.length < 2) return;

  const radius = Math.max(3, Number(placement.scallop) || Math.min(box.width, box.height) * 0.05);

  applyOpacity(builder, placement);
  if (hasFill(placement)) builder.fillColor(placement.fill);
  setStroke(builder, placement);

  // Walk the closed path, emitting one bulge per step.
  const loop = [...points, points[0]];
  let started = false;

  for (let i = 0; i < loop.length - 1; i += 1) {
    const from = loop[i];
    const to = loop[i + 1];
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length < 0.01) continue;

    const steps = Math.max(1, Math.round(length / (radius * 1.8)));
    const ux = dx / length;
    const uy = dy / length;
    // Outward normal for a clockwise path; which side it lands on only
    // changes which way the scallops face, never whether it closes.
    const nx = uy;
    const ny = -ux;
    const span = length / steps;

    if (!started) {
      builder.moveTo(from.x, from.y);
      started = true;
    }

    for (let step = 0; step < steps; step += 1) {
      const sx = from.x + ux * span * step;
      const sy = from.y + uy * span * step;
      const ex = from.x + ux * span * (step + 1);
      const ey = from.y + uy * span * (step + 1);
      const bulge = span * 0.55;

      builder.curveTo(
        sx + nx * bulge,
        sy + ny * bulge,
        ex + nx * bulge,
        ey + ny * bulge,
        ex,
        ey,
      );
    }
  }

  builder.closePath();
  paint(builder, placement);
}

// ---------------------------------------------------------------------------
// Open shapes
// ---------------------------------------------------------------------------

/** Endpoints of a line or arrow, normalised, with sensible defaults. */
function endpoints(placement, box) {
  const from = placement.from ?? { x: 0, y: 1 };
  const to = placement.to ?? { x: 1, y: 0 };
  return {
    x1: (Number(from.x) || 0) * box.width,
    y1: (Number(from.y) || 0) * box.height,
    x2: (Number(to.x) || 0) * box.width,
    y2: (Number(to.y) || 0) * box.height,
  };
}

function drawLine(builder, placement, box) {
  const { x1, y1, x2, y2 } = endpoints(placement, box);
  applyOpacity(builder, placement);
  setStroke(builder, placement);
  if (Array.isArray(placement.dash) && placement.dash.length) {
    builder.dash(placement.dash.map((n) => n * strokeWidth(placement)));
  }
  builder.moveTo(x1, y1).lineTo(x2, y2).stroke();
}

/**
 * An arrow: a line whose shaft stops short of a filled triangular head.
 *
 * Stopping the shaft matters. Drawn full length under the head, a heavy stroke
 * pokes out of the tip as a blunt nub, which is the difference between an
 * arrow that looks drawn and one that looks like a bug.
 */
function drawArrow(builder, placement, box) {
  const { x1, y1, x2, y2 } = endpoints(placement, box);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (length < 0.01) return;

  const width = strokeWidth(placement, 1.5);
  const head = Math.min(length * 0.42, Math.max(width * 3.2, 7));
  const halfWidth = head * 0.42;
  const ux = dx / length;
  const uy = dy / length;
  const baseX = x2 - ux * head;
  const baseY = y2 - uy * head;
  // Perpendicular, for the two back corners of the head.
  const px = -uy * halfWidth;
  const py = ux * halfWidth;

  applyOpacity(builder, placement);
  setStroke(builder, placement);
  builder.moveTo(x1, y1).lineTo(baseX, baseY).stroke();

  builder
    .fillColor(placement.color ?? '#d92b2b')
    .moveTo(x2, y2)
    .lineTo(baseX + px, baseY + py)
    .lineTo(baseX - px, baseY - py)
    .closePath()
    .fill();
}

// ---------------------------------------------------------------------------
// Text markup
// ---------------------------------------------------------------------------

/**
 * A highlight over a run of text.
 *
 * Alpha plus `/Multiply` — set by `alphaState` — so the words stay legible
 * through the colour. A plain opaque fill would erase them, which is the
 * classic broken-highlighter bug.
 */
function drawHighlight(builder, placement, box) {
  applyOpacity(builder, placement, 0.4);
  builder
    .fillColor(placement.color ?? '#ffd400')
    .rect(0, 0, box.width, box.height)
    .fill();
}

/** A rule along the bottom of the marked run. */
/**
 * Where the words actually sit inside the marked box.
 *
 * A snapped markup carries the line's baseline and font size, because the box
 * on its own cannot say where the glyphs are: it stretches from under the
 * descenders to above the ascenders, and the share of it the letters occupy
 * changes with every typeface. The fractions below are the fallback for a
 * mark the user dragged over something with no extractable text.
 */
function runMetrics(placement, box) {
  const fontSize = placement.fontSize > 0 ? placement.fontSize : box.height / 1.18;
  const baseline = placement.baseline > 0 ? placement.baseline : box.height * 0.186;
  return { fontSize, baseline };
}

function drawUnderline(builder, placement, box) {
  const { fontSize, baseline } = runMetrics(placement, box);
  const weight = strokeWidth(placement, Math.max(0.6, fontSize * 0.055));
  // One eighth of an em below the baseline — close enough to touch the word
  // without colliding with the descenders of g, p and y.
  const y = Math.max(weight / 2, baseline - fontSize * 0.12);
  applyOpacity(builder, placement);
  builder
    .strokeColor(placement.color ?? '#d92b2b')
    .lineWidth(weight)
    .lineCap(0)
    .moveTo(0, y)
    .lineTo(box.width, y)
    .stroke();
}

/** A rule through the middle of the marked run. */
function drawStrike(builder, placement, box) {
  const { fontSize, baseline } = runMetrics(placement, box);
  const weight = strokeWidth(placement, Math.max(0.6, fontSize * 0.055));
  // Half the x-height above the baseline, which is where a strike has to land
  // to read as struck through rather than as a second underline.
  const y = Math.min(box.height - weight / 2, baseline + fontSize * 0.26);
  applyOpacity(builder, placement);
  builder
    .strokeColor(placement.color ?? '#d92b2b')
    .lineWidth(weight)
    .lineCap(0)
    .moveTo(0, y)
    .lineTo(box.width, y)
    .stroke();
}

// ---------------------------------------------------------------------------
// Fill and Sign marks
// ---------------------------------------------------------------------------

/** A crossmark: the X of the fill-and-sign palette. */
function drawCross(builder, placement, box) {
  const s = Math.min(box.width, box.height);
  const cx = box.width / 2;
  const cy = box.height / 2;
  const arm = s * 0.34;

  builder
    .strokeColor(placement.color ?? '#1a1a1a')
    .lineWidth(Math.max(0.8, s * 0.13))
    .lineCap(1)
    .moveTo(cx - arm, cy - arm)
    .lineTo(cx + arm, cy + arm)
    .moveTo(cx + arm, cy - arm)
    .lineTo(cx - arm, cy + arm)
    .stroke();
}

/** A filled dot, for ticking a radio option on a scanned form. */
function drawDot(builder, placement, box) {
  const r = Math.min(box.width, box.height) * 0.22;
  const cx = box.width / 2;
  const cy = box.height / 2;
  const k = r * KAPPA;

  builder
    .fillColor(placement.color ?? '#1a1a1a')
    .moveTo(cx - r, cy)
    .curveTo(cx - r, cy + k, cx - k, cy + r, cx, cy + r)
    .curveTo(cx + k, cy + r, cx + r, cy + k, cx + r, cy)
    .curveTo(cx + r, cy - k, cx + k, cy - r, cx, cy - r)
    .curveTo(cx - k, cy - r, cx - r, cy - k, cx - r, cy)
    .closePath()
    .fill();
}

/** An unfilled ellipse drawn *around* something already on the page. */
function drawCircleAround(builder, placement, box) {
  drawEllipse(
    builder,
    { ...placement, fill: null, stroke: true, strokeWidth: strokeWidth(placement, 1.6) },
    box,
  );
}

/** A single rule through something on the page — the palette's "cross out". */
function drawCrossOut(builder, placement, box) {
  const weight = strokeWidth(placement, Math.max(1, box.height * 0.09));
  builder
    .strokeColor(placement.color ?? '#1a1a1a')
    .lineWidth(weight)
    .lineCap(1)
    .moveTo(0, box.height / 2)
    .lineTo(box.width, box.height / 2)
    .stroke();
}

// ---------------------------------------------------------------------------
// Composite marks
// ---------------------------------------------------------------------------

/**
 * A proofreader's caret, marking where words should be inserted.
 *
 * Drawn as the classic wedge sitting on the baseline rather than as a bare
 * "v": on a dense page a plain tick reads as a checkmark, and the one thing
 * this mark must not be mistaken for is approval.
 */
function drawCaret(builder, placement, box) {
  const icon = markBox(placement, box);
  drawCaretIcon(builder, placement, icon);
  drawMarkText(builder, placement, box, icon);
}

function drawCaretIcon(builder, placement, box) {
  const w = box.width;
  const h = box.height;
  const weight = strokeWidth(placement, Math.max(0.8, w * 0.12));

  builder
    .strokeColor(placement.color ?? '#d92b2b')
    .lineWidth(weight)
    .lineCap(1)
    .lineJoin(1)
    .moveTo(0, h)
    .lineTo(w / 2, h * 0.32)
    .lineTo(w, h)
    .moveTo(w * 0.18, 0)
    .lineTo(w * 0.82, 0)
    .stroke();
}

/**
 * A text callout: a leader line from a point on the page to a labelled box.
 *
 * The box occupies the placement; the leader's origin is stored normalised and
 * is allowed to fall outside 0..1, which is how it reaches the thing it is
 * pointing at without enlarging the box the user drags.
 */
function drawCallout(builder, placement, box) {
  const origin = placement.origin ?? { x: -0.35, y: 0.5 };
  const ox = Number(origin.x) * box.width;
  const oy = Number(origin.y) * box.height;
  const weight = strokeWidth(placement, 1.2);

  // Leader, entering the box at the nearest edge midpoint.
  const enterX = ox < 0 ? 0 : ox > box.width ? box.width : box.width / 2;
  const enterY = oy < 0 ? 0 : oy > box.height ? box.height : box.height / 2;

  builder
    .strokeColor(placement.color ?? '#d92b2b')
    .lineWidth(weight)
    .lineCap(1)
    .lineJoin(1)
    .moveTo(ox, oy)
    .lineTo(enterX, enterY)
    .stroke();

  drawRect(
    builder,
    {
      ...placement,
      fill: placement.fill ?? '#ffffff',
      stroke: true,
      strokeWidth: weight,
      radius: Number(placement.radius) || 2,
    },
    box,
  );

  drawBoxedText(builder, placement, box, { padding: Math.max(2, weight * 2) });
}

/**
 * A stamp: short wording in a rounded, coloured badge.
 *
 * The palette offers a fixed vocabulary (Approved, Draft, Confidential and so
 * on) but the wording is just text, so a stamp is a badge with a label rather
 * than a picture — which keeps it crisp at any zoom and in print.
 */
function drawStamp(builder, placement, box) {
  const color = placement.color ?? '#1f7a3d';
  drawRect(
    builder,
    {
      ...placement,
      color,
      fill: placement.fill ?? null,
      stroke: true,
      strokeWidth: strokeWidth(placement, Math.max(1.2, box.height * 0.06)),
      radius: Number(placement.radius) || box.height * 0.18,
    },
    box,
  );
  drawBoxedText(
    builder,
    { ...placement, color, align: 'center' },
    box,
    { padding: box.height * 0.2, vcenter: true },
  );
}

/**
 * A sticky note marker.
 *
 * Drawn as a speech bubble rather than Acrobat's yellow page icon, because the
 * icon reads as a file attachment to anyone who has not used Acrobat. The
 * note's text is not drawn on the page — it belongs in a comment, and §"Why
 * shapes are content streams" above is the place to pick that up.
 */
function drawNote(builder, placement, box) {
  const icon = markBox(placement, box);
  drawNoteIcon(builder, placement, icon);
  drawMarkText(builder, placement, box, icon);
}

/**
 * The square a mark's icon occupies.
 *
 * A note or a caret with wording beside it is one object, not two: the icon
 * takes a leading square and the words take the rest. Keeping them together
 * is what makes the comment draggable, deletable and undoable as the single
 * thing the user thinks they made.
 */
function markBox(placement, box) {
  const side = Math.min(box.height, box.width);
  return { width: side, height: box.height };
}

/** Wording to the right of a mark, vertically centred on it. */
function drawMarkText(builder, placement, box, icon) {
  const text = placement.text ?? '';
  if (!text) return;

  const face = placement.face ?? DEFAULT_FACE;
  const size = Number(placement.size) || Math.max(7, box.height * 0.5);
  const gap = Math.max(2, icon.width * 0.25);
  const width = box.width - icon.width - gap;
  if (width <= 1) return;

  const lines = wrap(text, face, size, width);
  const blockHeight = lines.length * size * LINE_HEIGHT_RATIO;
  const top = box.height / 2 + blockHeight / 2;

  builder.text(lines, {
    x: icon.width + gap,
    y: top - size * CAP_HEIGHT_RATIO,
    face,
    size,
    color: placement.textColor ?? '#111111',
    width,
    align: 'left',
    lineHeight: LINE_HEIGHT_RATIO,
  });
}

function drawNoteIcon(builder, placement, box) {
  const w = box.width;
  const h = box.height;
  const r = Math.min(w, h) * 0.18;
  const tail = h * 0.22;
  const bodyBottom = tail;

  builder
    .fillColor(placement.color ?? '#ffc83d')
    .strokeColor(placement.outline ?? '#8a6100')
    .lineWidth(Math.max(0.5, Math.min(w, h) * 0.05))
    .lineJoin(1)
    .moveTo(r, bodyBottom)
    .lineTo(w * 0.3, bodyBottom)
    .lineTo(w * 0.24, 0)
    .lineTo(w * 0.46, bodyBottom)
    .lineTo(w - r, bodyBottom)
    .curveTo(w - r + r * KAPPA, bodyBottom, w, bodyBottom + r - r * KAPPA, w, bodyBottom + r)
    .lineTo(w, h - r)
    .curveTo(w, h - r + r * KAPPA, w - r + r * KAPPA, h, w - r, h)
    .lineTo(r, h)
    .curveTo(r - r * KAPPA, h, 0, h - r + r * KAPPA, 0, h - r)
    .lineTo(0, bodyBottom + r)
    .curveTo(0, bodyBottom + r - r * KAPPA, r - r * KAPPA, bodyBottom, r, bodyBottom)
    .closePath()
    .fillAndStroke();

  // Three lines suggesting writing, so it reads as a note at thumbnail size.
  const inset = w * 0.2;
  const lineWidth = Math.max(0.4, h * 0.045);
  builder.strokeColor(placement.outline ?? '#8a6100').lineWidth(lineWidth).lineCap(1);
  for (let i = 0; i < 3; i += 1) {
    const y = bodyBottom + (h - bodyBottom) * (0.3 + i * 0.22);
    builder.moveTo(inset, y).lineTo(w - inset - (i === 2 ? w * 0.18 : 0), y);
  }
  builder.stroke();
}

/**
 * A table: a ruled grid with text in the cells.
 *
 * Columns and rows are stored as fractions that sum to 1, so a resized table
 * keeps its proportions. `cells` is a flat array in row-major order; a short
 * array simply leaves the remaining cells empty, which is what makes a table
 * safe to resize larger.
 *
 * This draws a table the user is *adding*. It is not a representation of a
 * table already in the file — a PDF has no table object to read back, only
 * lines and text that happen to look like one.
 */
/**
 * The type size at which every cell's wording fits the row it is in.
 *
 * A table has a box the user sets, so making one smaller shrinks the cells
 * while the wording inside them stays the size it was. That used to be
 * clipped on screen and to spill straight over the rules in the written file
 * — the two disagreed with each other as well as with what was asked for.
 *
 * One size is chosen for the whole grid rather than one per cell, because a
 * table whose cells are each set at a different size reads as a fault rather
 * than as a fit. It is computed from the placement's own box in points, so
 * the preview and the written page arrive at the same number from the same
 * input and cannot drift apart.
 */
export function tableTextSize(placement, box = placement) {
  const preferred = Number(placement.size) || 9;
  const width = Number(box?.width) || 0;
  const height = Number(box?.height) || 0;
  if (!(width > 0) || !(height > 0)) return preferred;

  const cols = normaliseTracks(placement.columns, 2);
  const rows = normaliseTracks(placement.rows, 2);
  const padding = Math.max(1.5, Number(placement.padding) || strokeWidth(placement, 0.75) * 3);
  const values = Array.isArray(placement.cells) ? placement.cells : [];

  const face = placement.face ?? DEFAULT_FACE;
  // The header is set in bold, which is wider, so it has to be measured in
  // the face it will actually be drawn in.
  const headerCut = placement.headerFill ? boldFace(face) : face;

  let size = preferred;
  for (let row = 0; row < rows.length; row += 1) {
    const innerHeight = rows[row] * height - padding * 2;
    if (innerHeight <= 0) continue;

    for (let col = 0; col < cols.length; col += 1) {
      const value = values[row * cols.length + col];
      if (value === undefined || value === null || value === '') continue;

      const innerWidth = cols[col] * width - padding * 2;
      if (innerWidth <= 0) continue;

      size = Math.min(
        size,
        fitSize(String(value), row === 0 ? headerCut : face, innerWidth, innerHeight, size, TABLE_MIN_SIZE),
      );
      if (size <= TABLE_MIN_SIZE) return TABLE_MIN_SIZE;
    }
  }
  return size;
}

function drawTable(builder, placement, box) {
  const cols = normaliseTracks(placement.columns, 2);
  const rows = normaliseTracks(placement.rows, 2);
  const weight = strokeWidth(placement, 0.75);
  const cells = Array.isArray(placement.cells) ? placement.cells : [];
  const padding = Math.max(1.5, Number(placement.padding) || weight * 3);

  // Column x edges and row y edges, in box points. Rows run top-down for
  // authoring, so the first row is at the top of a y-up box.
  const xs = [0];
  for (const fraction of cols) xs.push(xs[xs.length - 1] + fraction * box.width);
  const ys = [box.height];
  for (const fraction of rows) ys.push(ys[ys.length - 1] - fraction * box.height);

  if (hasFill(placement)) {
    builder.fillColor(placement.fill).rect(0, 0, box.width, box.height).fill();
  }

  // Header shading, drawn before the rules so the rules sit on top of it.
  if (placement.headerFill && rows.length) {
    builder
      .fillColor(placement.headerFill)
      .rect(0, ys[1], box.width, box.height - ys[1])
      .fill();
  }

  builder
    .strokeColor(placement.color ?? '#333333')
    .lineWidth(weight)
    .lineCap(0);
  for (const x of xs) builder.moveTo(x, 0).lineTo(x, box.height);
  for (const y of ys) builder.moveTo(0, y).lineTo(box.width, y);
  builder.stroke();

  const face = placement.face ?? DEFAULT_FACE;
  // Shrunk to whatever the cells can actually hold, so the wording stays
  // inside its own rules instead of running over the row below.
  const size = tableTextSize(placement, box);

  for (let row = 0; row < rows.length; row += 1) {
    for (let col = 0; col < cols.length; col += 1) {
      const value = cells[row * cols.length + col];
      if (value === undefined || value === null || value === '') continue;

      const cellWidth = xs[col + 1] - xs[col] - padding * 2;
      if (cellWidth <= 0) continue;

      // A shaded first row is a header, so it is set in bold. Measuring with
      // the same face it is drawn in matters: wrapping a bold string against
      // the regular widths puts the break in the wrong place.
      const cellFace = row === 0 && placement.headerFill ? boldFace(face) : face;

      const lines = wrap(String(value), cellFace, size, cellWidth);
      builder.text(lines, {
        x: xs[col] + padding,
        y: ys[row] - padding - size * CAP_HEIGHT_RATIO,
        face: cellFace,
        size,
        color: placement.textColor ?? '#111111',
        width: cellWidth,
        align: placement.align ?? 'left',
        lineHeight: LINE_HEIGHT_RATIO,
      });
    }
  }
}

/**
 * Track sizes as fractions summing to 1.
 *
 * Accepts a count, an array of weights, or nothing. Normalising here rather
 * than at capture means a table whose stored fractions drifted — through
 * repeated column drags, each rounding a little — still draws correctly
 * instead of leaving a sliver of unruled page at the right edge.
 */
function normaliseTracks(value, fallbackCount) {
  if (typeof value === 'number' && value > 0) {
    const count = Math.min(64, Math.round(value));
    return Array.from({ length: count }, () => 1 / count);
  }
  const list = (Array.isArray(value) ? value : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!list.length) {
    const count = Math.max(1, fallbackCount);
    return Array.from({ length: count }, () => 1 / count);
  }
  const total = list.reduce((sum, n) => sum + n, 0);
  return list.map((n) => n / total);
}

/** Wrapped text inside a box, for the kinds that carry a label. */
function drawBoxedText(builder, placement, box, { padding = 2, vcenter = false } = {}) {
  const text = placement.text ?? '';
  if (!text) return;

  const face = placement.face ?? DEFAULT_FACE;
  const size = Number(placement.size) || 10;
  const width = box.width - padding * 2;
  if (width <= 0) return;

  const lines = wrap(text, face, size, width);
  const blockHeight = lines.length * size * LINE_HEIGHT_RATIO;
  const top = vcenter
    ? box.height / 2 + blockHeight / 2 - size * (LINE_HEIGHT_RATIO - CAP_HEIGHT_RATIO)
    : box.height - padding;

  builder.text(lines, {
    x: padding,
    y: top - size * CAP_HEIGHT_RATIO,
    face,
    size,
    color: placement.textColor ?? placement.color ?? '#111111',
    width,
    align: placement.align ?? 'left',
    lineHeight: LINE_HEIGHT_RATIO,
  });
}

/** Routines by kind, for the session's dispatch. */
const ROUTINES = {
  rect: drawRect,
  ellipse: drawEllipse,
  line: drawLine,
  arrow: drawArrow,
  polyline: drawPolyline,
  polygon: drawPolygon,
  cloud: drawCloud,
  callout: drawCallout,
  highlight: drawHighlight,
  underline: drawUnderline,
  strike: drawStrike,
  cross: drawCross,
  dot: drawDot,
  'circle-around': drawCircleAround,
  'cross-out': drawCrossOut,
  caret: drawCaret,
  stamp: drawStamp,
  table: drawTable,
  note: drawNote,
};

/**
 * Draw one placement of a kind this module owns.
 *
 * Returns false for a kind it does not know, so the caller's switch can fall
 * through to its own handling rather than silently drawing nothing.
 */
export function drawShape(builder, placement, box) {
  const routine = ROUTINES[placement.kind];
  if (!routine) return false;
  routine(builder, placement, box);
  return true;
}

export { normaliseTracks, strokeWidth };

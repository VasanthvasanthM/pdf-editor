/**
 * The tool catalogue: what the strip offers, and how each tool behaves.
 *
 * ## Why this is data rather than code
 *
 * There are seven groups holding thirty-odd tools, every one of which needs an
 * icon, a translated label, a place in a flyout, a keyboard shortcut, a
 * gesture, and a set of defaults. Written as handlers, that is thirty
 * near-identical functions and a reliable supply of bugs where one of them
 * forgets to clear the rubber band. Written as data, a tool is a row, the
 * interaction code switches on `gesture` rather than on the tool, and adding a
 * tool cannot forget anything the table requires.
 *
 * ## Gestures — the five ways something gets onto a page
 *
 * | Gesture | How it is made | Kinds |
 * | --- | --- | --- |
 * | `click`  | one tap, fixed size | ticks, notes, signatures, text |
 * | `drag`   | drag out a box | shapes, tables, stamps, images |
 * | `line`   | drag from one end to the other | lines, arrows |
 * | `path`   | freehand, sampled while held | ink |
 * | `points` | click each vertex, double-click to close | polygons, clouds |
 * | `select` | no placement at all | select, pan |
 * | `text`   | acts on a run of the document's own text | highlight, underline, strike |
 *
 * ## Labels
 *
 * Every label is a dictionary key with an English fallback beside it. The
 * fallback is not laziness: the seven locale dictionaries are translated in
 * their own pass, and without it an untranslated build renders the raw key
 * (`tool.highlight`) in the interface, which looks broken rather than
 * untranslated.
 */

/**
 * Icons, as the `d` of a 24×24 stroked path.
 *
 * Stroked rather than filled, at 1.8, to match the icons the rest of the site
 * already ships. Several are two subpaths in one string, which is why they are
 * drawn into a single `<path>` rather than composed.
 */
export const ICONS = {
  cursor: 'M5 3l13 8-5.5 1.2L9.5 18z',
  pan: 'M9 11V5.5a1.5 1.5 0 013 0V11m0-1.5a1.5 1.5 0 013 0V13m0-2a1.5 1.5 0 013 0v4a5 5 0 01-5 5h-2.2a4 4 0 01-3-1.4L6 15.5a1.6 1.6 0 012.4-2L9.5 15',
  comment: 'M20 12a7 7 0 01-7 7H9l-4 3v-3.8A7 7 0 0111 5h2a7 7 0 017 7z',
  commentPlus: 'M20 12a7 7 0 01-7 7H9l-4 3v-3.8A7 7 0 0111 5h2a7 7 0 017 7zM12 9v6m-3-3h6',
  replaceText: 'M4 7h9M4 12h6M4 17h9m3-9l4 4-4 4',
  insertText: 'M4 7h16M4 12h8M8 17l3-3 3 3',
  textComment: 'M20 12a7 7 0 01-7 7H9l-4 3v-3.8A7 7 0 0111 5h2a7 7 0 017 7zM9 10h8M9 13h5',
  attach: 'M20 11l-8.5 8.5a4.5 4.5 0 01-6.4-6.4L13 4.8a3 3 0 014.3 4.2l-8 8a1.5 1.5 0 01-2.2-2.1l7.4-7.4',
  highlight: 'M4 20h7m-4-4l8.5-8.5a2 2 0 012.8 0l1.2 1.2a2 2 0 010 2.8L11 20H7z',
  underline: 'M7 4v6a5 5 0 0010 0V4M5 20h14',
  strike: 'M4 12h16M7 7a4 4 0 014-3h2a4 4 0 014 3m-1 7a4 4 0 01-4 4h-2a4 4 0 01-3.6-2',
  draw: 'M3 20c3 0 3.5-3 6-3s2.5 3 5.5 3 3.5-2.5 6.5-3M5 15l9.5-9.5a2 2 0 012.9 0l.6.6a2 2 0 010 2.9L8.5 18.5',
  line: 'M5 19L19 5',
  arrow: 'M5 19L19 5m0 0h-6m6 0v6',
  rectangle: 'M4 6h16v12H4z',
  circle: 'M12 4a8 8 0 100 16 8 8 0 000-16z',
  callout: 'M9 5h10a1 1 0 011 1v8a1 1 0 01-1 1h-7l-2.5 3V15H9a1 1 0 01-1-1V6a1 1 0 011-1zM3 20l5-5',
  polygon: 'M12 3l8 6-3 10H7L4 9z',
  cloud: 'M7 17a3.2 3.2 0 01-.3-6.4A4 4 0 0114 9a3 3 0 013.7 2.1A3 3 0 0117 17z',
  connected: 'M4 18l5-7 4 3 7-8M4.5 18.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zm15.5-13a1.5 1.5 0 100-3 1.5 1.5 0 000 3z',
  stamp: 'M9 4h6v4l1.5 3H7.5L9 8zM5 14h14v2H5zm1 2v4h12v-4',
  typeText: 'M4 4h16v4M12 4v16m-3 0h6',
  crossmark: 'M6 6l12 12M18 6L6 18',
  checkmark: 'M4 13l5 5L20 6',
  dot: 'M12 8a4 4 0 100 8 4 4 0 000-8z',
  circleAround: 'M12 5c4.4 0 8 2.2 8 5s-3.6 5-8 5-8-2.2-8-5 3.6-5 8-5z',
  crossOut: 'M4 12h16',
  signature: 'M3 17c3.5 0 2.5-8 5-8s1.5 8 4 8 3-5 5-5M4 21h16',
  initials: 'M6 5v10M6 10h5M11 5v10M16 5h3m-1.5 0v10m-1.5 0h3M4 20h16',
  snapshot: 'M4 8h3l1.5-2h7L17 8h3v11H4zM12 10.5a3.2 3.2 0 100 6.4 3.2 3.2 0 000-6.4z',
  image: 'M4 5h16v14H4zm0 10l4.5-4.5 4 4L16 11l4 4M9 9.5a1.2 1.2 0 100-2.4 1.2 1.2 0 000 2.4z',
  table: 'M4 5h16v14H4zm0 5h16M4 15h16M10 5v14',
  whiteout: 'M4 16l9-9 5 5-9 9H4zm0 4h16',
  eraser: 'M7 20l-3-3a2 2 0 010-2.8l8-8a2 2 0 012.8 0l4 4a2 2 0 010 2.8L14 20zm3-11l6 6M5 20h14',
  pin: 'M9 4h6m-5 0v6L7 14h10l-3-4V4M12 14v6',
  undo: 'M9 14L4 9l5-5M4 9h8a6 6 0 110 12H8',
  redo: 'M15 14l5-5-5-5M20 9h-8a6 6 0 100 12h4',
  search: 'M11 4a7 7 0 100 14 7 7 0 000-14zm9 16l-4.5-4.5',
  save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
  print: 'M7 9V4h10v5M7 19H5v-7h14v7h-2M7 15h10v6H7z',
  share: 'M12 3v12M8 7l4-4 4 4M5 14v6h14v-6',
  download: 'M12 4v11m-4-4l4 4 4-4M5 20h14',
  upload: 'M12 20V9m-4 4l4-4 4 4M5 4h14',
  close: 'M6 6l12 12M18 6L6 18',
  menu: 'M4 7h16M4 12h16M4 17h16',
  rotate: 'M20 11a8 8 0 10-2 6m2 2v-6h-6',
  addPage: 'M6 3h7l5 5v13H6zM13 3v5h5M12 11v6m-3-3h6',
  deletePage: 'M6 3h7l5 5v13H6zM13 3v5h5M9.5 13l5 5m0-5l-5 5',
  extract: 'M6 3h7l5 5v6H6zM13 3v5h5M12 15v6m-3-3l3 3 3-3',
  bookmark: 'M7 4h10v17l-5-4-5 4z',
  duplicate: 'M9 9h10v11H9zM5 15H3V4h11v2',
  pages: 'M8 3h6l4 4v10H8zM14 3v4h4M5 7v13h10',
  zoomIn: 'M11 4a7 7 0 100 14 7 7 0 000-14zm9 16l-4.5-4.5M8.5 11h5M11 8.5v5',
  zoomOut: 'M11 4a7 7 0 100 14 7 7 0 000-14zm9 16l-4.5-4.5M8.5 11h5',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5m11-5v5h-5',
  chevronUp: 'M6 15l6-6 6 6',
  chevronDown: 'M6 9l6 6 6-6',
  copy: 'M9 4h8a1 1 0 011 1v8a1 1 0 01-1 1H9a1 1 0 01-1-1V5a1 1 0 011-1zM5 8v11a1 1 0 001 1h9',
  edit: 'M4 20h4l10-10a2.1 2.1 0 00-3-3L5 17zM14 6l4 4',
  organize: 'M4 4h7v7H4zm9 0h7v7h-7zM4 13h7v7H4zm9 0h7v7h-7z',
  combine: 'M4 6h8v12H4zm10 2h6v8h-6zM12 12h2',
  compress: 'M4 5h16M4 19h16M9 9l3-3 3 3M9 15l3 3 3-3',
  form: 'M5 4h14v16H5zm3 4h8M8 12h8M8 16h4',
  trash: 'M5 7h14M9 7V5h6v2m-8 0l1 13h8l1-13',
  duplicateObj: 'M8 8h11v11H8zM5 15V5h10',
  front: 'M4 8h8v8H4zm6-3h10v10',
  back: 'M12 12h8v8h-8zM4 4h10v10',
  check: 'M4 13l5 5L20 6',
  warning: 'M12 4l9 16H3zM12 10v4m0 3h.01',
};

/**
 * Tool definitions, keyed by mode.
 *
 * `kind` is the placement kind `pdf-edit.js` will be asked to store, so a
 * typo here surfaces as a refused placement rather than a silent no-op.
 */
export const MODES = {
  // --- Selection -----------------------------------------------------------
  select: { gesture: 'select', kind: null },
  pan: { gesture: 'pan', kind: null },

  /**
   * Rub things out by dragging over them.
   *
   * It was a flyout item that deleted the selection, which does nothing at
   * all while a drawing tool is live — and a drawing tool is exactly what is
   * live when someone reaches for an eraser.
   */
  erase: { gesture: 'erase', kind: null },

  // --- Comment -------------------------------------------------------------
  note: {
    gesture: 'click',
    kind: 'note',
    size: { width: 190, height: 20 },
    defaults: { color: '#ffc83d', outline: '#8a6100', size: 10 },
    editOnCreate: true,
  },
  /**
   * Strike a run of the document's words and offer a replacement.
   *
   * Both of these used to name a placement kind that does not exist, so the
   * tool threw on the first drag and appeared to do nothing.
   */
  'replace-text': {
    gesture: 'text',
    kind: 'strike',
    defaults: { color: '#d92b2b' },
    withCaret: true,
  },
  'insert-text': {
    gesture: 'click',
    kind: 'caret',
    size: { width: 170, height: 14 },
    defaults: { color: '#d92b2b', size: 10 },
    editOnCreate: true,
  },
  'text-comment': {
    gesture: 'drag',
    kind: 'text',
    minSize: { width: 80, height: 18 },
    defaults: { size: 11, color: '#c0392b', face: 'helvetica' },
    editOnCreate: true,
  },

  // --- Markup --------------------------------------------------------------
  highlight: {
    gesture: 'text',
    kind: 'highlight',
    defaults: { color: '#ffd400', opacity: 0.4 },
  },
  underline: {
    gesture: 'text',
    kind: 'underline',
    defaults: { color: '#d92b2b' },
  },
  strike: {
    gesture: 'text',
    kind: 'strike',
    defaults: { color: '#d92b2b' },
  },

  // --- Draw ----------------------------------------------------------------
  draw: {
    gesture: 'path',
    kind: 'ink',
    defaults: { color: '#d92b2b', width: 0.014 },
  },
  line: {
    gesture: 'line',
    kind: 'line',
    defaults: { color: '#d92b2b', strokeWidth: 2 },
  },
  arrow: {
    gesture: 'line',
    kind: 'arrow',
    defaults: { color: '#d92b2b', strokeWidth: 2 },
  },
  rectangle: {
    gesture: 'drag',
    kind: 'rect',
    defaults: { color: '#d92b2b', strokeWidth: 2, fill: null },
  },
  ellipse: {
    gesture: 'drag',
    kind: 'ellipse',
    defaults: { color: '#d92b2b', strokeWidth: 2, fill: null },
  },
  callout: {
    gesture: 'drag',
    kind: 'callout',
    minSize: { width: 90, height: 34 },
    defaults: { color: '#d92b2b', strokeWidth: 1.2, fill: '#ffffff', size: 10 },
    editOnCreate: true,
  },
  polygon: {
    gesture: 'points',
    kind: 'polygon',
    closed: true,
    defaults: { color: '#d92b2b', strokeWidth: 2, fill: null },
  },
  cloud: {
    gesture: 'points',
    kind: 'cloud',
    closed: true,
    defaults: { color: '#d92b2b', strokeWidth: 1.6, fill: null },
  },
  polyline: {
    gesture: 'points',
    kind: 'polyline',
    closed: false,
    defaults: { color: '#d92b2b', strokeWidth: 2 },
  },
  stamp: {
    gesture: 'drag',
    kind: 'stamp',
    minSize: { width: 110, height: 32 },
    defaults: { color: '#1f7a3d', size: 14, align: 'center', strokeWidth: 1.6 },
    palette: true,
  },

  // --- Fill and Sign -------------------------------------------------------
  'type-text': {
    gesture: 'click',
    kind: 'text',
    size: { width: 180, height: 18 },
    defaults: { size: 12, color: '#101010', face: 'helvetica' },
    editOnCreate: true,
  },
  crossmark: {
    gesture: 'click',
    kind: 'cross',
    size: { width: 16, height: 16 },
    defaults: { color: '#101010' },
  },
  checkmark: {
    gesture: 'click',
    kind: 'check',
    size: { width: 16, height: 16 },
    defaults: { color: '#101010' },
  },
  dot: {
    gesture: 'click',
    kind: 'dot',
    size: { width: 14, height: 14 },
    defaults: { color: '#101010' },
  },
  'circle-around': {
    gesture: 'drag',
    kind: 'circle-around',
    minSize: { width: 50, height: 22 },
    defaults: { color: '#101010', strokeWidth: 1.6 },
  },
  'cross-out': {
    gesture: 'drag',
    kind: 'cross-out',
    minSize: { width: 50, height: 14 },
    defaults: { color: '#101010' },
  },

  // --- Signature -----------------------------------------------------------
  signature: { gesture: 'click', kind: 'stamped', stamp: 'signature' },
  initials: { gesture: 'click', kind: 'stamped', stamp: 'initials' },

  // --- Content -------------------------------------------------------------
  snapshot: { gesture: 'drag', kind: 'snapshot', transient: true },
  image: { gesture: 'drag', kind: 'image', minSize: { width: 80, height: 60 }, picksFile: true },
  table: {
    gesture: 'drag',
    kind: 'table',
    minSize: { width: 180, height: 70 },
    defaults: { columns: 3, rows: 3, color: '#333333', size: 9, headerFill: '#eceef2' },
  },
  whiteout: {
    gesture: 'drag',
    kind: 'whiteout',
    minSize: { width: 40, height: 14 },
    defaults: { color: '#ffffff' },
  },
};

/**
 * The toolbar people actually see.
 *
 * ## Why this exists alongside GROUPS
 *
 * `GROUPS` describes the tools the way a professional tool does: seven dense
 * icon-only clusters, each hiding its variants behind a flyout. That is how
 * Acrobat does it and it is why Acrobat is a thing people are trained on
 * rather than a thing they enjoy.
 *
 * This is the same tools arranged for someone who opened a PDF to do one
 * small job. The rules it follows:
 *
 *  - **Every button is a word and a picture.** An icon alone is a guess.
 *  - **Ten or eleven choices, not thirty.** What is left lives under More,
 *    which is a promise that the common things are on top rather than a
 *    dumping ground.
 *  - **A menu only where the variants are genuinely siblings** — the four
 *    ways to mark up a line, the eight shapes. Never a menu to reach the
 *    single most likely thing.
 */
export const TOOLBAR = [
  { mode: 'select', icon: 'cursor', label: ['tool.select', 'Select'] },
  { mode: 'type-text', icon: 'typeText', label: ['bar.text', 'Text'] },
  {
    menu: 'markup',
    icon: 'highlight',
    label: ['bar.highlight', 'Highlight'],
    items: ['highlight', 'underline', 'strike'],
  },
  { mode: 'draw', icon: 'draw', label: ['tool.draw', 'Draw'] },
  {
    menu: 'shapes',
    icon: 'rectangle',
    label: ['bar.shapes', 'Shapes'],
    items: ['rectangle', 'ellipse', 'line', 'arrow', 'polygon', 'cloud', 'polyline', 'callout'],
  },
  {
    menu: 'sign',
    icon: 'signature',
    label: ['bar.sign', 'Sign'],
    items: ['signature', 'initials'],
  },
  {
    menu: 'marks',
    icon: 'checkmark',
    label: ['bar.marks', 'Tick'],
    items: ['checkmark', 'crossmark', 'dot', 'circle-around', 'cross-out'],
  },
  { mode: 'image', icon: 'image', label: ['bar.image', 'Image'] },
  { mode: 'table', icon: 'table', label: ['bar.table', 'Table'] },
  {
    menu: 'comment',
    icon: 'comment',
    label: ['bar.comment', 'Comment'],
    items: ['note', 'text-comment', 'insert-text', 'replace-text'],
  },
  { mode: 'erase', icon: 'eraser', label: ['bar.erase', 'Erase'] },
];

/**
 * Everything else, behind one More button.
 *
 * Rows that open a panel or run a command sit here too, so there is one place
 * to look for "the thing I only do occasionally" rather than two.
 */
export const MORE_MENU = [
  { command: 'rotate', icon: 'rotate', label: ['more.rotate', 'Rotate this page'] },
  { command: 'delete', icon: 'deletePage', label: ['more.deletePage', 'Delete this page'] },
  { separator: true },
  { panel: 'pages', icon: 'pages', label: ['cat.organize', 'Organise pages'] },
  { panel: 'edit', icon: 'edit', label: ['cat.editText', 'Edit existing text'] },
  { panel: 'form', icon: 'form', label: ['cat.fillSign', 'Fill a form'] },
  { separator: true },
  { mode: 'whiteout', icon: 'whiteout', label: ['tool.whiteout', 'White out'] },
  { mode: 'stamp', icon: 'stamp', label: ['tool.stamp', 'Stamp'] },
  { mode: 'snapshot', icon: 'snapshot', label: ['tool.snapshot', 'Snapshot'] },
  { mode: 'pan', icon: 'pan', label: ['tool.pan', 'Drag to scroll'] },
  { separator: true },
  { action: 'combine', icon: 'combine', label: ['cat.combine', 'Merge PDFs'] },
  { action: 'compress', icon: 'compress', label: ['cat.compress', 'Compress'] },
];

/** Strip groups, in the order they appear, each with its flyout. */
export const GROUPS = [
  {
    id: 'selection',
    icon: 'cursor',
    label: ['tool.group.select', 'Select'],
    items: [
      { mode: 'select', icon: 'cursor', label: ['tool.select', 'Select'], key: 'v' },
      { mode: 'pan', icon: 'pan', label: ['tool.pan', 'Drag to scroll'], key: 'h' },
    ],
  },
  {
    id: 'comment',
    icon: 'comment',
    label: ['tool.group.comment', 'Comment'],
    items: [
      { mode: 'note', icon: 'commentPlus', label: ['tool.note', 'Add a comment'], key: 'c' },
      { mode: 'replace-text', icon: 'replaceText', label: ['tool.replaceText', 'Replace selected text'] },
      { mode: 'insert-text', icon: 'insertText', label: ['tool.insertText', 'Insert text'] },
      { mode: 'text-comment', icon: 'textComment', label: ['tool.textComment', 'Add text comment'] },
    ],
  },
  {
    id: 'markup',
    icon: 'highlight',
    label: ['tool.group.markup', 'Highlight'],
    items: [
      { mode: 'highlight', icon: 'highlight', label: ['tool.highlight', 'Highlight'], key: 'u' },
      { mode: 'underline', icon: 'underline', label: ['tool.underline', 'Underline'] },
      { mode: 'strike', icon: 'strike', label: ['tool.strike', 'Strikethrough'] },
    ],
    swatch: true,
  },
  {
    id: 'draw',
    icon: 'draw',
    label: ['tool.group.draw', 'Draw'],
    items: [
      { mode: 'draw', icon: 'draw', label: ['tool.draw', 'Draw'], key: 'd' },
      { mode: 'line', icon: 'line', label: ['tool.line', 'Line'] },
      { mode: 'arrow', icon: 'arrow', label: ['tool.arrow', 'Arrow'] },
      { mode: 'rectangle', icon: 'rectangle', label: ['tool.rectangle', 'Rectangle'], key: 'r' },
      { mode: 'ellipse', icon: 'circle', label: ['tool.ellipse', 'Circle'] },
      { mode: 'callout', icon: 'callout', label: ['tool.callout', 'Text callout'] },
      { mode: 'polygon', icon: 'polygon', label: ['tool.polygon', 'Polygon'] },
      { mode: 'cloud', icon: 'cloud', label: ['tool.cloud', 'Cloud'] },
      { mode: 'polyline', icon: 'connected', label: ['tool.polyline', 'Connected lines'] },
      { mode: 'stamp', icon: 'stamp', label: ['tool.stamp', 'Stamp'] },
      { mode: 'erase', icon: 'eraser', label: ['tool.erase', 'Eraser'], key: 'e' },
    ],
    swatch: true,
  },
  {
    id: 'fill',
    icon: 'typeText',
    label: ['tool.group.fill', 'Fill and sign'],
    items: [
      { mode: 'type-text', icon: 'typeText', label: ['tool.typeText', 'Type text'], key: 't' },
      { mode: 'crossmark', icon: 'crossmark', label: ['tool.crossmark', 'Crossmark'] },
      { mode: 'checkmark', icon: 'checkmark', label: ['tool.checkmark', 'Checkmark'] },
      { mode: 'dot', icon: 'dot', label: ['tool.dot', 'Dot'] },
      { mode: 'circle-around', icon: 'circleAround', label: ['tool.circleAround', 'Circle around'] },
      { mode: 'cross-out', icon: 'crossOut', label: ['tool.crossOut', 'Cross out'] },
    ],
  },
  {
    id: 'sign',
    icon: 'signature',
    label: ['tool.group.sign', 'Sign'],
    items: [
      { mode: 'signature', icon: 'signature', label: ['tool.signature', 'Add signature'], key: 's' },
      { mode: 'initials', icon: 'initials', label: ['tool.initials', 'Add initials'] },
    ],
  },
  {
    id: 'content',
    icon: 'image',
    label: ['tool.group.content', 'Add content'],
    items: [
      { mode: 'image', icon: 'image', label: ['tool.image', 'Add image'], key: 'i' },
      { mode: 'table', icon: 'table', label: ['tool.table', 'Add table'] },
      { mode: 'whiteout', icon: 'whiteout', label: ['tool.whiteout', 'White out'], key: 'w' },
      { mode: 'snapshot', icon: 'snapshot', label: ['tool.snapshot', 'Snapshot'] },
    ],
  },
];

/**
 * The catalogue listed in the side panel.
 *
 * Deliberately shorter than Acrobat's. Rows this tool cannot honestly serve —
 * OCR, password removal, PDF to Word — are **absent rather than present and
 * disabled**, because a disabled row is an advertisement for a thing that does
 * not exist, and the promise on the landing page is that what is offered works
 * with no cap and no upsell.
 *
 * `panel` rows open a side panel; `mode` rows select a tool; `action` rows run
 * a command immediately.
 */
export const CATALOGUE = [
  { id: 'edit-text', icon: 'edit', label: ['cat.editText', 'Edit existing text'], panel: 'edit' },
  { id: 'add-text', icon: 'typeText', label: ['cat.addText', 'Add text'], mode: 'type-text' },
  { id: 'fill-sign', icon: 'checkmark', label: ['cat.fillSign', 'Fill a form'], panel: 'form' },
  { id: 'sign', icon: 'signature', label: ['cat.sign', 'Sign'], panel: 'sign' },
  { id: 'comment', icon: 'comment', label: ['cat.comment', 'Comment'], mode: 'note' },
  { id: 'draw', icon: 'draw', label: ['cat.draw', 'Draw'], mode: 'draw' },
  { id: 'image', icon: 'image', label: ['cat.image', 'Add an image'], mode: 'image' },
  { id: 'table', icon: 'table', label: ['cat.table', 'Add a table'], mode: 'table' },
  { id: 'organize', icon: 'organize', label: ['cat.organize', 'Organise pages'], panel: 'pages' },
  { id: 'combine', icon: 'combine', label: ['cat.combine', 'Merge PDFs'], action: 'combine' },
  { id: 'compress', icon: 'compress', label: ['cat.compress', 'Compress'], action: 'compress' },
  { id: 'export', icon: 'download', label: ['cat.export', 'Download'], action: 'save' },
];

/** Stamp wordings offered by the palette, with the colour each implies. */
export const STAMPS = [
  { text: 'APPROVED', color: '#1f7a3d' },
  { text: 'REJECTED', color: '#b42318' },
  { text: 'DRAFT', color: '#475467' },
  { text: 'CONFIDENTIAL', color: '#b42318' },
  { text: 'REVIEWED', color: '#1f7a3d' },
  { text: 'FOR REVIEW', color: '#b54708' },
  { text: 'FINAL', color: '#1849a9' },
  { text: 'COPY', color: '#475467' },
];

/** Colours offered wherever a colour is chosen, before the full picker. */
export const SWATCHES = [
  '#d92b2b',
  '#e8821a',
  '#ffd400',
  '#1f7a3d',
  '#1849a9',
  '#6d28d9',
  '#101010',
  '#ffffff',
];

/** Stroke weights offered by the thickness menu, in points. */
export const WEIGHTS = [1, 2, 3, 5, 8];

/** Every mode, flattened, so a lookup does not walk the groups. */
export const MODE_INDEX = new Map(
  GROUPS.flatMap((group) => group.items.map((item) => [item.mode, { ...item, group }])),
);

/** Keyboard shortcut -> mode, for the single-key tool switches. */
export const SHORTCUTS = new Map(
  GROUPS.flatMap((group) =>
    group.items.filter((item) => item.key).map((item) => [item.key, item.mode]),
  ),
);

/**
 * A translated label, falling back to the English written beside the key.
 *
 * `t()` returns the key itself when a dictionary has no entry, so comparing
 * against the key is how a miss is detected. The alternative — shipping all
 * seven dictionaries before the interface can be used at all — would block the
 * build on translation.
 *
 * `vars` is for the few labels that carry a number: the dictionary value holds
 * `{weight}` and the English fallback beside the key is already interpolated,
 * so a miss and a hit read the same way round. A key cannot itself contain a
 * placeholder, so substituting into it cannot defeat the miss test above.
 */
export function labelFor(pair, t, vars) {
  const [key, fallback] = Array.isArray(pair) ? pair : [pair, pair];
  const value = t(key, vars);
  return value === key ? fallback : value;
}

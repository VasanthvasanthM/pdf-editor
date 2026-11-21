/**
 * Changing text that is already in the PDF.
 *
 * ## What makes this different from adding text
 *
 * Adding text appends a new content stream and touches nothing that was
 * already on the page. Editing text has to reach into the stream the original
 * producer wrote and change one operand inside it, leaving every other byte
 * exactly as it was — because those other bytes are the rest of the document,
 * and a mistake here does not fail loudly, it quietly moves somebody's table.
 *
 * So the rewrite is a **byte splice**, not a re-serialisation. The tokeniser
 * records where every string operand starts and ends, and only those ranges
 * are replaced. Nothing else in the stream is re-emitted, re-encoded or
 * re-ordered, which means the worst case for an edit is a wrong string rather
 * than a corrupted page.
 *
 * ## What it refuses to do
 *
 * - **Composite (Type 0) fonts.** Their character codes run through a custom
 *   CMap, so a replacement character has no code that can simply be emitted.
 * - **Characters the font has no glyph for.** An embedded font is almost
 *   always subsetted to the characters the document already uses, so a file
 *   with no `5` anywhere genuinely cannot be made to show a `5`. This is the
 *   restriction that makes `2024` → `2025` safe and "Hello" → "Goodbye" often
 *   not.
 *
 * Both are reported with the specific characters at fault, so the refusal can
 * say *why* rather than just no.
 *
 * ## What it does not pretend to do
 *
 * There is no reflow. Replacing a word with a longer one makes that line
 * longer; it does not push the rest of the page down, because a PDF page has
 * no paragraphs to push. The UI says so once, the first time someone edits.
 */

import { toBytes, latin1 } from './pdf-lex.js';
import { encodeWinAnsi } from './pdf-fonts.js';

/**
 * Encode replacement text into a font's own character codes.
 *
 * WinAnsi is assumed for simple fonts, which is correct for the overwhelming
 * majority of Latin documents and is what the standard-14 fonts use. Every
 * resulting code is then checked against the font's own widths: a code the
 * font declares no width for is a glyph it cannot draw.
 */
export function encodeForFont(font, text) {
  if (!font) return { ok: false, reason: 'no-font', missing: [], bytes: null };
  if (font.composite) return { ok: false, reason: 'composite-font', missing: [], bytes: null };

  const { bytes, missing } = encodeWinAnsi(text);
  if (missing.length) {
    return { ok: false, reason: 'unsupported-script', missing, bytes: null };
  }

  // Only a font that declares its own /Widths can be checked for a missing
  // glyph. One relying on the standard-14 metrics has the full Latin-1 set by
  // definition, so there is nothing to check.
  if (font.hasWidths) {
    const absent = [];
    for (const code of bytes) {
      if (!(font.widthOf(code) > 0) && code !== 32) {
        const ch = String.fromCharCode(code);
        if (!absent.includes(ch)) absent.push(ch);
      }
    }
    if (absent.length) {
      return { ok: false, reason: 'glyph-not-in-subset', missing: absent, bytes: null };
    }
  }

  return { ok: true, reason: 'ok', missing: [], bytes };
}

/** Serialise bytes as a PDF literal string operand. */
function literal(bytes) {
  let out = '(';
  for (const byte of bytes) {
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) out += `\\${String.fromCharCode(byte)}`;
    else if (byte === 0x0d) out += '\\r';
    else if (byte === 0x0a) out += '\\n';
    else if (byte === 0x09) out += '\\t';
    else if (byte < 0x20 || byte > 0x7e) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(byte);
  }
  return `${out})`;
}

/**
 * Work out what a line edit means in terms of individual string operands.
 *
 * A visual line is frequently several show-text operators — justified text,
 * kerned headings, and anything with a bold word in the middle all arrive
 * split. The whole new string is written into the first operand and the rest
 * are emptied, which keeps the line starting in exactly the same place and
 * leaves the original kerning offsets harmlessly adjusting nothing.
 *
 * The consequence, stated plainly because it surprises people: a line that
 * mixed two fonts is redrawn entirely in the first one.
 */
export function planLineEdit(line, newText) {
  const runs = line.runs ?? [];
  if (!runs.length) return { ok: false, reason: 'no-runs', edits: [] };

  const first = runs[0];
  const encoded = encodeForFont(first.font, newText);
  if (!encoded.ok) return { ok: false, reason: encoded.reason, missing: encoded.missing, edits: [] };

  const edits = [];

  // The whole replacement goes into the first string operand of the line.
  const firstTarget = targetsOf(first);
  edits.push({ tokenIndex: firstTarget[0], bytes: encoded.bytes });

  // Everything else the line drew is emptied.
  for (const index of firstTarget.slice(1)) edits.push({ tokenIndex: index, bytes: new Uint8Array(0) });
  for (const run of runs.slice(1)) {
    for (const index of targetsOf(run)) edits.push({ tokenIndex: index, bytes: new Uint8Array(0) });
  }

  return {
    ok: true,
    reason: 'ok',
    edits,
    /** Whether the line was drawn with more than one font. */
    mixedFonts: new Set(runs.map((r) => r.fontKey)).size > 1,
  };
}

/** The string-token indices a run drew, in order. */
function targetsOf(run) {
  if (Array.isArray(run.pieceTokenIndices) && run.pieceTokenIndices.length) return run.pieceTokenIndices;
  return Number.isInteger(run.stringTokenIndex) ? [run.stringTokenIndex] : [];
}

/**
 * Apply string replacements to a content stream by splicing bytes.
 *
 * `edits` is `[{ tokenIndex, bytes }]` where `tokenIndex` addresses a string
 * token from `tokenise()`. Edits are applied back to front so that earlier
 * offsets stay valid as later ones are replaced.
 */
export function applyEdits(content, tokens, edits) {
  const ordered = edits
    .map((edit) => ({ ...edit, token: tokens[edit.tokenIndex] }))
    .filter((edit) => edit.token && edit.token.kind === 'string')
    .sort((a, b) => b.token.start - a.token.start);

  if (!ordered.length) return content;

  const pieces = [];
  let tail = content.length;

  for (const edit of ordered) {
    pieces.unshift(content.subarray(edit.token.end, tail));
    pieces.unshift(toBytes(literal(edit.bytes)));
    tail = edit.token.start;
  }
  pieces.unshift(content.subarray(0, tail));

  const total = pieces.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const piece of pieces) {
    out.set(piece, offset);
    offset += piece.length;
  }
  return out;
}

/** A short, human description of why an edit was refused. */
export function describeRefusal(reason, missing = []) {
  const chars = missing.slice(0, 6).join(' ');
  switch (reason) {
    case 'composite-font':
      return { key: 'edit.refuse.composite', chars };
    case 'glyph-not-in-subset':
      return { key: 'edit.refuse.subset', chars };
    case 'unsupported-script':
      return { key: 'edit.refuse.script', chars };
    case 'no-font':
      return { key: 'edit.refuse.noFont', chars };
    default:
      return { key: 'edit.refuse.other', chars };
  }
}

export { literal as literalString, latin1 };

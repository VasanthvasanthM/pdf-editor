/**
 * Comparing two PDFs: what changed, in words and in pixels.
 *
 * ## Why two answers and not one
 *
 * "What is different between these two contracts" and "what is different
 * between these two pages" are different questions, and a tool that answers
 * only one of them is wrong half the time.
 *
 *  - A **word diff** is what someone reviewing a contract wants: a clause was
 *    added, a figure changed from 30 to 45. It reads the text out of both
 *    documents and lines them up, so it sees through a reflow that moved every
 *    paragraph down the page.
 *  - A **pixel diff** is what someone checking a layout wants, and it is the
 *    only answer available for a scan, where there are no words to compare.
 *    It also catches changes a word diff cannot see at all: a logo swapped, a
 *    signature removed, a colour changed, a line moved two points.
 *
 * Neither subsumes the other. A reflowed paragraph lights up the whole page
 * in a pixel diff while the word diff says "nothing changed"; a swapped logo
 * does the reverse.
 *
 * ## Why the word diff is per page rather than per document
 *
 * Diffing the whole document as one stream gives better results when pages
 * have shifted — but it also means a single inserted sentence on page 2
 * reports every later page as changed, which is useless for review. Pages are
 * compared pairwise, and a page count that differs is reported as pages added
 * or removed rather than silently mangling the alignment.
 *
 * ## What this does not try to be
 *
 * It is not a merge tool and it produces no "tracked changes" document. There
 * is no sound way to apply a text change back into a PDF whose fonts may not
 * contain the glyphs — that is the same wall `pdf-explain.js` describes. So
 * this reports, and the user decides.
 */

import { PdfDocument } from './pdf-doc.js';
import { extractText, groupLines } from './pdf-text-extract.js';

/**
 * Split text into comparable tokens.
 *
 * Words, not characters: a character diff of two paragraphs produces a
 * shredded mess that nobody can read, and the unit people think in when
 * reviewing a document is the word. Punctuation stays attached to its word so
 * that "30." and "45." differ once rather than twice.
 *
 * Whitespace is collapsed, because a PDF's text runs break wherever the
 * typesetter happened to break them — comparing those breaks would report a
 * difference on every line of two visually identical pages.
 */
export function tokenise(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/**
 * The longest common subsequence of two token lists, as a list of edits.
 *
 * Classic dynamic programming, which is O(n·m) in both time and memory. That
 * is fine for a page of text — a dense page is maybe 700 words, so 490 000
 * cells — and hopeless for a whole book, which is one of the reasons the
 * comparison is per page.
 *
 * Above `LIMIT` tokens on either side the table is abandoned and the two
 * pages are reported as wholly different. Saying so is better than freezing
 * the tab for a minute, and a page with five thousand words on it is a data
 * dump rather than something anyone reviews word by word.
 *
 * @returns {{kind: 'same'|'added'|'removed', tokens: string[]}[]}
 */
export function diffTokens(before, after, { limit = 4000 } = {}) {
  if (before.length > limit || after.length > limit) {
    const out = [];
    if (before.length) out.push({ kind: 'removed', tokens: before });
    if (after.length) out.push({ kind: 'added', tokens: after });
    return out;
  }

  const n = before.length;
  const m = after.length;

  // One row of the table per prefix of `before`. Int32 rather than an array of
  // arrays: a 700×700 table is half a million numbers, and the typed array is
  // both smaller and markedly faster to fill.
  const table = new Int32Array((n + 1) * (m + 1));
  const at = (i, j) => i * (m + 1) + j;

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[at(i, j)] =
        before[i] === after[j]
          ? table[at(i + 1, j + 1)] + 1
          : Math.max(table[at(i + 1, j)], table[at(i, j + 1)]);
    }
  }

  // Walk the table forwards, gathering runs of the same kind so the result is
  // a handful of blocks rather than one entry per word.
  const out = [];
  const push = (kind, token) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.tokens.push(token);
    else out.push({ kind, tokens: [token] });
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      push('same', before[i]);
      i += 1;
      j += 1;
    } else if (table[at(i + 1, j)] >= table[at(i, j + 1)]) {
      push('removed', before[i]);
      i += 1;
    } else {
      push('added', after[j]);
      j += 1;
    }
  }
  while (i < n) {
    push('removed', before[i]);
    i += 1;
  }
  while (j < m) {
    push('added', after[j]);
    j += 1;
  }

  return out;
}

/** The text of one page, as a single string in reading order. */
async function pageText(doc, page) {
  try {
    const { runs } = await extractText(doc, page);
    const lines = groupLines(runs);
    return lines.map((line) => line.text).join(' ');
  } catch {
    // A page whose content cannot be walked contributes no text. Reported by
    // the caller as "no text to compare" rather than as "identical", which
    // would be a lie about a scan.
    return '';
  }
}

/**
 * Compare the words of two documents, page by page.
 *
 * @param {Uint8Array} beforeBytes
 * @param {Uint8Array} afterBytes
 * @param {{password?: string, afterPassword?: string}} options
 */
export async function compareText(beforeBytes, afterBytes, options = {}) {
  const before = await PdfDocument.load(beforeBytes, { password: options.password ?? '' });
  const after = await PdfDocument.load(afterBytes, {
    password: options.afterPassword ?? options.password ?? '',
  });

  const beforePages = await before.pages();
  const afterPages = await after.pages();
  const common = Math.min(beforePages.length, afterPages.length);

  const pages = [];
  let changedPages = 0;
  let addedWords = 0;
  let removedWords = 0;

  for (let index = 0; index < common; index += 1) {
    const beforeTokens = tokenise(await pageText(before, beforePages[index]));
    const afterTokens = tokenise(await pageText(after, afterPages[index]));
    const blocks = diffTokens(beforeTokens, afterTokens);

    const added = blocks.filter((b) => b.kind === 'added').reduce((n, b) => n + b.tokens.length, 0);
    const removed = blocks
      .filter((b) => b.kind === 'removed')
      .reduce((n, b) => n + b.tokens.length, 0);

    // A page with no text in either document has nothing to say, and must not
    // be reported as "identical": for a scan that is the wrong answer, and
    // the pixel diff is the one that can speak.
    const hasText = beforeTokens.length > 0 || afterTokens.length > 0;

    if (added || removed) changedPages += 1;
    addedWords += added;
    removedWords += removed;

    pages.push({
      index,
      hasText,
      added,
      removed,
      changed: added > 0 || removed > 0,
      blocks,
    });
  }

  return {
    pages,
    changedPages,
    addedWords,
    removedWords,
    pagesBefore: beforePages.length,
    pagesAfter: afterPages.length,
    pagesAdded: Math.max(0, afterPages.length - beforePages.length),
    pagesRemoved: Math.max(0, beforePages.length - afterPages.length),
    /** True when neither document had any text at all — a pair of scans. */
    textless: pages.length > 0 && pages.every((page) => !page.hasText),
  };
}

/**
 * Compare two rendered pages pixel by pixel.
 *
 * Browser only: it needs a canvas. Both pages are drawn at the same size —
 * the larger of the two, so neither is scaled up and blurred into a
 * difference that is not there — and compared with a tolerance, because
 * anti-aliasing makes two renders of the *same* page differ by a few units on
 * every glyph edge.
 *
 * @param {ImageData} before
 * @param {ImageData} after
 * @param {{tolerance?: number}} options tolerance is per channel, 0-255
 * @returns {{changed: number, total: number, ratio: number, mask: ImageData}}
 */
export function comparePixels(before, after, { tolerance = 24 } = {}) {
  const width = Math.min(before.width, after.width);
  const height = Math.min(before.height, after.height);

  const mask = new ImageData(
    Math.max(1, Math.max(before.width, after.width)),
    Math.max(1, Math.max(before.height, after.height)),
  );
  const out = mask.data;

  let changed = 0;

  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) {
      const target = (y * mask.width + x) * 4;

      // Outside the overlap one page simply does not reach: that is a change,
      // not a comparison, and marking it is the honest answer for two pages
      // of different sizes.
      if (x >= width || y >= height) {
        out[target] = 220;
        out[target + 1] = 38;
        out[target + 2] = 38;
        out[target + 3] = 150;
        changed += 1;
        continue;
      }

      const a = (y * before.width + x) * 4;
      const b = (y * after.width + x) * 4;

      const dr = Math.abs(before.data[a] - after.data[b]);
      const dg = Math.abs(before.data[a + 1] - after.data[b + 1]);
      const db = Math.abs(before.data[a + 2] - after.data[b + 2]);

      if (dr > tolerance || dg > tolerance || db > tolerance) {
        changed += 1;
        // Red where the new page is darker (something was added), blue where
        // it is lighter (something was taken away). Two colours rather than
        // one because "what appeared" and "what vanished" are the two things
        // a reviewer is looking for.
        const beforeLuma = before.data[a] + before.data[a + 1] + before.data[a + 2];
        const afterLuma = after.data[b] + after.data[b + 1] + after.data[b + 2];
        const added = afterLuma < beforeLuma;
        out[target] = added ? 220 : 37;
        out[target + 1] = added ? 38 : 99;
        out[target + 2] = added ? 38 : 235;
        out[target + 3] = 170;
      } else {
        out[target + 3] = 0;
      }
    }
  }

  const total = mask.width * mask.height;
  return { changed, total, ratio: total ? changed / total : 0, mask };
}

/**
 * A readable one-line summary of a text comparison.
 *
 * Built here rather than in the panel so the wording is the same wherever it
 * is shown, and so it can be tested without a browser.
 */
export function describeComparison(result, t) {
  const say = (key, fallback, vars) => {
    const raw = t ? t(key, vars) : fallback;
    const text = raw === key ? fallback : raw;
    if (!vars) return text;
    return Object.entries(vars).reduce(
      (out, [name, value]) => out.replaceAll(`{${name}}`, String(value)),
      text,
    );
  };

  if (result.textless) {
    return say(
      'compare.noText',
      'Neither document has any text to compare — these look like scans, so use the picture comparison.',
    );
  }

  if (!result.changedPages && !result.pagesAdded && !result.pagesRemoved) {
    return say('compare.identical', 'The words are identical on every page.');
  }

  const parts = [];
  if (result.changedPages) {
    parts.push(
      say('compare.changedPages', '{count} pages changed', { count: result.changedPages }),
    );
  }
  if (result.addedWords) {
    parts.push(say('compare.addedWords', '{count} words added', { count: result.addedWords }));
  }
  if (result.removedWords) {
    parts.push(
      say('compare.removedWords', '{count} words removed', { count: result.removedWords }),
    );
  }
  if (result.pagesAdded) {
    parts.push(say('compare.pagesAdded', '{count} pages added', { count: result.pagesAdded }));
  }
  if (result.pagesRemoved) {
    parts.push(
      say('compare.pagesRemoved', '{count} pages removed', { count: result.pagesRemoved }),
    );
  }

  return parts.join(', ');
}

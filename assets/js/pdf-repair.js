/**
 * Repairing a damaged PDF, and saying what was wrong with it.
 *
 * ## Why this is mostly a report
 *
 * Almost everything "repair a PDF" means is already happening on every save.
 * `pdf-doc.js` falls back to scanning the file for `N G obj` markers when the
 * cross-reference table is unusable, and `pdf-rewrite.js` emits a complete
 * new object graph with a fresh xref and drops whatever nothing references.
 * Between them, a file with a broken xref, a wrong `/Count`, a page pointing
 * at the wrong parent or a tail of unreachable garbage comes out correct.
 *
 * So the engine could already repair a file; what it could not do was *tell
 * anyone*. A user whose file is rejected by their bank's upload form needs to
 * know whether this tool fixed something, and what — because "it saved
 * successfully" is not evidence, and an unchanged file dressed up as a repair
 * is the sort of thing the paid tools do.
 *
 * This module therefore diagnoses first and writes second, and returns
 * findings specific enough to act on. When it finds nothing it says so
 * plainly rather than producing a file and implying it helped.
 *
 * ## What it cannot fix
 *
 * An encrypted file, because the engine refuses those before this is reached.
 * A file whose catalogue cannot be found at all, because there is then
 * nothing to walk. And a damaged *content* stream — the drawing instructions
 * for one page — which is reported but left alone: a stream that will not
 * decode cannot be re-encoded, and guessing at its contents would replace a
 * page that renders partially with one that renders wrongly.
 */

import { PdfDocument, PdfError } from './pdf-doc.js';
import { PdfStream, Ref, Name } from './pdf-lex.js';
import { DocumentRewriter } from './pdf-rewrite.js';

/**
 * Severity of a finding.
 *
 * `fixed` is the only one that justifies offering a download; the others are
 * there so a file that is merely unusual is not reported as broken.
 */
export const SEVERITY = { fixed: 'fixed', warning: 'warning', note: 'note' };

/**
 * Inspect a document and rebuild it.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<{
 *   findings: {code: string, severity: string, detail?: object}[],
 *   repaired: boolean,
 *   bytes: Uint8Array|null,
 *   pageCount: number,
 *   bytesBefore: number,
 *   bytesAfter: number,
 * }>}
 */
export async function repairPdf(bytes) {
  const findings = [];
  const add = (code, severity, detail) => {
    findings.push(detail ? { code, severity, detail } : { code, severity });
  };

  const doc = await PdfDocument.load(bytes);

  // 1. Did the cross-reference table survive being read?
  //
  // This is the single most common real-world damage: a file truncated in
  // transit, or written by something that miscounted its own byte offsets.
  // Every viewer that opens such a file is doing its own version of the
  // recovery scan, and several refuse outright.
  if (doc.recovered) {
    add('xref-rebuilt', SEVERITY.fixed, { objects: doc.xref.size });
  }

  // 2. Is there a trailer the normal way, or was the catalogue found by hunting
  //    for it? A file with no /Root is one most readers reject before drawing
  //    anything.
  if (!doc.trailer.has('Root')) {
    throw new PdfError('no-catalog');
  }

  const rewriter = new DocumentRewriter(doc);
  await rewriter.copyAll();

  // 3. Does the page tree agree with itself?
  //
  // /Count is what a reader trusts for the page total before walking the
  // tree, so a wrong one shows the document as having fewer or more pages
  // than it does — and some readers stop walking at /Count.
  const rootRef = rewriter.pagesRootRef();
  const root = rewriter.get(rootRef);
  const declared = Number(rewriter.deref(root?.get('Count')));
  const actual = rewriter.pages.length;
  if (Number.isFinite(declared) && declared !== actual) {
    add('page-count-wrong', SEVERITY.fixed, { declared, actual });
  }

  // 4. Pages that inherited their size from a node above them.
  //
  // Legal, and left alone by every other operation — but a page whose
  // /MediaBox lives three levels up stops having one the moment anything
  // rearranges the tree, and silently becomes US Letter. Flattening
  // materialises the inherited values onto each page first.
  let inheritedAttributes = 0;
  for (const page of rewriter.pages) {
    for (const key of ['MediaBox', 'Resources', 'Rotate', 'CropBox']) {
      if (page.dict?.get(key) === undefined && page.source?.inherited?.[key] !== undefined) {
        inheritedAttributes += 1;
      }
    }
  }
  if (inheritedAttributes) {
    add('inherited-attributes', SEVERITY.note, { count: inheritedAttributes });
  }

  // 5. Objects nothing can reach.
  //
  // Measured against the *source* file's object table, because the copied
  // graph contains only what the catalogue reaches — `copyAll` walks out from
  // the catalogue, so an orphan is never copied in the first place and
  // comparing the copy against itself would always report none.
  //
  // Not inferred from the size change either: the rewrite changes the size
  // for several reasons at once, and attributing all of it to dropped
  // objects would overstate what was found.
  const sourceObjects = new Set(
    [...doc.xref.keys()].map((key) => Number(key.split(':')[0])).filter(Number.isFinite),
  );
  const orphaned = sourceObjects.size - rewriter.objects.size;
  if (orphaned > 0) {
    add('unreachable-objects', SEVERITY.fixed, { count: orphaned });
  }

  // 6. Page dictionaries that are not pages.
  const malformed = rewriter.pages.filter((page) => {
    const type = rewriter.deref(page.dict?.get('Type'));
    return !(type instanceof Name) || type.name !== 'Page';
  }).length;
  if (malformed) {
    add('pages-mistyped', SEVERITY.fixed, { count: malformed });
  }

  // 7. Content streams that will not decode.
  //
  // Reported, not repaired — see the note at the top of this file.
  const undecodable = await countUndecodableContent(doc, rewriter);
  if (undecodable) {
    add('content-undecodable', SEVERITY.warning, { count: undecodable });
  }

  // 8. A form whose field list points at pages that are gone. The rewriter
  //    prunes these as part of any page change; a document that has never had
  //    one made still carries them.
  const strayFields = countStrayFields(rewriter);
  if (strayFields) {
    add('stray-form-fields', SEVERITY.fixed, { count: strayFields });
  }

  // The flatten is the repair for findings 3 and 4 and is harmless otherwise:
  // it is idempotent on a tree that is already flat.
  rewriter.flattenPageTree();

  const out = rewriter.write();
  const repaired = findings.some((entry) => entry.severity === SEVERITY.fixed);

  if (!repaired && !findings.length) add('nothing-wrong', SEVERITY.note);

  return {
    findings,
    repaired,
    // Offered even when nothing was fixed: a rewritten file is still a
    // normalised one and is often smaller. The caller decides whether to
    // push it at the user, and is told plainly that nothing was wrong.
    bytes: out,
    pageCount: rewriter.pages.length,
    bytesBefore: bytes.length,
    bytesAfter: out.length,
  };
}

/**
 * Pages whose content stream cannot be decoded.
 *
 * Each page is tried independently and a failure counted rather than thrown,
 * because one unreadable page in a hundred is a document worth repairing and
 * an exception here would deny the user the other ninety-nine.
 */
async function countUndecodableContent(doc, rewriter) {
  let broken = 0;
  for (const page of rewriter.pages) {
    const contents = rewriter.deref(page.dict?.get('Contents'));
    const parts = Array.isArray(contents) ? contents : [contents];

    for (const part of parts) {
      const stream = rewriter.deref(part);
      if (!(stream instanceof PdfStream)) continue;
      try {
        // The copied stream carries the original's raw bytes and filter
        // names, so the source document's decoder is the right one to try it
        // with — it is the same data either way.
        await doc.decodeStream(stream);
      } catch {
        broken += 1;
        break; // one finding per page, not per stream
      }
    }
  }
  return broken;
}

/** /AcroForm /Fields entries whose /P names a page not in the document. */
function countStrayFields(rewriter) {
  const form = rewriter.acroForm();
  const fields = rewriter.deref(form?.get('Fields'));
  if (!Array.isArray(fields)) return 0;

  const livePages = new Set(rewriter.pages.map((page) => page.ref?.num).filter(Number.isFinite));
  let stray = 0;

  for (const entry of fields) {
    const field = rewriter.deref(entry);
    if (!(field instanceof Map)) continue;
    const page = field.get('P');
    // A field with no /P is a parent node in a hierarchy, not a widget.
    if (page instanceof Ref && !livePages.has(page.num)) stray += 1;
  }
  return stray;
}

export { PdfError };

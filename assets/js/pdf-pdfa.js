/**
 * PDF to PDF/A — the archive format.
 *
 * ## What PDF/A actually asks for
 *
 * PDF/A is ordinary PDF with the things that cannot be relied on in fifty
 * years taken out, and the things a reader would otherwise have to supply
 * put in. In practice, for the files people have:
 *
 *  1. **Every font embedded.** A file that names Helvetica and ships no font
 *     program is betting that the reader has one. That bet is the single most
 *     common reason a document fails.
 *  2. **An output intent**: an ICC profile saying which colour space the
 *     device colours mean. See `icc-srgb.js`.
 *  3. **XMP metadata** declaring the part and conformance level, and agreeing
 *     with `/Info` where both say the same thing.
 *  4. **Nothing executable or external**: no JavaScript, no launch actions, no
 *     encryption, no attachments that are not themselves PDF/A.
 *  5. **A document identifier** in the trailer.
 *
 * This does all five and reports what it could not do.
 *
 * ## Part 2, level B, and why
 *
 * **PDF/A-2b.** Part 1 forbids transparency, which rules out a large share of
 * real documents — including anything with a watermark drawn the way this
 * editor draws one. Part 2 permits it. Level B ("basic") promises the page
 * will *look* the same; level A additionally promises a tagged reading order,
 * which cannot be manufactured from a file that does not have one. Claiming A
 * would be a lie about structure this tool cannot see.
 *
 * ## The honest bit
 *
 * This is a converter, not a validator. It fixes what it can identify and
 * **says what it could not** — a composite font with no embedded program is
 * the usual one, and there is no sound way to invent its glyphs. When that
 * happens the result is still a better file than it was, and the report says
 * plainly that it is not conformant, so nobody archives it believing
 * otherwise. If the result has to be certified, run it through veraPDF; that
 * is what a validator is for and this does not pretend to be one.
 */

import { Name, PdfStream, PdfString, name, textString } from './pdf-lex.js';
import { PdfDocument } from './pdf-doc.js';
import { DocumentRewriter } from './pdf-rewrite.js';
import { srgbProfile, SRGB_IDENTIFIER } from './icc-srgb.js';
import { measure, winAnsiToUnicode } from './pdf-fonts.js';
import {
  cffMetrics,
  descriptorFlags,
  loadFontProgram,
  programKind,
  substituteFor,
  truetypeMetrics,
} from './pdf-fontfile.js';

/** What this writes, and says it writes. */
export const PDFA_PART = 2;
export const PDFA_CONFORMANCE = 'B';

/**
 * Convert a document to PDF/A-2b.
 *
 * @param {Uint8Array} bytes
 * @param {object} options
 * @param {string} [options.title] for the metadata, if the file has none
 * @param {Function} [options.onProgress]
 * @param {Function} [options.load] reads a vendored font program; for tests
 * @returns {Promise<{bytes: Uint8Array, report: object}>}
 */
export async function toPdfA(bytes, { title = '', onProgress, load } = {}) {
  const doc = await PdfDocument.load(bytes);
  const rewriter = new DocumentRewriter(doc);
  await rewriter.copyAll();

  const report = {
    part: PDFA_PART,
    conformance: PDFA_CONFORMANCE,
    fontsEmbedded: [],
    fontsAlreadyEmbedded: 0,
    fontsUnfixable: [],
    removed: [],
    conformant: true,
    wasEncrypted: Boolean(doc.encrypted),
  };

  onProgress?.({ stage: 'fonts' });
  await embedEveryFont(rewriter, report, { load });

  onProgress?.({ stage: 'colour' });
  addOutputIntent(rewriter);

  onProgress?.({ stage: 'cleaning' });
  removeForbidden(rewriter, report);

  onProgress?.({ stage: 'metadata' });
  addXmpMetadata(rewriter, { title });
  addDocumentId(rewriter);

  // One unembeddable font is enough to make the claim false.
  if (report.fontsUnfixable.length) report.conformant = false;

  onProgress?.({ stage: 'writing' });
  return { bytes: rewriter.write({ version: '1.7' }), report };
}

/**
 * Give every font a program.
 *
 * Walks the pages' resources rather than the whole object graph: a font that
 * no page can reach is not drawn, and embedding a program for it would add
 * weight to the file for nothing.
 */
async function embedEveryFont(rewriter, report, { load }) {
  const seen = new Set();

  for (const page of rewriter.pages) {
    const fonts = rewriter.resourceCategory(page, 'Font');
    if (!(fonts instanceof Map)) continue;

    for (const [resourceName, ref] of fonts) {
      const dict = rewriter.deref(ref);
      if (!(dict instanceof Map)) continue;

      // One font dictionary is usually shared by several pages.
      const key = ref?.key ?? `${page.index}:${resourceName}`;
      if (seen.has(key)) continue;
      seen.add(key);

      await embedOneFont(rewriter, dict, report, { load });
    }
  }
}

async function embedOneFont(rewriter, dict, report, { load }) {
  const subtype = nameOf(rewriter.deref(dict.get('Subtype')));
  const baseFont = nameOf(rewriter.deref(dict.get('BaseFont'))) ?? '';

  // A Type 3 font carries its glyphs as content streams: it *is* embedded,
  // by construction.
  if (subtype === 'Type3') {
    report.fontsAlreadyEmbedded += 1;
    return;
  }

  if (subtype === 'Type0') {
    // The program lives on the descendant, which is where to look — and the
    // only thing to do if it is missing is say so. Inventing glyphs for a CID
    // font means inventing the mapping from code to glyph as well.
    const descendants = rewriter.deref(dict.get('DescendantFonts'));
    const first = Array.isArray(descendants) ? rewriter.deref(descendants[0]) : null;
    const descriptor = first instanceof Map ? rewriter.deref(first.get('FontDescriptor')) : null;
    if (hasProgram(rewriter, descriptor)) {
      report.fontsAlreadyEmbedded += 1;
    } else {
      report.fontsUnfixable.push({ baseFont, reason: 'composite-font' });
    }
    return;
  }

  const descriptor = rewriter.deref(dict.get('FontDescriptor'));
  if (hasProgram(rewriter, descriptor)) {
    report.fontsAlreadyEmbedded += 1;
    return;
  }

  // A simple font with no program: this is the fixable case, and the common
  // one. Everything the substitution needs is in the name and the flags.
  const existingFlags = Number(rewriter.deref(descriptor?.get('Flags'))) || 0;
  const substitute = substituteFor(baseFont, {
    bold: Boolean(existingFlags & 0x40000) || /bold/i.test(baseFont),
    italic: Boolean(existingFlags & 64) || /italic|oblique/i.test(baseFont),
  });

  let program;
  try {
    program = await loadFontProgram(substitute.file, { load });
  } catch {
    report.fontsUnfixable.push({ baseFont, reason: 'program-unavailable' });
    return;
  }

  const fontName = substitute.name;
  const newDescriptor = new Map([
    ['Type', name('FontDescriptor')],
    ['FontName', name(fontName)],
    ['Flags', descriptorFlags(substitute.flags)],
  ]);

  // The program's own first bytes, not the substitute table's opinion: the
  // Foxit files are named .pfb and are really CFF, and getting this wrong
  // produces a page that draws nothing with no error anywhere.
  const format = programKind(program);

  if (format === 'truetype') {
    const metrics = truetypeMetrics(program);
    newDescriptor.set('FontBBox', metrics.bbox);
    newDescriptor.set('ItalicAngle', metrics.italicAngle);
    newDescriptor.set('Ascent', metrics.ascent);
    newDescriptor.set('Descent', metrics.descent);
    newDescriptor.set('CapHeight', metrics.capHeight);
    newDescriptor.set('StemV', metrics.stemV);
    newDescriptor.set(
      'FontFile2',
      rewriter.allocate(
        new PdfStream(new Map([['Length1', program.length]]), program),
      ),
    );
    // The program is TrueType, so the font dictionary has to say so: a
    // /Type1 dictionary with a TrueType program in it is not a thing.
    dict.set('Subtype', name('TrueType'));
  } else if (format === 'cff' || format === 'opentype-cff') {
    const metrics = cffMetrics(program);
    newDescriptor.set('FontBBox', metrics.bbox);
    newDescriptor.set('ItalicAngle', metrics.italicAngle);
    newDescriptor.set('Ascent', metrics.ascent);
    newDescriptor.set('Descent', metrics.descent);
    newDescriptor.set('CapHeight', metrics.capHeight);
    newDescriptor.set('StemV', metrics.stemV);
    // A CFF goes in /FontFile3, and the stream has to say which flavour it
    // is: /Type1C for a bare CFF, /OpenType for one still in its wrapper.
    newDescriptor.set(
      'FontFile3',
      rewriter.allocate(
        new PdfStream(
          new Map([['Subtype', name(format === 'cff' ? 'Type1C' : 'OpenType')]]),
          program,
        ),
      ),
    );
    dict.set('Subtype', name('Type1'));
  } else {
    report.fontsUnfixable.push({ baseFont, reason: 'program-unreadable' });
    return;
  }

  dict.set('FontDescriptor', rewriter.allocate(newDescriptor));
  // The name has to describe what is embedded. Keeping the old one would make
  // the dictionary disagree with its own font program, which is precisely what
  // a validator looks for.
  dict.set('BaseFont', name(fontName));

  // Without /Widths a reader falls back to the standard metrics for a name
  // that is no longer one of the standard fourteen, and every line re-wraps.
  if (!dict.has('Widths')) ensureWidths(rewriter, dict, baseFont);

  report.fontsEmbedded.push({ was: baseFont || '(unnamed)', now: fontName, kind: substitute.kind });
}

/** Whether a descriptor already carries a program. */
function hasProgram(rewriter, descriptor) {
  if (!(descriptor instanceof Map)) return false;
  return ['FontFile', 'FontFile2', 'FontFile3'].some((key) => {
    const value = rewriter.deref(descriptor.get(key));
    return value instanceof PdfStream;
  });
}

/**
 * Write the widths the document was relying on.
 *
 * A standard-14 font may omit /Widths because every reader knows Helvetica's
 * metrics. Once the font is called something else, nobody does — so the
 * widths it *had* are written out explicitly, from the same AFM tables the
 * editor measures text with.
 */
function ensureWidths(rewriter, dict, baseFont) {
  const face = faceFor(baseFont);
  const widths = [];
  for (let code = 32; code <= 255; code += 1) {
    widths.push(standardWidth(face, code));
  }
  dict.set('FirstChar', 32);
  dict.set('LastChar', 255);
  dict.set('Widths', widths);
  void rewriter;
}

/** Which standard face a name resembles, for its metrics. */
function faceFor(baseFont) {
  const base = String(baseFont ?? '').replace(/^[A-Z]{6}\+/, '');
  const bold = /bold|black|heavy/i.test(base);
  const italic = /italic|oblique/i.test(base);

  if (/courier|mono/i.test(base)) {
    return bold && italic ? 'courier-bold-oblique' : bold ? 'courier-bold' : italic ? 'courier-oblique' : 'courier';
  }
  if (/times|roman|serif|georgia|book/i.test(base)) {
    return bold && italic ? 'times-bold-italic' : bold ? 'times-bold' : italic ? 'times-italic' : 'times';
  }
  return bold && italic ? 'helvetica-bold-oblique' : bold ? 'helvetica-bold' : italic ? 'helvetica-oblique' : 'helvetica';
}

/**
 * One character's width in 1/1000 em, from the published AFM tables.
 *
 * The code is a WinAnsi byte, which is Latin-1 except for the punctuation
 * block at 0x80..0x9F — so it goes through the same decoder the text
 * extractor uses rather than `fromCharCode`, or every bullet and curly quote
 * would be measured as a control character and come out 500.
 */
function standardWidth(face, code) {
  const character = String.fromCodePoint(winAnsiToUnicode(code));
  const width = Math.round(measure(character, face, 1000));
  // A glyph the face does not have measures zero; the standard fourteen all
  // have something at every WinAnsi code, but a missing width of 0 would
  // stack letters on top of each other.
  return width > 0 ? width : 500;
}

/**
 * The output intent: which colours these are.
 *
 * `/GTS_PDFA1` is the subtype for every part of PDF/A, including part 2 —
 * the name is historical and using anything else makes the intent invisible
 * to a validator.
 */
function addOutputIntent(rewriter) {
  const catalog = rewriter.get(rewriter.catalogRef);
  if (!(catalog instanceof Map)) return;

  const profile = srgbProfile();
  const profileRef = rewriter.allocate(
    new PdfStream(
      new Map([
        ['N', 3],
        // Uncompressed on purpose: it is two kilobytes, and a profile a
        // reader cannot inflate is a profile it cannot use.
      ]),
      profile,
    ),
  );

  const intent = new Map([
    ['Type', name('OutputIntent')],
    ['S', name('GTS_PDFA1')],
    ['OutputConditionIdentifier', new PdfString(encode(SRGB_IDENTIFIER))],
    ['Info', new PdfString(encode(SRGB_IDENTIFIER))],
    ['RegistryName', new PdfString(encode('http://www.color.org'))],
    ['DestOutputProfile', profileRef],
  ]);

  catalog.set('OutputIntents', [rewriter.allocate(intent)]);
}

/**
 * Take out what the format forbids.
 *
 * Each of these is a thing that cannot be guaranteed to behave in fifty
 * years: code, a reference to another file, a reference to a website that
 * will run something. Removed rather than refused, and counted so the report
 * can say what went.
 */
function removeForbidden(rewriter, report) {
  const catalog = rewriter.get(rewriter.catalogRef);
  if (catalog instanceof Map) {
    if (catalog.has('OpenAction')) {
      const action = rewriter.deref(catalog.get('OpenAction'));
      // A plain "go to page one" open action is allowed; a scripted one is not.
      if (action instanceof Map && isExecutable(rewriter, action)) {
        catalog.delete('OpenAction');
        report.removed.push('open-action');
      }
    }
    if (catalog.has('AA')) {
      catalog.delete('AA');
      report.removed.push('document-actions');
    }

    const names = rewriter.deref(catalog.get('Names'));
    if (names instanceof Map) {
      if (names.has('JavaScript')) {
        names.delete('JavaScript');
        report.removed.push('javascript');
      }
      if (names.has('EmbeddedFiles')) {
        names.delete('EmbeddedFiles');
        report.removed.push('attachments');
      }
    }

    // An interactive form that needs JavaScript to behave is not archivable;
    // the fields stay, the scripts do not.
    const form = rewriter.acroForm();
    if (form instanceof Map && form.has('XFA')) {
      form.delete('XFA');
      report.removed.push('xfa-form');
    }
  }

  for (const page of rewriter.pages) {
    if (page.dict.has('AA')) {
      page.dict.delete('AA');
      report.removed.push('page-actions');
    }

    for (const annotRef of rewriter.pageAnnots(page) ?? []) {
      const annot = rewriter.deref(annotRef);
      if (!(annot instanceof Map)) continue;

      if (annot.has('AA')) {
        annot.delete('AA');
        report.removed.push('annotation-actions');
      }
      const action = rewriter.deref(annot.get('A'));
      if (action instanceof Map && isExecutable(rewriter, action)) {
        annot.delete('A');
        report.removed.push('annotation-action');
      }
      // Every annotation must be printable and have an appearance; a widget
      // with neither is both invisible and non-conformant.
      const flags = Number(rewriter.deref(annot.get('F'))) || 0;
      annot.set('F', (flags | 4) & ~2); // print, and not hidden
    }
  }

  // Deduplicate: "javascript" removed from four places is still one kind of
  // thing taken out, and a list of forty identical words is not a report.
  report.removed = [...new Set(report.removed)];
}

/** Whether an action does something a reader has to execute. */
function isExecutable(rewriter, action) {
  const kind = nameOf(rewriter.deref(action.get('S')));
  return kind === 'JavaScript' || kind === 'Launch' || kind === 'Movie' || kind === 'Sound';
}

/**
 * The XMP packet.
 *
 * Written by hand because it is the one piece of metadata PDF/A insists on
 * and the one a library would be imported for. Two rules worth knowing: it
 * must **not be compressed**, and where it says the same thing as `/Info` the
 * two must agree — a title in one and a different title in the other is a
 * conformance failure.
 */
function addXmpMetadata(rewriter, { title }) {
  const catalog = rewriter.get(rewriter.catalogRef);
  if (!(catalog instanceof Map)) return;

  const info = rewriter.infoRef ? rewriter.deref(rewriter.infoRef) : null;
  const infoTitle = info instanceof Map ? textOf(rewriter.deref(info.get('Title'))) : '';
  const infoAuthor = info instanceof Map ? textOf(rewriter.deref(info.get('Author'))) : '';
  const producer = info instanceof Map ? textOf(rewriter.deref(info.get('Producer'))) : '';

  const documentTitle = infoTitle || title || '';
  // Keep /Info in step with what the packet says, in both directions.
  if (info instanceof Map && documentTitle && !infoTitle) {
    info.set('Title', new PdfString(encode(documentTitle)));
  }

  const packet =
    `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>\n` +
    `<x:xmpmeta xmlns:x="adobe:ns:meta/">\n` +
    ` <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">\n` +
    `  <rdf:Description rdf:about=""\n` +
    `    xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"\n` +
    `    xmlns:dc="http://purl.org/dc/elements/1.1/"\n` +
    `    xmlns:pdf="http://ns.adobe.com/pdf/1.3/"\n` +
    `    xmlns:xmp="http://ns.adobe.com/xap/1.0/">\n` +
    `   <pdfaid:part>${PDFA_PART}</pdfaid:part>\n` +
    `   <pdfaid:conformance>${PDFA_CONFORMANCE}</pdfaid:conformance>\n` +
    (documentTitle
      ? `   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(documentTitle)}` +
        `</rdf:li></rdf:Alt></dc:title>\n`
      : '') +
    (infoAuthor
      ? `   <dc:creator><rdf:Seq><rdf:li>${escapeXml(infoAuthor)}</rdf:li></rdf:Seq></dc:creator>\n`
      : '') +
    (producer ? `   <pdf:Producer>${escapeXml(producer)}</pdf:Producer>\n` : '') +
    `  </rdf:Description>\n` +
    ` </rdf:RDF>\n` +
    `</x:xmpmeta>\n` +
    // The padding is in the specification: it leaves room for a tool to edit
    // the packet in place without rewriting the file.
    `${' '.repeat(100)}\n<?xpacket end="w"?>`;

  catalog.set(
    'Metadata',
    rewriter.allocate(
      new PdfStream(
        new Map([
          ['Type', name('Metadata')],
          ['Subtype', name('XML')],
        ]),
        encode(packet),
      ),
    ),
  );
}

/**
 * The document identifier.
 *
 * Two strings: the original identity and the current one. A file that has
 * never been identified gets the same value twice, which is what a first save
 * means.
 */
function addDocumentId(rewriter) {
  const id = randomId();
  rewriter.trailerExtras.set('ID', [new PdfString(id, true), new PdfString(id, true)]);
}

function randomId() {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

const nameOf = (value) => (value instanceof Name ? value.name : null);
const encode = (text) => new TextEncoder().encode(text);

/** The one decoder, from pdf-lex: a title may be UTF-16BE. */
const textOf = textString;

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

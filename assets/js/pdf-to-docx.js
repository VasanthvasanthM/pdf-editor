/**
 * PDF to Word.
 *
 * ## The choice this file makes
 *
 * There are two honest ways to put a PDF page into Word, and they are
 * opposites:
 *
 *  - **Exactly**: every line in its own positioned text box. It looks
 *    identical and it is horrible to edit — change a word and nothing
 *    reflows, because nothing is connected to anything.
 *  - **Flowing**: paragraphs, headings and lists in reading order, with the
 *    fonts and sizes they had. Editing works the way Word is supposed to
 *    work, and the layout is an approximation.
 *
 * This writes the flowing version, because "convert to Word" overwhelmingly
 * means "let me edit the words", and the exact version is better served by
 * the PDF itself. What that costs is stated in the interface: multi-column
 * pages come out one column after another, and a page's visual arrangement is
 * not preserved.
 *
 * ## What carries over
 *
 * Paragraph grouping, heading levels inferred from text size, bullet and
 * numbered lists, bold and italic, font family, size, colour, left indents,
 * inline pictures at the size they occupied, and a page break between pages.
 *
 * ## What does not
 *
 * Tables are not detected — a ruled table converts as paragraphs, and
 * `pdf-to-xlsx.js` is the tool for getting a table out. Headers and footers
 * become ordinary paragraphs, because a PDF does not say which lines were
 * which. Columns, text wrapped around images, and footnote structure are all
 * lost. None of that is recoverable from a file that only records where the
 * ink went.
 */

import { documentModel, emu } from './pdf-export-model.js';
import { makeCompressedZip } from './zip.js';
import { contentTypes, coreProperties, part, relationships, srgb, xml, REL } from './ooxml.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const WP_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PIC_NS = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

const TYPE = {
  document: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  styles: 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml',
  numbering: 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml',
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
};

/** Twentieths of a point, which is how Word measures a page. */
const twips = (points) => Math.round(points * 20);

/** Half-points, which is how Word measures type. */
const halfPoints = (points) => Math.max(2, Math.round(points * 2));

/**
 * Convert a document to a .docx.
 *
 * @param {import('./pdf-doc.js').PdfDocument} doc
 * @param {{title?: string, onProgress?: Function}} options
 * @returns {Promise<{bytes: Uint8Array, summary: object}>}
 */
export async function pdfToDocx(doc, { title = '', onProgress } = {}) {
  const model = await documentModel(doc, { images: true, onProgress });
  if (!model.pages.length) throw new Error('pdfToDocx: the document has no pages');

  const summary = {
    pages: model.pages.length,
    paragraphs: 0,
    headings: 0,
    listItems: 0,
    pictures: 0,
    skippedImages: [],
    textless: model.textless,
    // Characters whose font carries no map; missing from the output rather
    // than wrong in it, and said out loud instead of quietly dropped.
    unreadable: model.unreadable ?? 0,
  };

  // The left margin is where the text actually starts, so a document whose
  // body begins 72pt in is not indented a second time. Measured across the
  // document rather than per page, because Word has one page setup.
  const lefts = model.pages.flatMap((page) => page.lines.map((line) => line.x));
  const margin = lefts.length ? Math.max(0, Math.min(...lefts)) : 72;

  const media = [];
  const links = [
    { id: 'rId1', type: REL.styles, target: 'styles.xml' },
    { id: 'rId2', type: REL.numbering, target: 'numbering.xml' },
  ];

  const body = [];

  for (const [index, page] of model.pages.entries()) {
    if (index > 0) {
      // A page break, so the document keeps the shape of the original even
      // though its paragraphs can now reflow.
      body.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
    }

    for (const paragraph of page.paragraphs) {
      body.push(paragraphXml(paragraph, margin));
      summary.paragraphs += 1;
      if (paragraph.style !== 'Body') summary.headings += 1;
      if (paragraph.list) summary.listItems += 1;
    }

    for (const image of page.images) {
      const extension = image.kind === 'jpeg' ? 'jpeg' : 'png';
      const name = `image${media.length + 1}.${extension}`;
      media.push({ name: `word/media/${name}`, bytes: image.bytes, store: true });

      const relId = `rId${links.length + 1}`;
      links.push({ id: relId, type: REL.image, target: `media/${name}` });
      body.push(pictureXml(image, { relId, id: media.length, name, margin }));
      summary.pictures += 1;
    }

    for (const skipped of page.skippedImages) {
      summary.skippedImages.push({ page: index + 1, reason: skipped.reason });
    }
  }

  const first = model.pages[0];
  const section =
    `<w:sectPr>` +
    `<w:pgSz w:w="${twips(first.width)}" w:h="${twips(first.height)}"` +
    (first.width > first.height ? ' w:orient="landscape"' : '') +
    `/>` +
    `<w:pgMar w:top="${twips(margin)}" w:right="${twips(margin)}" w:bottom="${twips(margin)}"` +
    ` w:left="${twips(margin)}" w:header="0" w:footer="0" w:gutter="0"/>` +
    `</w:sectPr>`;

  const parts = [
    contentTypes(
      ['png', 'jpeg'],
      [
        { name: '/word/document.xml', type: TYPE.document },
        { name: '/word/styles.xml', type: TYPE.styles },
        { name: '/word/numbering.xml', type: TYPE.numbering },
        { name: '/docProps/core.xml', type: TYPE.core },
      ],
    ),
    relationships('_rels/.rels', [
      { id: 'rId1', type: REL.officeDocument, target: 'word/document.xml' },
      { id: 'rId2', type: REL.coreProperties, target: 'docProps/core.xml' },
    ]),
    coreProperties({ title }),
    part(
      'word/document.xml',
      `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}" xmlns:wp="${WP_NS}" xmlns:a="${A_NS}" xmlns:pic="${PIC_NS}">` +
        `<w:body>${body.join('')}${section}</w:body></w:document>`,
    ),
    relationships('word/_rels/document.xml.rels', links),
    part('word/styles.xml', styles()),
    part('word/numbering.xml', numbering()),
  ];

  const bytes = await makeCompressedZip([...parts, ...media]);
  summary.bytes = bytes.length;
  return { bytes, summary };
}

/** One paragraph, with its runs. */
function paragraphXml(paragraph, margin) {
  const indent = Math.max(0, paragraph.x - margin);
  const first = paragraph.lines[0];

  const properties =
    `<w:pPr>` +
    (paragraph.style !== 'Body' ? `<w:pStyle w:val="${paragraph.style}"/>` : '') +
    (paragraph.list
      ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${paragraph.list === 'bullet' ? 1 : 2}"/></w:numPr>`
      : '') +
    (indent > 2 && !paragraph.list ? `<w:ind w:left="${twips(indent)}"/>` : '') +
    `<w:spacing w:before="0" w:after="0" w:line="${twips(first.height)}" w:lineRule="exact"/>` +
    `</w:pPr>`;

  // Runs from every line of the paragraph, in order. The line break itself is
  // dropped: that is what "flowing" means — Word decides where lines end.
  const runs = [];
  for (const [lineIndex, line] of paragraph.lines.entries()) {
    const source = line.runs.length ? line.runs : [{ ...line }];
    for (const [runIndex, run] of source.entries()) {
      let text = run.text;
      if (lineIndex > 0 && runIndex === 0) {
        // Joining two lines of one paragraph needs a space unless the first
        // ended with one, or ended mid-word with a hyphen.
        const previous = runs.length ? runs[runs.length - 1].text : '';
        if (!/[\s-]$/.test(previous) && !/^\s/.test(text)) text = ` ${text}`;
      }
      if (text === '') continue;
      runs.push({ ...run, text });
    }
  }

  const content = runs
    .map(
      (run) =>
        `<w:r><w:rPr>` +
        `<w:rFonts w:ascii="${xml(run.font)}" w:hAnsi="${xml(run.font)}" w:cs="${xml(run.font)}"/>` +
        (run.bold ? '<w:b/>' : '') +
        (run.italic ? '<w:i/>' : '') +
        `<w:sz w:val="${halfPoints(run.size)}"/><w:szCs w:val="${halfPoints(run.size)}"/>` +
        `<w:color w:val="${srgb(run.color)}"/>` +
        `</w:rPr><w:t xml:space="preserve">${xml(run.text)}</w:t></w:r>`,
    )
    .join('');

  return `<w:p>${properties}${content}</w:p>`;
}

/**
 * One picture, as its own paragraph.
 *
 * Inline rather than floating: a floating picture needs a wrap position
 * relative to text that no longer exists in the same arrangement, and an
 * inline picture in reading order is both predictable and editable.
 */
function pictureXml(image, { relId, id, name, margin }) {
  const indent = Math.max(0, image.x - margin);
  return (
    `<w:p><w:pPr>` +
    (indent > 2 ? `<w:ind w:left="${twips(indent)}"/>` : '') +
    `<w:spacing w:before="40" w:after="40"/></w:pPr>` +
    `<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${emu(image.width)}" cy="${emu(image.height)}"/>` +
    `<wp:docPr id="${id}" name="${xml(name)}"/>` +
    `<a:graphic><a:graphicData uri="${PIC_NS}">` +
    `<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${xml(name)}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/>` +
    `<a:ext cx="${emu(image.width)}" cy="${emu(image.height)}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:inline>` +
    `</w:drawing></w:r></w:p>`
  );
}

/**
 * Styles: Normal, three heading levels, and the list paragraph style.
 *
 * Required for two reasons. A `<w:pStyle>` naming a style the document does
 * not define is ignored, so the headings would come out as body text; and a
 * document with no `Normal` style has no defaults, which Word fills in with
 * its own and then disagrees with every other reader about.
 */
function styles() {
  const heading = (level, size) =>
    `<w:style w:type="paragraph" w:styleId="Heading${level}">` +
    `<w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/>` +
    `<w:pPr><w:keepNext/><w:outlineLvl w:val="${level - 1}"/>` +
    `<w:spacing w:before="${level === 1 ? 240 : 180}" w:after="60"/></w:pPr>` +
    `<w:rPr><w:b/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;

  return (
    `<w:styles xmlns:w="${W_NS}">` +
    `<w:docDefaults><w:rPrDefault><w:rPr>` +
    `<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/>` +
    `</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>` +
    `<w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    heading(1, 36) +
    heading(2, 30) +
    heading(3, 26) +
    `<w:style w:type="paragraph" w:styleId="ListParagraph">` +
    `<w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/>` +
    `<w:pPr><w:ind w:left="720"/></w:pPr></w:style>` +
    `</w:styles>`
  );
}

/**
 * Two list definitions: a bullet and a decimal number.
 *
 * Word draws the marker from this, which is why the extracted bullet
 * character is stripped from the text in `pdf-export-model.js` — leaving it
 * would produce two bullets per line.
 */
function numbering() {
  const abstract = (id, format, text, font) =>
    `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="singleLevel"/>` +
    `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/>` +
    `<w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/>` +
    `<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>` +
    (font ? `<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:hint="default"/></w:rPr>` : '') +
    `</w:lvl></w:abstractNum>`;

  return (
    `<w:numbering xmlns:w="${W_NS}">` +
    abstract(0, 'bullet', '&#8226;', 'Symbol') +
    abstract(1, 'decimal', '%1.', null) +
    `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
    `<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>` +
    `</w:numbering>`
  );
}

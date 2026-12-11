/**
 * PDF to PowerPoint.
 *
 * ## Why this is the easiest of the three conversions
 *
 * A slide is an absolutely-positioned canvas: shapes at coordinates, which is
 * exactly what a PDF page is. Nothing has to be inferred about paragraphs,
 * columns or cells — the page's own geometry carries over almost unchanged,
 * and `pdf-export-model.js` has already turned it into points from the
 * top-left, which is the direction PowerPoint measures in too.
 *
 * ## What it produces, and what it cannot
 *
 * One slide per page. Text arrives as editable text boxes, one per block of
 * lines, with the font, size, weight and colour each run had and line spacing
 * measured from the page so the lines land where they were. Pictures arrive as
 * pictures.
 *
 * What cannot come back is the thing that was never in the PDF: the original
 * slide master, the theme, the placeholders, the animations, the speaker
 * notes. A chart stays a picture, because a PDF holds the drawing of a chart
 * and not its numbers. This is a faithful, editable rendering of the pages —
 * not the deck the pages were printed from.
 *
 * ## The one real compromise
 *
 * **A presentation has one slide size.** A PDF may change page size from page
 * to page, and often does — a report with one landscape table in it. So the
 * slide takes the first page's size and any page of a different shape is
 * scaled to fit and centred, which keeps everything on the slide at the cost
 * of its absolute size. The summary says how many pages that happened to,
 * because a silently shrunk page is the sort of thing noticed at the wrong
 * moment.
 */

import { documentModel, emu } from './pdf-export-model.js';
import { makeCompressedZip } from './zip.js';
import { contentTypes, coreProperties, part, relationships, srgb, xml, REL } from './ooxml.js';

const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const TYPE = {
  presentation: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
  slide: 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml',
  slideMaster: 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml',
  slideLayout: 'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml',
  theme: 'application/vnd.openxmlformats-officedocument.theme+xml',
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
};

/**
 * Convert a document to a .pptx.
 *
 * @param {import('./pdf-doc.js').PdfDocument} doc
 * @param {{title?: string, onProgress?: Function}} options
 * @returns {Promise<{bytes: Uint8Array, summary: object}>}
 */
export async function pdfToPptx(doc, { title = '', onProgress } = {}) {
  const model = await documentModel(doc, { images: true, onProgress });
  if (!model.pages.length) throw new Error('pdfToPptx: the document has no pages');

  // The slide size is the first page's, in EMU. Every other page is fitted
  // into it; see the note at the top of this file.
  const slideWidth = emu(model.pages[0].width);
  const slideHeight = emu(model.pages[0].height);

  const summary = {
    slides: model.pages.length,
    textBoxes: 0,
    pictures: 0,
    skippedImages: [],
    scaledPages: 0,
    textless: model.textless,
    // Characters whose font carries no map; missing from the output rather
    // than wrong in it, and said out loud instead of quietly dropped.
    unreadable: model.unreadable ?? 0,
  };

  const media = [];
  const slides = [];

  for (const [index, page] of model.pages.entries()) {
    const number = index + 1;

    // Fit a page of a different shape into the slide, centred.
    const scale = Math.min(page.width ? model.pages[0].width / page.width : 1, page.height ? model.pages[0].height / page.height : 1);
    const fitted = Math.abs(scale - 1) > 0.002;
    if (fitted) summary.scaledPages += 1;
    const offsetX = (model.pages[0].width - page.width * scale) / 2;
    const offsetY = (model.pages[0].height - page.height * scale) / 2;
    const place = (value, axis) => emu(axis === 'x' ? value * scale + offsetX : value * scale + offsetY);

    const shapes = [];
    const links = [];
    let id = 2; // 1 is the shape tree itself

    for (const paragraph of page.paragraphs) {
      shapes.push(textBox(paragraph, { id: id++, place, scale }));
      summary.textBoxes += 1;
    }

    for (const image of page.images) {
      const extension = image.kind === 'jpeg' ? 'jpeg' : 'png';
      const name = `image${media.length + 1}.${extension}`;
      media.push({ name: `ppt/media/${name}`, bytes: image.bytes, store: true });

      const relId = `rId${links.length + 2}`; // rId1 is the layout
      links.push({ id: relId, type: REL.image, target: `../media/${name}` });
      shapes.push(picture(image, { id: id++, relId, place, scale }));
      summary.pictures += 1;
    }

    for (const skipped of page.skippedImages) {
      summary.skippedImages.push({ page: number, reason: skipped.reason });
    }

    slides.push({ number, shapes, links });
  }

  const parts = [];

  parts.push(
    contentTypes(
      ['png', 'jpeg'],
      [
        { name: '/ppt/presentation.xml', type: TYPE.presentation },
        { name: '/ppt/slideMasters/slideMaster1.xml', type: TYPE.slideMaster },
        { name: '/ppt/slideLayouts/slideLayout1.xml', type: TYPE.slideLayout },
        { name: '/ppt/theme/theme1.xml', type: TYPE.theme },
        { name: '/docProps/core.xml', type: TYPE.core },
        ...slides.map((slide) => ({ name: `/ppt/slides/slide${slide.number}.xml`, type: TYPE.slide })),
      ],
    ),
  );

  parts.push(
    relationships('_rels/.rels', [
      { id: 'rId1', type: REL.officeDocument, target: 'ppt/presentation.xml' },
      { id: 'rId2', type: REL.coreProperties, target: 'docProps/core.xml' },
    ]),
  );

  parts.push(coreProperties({ title }));

  // The presentation, its master and its slides. Slide ids start at 256,
  // which is what PowerPoint itself writes and what some readers assume.
  const slideIds = slides
    .map((slide, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`)
    .join('');

  parts.push(
    part(
      'ppt/presentation.xml',
      `<p:presentation xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}" saveSubsetFonts="1">` +
        `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
        `<p:sldIdLst>${slideIds}</p:sldIdLst>` +
        `<p:sldSz cx="${slideWidth}" cy="${slideHeight}"/>` +
        `<p:notesSz cx="${slideHeight}" cy="${slideWidth}"/>` +
        `</p:presentation>`,
    ),
  );

  parts.push(
    relationships('ppt/_rels/presentation.xml.rels', [
      { id: 'rId1', type: REL.slideMaster, target: 'slideMasters/slideMaster1.xml' },
      ...slides.map((slide, index) => ({
        id: `rId${index + 2}`,
        type: REL.slide,
        target: `slides/slide${slide.number}.xml`,
      })),
      {
        id: `rId${slides.length + 2}`,
        type: REL.theme,
        target: 'theme/theme1.xml',
      },
    ]),
  );

  parts.push(part('ppt/slideMasters/slideMaster1.xml', slideMaster()));
  parts.push(
    relationships('ppt/slideMasters/_rels/slideMaster1.xml.rels', [
      { id: 'rId1', type: REL.slideLayout, target: '../slideLayouts/slideLayout1.xml' },
      { id: 'rId2', type: REL.theme, target: '../theme/theme1.xml' },
    ]),
  );

  parts.push(part('ppt/slideLayouts/slideLayout1.xml', slideLayout()));
  parts.push(
    relationships('ppt/slideLayouts/_rels/slideLayout1.xml.rels', [
      { id: 'rId1', type: REL.slideMaster, target: '../slideMasters/slideMaster1.xml' },
    ]),
  );

  parts.push(part('ppt/theme/theme1.xml', theme()));

  for (const slide of slides) {
    parts.push(
      part(
        `ppt/slides/slide${slide.number}.xml`,
        `<p:sld xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}">` +
          `<p:cSld><p:spTree>` +
          `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
          `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>` +
          `<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
          slide.shapes.join('') +
          `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
      ),
    );

    // Every slide needs its layout relationship; pictures add to the same part.
    parts.push(
      relationships(`ppt/slides/_rels/slide${slide.number}.xml.rels`, [
        { id: 'rId1', type: REL.slideLayout, target: '../slideLayouts/slideLayout1.xml' },
        ...slide.links,
      ]),
    );
  }

  const bytes = await makeCompressedZip([...parts, ...media]);
  summary.bytes = bytes.length;
  return { bytes, summary };
}

/**
 * One block of lines as a text box.
 *
 * `wrap="none"` and zero insets, because the box is positioned to match where
 * the words were: letting PowerPoint wrap or pad would move them. The line
 * spacing is the measured pitch of the block in points, so a block of three
 * lines occupies the same three lines it did on the page.
 */
function textBox(paragraph, { id, place, scale }) {
  const lines = paragraph.lines;
  const width = Math.max(...lines.map((line) => line.width));
  const height = lines[lines.length - 1].y + lines[lines.length - 1].height - lines[0].y;

  // The pitch between baselines, which is what PowerPoint's spcPts sets.
  const pitch =
    lines.length > 1
      ? (lines[lines.length - 1].y - lines[0].y) / (lines.length - 1)
      : lines[0].height;

  const body = lines
    .map((line) => {
      const runs = line.runs.length ? line.runs : [{ text: line.text, ...line }];
      const content = runs
        .filter((run) => run.text !== '')
        .map(
          (run) =>
            `<a:r><a:rPr lang="en-US" sz="${Math.max(100, Math.round(run.size * scale * 100))}"` +
            ` b="${run.bold ? 1 : 0}" i="${run.italic ? 1 : 0}" dirty="0">` +
            `<a:solidFill><a:srgbClr val="${srgb(run.color)}"/></a:solidFill>` +
            `<a:latin typeface="${xml(run.font)}"/><a:cs typeface="${xml(run.font)}"/>` +
            `</a:rPr><a:t>${xml(run.text)}</a:t></a:r>`,
        )
        .join('');

      return (
        `<a:p><a:pPr marL="0" indent="0" algn="l">` +
        `<a:lnSpc><a:spcPts val="${Math.max(100, Math.round(pitch * scale * 100))}"/></a:lnSpc>` +
        `<a:spcBef><a:spcPts val="0"/></a:spcBef>` +
        (paragraph.list === 'bullet'
          ? '<a:buChar char="&#8226;"/>'
          : paragraph.list === 'number'
            ? '<a:buAutoNum type="arabicPeriod"/>'
            : '<a:buNone/>') +
        `</a:pPr>${content}</a:p>`
      );
    })
    .join('');

  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/>` +
    `<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${place(lines[0].x, 'x')}" y="${place(lines[0].y, 'y')}"/>` +
    `<a:ext cx="${Math.max(emu(1), emu(width * scale))}" cy="${Math.max(emu(1), emu(height * scale))}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"><a:spAutoFit/></a:bodyPr>` +
    `<a:lstStyle/>${body}</p:txBody></p:sp>`
  );
}

/** One picture, at the rectangle it occupied on the page. */
function picture(image, { id, relId, place, scale }) {
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id}"/>` +
    `<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm><a:off x="${place(image.x, 'x')}" y="${place(image.y, 'y')}"/>` +
    `<a:ext cx="${Math.max(emu(1), emu(image.width * scale))}" cy="${Math.max(emu(1), emu(image.height * scale))}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
  );
}

/**
 * The smallest slide master that satisfies a reader.
 *
 * A master is required, must carry a colour map, and must point at a layout.
 * None of it is used by the slides this writes — every shape carries its own
 * formatting — but a presentation without one does not open.
 */
function slideMaster() {
  return (
    `<p:sldMaster xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}">` +
    `<p:cSld><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr/></p:spTree></p:cSld>` +
    `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2"` +
    ` accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink"` +
    ` folHlink="folHlink"/>` +
    `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
    `</p:sldMaster>`
  );
}

/** A blank layout, for the same reason. */
function slideLayout() {
  return (
    `<p:sldLayout xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}" type="blank" preserve="1">` +
    `<p:cSld name="Blank"><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr/></p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`
  );
}

/**
 * A theme, because the master's relationships require one.
 *
 * The colours and fonts in here are never applied — every run states its own
 * — but the part has to exist and has to contain a complete
 * `<a:themeElements>`, or PowerPoint reports the file as needing repair.
 */
function theme() {
  const colour = (name, value) => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
  const scheme =
    colour('dk1', '000000') +
    colour('lt1', 'FFFFFF') +
    colour('dk2', '44546A') +
    colour('lt2', 'E7E6E6') +
    colour('accent1', '4472C4') +
    colour('accent2', 'ED7D31') +
    colour('accent3', 'A5A5A5') +
    colour('accent4', 'FFC000') +
    colour('accent5', '5B9BD5') +
    colour('accent6', '70AD47') +
    colour('hlink', '0563C1') +
    colour('folHlink', '954F72');

  const fontScheme =
    `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/>` +
    `<a:ea typeface=""/><a:cs typeface=""/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>` +
    `</a:fontScheme>`;

  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const formatScheme =
    `<a:fmtScheme name="Office">` +
    `<a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst>` +
    `<a:lnStyleLst>` +
    `<a:ln w="6350" cap="flat" cmpd="sng" algn="ctr">${fill}<a:prstDash val="solid"/></a:ln>` +
    `<a:ln w="12700" cap="flat" cmpd="sng" algn="ctr">${fill}<a:prstDash val="solid"/></a:ln>` +
    `<a:ln w="19050" cap="flat" cmpd="sng" algn="ctr">${fill}<a:prstDash val="solid"/></a:ln>` +
    `</a:lnStyleLst>` +
    `<a:effectStyleLst>` +
    `<a:effectStyle><a:effectLst/></a:effectStyle>` +
    `<a:effectStyle><a:effectLst/></a:effectStyle>` +
    `<a:effectStyle><a:effectLst/></a:effectStyle>` +
    `</a:effectStyleLst>` +
    `<a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst>` +
    `</a:fmtScheme>`;

  return (
    `<a:theme xmlns:a="${A_NS}" name="Office Theme"><a:themeElements>` +
    `<a:clrScheme name="Office">${scheme}</a:clrScheme>` +
    fontScheme +
    formatScheme +
    `</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`
  );
}

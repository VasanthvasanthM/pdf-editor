/**
 * PDF to Excel.
 *
 * ## The part that is hard is not the file
 *
 * A .xlsx is a ZIP of XML like the others, and a sheet is a list of rows of
 * cells. The work is deciding **what the cells are**, because a PDF does not
 * have any: it has text at positions, and a table is something a reader
 * infers from the alignment.
 *
 * So this is a table detector with a spreadsheet writer attached.
 *
 * ## How the grid is found
 *
 * 1. **Rows** come from baselines. Lines whose baselines sit within a
 *    fraction of their own height are one row — which is also how a person
 *    reads a table.
 * 2. **Columns** come from left edges. The left edge of every line on the page
 *    is collected and clustered; a cluster that appears in many rows is a
 *    column. A heading spanning the table and a stray footnote do not appear
 *    in many rows, so they do not create columns.
 * 3. **Confidence** is how table-shaped the result is: how many rows share the
 *    full column structure, against how many lines were left over. A page of
 *    prose scores badly and is reported as having no table rather than
 *    converted into a column of sentences.
 *
 * ## What it says out loud
 *
 * A borderless table is a judgement, and this one is made from alignment
 * alone — ruling lines are not read. Where the judgement is weak the page is
 * reported as "no table found" and the sheet holds the page's text in reading
 * order instead, one line per row, so nothing is lost and nothing is
 * pretended.
 *
 * ## Numbers
 *
 * A cell that reads as a number is written as one, so it can be summed —
 * including currency and percentages, whose symbol is kept in the cell format
 * rather than thrown away. Anything that might be an identifier rather than a
 * quantity (a leading zero, a run of digits with no separators longer than
 * fifteen) stays text, because turning an account number into 1.23457E+15 is
 * the classic spreadsheet-import disaster.
 */

import { documentModel } from './pdf-export-model.js';
import { makeCompressedZip } from './zip.js';
import { contentTypes, coreProperties, part, relationships, xml, REL } from './ooxml.js';

const S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const TYPE = {
  workbook: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  worksheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
  styles: 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
};

/** Below this, the page is not called a table. */
const CONFIDENCE_FLOOR = 0.45;

/** A column has to appear in at least this share of rows to be one. */
const COLUMN_SUPPORT = 0.5;

/**
 * Convert a document to a .xlsx, one sheet per page.
 *
 * @param {import('./pdf-doc.js').PdfDocument} doc
 * @param {{title?: string, onProgress?: Function}} options
 * @returns {Promise<{bytes: Uint8Array, summary: object}>}
 */
export async function pdfToXlsx(doc, { title = '', onProgress } = {}) {
  const model = await documentModel(doc, { images: false, onProgress });
  if (!model.pages.length) throw new Error('pdfToXlsx: the document has no pages');

  const summary = {
    sheets: model.pages.length,
    tables: 0,
    rows: 0,
    cells: 0,
    numbers: 0,
    pagesWithoutTable: [],
    textless: model.textless,
    // Characters whose font carries no map; missing from the output rather
    // than wrong in it, and said out loud instead of quietly dropped.
    unreadable: model.unreadable ?? 0,
  };

  const sheets = model.pages.map((page, index) => {
    const found = findTable(page.lines);
    const table = found.confidence >= CONFIDENCE_FLOOR ? found : asLines(page.lines);

    if (found.confidence >= CONFIDENCE_FLOOR) summary.tables += 1;
    else summary.pagesWithoutTable.push(index + 1);

    summary.rows += table.rows.length;
    for (const row of table.rows) {
      for (const cell of row) {
        if (cell !== null && cell !== '') summary.cells += 1;
      }
    }

    return { number: index + 1, ...table };
  });

  const parts = [
    contentTypes(
      [],
      [
        { name: '/xl/workbook.xml', type: TYPE.workbook },
        { name: '/xl/styles.xml', type: TYPE.styles },
        { name: '/docProps/core.xml', type: TYPE.core },
        ...sheets.map((sheet) => ({
          name: `/xl/worksheets/sheet${sheet.number}.xml`,
          type: TYPE.worksheet,
        })),
      ],
    ),
    relationships('_rels/.rels', [
      { id: 'rId1', type: REL.officeDocument, target: 'xl/workbook.xml' },
      { id: 'rId2', type: REL.coreProperties, target: 'docProps/core.xml' },
    ]),
    coreProperties({ title }),
    part(
      'xl/workbook.xml',
      `<workbook xmlns="${S_NS}" xmlns:r="${R_NS}"><sheets>` +
        sheets
          .map(
            (sheet) =>
              `<sheet name="${xml(sheetName(sheet.number))}" sheetId="${sheet.number}" r:id="rId${sheet.number}"/>`,
          )
          .join('') +
        `</sheets></workbook>`,
    ),
    relationships('xl/_rels/workbook.xml.rels', [
      ...sheets.map((sheet) => ({
        id: `rId${sheet.number}`,
        type: REL.worksheet,
        target: `worksheets/sheet${sheet.number}.xml`,
      })),
      { id: `rId${sheets.length + 1}`, type: REL.styles, target: 'styles.xml' },
    ]),
    part('xl/styles.xml', styles()),
  ];

  for (const sheet of sheets) {
    const counted = sheetXml(sheet);
    summary.numbers += counted.numbers;
    parts.push(part(`xl/worksheets/sheet${sheet.number}.xml`, counted.xml));
  }

  const bytes = await makeCompressedZip(parts);
  summary.bytes = bytes.length;
  return { bytes, summary };
}

/**
 * Find a grid in a page's lines.
 *
 * @returns {{rows: (string|null)[][], confidence: number, columns: number}}
 */
export function findTable(lines) {
  const usable = lines.filter((line) => line.text.trim() !== '');
  if (usable.length < 4) return { rows: [], confidence: 0, columns: 0 };

  // --- Rows, by baseline ---------------------------------------------------
  const sorted = [...usable].sort((a, b) => a.y - b.y || a.x - b.x);
  const bands = [];
  for (const line of sorted) {
    const band = bands[bands.length - 1];
    if (band && Math.abs(line.y - band.y) <= Math.max(2, line.height * 0.5)) {
      band.lines.push(line);
      // The band's y is the mean, so a slightly raised superscript does not
      // drag the whole row.
      band.y = (band.y * (band.lines.length - 1) + line.y) / band.lines.length;
    } else {
      bands.push({ y: line.y, lines: [line] });
    }
  }

  // --- Columns, by left edge ----------------------------------------------
  const edges = [];
  for (const band of bands) {
    for (const line of band.lines) edges.push(line.x);
  }
  edges.sort((a, b) => a - b);

  const clusters = [];
  for (const edge of edges) {
    const last = clusters[clusters.length - 1];
    // Six points is about one character: closer than that is the same column
    // with a different first glyph, wider is a different column.
    if (last && edge - last.at <= 6) {
      last.count += 1;
      last.at = (last.at * (last.count - 1) + edge) / last.count;
    } else {
      clusters.push({ at: edge, count: 1 });
    }
  }

  const supported = clusters
    .filter((cluster) => cluster.count >= Math.max(2, bands.length * COLUMN_SUPPORT))
    .map((cluster) => cluster.at);

  if (supported.length < 2) return { rows: [], confidence: 0, columns: 0 };

  // --- Fill the grid -------------------------------------------------------
  const rows = [];
  let placed = 0;
  let spilled = 0;
  let fullRows = 0;

  for (const band of bands) {
    const row = new Array(supported.length).fill(null);
    let inRow = 0;

    for (const line of band.lines) {
      const column = nearestColumn(supported, line.x);
      if (column === -1) {
        spilled += 1;
        continue;
      }
      // Two lines in one cell — a wrapped cell — are joined with a space
      // rather than one overwriting the other.
      row[column] = row[column] === null ? line.text.trim() : `${row[column]} ${line.text.trim()}`;
      placed += 1;
      inRow += 1;
    }

    if (inRow >= 2) fullRows += 1;
    if (inRow > 0) rows.push(row);
  }

  // Confidence: the share of lines that landed in a column, weighted by how
  // many rows actually looked like rows. A single column of prose scores near
  // zero because almost no band has two cells in it.
  const landed = placed / Math.max(1, placed + spilled);
  const tabular = fullRows / Math.max(1, rows.length);
  return { rows, confidence: landed * tabular, columns: supported.length };
}

/** Which column a left edge belongs to, or -1 if it is between them. */
function nearestColumn(columns, x) {
  let best = -1;
  let distance = Infinity;
  for (const [index, at] of columns.entries()) {
    const gap = Math.abs(at - x);
    if (gap < distance) {
      distance = gap;
      best = index;
    }
  }
  // Ten points is as far as a cell's text strays from its column's edge
  // before it is something else — a centred heading, say.
  return distance <= 10 ? best : -1;
}

/** The fallback: the page's text, one line to a row. */
function asLines(lines) {
  return {
    rows: lines.filter((line) => line.text.trim() !== '').map((line) => [line.text.trim()]),
    confidence: 0,
    columns: 1,
  };
}

/** A sheet of rows, with numbers written as numbers. */
function sheetXml(sheet) {
  let numbers = 0;
  const rows = sheet.rows
    .map((row, rowIndex) => {
      const cells = row
        .map((value, columnIndex) => {
          if (value === null || value === '') return '';
          const reference = `${columnName(columnIndex)}${rowIndex + 1}`;
          const quantity = asNumber(value);
          if (quantity !== null) {
            numbers += 1;
            return `<c r="${reference}" s="${quantity.style}"><v>${quantity.value}</v></c>`;
          }
          // An inline string rather than the shared-strings table: a page's
          // cells are mostly distinct, so sharing saves little and costs a
          // part that has to agree with every reference into it.
          return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
        })
        .join('');
      return cells ? `<row r="${rowIndex + 1}">${cells}</row>` : '';
    })
    .join('');

  const columns = Math.max(1, ...sheet.rows.map((row) => row.length));

  return {
    numbers,
    xml:
      `<worksheet xmlns="${S_NS}">` +
      `<cols>${Array.from(
        { length: columns },
        (_, index) => `<col min="${index + 1}" max="${index + 1}" width="18" customWidth="1"/>`,
      ).join('')}</cols>` +
      `<sheetData>${rows}</sheetData></worksheet>`,
  };
}

/**
 * Read a cell as a number, or decide it is not one.
 *
 * The refusals matter more than the conversions. `00123` is an identifier;
 * `1234567890123456` is past the fifteen digits a spreadsheet can hold
 * exactly and would be rounded; `3-4` is a range. Each of those converted to
 * a number is data loss that looks like success.
 */
export function asNumber(text) {
  const raw = String(text).trim();
  if (!raw) return null;

  // Brackets first: finance systems write "($5.00)" and "(20%)", with the
  // symbol or the sign *inside* them, so taking anything else off first
  // leaves a bracket where a digit should be and the cell stays text.
  let cleaned = raw;
  let negative = false;
  if (/^\(.*\)$/.test(cleaned)) {
    negative = true;
    cleaned = cleaned.slice(1, -1).trim();
  }

  const percent = /%$/.test(cleaned);
  cleaned = cleaned.replace(/%$/, '').trim();

  // Then a leading currency symbol or code, which Excel shows through the
  // cell format rather than storing in the number.
  const currency = /^[$£€¥]/.test(cleaned) || /^(USD|EUR|GBP|JPY|INR)\s/i.test(cleaned);
  cleaned = cleaned.replace(/^[$£€¥]\s?/, '').replace(/^(USD|EUR|GBP|JPY|INR)\s/i, '').trim();

  if (/^-/.test(cleaned)) {
    negative = true;
    cleaned = cleaned.slice(1).trim();
  }

  const grouped = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(cleaned);
  const plain = /^\d+(\.\d+)?$/.test(cleaned);
  if (!grouped && !plain) return null;

  const digits = cleaned.replace(/[,.]/g, '');
  // An identifier wearing a number's clothes.
  if (/^0\d/.test(cleaned)) return null;
  if (plain && !cleaned.includes('.') && digits.length > 15) return null;

  let value = Number(cleaned.replace(/,/g, ''));
  if (!Number.isFinite(value)) return null;

  // A per-cent format multiplies by a hundred to display it, so the stored
  // value is the fraction. Storing 20 against a per-cent format shows
  // "2000.00%", which is the kind of error that survives a review.
  if (percent) value /= 100;

  return {
    value: negative ? -value : value,
    // The style ids written by `styles()` below.
    style: percent ? 3 : currency ? 2 : grouped ? 1 : 0,
  };
}

/** Number formats, so a currency column still looks like money. */
function styles() {
  return (
    `<styleSheet xmlns="${S_NS}">` +
    `<numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/></numFmts>` +
    `<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>` +
    `<fills count="1"><fill><patternFill patternType="none"/></fill></fills>` +
    `<borders count="1"><border/></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    // 0: general, 1: thousands, 2: currency, 3: per cent.
    `<cellXfs count="4">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
    `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
    `<xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
    `</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`
  );
}

/** A1-style column name: 0 is A, 26 is AA. */
export function columnName(index) {
  let name = '';
  let n = index;
  for (;;) {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
    if (n < 0) break;
  }
  return name;
}

/** Excel refuses some characters in a sheet name, and a name over 31 characters. */
function sheetName(number) {
  return `Page ${number}`.slice(0, 31);
}

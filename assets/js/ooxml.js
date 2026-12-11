/**
 * The parts every Office file needs, and the escaping it needs them in.
 *
 * ## What an Office file is
 *
 * A .docx, .xlsx or .pptx is a ZIP — an "OPC package" — holding XML parts
 * plus two pieces of bookkeeping that are easy to get wrong and fatal when
 * wrong:
 *
 *  - **`[Content_Types].xml`** declares a media type for every extension and
 *    every individual part. A part with no declared type makes the whole file
 *    unopenable, with a repair prompt that does not say which part.
 *  - **`.rels` files** connect parts to each other by relationship id. A
 *    picture is not referenced by filename from a slide; it is referenced by
 *    an id that a sibling `_rels` part maps to the filename.
 *
 * Both are shared by all three writers, so they live here along with the XML
 * escaping, which has one rule worth stating: **a control character cannot be
 * escaped.** XML 1.0 has no representation for most of U+0000..U+001F, so
 * they have to be dropped rather than encoded — and extracted PDF text does
 * contain them, which is how a document that looks fine produces a file Word
 * refuses to open.
 */

/** Media types by file extension, for the Default entries. */
export const MEDIA_TYPES = {
  rels: 'application/vnd.openxmlformats-package.relationships+xml',
  xml: 'application/xml',
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  gif: 'image/gif',
};

/**
 * Escape text for an XML element or attribute.
 *
 * Tab, newline and carriage return are legal and kept; every other control
 * character is removed, because there is no way to write it. Lone surrogates
 * go the same way: they are not characters, and a reader is entitled to
 * reject the file over one.
 */
export function xml(value) {
  let out = '';
  const text = String(value ?? '');
  for (const character of text) {
    const code = character.codePointAt(0);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code >= 0xd800 && code <= 0xdfff) continue;
    if (code === 0xfffe || code === 0xffff) continue;

    if (character === '&') out += '&amp;';
    else if (character === '<') out += '&lt;';
    else if (character === '>') out += '&gt;';
    else if (character === '"') out += '&quot;';
    else if (character === "'") out += '&apos;';
    else out += character;
  }
  return out;
}

/** The XML declaration every part starts with. */
export const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** A part, ready for the archive. */
export function part(name, text) {
  return { name, bytes: new TextEncoder().encode(DECLARATION + text) };
}

/**
 * `[Content_Types].xml`.
 *
 * @param {string[]} extensions extensions needing a Default entry
 * @param {{name: string, type: string}[]} overrides one per part that needs it
 */
export function contentTypes(extensions, overrides) {
  const defaults = [...new Set(['rels', 'xml', ...extensions])]
    .filter((extension) => MEDIA_TYPES[extension])
    .map(
      (extension) =>
        `<Default Extension="${xml(extension)}" ContentType="${xml(MEDIA_TYPES[extension])}"/>`,
    )
    .join('');

  const parts = overrides
    .map((entry) => `<Override PartName="${xml(entry.name)}" ContentType="${xml(entry.type)}"/>`)
    .join('');

  return part(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaults}${parts}</Types>`,
  );
}

/**
 * A `.rels` part.
 *
 * @param {string} name where the part goes, e.g. `_rels/.rels`
 * @param {{id: string, type: string, target: string, mode?: string}[]} links
 */
export function relationships(name, links) {
  const body = links
    .map(
      (link) =>
        `<Relationship Id="${xml(link.id)}" Type="${xml(link.type)}" Target="${xml(link.target)}"${
          link.mode ? ` TargetMode="${xml(link.mode)}"` : ''
        }/>`,
    )
    .join('');

  return part(
    name,
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${body}</Relationships>`,
  );
}

/** The relationship type URIs, which are long and easy to mistype. */
const BASE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export const REL = {
  officeDocument: `${BASE}/officeDocument`,
  coreProperties: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  extendedProperties: `${BASE}/extended-properties`,
  image: `${BASE}/image`,
  slide: `${BASE}/slide`,
  slideMaster: `${BASE}/slideMaster`,
  slideLayout: `${BASE}/slideLayout`,
  theme: `${BASE}/theme`,
  styles: `${BASE}/styles`,
  numbering: `${BASE}/numbering`,
  worksheet: `${BASE}/worksheet`,
  sharedStrings: `${BASE}/sharedStrings`,
};

/**
 * `docProps/core.xml` — the title and the dates.
 *
 * Written because a file with no core properties shows an empty Title in
 * every "document information" panel, and because saying where a document
 * came from is honest: the creator is this tool, not whatever produced the
 * PDF.
 */
export function coreProperties({ title = '', creator = 'PDF Editor', date = new Date() } = {}) {
  const stamp = `${date.toISOString().slice(0, 19)}Z`;
  return part(
    'docProps/core.xml',
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"` +
      ` xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"` +
      ` xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
      `<dc:title>${xml(title)}</dc:title>` +
      `<dc:creator>${xml(creator)}</dc:creator>` +
      `<cp:lastModifiedBy>${xml(creator)}</cp:lastModifiedBy>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>` +
      `<dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>` +
      `</cp:coreProperties>`,
  );
}

/** A colour as OOXML wants it: six hex digits, no hash. */
export function srgb(colour) {
  const text = String(colour ?? '').replace('#', '');
  if (/^[0-9a-fA-F]{6}$/.test(text)) return text.toUpperCase();
  if (/^[0-9a-fA-F]{3}$/.test(text)) {
    return text
      .split('')
      .map((c) => c + c)
      .join('')
      .toUpperCase();
  }
  return '000000';
}

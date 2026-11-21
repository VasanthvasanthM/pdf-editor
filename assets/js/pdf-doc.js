/**
 * PDF document: cross-reference parsing, object resolution, page tree.
 *
 * Three generations of PDF have to work:
 *  - classic `xref` tables with a trailer dictionary,
 *  - cross-reference streams (PDF 1.5+), which are themselves compressed,
 *  - object streams, where many small objects are packed into one stream.
 *
 * When the cross-reference data is damaged — which is common for files that
 * have been edited by several tools — the whole file is scanned for `N G obj`
 * markers instead. That recovery path is what makes a real-world PDF tool
 * usable rather than merely correct.
 */

import {
  Lexer,
  Ref,
  Name,
  PdfStream,
  PdfString,
  parseObject,
  lastIndexOfBytes,
  indexOfBytes,
  latin1,
  name,
} from './pdf-lex.js';
import { inflate, applyPredictor, asciiHexDecode, ascii85Decode, runLengthDecode } from './pdf-filters.js';

export class PdfError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const dictGet = (dict, key) => (dict instanceof Map ? dict.get(key) : undefined);

export class PdfDocument {
  constructor(bytes) {
    this.bytes = bytes;
    /** key `num:gen` -> { offset } or { objStm, index } */
    this.xref = new Map();
    this.trailer = new Map();
    this.cache = new Map();
    this.objStmCache = new Map();
    this.recovered = false;
  }

  static async load(bytes) {
    const doc = new PdfDocument(bytes);
    await doc.#parseXref();
    if (doc.encrypted) throw new PdfError('encrypted');
    return doc;
  }

  get encrypted() {
    return this.trailer.has('Encrypt');
  }

  // -------------------------------------------------------------------------
  // Cross-reference parsing
  // -------------------------------------------------------------------------

  async #parseXref() {
    let ok = false;
    try {
      ok = await this.#parseFromStartxref();
    } catch {
      ok = false;
    }

    if (!ok || !this.trailer.has('Root')) {
      await this.#recoverByScanning();
    }
  }

  async #parseFromStartxref() {
    const marker = lastIndexOfBytes(this.bytes, 'startxref');
    if (marker < 0) return false;

    const lexer = new Lexer(this.bytes, marker + 'startxref'.length);
    const offset = parseObject(lexer);
    if (typeof offset !== 'number' || offset <= 0 || offset >= this.bytes.length) return false;

    const seen = new Set();
    let next = offset;
    while (next !== null && next >= 0 && next < this.bytes.length && !seen.has(next)) {
      seen.add(next);
      next = await this.#parseXrefSection(next);
    }
    return this.xref.size > 0;
  }

  /** Returns the /Prev offset, or null. */
  async #parseXrefSection(offset) {
    const lexer = new Lexer(this.bytes, offset);
    lexer.skipWhitespace();

    if (lexer.peekToken() === 'xref') {
      lexer.readToken();
      return this.#parseXrefTable(lexer);
    }
    return this.#parseXrefStream(lexer);
  }

  async #parseXrefTable(lexer) {
    for (;;) {
      lexer.skipWhitespace();
      const token = lexer.peekToken();
      if (token === 'trailer' || token === null) break;

      const start = parseObject(lexer);
      const count = parseObject(lexer);
      if (typeof start !== 'number' || typeof count !== 'number') break;

      for (let i = 0; i < count; i += 1) {
        lexer.skipWhitespace();
        const pos = parseObject(lexer);
        const gen = parseObject(lexer);
        const kind = lexer.readToken();
        if (typeof pos !== 'number' || typeof gen !== 'number') break;
        if (kind !== 'n') continue;
        const key = `${start + i}:${gen}`;
        // Earlier sections win: the first one read is the newest.
        if (!this.xref.has(key)) this.xref.set(key, { offset: pos });
        const anyGen = `${start + i}`;
        if (!this.xref.has(anyGen)) this.xref.set(anyGen, { offset: pos, gen });
      }
    }

    lexer.skipWhitespace();
    if (lexer.peekToken() !== 'trailer') return null;
    lexer.readToken();
    const trailer = parseObject(lexer);
    if (!(trailer instanceof Map)) return null;

    for (const [key, value] of trailer) {
      if (!this.trailer.has(key)) this.trailer.set(key, value);
    }

    // A hybrid file points at an xref stream holding the newer entries.
    const hybrid = trailer.get('XRefStm');
    if (typeof hybrid === 'number') {
      try {
        const probe = new Lexer(this.bytes, hybrid);
        await this.#parseXrefStream(probe);
      } catch {
        /* the classic table alone is enough */
      }
    }

    const prev = trailer.get('Prev');
    return typeof prev === 'number' ? prev : null;
  }

  async #parseXrefStream(lexer) {
    // `N G obj << … >> stream`
    const num = parseObject(lexer);
    const gen = parseObject(lexer);
    const keyword = lexer.readToken();
    if (typeof num !== 'number' || typeof gen !== 'number' || keyword !== 'obj') {
      throw new PdfError('bad-xref');
    }

    const stream = parseObject(lexer);
    if (!(stream instanceof PdfStream)) throw new PdfError('bad-xref');

    const dict = stream.dict;
    if (dict.get('Type') instanceof Name && dict.get('Type').name !== 'XRef') {
      throw new PdfError('bad-xref');
    }

    const data = await this.decodeStream(stream);
    const widths = (dict.get('W') ?? []).map(Number);
    if (widths.length < 3) throw new PdfError('bad-xref');

    const size = Number(dict.get('Size') ?? 0);
    const index = dict.get('Index') ?? [0, size];
    const rowLength = widths.reduce((a, b) => a + b, 0);

    let pos = 0;
    for (let section = 0; section < index.length; section += 2) {
      const first = Number(index[section]);
      const count = Number(index[section + 1]);

      for (let i = 0; i < count; i += 1) {
        if (pos + rowLength > data.length) break;
        const fields = [];
        for (const width of widths) {
          let value = 0;
          for (let b = 0; b < width; b += 1) {
            value = value * 256 + data[pos];
            pos += 1;
          }
          fields.push(value);
        }

        const type = widths[0] === 0 ? 1 : fields[0];
        const objNum = first + i;
        if (type === 1) {
          const key = `${objNum}:${fields[2]}`;
          if (!this.xref.has(key)) this.xref.set(key, { offset: fields[1] });
          if (!this.xref.has(`${objNum}`)) this.xref.set(`${objNum}`, { offset: fields[1], gen: fields[2] });
        } else if (type === 2) {
          const entry = { objStm: fields[1], index: fields[2] };
          if (!this.xref.has(`${objNum}:0`)) this.xref.set(`${objNum}:0`, entry);
          if (!this.xref.has(`${objNum}`)) this.xref.set(`${objNum}`, { ...entry, gen: 0 });
        }
      }
    }

    for (const [key, value] of dict) {
      if (!this.trailer.has(key)) this.trailer.set(key, value);
    }

    const prev = dict.get('Prev');
    return typeof prev === 'number' ? prev : null;
  }

  /**
   * Rebuild the cross-reference table by scanning for `N G obj`.
   *
   * Used when startxref is missing or wrong — which happens to files that have
   * been concatenated, truncated, or written by something careless.
   */
  async #recoverByScanning() {
    this.recovered = true;
    this.xref.clear();

    const text = latin1(this.bytes);
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const num = Number(match[1]);
      const gen = Number(match[2]);
      // Later definitions win during recovery: they are the newer revision.
      this.xref.set(`${num}:${gen}`, { offset: match.index });
      this.xref.set(`${num}`, { offset: match.index, gen });
    }

    // Find a trailer, or failing that, the catalog object itself.
    let trailerPos = text.lastIndexOf('trailer');
    while (trailerPos >= 0) {
      const lexer = new Lexer(this.bytes, trailerPos + 'trailer'.length);
      const dict = parseObject(lexer);
      if (dict instanceof Map && dict.has('Root')) {
        for (const [key, value] of dict) if (!this.trailer.has(key)) this.trailer.set(key, value);
        break;
      }
      trailerPos = text.lastIndexOf('trailer', trailerPos - 1);
    }

    if (!this.trailer.has('Root')) {
      // Look for an object stream holding the catalog, then for a plain one.
      for (const key of [...this.xref.keys()]) {
        if (key.includes(':')) continue;
        let obj;
        try {
          obj = await this.get(new Ref(Number(key), this.xref.get(key).gen ?? 0));
        } catch {
          continue;
        }
        const dict = obj instanceof PdfStream ? obj.dict : obj;
        const type = dictGet(dict, 'Type');
        if (type instanceof Name && type.name === 'ObjStm') {
          try {
            await this.#loadObjectStream(Number(key));
          } catch {
            /* ignore */
          }
        }
        if (type instanceof Name && type.name === 'Catalog') {
          this.trailer.set('Root', new Ref(Number(key), this.xref.get(key).gen ?? 0));
        }
      }
    }

    if (!this.trailer.has('Root')) {
      // Last resort: any object stream might contain the catalog.
      for (const [num, entries] of this.objStmCache) {
        for (const [objNum, value] of entries) {
          const type = dictGet(value, 'Type');
          if (type instanceof Name && type.name === 'Catalog') {
            this.trailer.set('Root', new Ref(objNum, 0));
            break;
          }
        }
        if (this.trailer.has('Root')) break;
      }
    }

    if (!this.trailer.has('Root')) throw new PdfError('no-catalog');
  }

  // -------------------------------------------------------------------------
  // Object access
  // -------------------------------------------------------------------------

  async get(ref) {
    if (!(ref instanceof Ref)) return ref;
    const key = ref.key;
    if (this.cache.has(key)) return this.cache.get(key);

    const entry = this.xref.get(key) ?? this.xref.get(`${ref.num}`);
    if (!entry) {
      this.cache.set(key, null);
      return null;
    }

    let value = null;
    if (entry.objStm !== undefined) {
      const entries = await this.#loadObjectStream(entry.objStm);
      value = entries.get(ref.num) ?? null;
    } else {
      value = await this.#parseObjectAt(entry.offset, ref.num);
    }

    this.cache.set(key, value);
    return value;
  }

  /** Resolve a value that may be a reference, recursively for one level. */
  async resolve(value) {
    return value instanceof Ref ? this.get(value) : value;
  }

  async #parseObjectAt(offset, expectedNum) {
    if (offset < 0 || offset >= this.bytes.length) return null;
    const lexer = new Lexer(this.bytes, offset);

    const num = parseObject(lexer);
    const gen = parseObject(lexer);
    const keyword = lexer.readToken();
    if (keyword !== 'obj') return null;
    if (typeof expectedNum === 'number' && num !== expectedNum) {
      // The offset points at the wrong object; scanning will fix it later.
      return null;
    }
    void gen;

    const resolveLength = (ref) => {
      const lengthEntry = this.xref.get(ref.key) ?? this.xref.get(`${ref.num}`);
      if (!lengthEntry || lengthEntry.offset === undefined) return null;
      const probe = new Lexer(this.bytes, lengthEntry.offset);
      parseObject(probe);
      parseObject(probe);
      if (probe.readToken() !== 'obj') return null;
      const value = parseObject(probe);
      return typeof value === 'number' ? value : null;
    };

    return parseObject(lexer, resolveLength);
  }

  async #loadObjectStream(num) {
    if (this.objStmCache.has(num)) return this.objStmCache.get(num);

    const entries = new Map();
    this.objStmCache.set(num, entries);

    const entry = this.xref.get(`${num}:0`) ?? this.xref.get(`${num}`);
    if (!entry || entry.offset === undefined) return entries;

    const stream = await this.#parseObjectAt(entry.offset, num);
    if (!(stream instanceof PdfStream)) return entries;

    const data = await this.decodeStream(stream);
    const count = Number(await this.resolve(stream.dict.get('N')) ?? 0);
    const first = Number(await this.resolve(stream.dict.get('First')) ?? 0);

    const header = new Lexer(data, 0);
    const pairs = [];
    for (let i = 0; i < count; i += 1) {
      const objNum = parseObject(header);
      const objOffset = parseObject(header);
      if (typeof objNum !== 'number' || typeof objOffset !== 'number') break;
      pairs.push([objNum, objOffset]);
    }

    for (const [objNum, objOffset] of pairs) {
      const lexer = new Lexer(data, first + objOffset);
      try {
        entries.set(objNum, parseObject(lexer));
      } catch {
        entries.set(objNum, null);
      }
    }
    return entries;
  }

  // -------------------------------------------------------------------------
  // Streams
  // -------------------------------------------------------------------------

  /** Decode a stream through its full filter chain. */
  async decodeStream(stream) {
    if (!(stream instanceof PdfStream)) throw new PdfError('not-a-stream');
    if (stream.decoded) return stream.decoded;

    const filterValue = await this.resolve(stream.dict.get('Filter'));
    const parmsValue = await this.resolve(stream.dict.get('DecodeParms')) ?? await this.resolve(stream.dict.get('DP'));

    const filters = filterValue instanceof Name
      ? [filterValue]
      : Array.isArray(filterValue)
        ? filterValue
        : [];
    const parmsList = Array.isArray(parmsValue) ? parmsValue : [parmsValue];

    let data = stream.raw;
    for (let i = 0; i < filters.length; i += 1) {
      const filter = await this.resolve(filters[i]);
      if (!(filter instanceof Name)) continue;
      const parms = await this.#resolveParms(parmsList[i] ?? (filters.length === 1 ? parmsList[0] : null));

      switch (filter.name) {
        case 'FlateDecode':
        case 'Fl':
          data = await inflate(data);
          if (parms) data = applyPredictor(data, parms);
          break;
        case 'ASCIIHexDecode':
        case 'AHx':
          data = asciiHexDecode(data);
          break;
        case 'ASCII85Decode':
        case 'A85':
          data = ascii85Decode(data);
          break;
        case 'RunLengthDecode':
        case 'RL':
          data = runLengthDecode(data);
          break;
        case 'DCTDecode':
        case 'JPXDecode':
        case 'JBIG2Decode':
        case 'CCITTFaxDecode':
          // Image codecs: leave encoded, the image layer handles them.
          stream.imageFilter = filter.name;
          stream.decoded = data;
          return data;
        case 'Crypt':
          throw new PdfError('encrypted');
        default:
          throw new PdfError('unsupported-filter', filter.name);
      }
    }

    stream.decoded = data;
    return data;
  }

  async #resolveParms(parms) {
    const resolved = await this.resolve(parms);
    if (!(resolved instanceof Map)) return null;
    const out = {};
    for (const [key, value] of resolved) out[key] = Number(await this.resolve(value));
    return out;
  }

  // -------------------------------------------------------------------------
  // Page tree
  // -------------------------------------------------------------------------

  async catalog() {
    const root = await this.resolve(this.trailer.get('Root'));
    if (!(root instanceof Map)) throw new PdfError('no-catalog');
    return root;
  }

  /**
   * Every page, in order, as `{ ref, dict }`.
   *
   * Inheritable attributes (/Resources, /MediaBox, /CropBox, /Rotate) are
   * pushed down from ancestors, because a page that inherits its MediaBox
   * loses its size when lifted into a new document.
   */
  async pages() {
    const catalog = await this.catalog();
    const rootRef = catalog.get('Pages');
    const root = await this.resolve(rootRef);
    if (!(root instanceof Map)) throw new PdfError('no-pages');

    const out = [];
    const seen = new Set();
    const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

    const walk = async (nodeRef, node, inherited) => {
      if (out.length > 20000) throw new PdfError('too-many-pages');

      const next = { ...inherited };
      for (const key of INHERITABLE) {
        if (node.has(key)) next[key] = node.get(key);
      }

      const type = await this.resolve(node.get('Type'));
      const kids = await this.resolve(node.get('Kids'));

      if (Array.isArray(kids)) {
        for (const kidRef of kids) {
          const key = kidRef instanceof Ref ? kidRef.key : null;
          if (key) {
            if (seen.has(key)) continue;
            seen.add(key);
          }
          const kid = await this.resolve(kidRef);
          if (kid instanceof Map) await walk(kidRef, kid, next);
        }
        return;
      }

      if (type instanceof Name && type.name === 'Pages') return;
      out.push({ ref: nodeRef, dict: node, inherited: next });
    };

    await walk(rootRef, root, {});
    if (out.length === 0) throw new PdfError('no-pages');
    return out;
  }

  /** Page size in points, honouring /Rotate. */
  async pageSize(page) {
    const box = await this.resolve(page.dict.get('MediaBox') ?? page.inherited.MediaBox);
    const values = Array.isArray(box) ? await Promise.all(box.map((v) => this.resolve(v))) : null;
    let width = 612;
    let height = 792;
    if (values && values.length === 4) {
      width = Math.abs(Number(values[2]) - Number(values[0]));
      height = Math.abs(Number(values[3]) - Number(values[1]));
    }
    const rotate = Number(await this.resolve(page.dict.get('Rotate') ?? page.inherited.Rotate) ?? 0);
    if (((rotate / 90) | 0) % 2 !== 0) return { width: height, height: width };
    return { width, height };
  }
}

export { Ref, Name, PdfStream, PdfString, name };

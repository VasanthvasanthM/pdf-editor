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
import { openEncryption, decryptObject } from './pdf-crypt.js';

export class PdfError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const dictGet = (dict, key) => (dict instanceof Map ? dict.get(key) : undefined);

/**
 * Keys of an xref stream's dictionary that describe the stream, not the file.
 *
 * Harvested as a trailer during recovery, these would describe a
 * cross-reference section that is not being written out.
 */
const XREF_STREAM_ONLY = new Set(['Type', 'Length', 'Filter', 'DecodeParms', 'DP', 'W', 'Index']);

export class PdfDocument {
  constructor(bytes) {
    this.bytes = bytes;
    /** key `num:gen` -> { offset } or { objStm, index } */
    this.xref = new Map();
    this.trailer = new Map();
    this.cache = new Map();
    this.objStmCache = new Map();
    this.recovered = false;
    /** The security handler, once an encrypted document has been opened. */
    this.crypt = null;
    /** /Encrypt's own object number, whose strings are never encrypted. */
    this.encryptObjNum = null;
  }

  /**
   * Open a document, decrypting it when it is encrypted.
   *
   * The empty password is tried first and silently. A large share of
   * "protected" PDFs carry only an owner password — the permissions kind —
   * and those open with no prompt in every reader, so asking for a password
   * the user does not have would be wrong. `needsPassword` is thrown only
   * when an actual user password is required, and the caller can call again
   * with one.
   */
  static async load(bytes, { password = '' } = {}) {
    const doc = new PdfDocument(bytes);
    await doc.#parseXref();
    if (doc.encrypted) await doc.#unlock(password);
    return doc;
  }

  get encrypted() {
    return this.trailer.has('Encrypt');
  }

  /** True once an encrypted document has been opened successfully. */
  get decrypted() {
    return this.crypt !== null;
  }

  async #unlock(password) {
    const encryptRef = this.trailer.get('Encrypt');

    // The /Encrypt dictionary is never itself encrypted, so it is read with
    // decryption still switched off — which is also why `this.crypt` is set
    // only at the very end of this method.
    const encrypt = await this.resolve(encryptRef);
    if (!(encrypt instanceof Map)) throw new PdfError('malformed-encrypt');

    // Resolve the dictionary's own indirect entries before handing it over.
    const resolved = new Map();
    for (const [key, value] of encrypt) resolved.set(key, await this.resolve(value));

    const id = this.trailer.get('ID');
    const idArray = Array.isArray(id) ? id : await this.resolve(id);
    const first = Array.isArray(idArray) ? await this.resolve(idArray[0]) : null;

    // The object number of /Encrypt, so its strings are left alone below.
    this.encryptObjNum = encryptRef instanceof Ref ? encryptRef.num : null;

    try {
      this.crypt = await openEncryption(
        resolved,
        first instanceof PdfString ? first.bytes : new Uint8Array(0),
        password,
      );
    } catch (err) {
      if (err?.code === 'wrong-password') {
        throw new PdfError(password ? 'wrong-password' : 'needs-password');
      }
      if (err?.code === 'unsupported-handler') {
        throw new PdfError('unsupported-encryption', err.detail);
      }
      throw new PdfError('encrypted');
    }

    // Anything read while the key was being worked out was read undecrypted.
    this.cache.clear();
    this.objStmCache.clear();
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
    /** Objects defined literally in the bytes, as `N G obj`. */
    const literal = new Set();
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const num = Number(match[1]);
      const gen = Number(match[2]);
      // Later definitions win during recovery: they are the newer revision.
      this.xref.set(`${num}:${gen}`, { offset: match.index });
      this.xref.set(`${num}`, { offset: match.index, gen });
      literal.add(num);
    }

    // Objects hidden inside object streams, which the scan above cannot see.
    //
    // This is what makes recovery work on a file written in the last fifteen
    // years. A modern PDF keeps most of its small objects — the catalogue and
    // the page tree among them — compressed inside `/Type /ObjStm` streams,
    // so scanning for `N G obj` finds the stream but not one object in it.
    // Without this step the hunt below would locate a catalogue, set /Root to
    // it, and hand back a document whose /Root resolves to nothing: the
    // recovery reports success and every read afterwards returns null.
    await this.#indexObjectStreams(literal);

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

    // An xref stream's dictionary carries /Root, /Info and /Size: it is the
    // trailer for a file that has no `trailer` keyword at all, which is every
    // file using xref streams. Read in reverse so the newest revision wins,
    // matching the `lastIndexOf('trailer')` rule above.
    if (!this.trailer.has('Root')) await this.#harvestXrefStreamTrailer();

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

  /**
   * Register the contents of every object stream found by the scan.
   *
   * Only the streams the scan located can be opened, which is the right
   * limit: a stream that is itself inside another stream cannot be reached
   * without an xref, and the file being recovered has no usable one.
   *
   * A number defined literally in the bytes is left alone. An incremental
   * update appends the new version of an object as a plain `N G obj` while
   * the old version stays compressed in the original stream, so preferring
   * the literal is what keeps recovery from reverting the user's last save.
   *
   * @param {Set<number>} literal object numbers found as `N G obj`
   */
  async #indexObjectStreams(literal) {
    const candidates = [...this.xref.keys()]
      .filter((key) => !key.includes(':'))
      .map(Number)
      .filter(Number.isFinite);

    for (const num of candidates) {
      const stream = await this.#objectQuietly(num);
      if (!(stream instanceof PdfStream)) continue;

      const type = dictGet(stream.dict, 'Type');
      if (!(type instanceof Name) || type.name !== 'ObjStm') continue;

      let entries;
      try {
        entries = await this.#loadObjectStream(num);
      } catch {
        continue;
      }

      for (const objNum of entries.keys()) {
        if (literal.has(objNum)) continue;
        this.xref.set(`${objNum}:0`, { objStm: num });
        this.xref.set(`${objNum}`, { objStm: num, gen: 0 });
      }
    }

    // Reads taken while indexing cached a null for every object that was not
    // addressable yet — which is precisely the set this method just made
    // addressable. `get` never retries a cached null, so leaving the cache in
    // place would undo the whole exercise.
    this.cache.clear();
  }

  /** The newest xref stream's dictionary, merged into the trailer. */
  async #harvestXrefStreamTrailer() {
    const candidates = [...this.xref.keys()]
      .filter((key) => !key.includes(':'))
      .map(Number)
      .filter(Number.isFinite)
      .reverse();

    for (const num of candidates) {
      const stream = await this.#objectQuietly(num);
      if (!(stream instanceof PdfStream)) continue;

      const type = dictGet(stream.dict, 'Type');
      if (!(type instanceof Name) || type.name !== 'XRef') continue;

      for (const [key, value] of stream.dict) {
        // /Length, /Filter, /W and /Index describe the stream itself rather
        // than the document, and carrying them into the trailer would
        // describe a cross-reference section that is not being written.
        if (XREF_STREAM_ONLY.has(key)) continue;
        if (!this.trailer.has(key)) this.trailer.set(key, value);
      }
      if (this.trailer.has('Root')) return;
    }
  }

  /** Fetch an object during recovery, where a failure is expected and fine. */
  async #objectQuietly(num) {
    try {
      return await this.get(new Ref(num, this.xref.get(`${num}`)?.gen ?? 0));
    } catch {
      return null;
    }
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
    let fromObjectStream = false;
    if (entry.objStm !== undefined) {
      const entries = await this.#loadObjectStream(entry.objStm);
      value = entries.get(ref.num) ?? null;
      fromObjectStream = true;
    } else {
      value = await this.#parseObjectAt(entry.offset, ref.num);
    }

    // Decryption happens here, as each object arrives, rather than in one
    // pass over the file: the per-object key for revisions up to 4 is derived
    // from the object's own number, so there is no single key that could
    // decrypt the whole document at once.
    //
    // Objects inside an object stream are **not** decrypted individually —
    // the containing stream was already decrypted as a whole, so doing it
    // again would turn readable data into noise.
    if (this.crypt && !fromObjectStream && ref.num !== this.encryptObjNum) {
      value = await decryptObject(this.crypt, value, ref.num, ref.gen ?? 0);
      if (value instanceof PdfStream) await this.#decryptStreamRaw(value, ref.num, ref.gen ?? 0);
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

    // This loader reads the container directly rather than through `get`, so
    // it has to decrypt it itself. Everything inside is then in the clear,
    // which is why `get` does not decrypt objects that came from here.
    if (this.crypt) await this.#decryptStreamRaw(stream, num, 0);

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
  /**
   * Decrypt a stream's bytes in place, if they are encrypted at all.
   *
   * Three kinds of stream are exempt, and getting any of them wrong turns
   * readable data into noise with no error:
   *
   *  - **Cross-reference streams** are never encrypted: a reader has to parse
   *    one before it can know the file is encrypted. These are read before
   *    `this.crypt` exists, so they are exempt by construction.
   *  - **The metadata stream**, when `/EncryptMetadata` is false — which is
   *    how a file stays searchable while its content is protected.
   *  - **Streams whose crypt filter is `/Identity`**, which is how a file
   *    marks one stream as deliberately in the clear.
   */
  async #decryptStreamRaw(stream, num, gen) {
    if (!this.crypt || stream.cryptDone) return;
    stream.cryptDone = true;

    const type = await this.resolve(stream.dict.get('Type'));
    if (type instanceof Name && type.name === 'XRef') return;
    if (
      type instanceof Name &&
      type.name === 'Metadata' &&
      !this.crypt.encryptMetadata
    ) {
      return;
    }

    const filters = await this.resolve(stream.dict.get('Filter'));
    const list = filters instanceof Name ? [filters] : Array.isArray(filters) ? filters : [];
    for (const entry of list) {
      const filter = await this.resolve(entry);
      if (filter instanceof Name && filter.name === 'Crypt') {
        // The default crypt filter name is /Identity, so a /Crypt filter with
        // no /Name means this stream is not encrypted.
        return;
      }
    }

    stream.raw = await this.crypt.decrypt(stream.raw, num, gen);
  }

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

/**
 * Device-local state: preferences, saved signatures, and work in progress.
 *
 * Three stores, because the three kinds of data have genuinely different
 * requirements and lumping them together would get all three wrong.
 *
 * ## Preferences — localStorage
 *
 * A few hundred bytes, read synchronously before first paint so the theme does
 * not flash. Validated field by field on read: a stored value that fails its
 * validator is replaced with the default rather than trusted, because
 * localStorage is writable by anything that can run script on this origin and
 * a hostile value should not be able to reach the PDF engine.
 *
 * ## Saved signatures — localStorage
 *
 * People sign repeatedly, and re-drawing a signature every time is the single
 * most irritating thing about every online signing tool. A drawn signature is
 * stored as its **stroke points**, not as a picture: a few hundred numbers
 * instead of a 200 KB data URL, so several fit in the quota, and it can be
 * re-rendered crisply at any size instead of being scaled up as pixels.
 *
 * An uploaded photograph has no strokes, so it is stored as a data URL with a
 * hard size cap and a limit on how many are kept.
 *
 * ## Work in progress — IndexedDB
 *
 * This is the one that needs stating plainly, because it is in tension with
 * the promise the whole tool rests on.
 *
 * Losing twenty minutes of form filling to an accidental refresh is the most
 * painful failure in this category and no online editor protects against it.
 * Protecting against it means keeping the document itself, which means the
 * file is written to this device's disk — still never sent anywhere, but no
 * longer only in memory.
 *
 * So: it is off unless the user has made an edit worth saving, the UI says so
 * in plain words, discarding it is one click, and anything older than
 * `WORK_TTL_MS` is deleted on startup. The alternative — silently keeping
 * people's bank statements in IndexedDB indefinitely — would be a worse
 * privacy position than the one this tool is selling.
 */

const STORAGE_KEY = 'pdfedit.state.v1';
const SCHEMA_VERSION = 1;
const WRITE_DEBOUNCE_MS = 400;

const MAX_SIGNATURES = 6;
/** A data-URL signature above this is refused: it would eat the whole quota. */
const MAX_SIGNATURE_BYTES = 180_000;

const DB_NAME = 'pdfedit-work';
const DB_VERSION = 1;
const WORK_STORE = 'sessions';
/** Work in progress is discarded after a day. */
export const WORK_TTL_MS = 24 * 60 * 60 * 1000;

export const DEFAULTS = Object.freeze({
  schema: SCHEMA_VERSION,
  theme: 'system', // 'system' | 'light' | 'dark'
  tool: 'edit', // 'edit' | 'sign' | 'fill' | 'text' | 'pages'

  // Text placement defaults, remembered between documents.
  face: 'helvetica',
  size: 12,
  color: '#101010',

  // Save options.
  flatten: true,
  stripMetadata: true,

  // Whether to keep work in progress on this device at all.
  keepWork: true,

  // Shown once, then suppressed: the note explaining that PDF has no word wrap.
  seenReflowNote: false,

  signatures: [],
  lang: '',
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const isHexColor = (v) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);

/**
 * A stored signature.
 *
 * `kind` is 'draw' (strokes), 'type' (text in a face) or 'image' (a data URL).
 * Strokes are normalised to the 0..1 box so the same signature can be placed
 * at any size.
 */
const isSignature = (v) =>
  isPlainObject(v) &&
  ['draw', 'type', 'image'].includes(v.kind) &&
  typeof v.id === 'string' &&
  v.id.length <= 40 &&
  (v.kind !== 'draw' ||
    (Array.isArray(v.strokes) &&
      v.strokes.length <= 64 &&
      v.strokes.every(
        (stroke) =>
          Array.isArray(stroke) &&
          stroke.length <= 2000 &&
          stroke.every((p) => isPlainObject(p) && Number.isFinite(p.x) && Number.isFinite(p.y)),
      ))) &&
  (v.kind !== 'type' || (typeof v.text === 'string' && v.text.length <= 80)) &&
  (v.kind !== 'image' ||
    (typeof v.dataUrl === 'string' &&
      v.dataUrl.length <= MAX_SIGNATURE_BYTES &&
      /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v.dataUrl)));

const VALIDATORS = {
  schema: (v) => Number.isInteger(v),
  theme: (v) => ['system', 'light', 'dark'].includes(v),
  tool: (v) => ['edit', 'sign', 'fill', 'text', 'pages'].includes(v),

  face: (v) => typeof v === 'string' && /^[a-z-]{1,32}$/.test(v),
  size: (v) => Number.isFinite(v) && v >= 4 && v <= 96,
  color: isHexColor,

  flatten: (v) => typeof v === 'boolean',
  stripMetadata: (v) => typeof v === 'boolean',
  keepWork: (v) => typeof v === 'boolean',
  seenReflowNote: (v) => typeof v === 'boolean',

  signatures: (v) => Array.isArray(v) && v.length <= MAX_SIGNATURES && v.every(isSignature),

  lang: (v) => typeof v === 'string' && v.length <= 5,
};

/** Probe once: Safari private mode and blocked cookies throw on access. */
function probeStorage() {
  try {
    const probe = '__pdfedit_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return null;
  }
}

class Store {
  constructor() {
    this.backend = probeStorage();
    this.persistent = this.backend !== null;
    this.state = this.#read();
    this.listeners = new Set();
    this.timer = 0;

    window.addEventListener('pagehide', () => this.flush());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.flush();
    });
  }

  #read() {
    if (!this.backend) return structuredClone(DEFAULTS);

    let raw;
    try {
      raw = this.backend.getItem(STORAGE_KEY);
    } catch {
      return structuredClone(DEFAULTS);
    }
    if (!raw) return structuredClone(DEFAULTS);

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.#remove();
      return structuredClone(DEFAULTS);
    }
    if (!isPlainObject(parsed)) {
      this.#remove();
      return structuredClone(DEFAULTS);
    }

    const next = structuredClone(DEFAULTS);
    for (const key of Object.keys(DEFAULTS)) {
      if (!Object.hasOwn(parsed, key)) continue;
      if (VALIDATORS[key](parsed[key])) next[key] = parsed[key];
    }
    next.schema = SCHEMA_VERSION;
    return next;
  }

  #remove() {
    try {
      this.backend?.removeItem(STORAGE_KEY);
    } catch {
      /* nothing actionable */
    }
  }

  get(key) {
    return this.state[key];
  }

  set(patch) {
    let changed = false;
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(DEFAULTS, key)) continue;
      if (!VALIDATORS[key](value)) continue;
      if (equal(this.state[key], value)) continue;
      this.state[key] = value;
      changed = true;
    }
    if (!changed) return;
    for (const fn of this.listeners) fn(this.state);
    this.#schedule();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // -----------------------------------------------------------------------
  // Signatures
  // -----------------------------------------------------------------------

  get signatures() {
    return this.state.signatures;
  }

  /**
   * Save a signature for reuse, newest first.
   *
   * Returns the stored record, or null when it was refused — a photograph too
   * large for the quota, or a shape that failed validation. Refusing loudly
   * beats writing something that will fail to parse on the next visit.
   */
  addSignature(signature) {
    const record = { id: `s${Date.now().toString(36)}`, ...signature };
    if (!isSignature(record)) return null;

    const next = [record, ...this.state.signatures].slice(0, MAX_SIGNATURES);
    this.set({ signatures: next });
    return this.state.signatures.includes(record) ? record : null;
  }

  removeSignature(id) {
    this.set({ signatures: this.state.signatures.filter((s) => s.id !== id) });
  }

  clearSignatures() {
    this.set({ signatures: [] });
  }

  #schedule() {
    if (!this.persistent) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.flush(), WRITE_DEBOUNCE_MS);
  }

  flush() {
    if (!this.persistent) return;
    clearTimeout(this.timer);
    this.timer = 0;
    try {
      this.backend.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch (err) {
      // Over quota. Signatures are the only large thing here, so drop them
      // rather than lose the preferences too.
      try {
        this.backend.setItem(STORAGE_KEY, JSON.stringify({ ...this.state, signatures: [] }));
        this.state.signatures = [];
        for (const fn of this.listeners) fn(this.state);
      } catch {
        this.persistent = false;
        this.onPersistFailure?.(err);
      }
    }
  }

  reset() {
    this.state = structuredClone(DEFAULTS);
    this.#remove();
    for (const fn of this.listeners) fn(this.state);
  }
}

function equal(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => equal(a[k], b[k]));
  }
  return false;
}

export const store = new Store();

// ---------------------------------------------------------------------------
// Work in progress
// ---------------------------------------------------------------------------

/**
 * IndexedDB holding the document and the edits made to it.
 *
 * Opened lazily: a visitor who reads a guide page and leaves should not have a
 * database created for them.
 */
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }

    let request;
    try {
      request = window.indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      // Firefox in private browsing throws here rather than failing the open.
      reject(err);
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WORK_STORE)) {
        db.createObjectStore(WORK_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
    request.onblocked = () => reject(new Error('IndexedDB blocked'));
  }).catch((err) => {
    // Remember the failure so every later call fails fast rather than
    // re-prompting a browser that has already refused.
    dbPromise = Promise.reject(err);
    throw err;
  });

  return dbPromise;
}

function transact(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(WORK_STORE, mode);
    const store = tx.objectStore(WORK_STORE);
    let result;
    try {
      result = fn(store);
    } catch (err) {
      reject(err);
      return;
    }
    tx.oncomplete = () => resolve(result?.result ?? result);
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/** The single slot work in progress is kept in. */
const WORK_ID = 'current';

/**
 * A cheap identity for the open document.
 *
 * Name and length, not a hash: this only has to distinguish "the file that is
 * open now" from "the one that was open a moment ago", and hashing megabytes
 * on every autosave to answer that would be the expensive way to be no more
 * right in practice.
 */
export function documentKey(name, bytes) {
  return `${String(name ?? '')}:${bytes?.length ?? 0}`;
}

export const work = {
  /**
   * Keep the document and the edits made to it.
   *
   * The bytes are stored as a Blob, which IndexedDB handles without first
   * turning megabytes into a string. Failure is swallowed deliberately: not
   * being able to save a draft must never stop someone editing.
   */
  async save({ bytes, name, snapshot, pageCount }) {
    if (!store.get('keepWork')) return false;
    try {
      const db = await openDb();
      await transact(db, 'readwrite', (os) =>
        os.put({
          id: WORK_ID,
          savedAt: Date.now(),
          name: String(name ?? '').slice(0, 200),
          pageCount: Number(pageCount) || 0,
          // Which document this record is. Cheap, and enough to tell two
          // files apart for the purpose of refusing a stale snapshot.
          docKey: documentKey(name, bytes),
          blob: new Blob([bytes], { type: 'application/pdf' }),
          snapshot,
        }),
      );
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Store only the edits, leaving the document already there untouched.
   *
   * ## Why the read and the write share one transaction
   *
   * Reading the record in one transaction and writing it back in another
   * leaves a window in between. Close a document and open another inside that
   * window — which is one click, and the autosave behind it is debounced —
   * and this writes `{ ...the old document, snapshot: the new document's
   * edits }`. The stored record then holds one file's bytes and another
   * file's placements, and the next restore offers a document with marks that
   * belong somewhere else, or none at all.
   *
   * Issuing the put from inside the get's own transaction closes the window:
   * IndexedDB will not interleave another write into it.
   *
   * `expectedKey` guards the other direction — a snapshot that was already in
   * flight when the document changed. It is refused rather than written,
   * because edits saved against the wrong file are worse than edits lost.
   */
  async saveSnapshot(snapshot, expectedKey = null) {
    if (!store.get('keepWork')) return false;
    try {
      const db = await openDb();
      let wrote = false;
      await transact(db, 'readwrite', (os) => {
        const request = os.get(WORK_ID);
        request.onsuccess = () => {
          const record = request.result;
          if (!record) return;
          if (expectedKey && record.docKey && record.docKey !== expectedKey) return;
          os.put({ ...record, snapshot, savedAt: Date.now() });
          // Set here rather than from the transaction's result, which only
          // says a record was found — not that this one was allowed to
          // replace its snapshot.
          wrote = true;
        };
        return request;
      });
      return wrote;
    } catch {
      return false;
    }
  },

  /**
   * Work in progress, or null.
   *
   * Anything past its time to live is deleted rather than offered, so a
   * document edited last week is not still sitting on the device.
   */
  async load() {
    try {
      const db = await openDb();
      const record = await transact(db, 'readonly', (os) => os.get(WORK_ID));
      if (!record) return null;

      if (Date.now() - Number(record.savedAt ?? 0) > WORK_TTL_MS) {
        await this.discard();
        return null;
      }

      const bytes = new Uint8Array(await record.blob.arrayBuffer());
      return {
        bytes,
        name: record.name,
        pageCount: record.pageCount,
        snapshot: record.snapshot,
        savedAt: record.savedAt,
        docKey: record.docKey,
      };
    } catch {
      return null;
    }
  },

  /** Is there anything stored, without reading the document back? */
  async peek() {
    try {
      const db = await openDb();
      const record = await transact(db, 'readonly', (os) => os.get(WORK_ID));
      if (!record) return null;
      if (Date.now() - Number(record.savedAt ?? 0) > WORK_TTL_MS) {
        await this.discard();
        return null;
      }
      return { name: record.name, pageCount: record.pageCount, savedAt: record.savedAt };
    } catch {
      return null;
    }
  },

  async discard() {
    try {
      const db = await openDb();
      await transact(db, 'readwrite', (os) => os.delete(WORK_ID));
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Delete the database outright.
   *
   * Offered in the UI as "remove everything this site has stored", which is a
   * claim that should be literally true rather than "we cleared the record we
   * know about".
   */
  async destroy() {
    dbPromise = null;
    return new Promise((resolve) => {
      try {
        const request = window.indexedDB.deleteDatabase(DB_NAME);
        request.onsuccess = () => resolve(true);
        request.onerror = () => resolve(false);
        request.onblocked = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  },
};

export { MAX_SIGNATURES, MAX_SIGNATURE_BYTES, STORAGE_KEY };

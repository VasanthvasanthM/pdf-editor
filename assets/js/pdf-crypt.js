/**
 * The PDF standard security handler: opening encrypted files, and writing them.
 *
 * ## What is asymmetric here, on purpose
 *
 * **Reading** supports everything in the wild: revision 2 and 3 (RC4, 40 and
 * 128 bit), revision 4 (RC4 or AES-128), and revision 6 (AES-256, PDF 2.0).
 * A file someone was sent in 2009 has to open, and refusing it on the grounds
 * that its encryption is obsolete helps nobody — the document is the user's
 * own and the password is in their hand.
 *
 * **Writing** produces revision 6, AES-256, only. There is no option for the
 * weaker ones. RC4 is broken, AES-128 as PDF uses it is not much better, and
 * offering a "compatibility" setting would mean most people picked it. If a
 * recipient's reader is older than PDF 2.0 the honest answer is that they
 * need a newer reader, not that they should have weaker protection.
 *
 * ## What encryption in a PDF actually protects
 *
 * Strings and streams, and nothing else. The document's structure — how many
 * pages, how big, what fonts, the names of form fields — is in the clear by
 * design, because a reader has to walk the object graph before it has the
 * password. So "encrypted" means the content is unreadable, not that the file
 * reveals nothing.
 *
 * And the owner password is not a second lock. A file with an empty user
 * password opens with no prompt in every reader; the owner password only
 * marks which permissions the *reader* is asked to enforce, which it does
 * voluntarily. Every PDF tool in existence, this one included, can simply
 * ignore that. So removing a permissions password is not a bypass of
 * anything, and `pdf-repair.js`-style honesty applies: say so rather than
 * implying the file was cracked.
 *
 * ## Why the key derivation looks like that
 *
 * It is specified that way. The 32-byte padding string, the fifty rounds of
 * MD5, the `sAlT` suffix for AES-128, the hardened hash of revision 6 — none
 * of it is a choice made here, and all of it has to be reproduced byte for
 * byte or the key comes out wrong with no clue as to which step was off. The
 * comments name the algorithm numbers from the specification so each block
 * can be checked against it.
 */

import { md5, rc4 } from './crypto-legacy.js';
import { PdfString, PdfStream, Name, latin1 } from './pdf-lex.js';

/** The 32-byte padding string from Algorithm 2. Not a secret; a constant. */
const PAD = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56,
  0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

/** `sAlT`, appended before hashing an AES-128 object key. */
const AES_SALT = new Uint8Array([0x73, 0x41, 0x6c, 0x54]);

/** What `openEncryption` reports when it cannot proceed. */
export class CryptError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const bytes = (value) => (value instanceof PdfString ? value.bytes : null);
const nameOf = (value) => (value instanceof Name ? value.name : null);

/** A password as bytes. Latin-1 for revisions 2 to 4, UTF-8 for revision 6. */
function passwordBytes(password, revision) {
  const text = String(password ?? '');
  if (revision >= 5) {
    // Properly this is SASLprep; in practice the normalisation only matters
    // for passwords with combining marks, and getting it wrong would lock
    // someone out of their own file. UTF-8 of the normalised string is what
    // every implementation actually does.
    return new TextEncoder().encode(text.normalize('NFKC'));
  }
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Password padded or truncated to 32 bytes, per Algorithm 2 step (a). */
function padPassword(password) {
  const out = new Uint8Array(32);
  const take = Math.min(password.length, 32);
  out.set(password.subarray(0, take));
  out.set(PAD.subarray(0, 32 - take), take);
  return out;
}

// ---------------------------------------------------------------------------
// AES through WebCrypto, including the shapes WebCrypto does not offer
// ---------------------------------------------------------------------------

const subtle = () => globalThis.crypto?.subtle;

async function importAesKey(keyBytes, usage) {
  const api = subtle();
  if (!api) throw new CryptError('no-webcrypto');
  return api.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, [usage]);
}

/**
 * AES-CBC decryption with no padding.
 *
 * WebCrypto always strips PKCS#7 padding and throws when it is absent, but
 * the specification uses unpadded CBC in three places — unwrapping the file
 * key from `/UE` and `/OE`, and inside the revision 6 hash. So a block that
 * decrypts to valid padding is appended, and WebCrypto then strips exactly
 * that block and hands back the rest.
 *
 * The appended block is `E(0x10 x16 XOR C_last)`: CBC decryption gives
 * `P_n = D(C_n) XOR C_{n-1}`, so choosing `C_{n+1}` that way makes the extra
 * plaintext block sixteen bytes of 0x10, which is a full block of padding.
 * `E` is one raw AES block, which is CBC encryption under a zero IV.
 */
async function aesCbcDecryptNoPad(keyBytes, iv, data) {
  if (data.length === 0) return new Uint8Array(0);
  if (data.length % 16 !== 0) throw new CryptError('bad-block-size');

  const api = subtle();
  const encryptKey = await importAesKey(keyBytes, 'encrypt');
  const lastBlock = data.subarray(data.length - 16);

  const target = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) target[i] = 0x10 ^ lastBlock[i];

  const forged = new Uint8Array(
    await api.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, encryptKey, target),
  ).subarray(0, 16);

  const decryptKey = await importAesKey(keyBytes, 'decrypt');
  const plain = await api.decrypt(
    { name: 'AES-CBC', iv },
    decryptKey,
    concat(data, forged),
  );
  return new Uint8Array(plain);
}

/**
 * AES-CBC encryption with no padding.
 *
 * Simpler than the decryption case: CBC encryption of the first n blocks does
 * not depend on anything after them, so WebCrypto's extra padding block can
 * just be cut off the end.
 */
async function aesCbcEncryptNoPad(keyBytes, iv, data) {
  if (data.length % 16 !== 0) throw new CryptError('bad-block-size');
  const api = subtle();
  const key = await importAesKey(keyBytes, 'encrypt');
  const out = new Uint8Array(await api.encrypt({ name: 'AES-CBC', iv }, key, data));
  return out.subarray(0, data.length);
}

/** AES-CBC with PKCS#7 padding, which is how PDF stores strings and streams. */
async function aesCbcDecrypt(keyBytes, data) {
  // The first sixteen bytes are the initialisation vector, not ciphertext.
  if (data.length < 16) return new Uint8Array(0);
  const iv = data.subarray(0, 16);
  const body = data.subarray(16);
  if (body.length === 0 || body.length % 16 !== 0) return new Uint8Array(0);

  const api = subtle();
  const key = await importAesKey(keyBytes, 'decrypt');
  try {
    return new Uint8Array(await api.decrypt({ name: 'AES-CBC', iv }, key, body));
  } catch {
    // A wrong key fails here as a padding error. Returning empty rather than
    // throwing keeps one unreadable stream from failing the whole document,
    // which matters because a file can legitimately mix crypt filters.
    return new Uint8Array(0);
  }
}

async function aesCbcEncrypt(keyBytes, data) {
  const api = subtle();
  const key = await importAesKey(keyBytes, 'encrypt');
  const iv = new Uint8Array(16);
  globalThis.crypto.getRandomValues(iv);
  const body = new Uint8Array(await api.encrypt({ name: 'AES-CBC', iv }, key, data));
  return concat(iv, body);
}

async function sha(bits, data) {
  const api = subtle();
  if (!api) throw new CryptError('no-webcrypto');
  return new Uint8Array(await api.digest(`SHA-${bits}`, data));
}

/**
 * Algorithm 2.B — the revision 6 hardened hash.
 *
 * SHA-256 of the input, then rounds of AES-128-CBC encryption whose output
 * selects the next digest size, repeated at least 64 times and until the last
 * byte of the round's output is small enough. The loop is the point: it makes
 * each password guess cost real work.
 */
async function hash2B(password, salt, userKey) {
  let k = await sha(256, concat(password, salt, userKey));

  for (let round = 0; ; round += 1) {
    const k1 = new Uint8Array(64 * (password.length + k.length + userKey.length));
    const single = concat(password, k, userKey);
    for (let i = 0; i < 64; i += 1) k1.set(single, i * single.length);

    const e = await aesCbcEncryptNoPad(k.subarray(0, 16), k.subarray(16, 32), k1);

    // The first sixteen bytes of E, summed mod 3, pick the digest.
    let sum = 0;
    for (let i = 0; i < 16; i += 1) sum += e[i];
    const which = sum % 3;
    k = await sha(which === 0 ? 256 : which === 1 ? 384 : 512, e);

    if (round >= 63 && e[e.length - 1] <= round - 32) break;
  }

  return k.subarray(0, 32);
}

// ---------------------------------------------------------------------------
// Opening an encrypted document
// ---------------------------------------------------------------------------

/**
 * Work out the file encryption key from the /Encrypt dictionary.
 *
 * @param {Map} encrypt the /Encrypt dictionary, with references resolved
 * @param {Uint8Array|null} idFirst the first element of the trailer's /ID
 * @param {string} password what the user typed, or '' to try an open file
 * @returns {Promise<object>} the handler, ready to decrypt
 */
export async function openEncryption(encrypt, idFirst, password = '') {
  const filter = nameOf(encrypt.get('Filter'));
  if (filter && filter !== 'Standard') {
    // A public-key handler, or a vendor's own. There is no password to ask
    // for and nothing useful to attempt.
    throw new CryptError('unsupported-handler', { filter });
  }

  const revision = Number(encrypt.get('R')) || 0;
  const version = Number(encrypt.get('V')) || 0;
  const permissions = Number(encrypt.get('P')) || 0;
  const lengthBits = Number(encrypt.get('Length')) || 40;
  const ownerEntry = bytes(encrypt.get('O'));
  const userEntry = bytes(encrypt.get('U'));
  const encryptMetadata = encrypt.get('EncryptMetadata') !== false;

  if (!ownerEntry || !userEntry) throw new CryptError('malformed-encrypt');

  const method = cryptMethod(encrypt, version);
  const id = idFirst ?? new Uint8Array(0);

  if (revision >= 5) {
    const handler = await openRevision6({
      encrypt,
      revision,
      permissions,
      ownerEntry,
      userEntry,
      password,
      method,
    });
    return handler;
  }

  const keyLength = revision === 2 ? 5 : Math.max(5, Math.min(16, lengthBits >> 3));
  const pw = passwordBytes(password, revision);

  // Try as the user password, then as the owner password. Both are worth
  // trying for whatever the user typed, because people do not know which one
  // they were given — and an empty string tried as the user password is what
  // opens the very common file that has only a permissions password on it.
  let key = legacyKey(padPassword(pw), ownerEntry, permissions, id, revision, keyLength, encryptMetadata);
  let asOwner = false;

  if (!(await legacyUserMatches(key, userEntry, id, revision, keyLength))) {
    const recovered = recoverUserPassword(pw, ownerEntry, revision, keyLength);
    const ownerKey = legacyKey(
      recovered,
      ownerEntry,
      permissions,
      id,
      revision,
      keyLength,
      encryptMetadata,
    );
    if (await legacyUserMatches(ownerKey, userEntry, id, revision, keyLength)) {
      key = ownerKey;
      asOwner = true;
    } else {
      throw new CryptError('wrong-password');
    }
  }

  return makeHandler({ key, method, revision, version, permissions, asOwner, encryptMetadata });
}

/** Which cipher the file uses, from /V and the crypt filter dictionary. */
function cryptMethod(encrypt, version) {
  if (version < 4) return 'rc4';

  const name = nameOf(encrypt.get('StmF')) ?? 'Identity';
  if (name === 'Identity') return 'identity';

  const filters = encrypt.get('CF');
  const filter = filters instanceof Map ? filters.get(name) : null;
  const cfm = filter instanceof Map ? nameOf(filter.get('CFM')) : null;

  if (cfm === 'AESV3') return 'aes256';
  if (cfm === 'AESV2') return 'aes128';
  if (cfm === 'None') return 'identity';
  return 'rc4';
}

/** Algorithm 2: the revision 2 to 4 file key. */
function legacyKey(paddedPassword, ownerEntry, permissions, id, revision, keyLength, encryptMetadata) {
  const p = new Uint8Array(4);
  new DataView(p.buffer).setInt32(0, permissions | 0, true);

  let input = concat(paddedPassword, ownerEntry.subarray(0, 32), p, id);
  if (revision >= 4 && !encryptMetadata) {
    input = concat(input, new Uint8Array([0xff, 0xff, 0xff, 0xff]));
  }

  let digest = md5(input);
  if (revision >= 3) {
    // Fifty more rounds over the first keyLength bytes. Hashing the whole
    // sixteen instead is a classic mistake and produces a key that is wrong
    // only for 40-bit files, which are the ones least likely to be tested.
    for (let i = 0; i < 50; i += 1) digest = md5(digest.subarray(0, keyLength));
  }
  return digest.subarray(0, keyLength);
}

/** Algorithms 4 and 5: does this key produce the file's /U value? */
async function legacyUserMatches(key, userEntry, id, revision, keyLength) {
  if (revision === 2) {
    const expected = rc4(key, PAD);
    return sameBytes(expected, userEntry.subarray(0, 32));
  }

  let digest = md5(concat(PAD, id));
  digest = rc4(key, digest);
  for (let i = 1; i <= 19; i += 1) {
    const roundKey = new Uint8Array(keyLength);
    for (let j = 0; j < keyLength; j += 1) roundKey[j] = key[j] ^ i;
    digest = rc4(roundKey, digest);
  }
  // Only the first sixteen bytes are defined; the rest is arbitrary padding.
  return sameBytes(digest.subarray(0, 16), userEntry.subarray(0, 16));
}

/**
 * Algorithm 7 steps (a) and (b): the user password hidden inside /O.
 *
 * The owner password, hashed, is the RC4 key over /O, and what comes out is
 * the padded user password. That is the whole of why an owner password is not
 * a second independent lock.
 */
function recoverUserPassword(ownerPassword, ownerEntry, revision, keyLength) {
  let digest = md5(padPassword(ownerPassword));
  if (revision >= 3) {
    for (let i = 0; i < 50; i += 1) digest = md5(digest);
  }
  const key = digest.subarray(0, keyLength);

  if (revision === 2) return rc4(key, ownerEntry.subarray(0, 32));

  let data = ownerEntry.subarray(0, 32);
  for (let i = 19; i >= 0; i -= 1) {
    const roundKey = new Uint8Array(keyLength);
    for (let j = 0; j < keyLength; j += 1) roundKey[j] = key[j] ^ i;
    data = rc4(roundKey, data);
  }
  return data;
}

/** Revision 6: validate against /U or /O, then unwrap the key from /UE or /OE. */
async function openRevision6({ encrypt, revision, permissions, ownerEntry, userEntry, password, method }) {
  const pw = passwordBytes(password, revision);
  const userHash = userEntry.subarray(0, 32);
  const userValidation = userEntry.subarray(32, 40);
  const userKeySalt = userEntry.subarray(40, 48);

  const hash = revision === 5
    ? (pass, salt, extra) => sha(256, concat(pass, salt, extra))
    : hash2B;

  const empty = new Uint8Array(0);

  if (sameBytes(await hash(pw, userValidation, empty), userHash)) {
    const intermediate = await hash(pw, userKeySalt, empty);
    const wrapped = bytes(encrypt.get('UE'));
    if (!wrapped) throw new CryptError('malformed-encrypt');
    const key = await aesCbcDecryptNoPad(intermediate, new Uint8Array(16), wrapped.subarray(0, 32));
    return makeHandler({ key, method, revision, version: 5, permissions, asOwner: false, encryptMetadata: true });
  }

  const ownerHash = ownerEntry.subarray(0, 32);
  const ownerValidation = ownerEntry.subarray(32, 40);
  const ownerKeySalt = ownerEntry.subarray(40, 48);
  const u48 = userEntry.subarray(0, 48);

  if (sameBytes(await hash(pw, ownerValidation, u48), ownerHash)) {
    const intermediate = await hash(pw, ownerKeySalt, u48);
    const wrapped = bytes(encrypt.get('OE'));
    if (!wrapped) throw new CryptError('malformed-encrypt');
    const key = await aesCbcDecryptNoPad(intermediate, new Uint8Array(16), wrapped.subarray(0, 32));
    return makeHandler({ key, method, revision, version: 5, permissions, asOwner: true, encryptMetadata: true });
  }

  throw new CryptError('wrong-password');
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * The object the document uses to decrypt as it reads.
 *
 * `decryptString` and `decryptStream` take the object number and generation
 * because revisions up to 4 mix them into a per-object key — which is what
 * stops one decrypted string from revealing anything about another.
 */
function makeHandler({ key, method, revision, version, permissions, asOwner, encryptMetadata }) {
  const objectKey = (num, gen) => {
    if (method === 'aes256') return key;

    const extra = new Uint8Array([
      num & 0xff,
      (num >> 8) & 0xff,
      (num >> 16) & 0xff,
      gen & 0xff,
      (gen >> 8) & 0xff,
    ]);
    const input = method === 'aes128'
      ? concat(key, extra, AES_SALT)
      : concat(key, extra);
    // Never longer than sixteen bytes, however long the file key is.
    return md5(input).subarray(0, Math.min(key.length + 5, 16));
  };

  const decrypt = async (data, num, gen) => {
    if (method === 'identity' || !data?.length) return data;
    const perObject = objectKey(num, gen);
    if (method === 'rc4') return rc4(perObject, data);
    return aesCbcDecrypt(perObject, data);
  };

  const encrypt = async (data, num, gen) => {
    if (method === 'identity' || !data?.length) return data;
    const perObject = objectKey(num, gen);
    if (method === 'rc4') return rc4(perObject, data);
    return aesCbcEncrypt(perObject, data);
  };

  return {
    key,
    method,
    revision,
    version,
    permissions,
    /** True when the password given was the owner's rather than the user's. */
    asOwner,
    encryptMetadata,
    decrypt,
    encrypt,
    permissionSummary: () => describePermissions(permissions),
  };
}

/**
 * What the file asks readers to prevent.
 *
 * Reported rather than enforced. These bits are a request, honoured
 * voluntarily by readers that choose to; the content is equally readable
 * either way once the file is open. Showing them is useful because it tells
 * the user what the sender intended, which is often a surprise to them.
 */
export function describePermissions(permissions) {
  const can = (bit) => (permissions & (1 << (bit - 1))) !== 0;
  return {
    print: can(3),
    modify: can(4),
    copy: can(5),
    annotate: can(6),
    fillForms: can(9),
    extractForAccessibility: can(10),
    assemble: can(11),
    printHighQuality: can(12),
  };
}

// ---------------------------------------------------------------------------
// Writing an encrypted document
// ---------------------------------------------------------------------------

/** Everything `/Encrypt` needs, plus the handler that encrypts the objects. */
export async function createEncryption({
  userPassword = '',
  ownerPassword = '',
  permissions = {},
} = {}) {
  const api = subtle();
  if (!api) throw new CryptError('no-webcrypto');

  // One random file key, wrapped twice — once under each password. That is
  // what lets either password open the file without the two being related.
  const key = new Uint8Array(32);
  globalThis.crypto.getRandomValues(key);

  const user = passwordBytes(userPassword, 6);
  // An owner password nobody chose is the user's, so the file still has a
  // single working password rather than an unopenable owner slot.
  const owner = passwordBytes(ownerPassword || userPassword, 6);

  const salts = new Uint8Array(32);
  globalThis.crypto.getRandomValues(salts);
  const userValidation = salts.subarray(0, 8);
  const userKeySalt = salts.subarray(8, 16);
  const ownerValidation = salts.subarray(16, 24);
  const ownerKeySalt = salts.subarray(24, 32);

  const empty = new Uint8Array(0);
  const userHash = await hash2B(user, userValidation, empty);
  const uEntry = concat(userHash, userValidation, userKeySalt);

  const userIntermediate = await hash2B(user, userKeySalt, empty);
  const ue = await aesCbcEncryptNoPad(userIntermediate, new Uint8Array(16), key);

  // The owner entries hash the full 48-byte /U as well, which is what binds
  // the two together so neither can be swapped for another file's.
  const ownerHash = await hash2B(owner, ownerValidation, uEntry);
  const oEntry = concat(ownerHash, ownerValidation, ownerKeySalt);

  const ownerIntermediate = await hash2B(owner, ownerKeySalt, uEntry);
  const oe = await aesCbcEncryptNoPad(ownerIntermediate, new Uint8Array(16), key);

  const p = permissionBits(permissions);

  // /Perms is the permission bits encrypted with the file key, so a reader
  // can tell whether /P has been tampered with.
  const permsPlain = new Uint8Array(16);
  new DataView(permsPlain.buffer).setInt32(0, p, true);
  permsPlain.set([0xff, 0xff, 0xff, 0xff], 4);
  permsPlain[8] = 0x54; // 'T': metadata is encrypted
  permsPlain.set([0x61, 0x64, 0x62], 9); // 'adb', required filler
  globalThis.crypto.getRandomValues(permsPlain.subarray(12, 16));
  const perms = await aesCbcEncryptNoPad(key, new Uint8Array(16), permsPlain);

  const handler = makeHandler({
    key,
    method: 'aes256',
    revision: 6,
    version: 5,
    permissions: p,
    asOwner: true,
    encryptMetadata: true,
  });

  return {
    handler,
    permissions: p,
    /** The values the serialiser writes into /Encrypt. */
    entries: { O: oEntry, U: uEntry, OE: oe, UE: ue, Perms: perms, P: p },
  };
}

/**
 * Permission bits from plain flags.
 *
 * Bits 1, 2, 7 and 8 are reserved and must be 1; the high bits above 12 must
 * be 1 too. A reader handed zeros where the specification requires ones can
 * reject the file outright, so the base value is not optional.
 */
export function permissionBits({
  print = true,
  modify = true,
  copy = true,
  annotate = true,
  fillForms = true,
  extractForAccessibility = true,
  assemble = true,
  printHighQuality = true,
} = {}) {
  let p = -1; // every bit set
  const clear = (bit) => {
    p &= ~(1 << (bit - 1));
  };

  if (!print) clear(3);
  if (!modify) clear(4);
  if (!copy) clear(5);
  if (!annotate) clear(6);
  if (!fillForms) clear(9);
  if (!extractForAccessibility) clear(10);
  if (!assemble) clear(11);
  if (!printHighQuality) clear(12);

  // Bits 1 and 2 are reserved and defined as 0.
  p &= ~0b11;
  return p | 0;
}

/**
 * Encrypt every string and stream in an object graph, in place.
 *
 * Called by the serialiser once per object, because the per-object key
 * depends on the object's own number. The /Encrypt dictionary itself and the
 * trailer's /ID are deliberately not passed through here: a reader has to be
 * able to read them before it has a key.
 */
export async function encryptObject(handler, value, num, gen, depth = 0) {
  if (depth > 160 || value === null || value === undefined) return value;

  if (value instanceof PdfString) {
    return new PdfString(await handler.encrypt(value.bytes, num, gen), value.hex);
  }

  if (value instanceof PdfStream) {
    const dict = await encryptObject(handler, value.dict, num, gen, depth + 1);
    const out = new PdfStream(dict, await handler.encrypt(value.raw, num, gen));
    out.imageFilter = value.imageFilter;
    return out;
  }

  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) out.push(await encryptObject(handler, item, num, gen, depth + 1));
    return out;
  }

  if (value instanceof Map) {
    const out = new Map();
    for (const [key, entry] of value) {
      out.set(key, await encryptObject(handler, entry, num, gen, depth + 1));
    }
    return out;
  }

  return value;
}

/** The mirror of `encryptObject`, used as the document is read. */
export async function decryptObject(handler, value, num, gen, depth = 0) {
  if (depth > 160 || value === null || value === undefined) return value;

  if (value instanceof PdfString) {
    return new PdfString(await handler.decrypt(value.bytes, num, gen), value.hex);
  }

  if (value instanceof PdfStream) {
    // The dictionary's strings are encrypted; its raw bytes are handled by
    // the caller, which knows whether this stream is exempt.
    value.dict = await decryptObject(handler, value.dict, num, gen, depth + 1);
    return value;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = await decryptObject(handler, value[i], num, gen, depth + 1);
    }
    return value;
  }

  if (value instanceof Map) {
    for (const [key, entry] of value) {
      value.set(key, await decryptObject(handler, entry, num, gen, depth + 1));
    }
    return value;
  }

  return value;
}

export { latin1 };

/**
 * MD5 and RC4, which exist here only because old PDFs need them.
 *
 * ## Why hand-written
 *
 * WebCrypto deliberately offers neither. Both are broken for any security
 * purpose and the platform is right not to help anyone choose them. But a PDF
 * encrypted in 2009 derives its key with MD5 and encrypts its strings with
 * RC4, and the only way to *open* that file is to do the same arithmetic. So
 * these are decryption tools for legacy documents, not a key choice.
 *
 * **Nothing in this project ever writes RC4.** Encryption output is AES-256
 * only; see `pdf-crypt.js`. These two are read-only in practice, and that
 * asymmetry is deliberate: being able to open an old file is a kindness to
 * the user, while producing one would be handing them weak protection and
 * calling it protection.
 *
 * ## Why synchronous
 *
 * WebCrypto is promise-based, which would be fine, except it does not have
 * these algorithms at all. Being synchronous is actually what makes them
 * usable at the point they are needed — decrypting the dozens of strings
 * inside one object dictionary — without turning every string access into an
 * await.
 */

/**
 * MD5, returning 16 bytes.
 *
 * The standard implementation; the only thing worth watching is that the
 * length is appended as a 64-bit little-endian bit count, and that
 * JavaScript's `>>>` is needed throughout to keep the arithmetic unsigned —
 * a single `>>` instead produces a digest that is right for short inputs and
 * wrong for long ones, which is a miserable thing to debug.
 */
export function md5(input) {
  const message = input instanceof Uint8Array ? input : new Uint8Array(input);

  // Pad to a multiple of 64 bytes: a 0x80 byte, then zeros, then the bit
  // length in the last 8 bytes.
  const bitLength = message.length * 8;
  const padded = new Uint8Array(((message.length + 8) >> 6) * 64 + 64);
  padded.set(message);
  padded[message.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, bitLength >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(bitLength / 0x100000000), true);

  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  const block = new Int32Array(16);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) block[i] = view.getInt32(offset + i * 4, true);

    const aa = a;
    const bb = b;
    const cc = c;
    const dd = d;

    for (let i = 0; i < 64; i += 1) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }

      const temp = d;
      d = c;
      c = b;
      const sum = (a + f + K[i] + block[g]) | 0;
      b = (b + rotl(sum, S[i])) | 0;
      a = temp;
    }

    a = (a + aa) | 0;
    b = (b + bb) | 0;
    c = (c + cc) | 0;
    d = (d + dd) | 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setInt32(0, a, true);
  outView.setInt32(4, b, true);
  outView.setInt32(8, c, true);
  outView.setInt32(12, d, true);
  return out;
}

function rotl(value, bits) {
  return (value << bits) | (value >>> (32 - bits));
}

/** Per-round shift amounts. */
const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/** `floor(abs(sin(i + 1)) * 2^32)`, computed once rather than written out. */
const K = (() => {
  const table = new Int32Array(64);
  for (let i = 0; i < 64; i += 1) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;
  }
  return table;
})();

/**
 * RC4. Symmetric, so this both encrypts and decrypts.
 *
 * `key` may be any length from 5 to 16 bytes, which is where the "40-bit" and
 * "128-bit" labels on old PDFs come from.
 */
export function rc4(key, data) {
  const state = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) state[i] = i;

  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + state[i] + key[i % key.length]) & 0xff;
    const temp = state[i];
    state[i] = state[j];
    state[j] = temp;
  }

  const out = new Uint8Array(data.length);
  let x = 0;
  let y = 0;
  for (let i = 0; i < data.length; i += 1) {
    x = (x + 1) & 0xff;
    y = (y + state[x]) & 0xff;
    const temp = state[x];
    state[x] = state[y];
    state[y] = temp;
    out[i] = data[i] ^ state[(state[x] + state[y]) & 0xff];
  }
  return out;
}

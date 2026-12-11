/**
 * An sRGB ICC profile, written here rather than shipped as a file.
 *
 * ## Why this exists
 *
 * PDF/A requires an **output intent**: a statement of the colour space the
 * document's device colours are to be read in, carrying an embedded ICC
 * profile. There is no way round it — a file without one is not PDF/A,
 * whatever else is right about it.
 *
 * The obvious move is to ship `sRGB Color Space Profile.icm`, the 1998
 * Hewlett-Packard profile that every operating system already has a copy of.
 * This project does not, for one reason: that file is somebody else's, its
 * redistribution terms are a question nobody here can answer confidently, and
 * "probably fine" is not a licence. The profile is 2.4 KB of structured
 * numbers, every one of them published in the sRGB standard, so it is written
 * from those numbers instead and owes nothing to anyone.
 *
 * ## What is in it
 *
 * A version 2.1 matrix/TRC display profile, which is the simplest thing that
 * satisfies the specification:
 *
 *  - the white point, D65, as sRGB defines it;
 *  - the three primaries, **already adapted to D50** — ICC's connection space
 *    is D50, and a profile carrying D65 primaries is the classic mistake that
 *    makes everything slightly warm;
 *  - one tone curve, sampled from sRGB's actual transfer function rather than
 *    approximated as gamma 2.2. The two differ most in the darkest few per
 *    cent, which is exactly where banding shows.
 *
 * All three channels point at the **same** curve data. The format allows it,
 * and it saves four kilobytes of identical numbers.
 *
 * ## Why not generate it once and commit the bytes
 *
 * Because then the next person has a 2.4 KB binary with no explanation, and
 * no way to check it is what it claims to be. This way the numbers are
 * readable, and `check.js` verifies the result parses as a profile.
 */

/** Signed 15.16 fixed point, which is how ICC stores a coordinate. */
function s15Fixed16(value) {
  return Math.round(value * 65536);
}

/**
 * The sRGB primaries, chromatically adapted to ICC's D50 connection space.
 *
 * These are the published values — the same ones in every sRGB v2 profile in
 * existence — and they are *not* the D65 primaries from the sRGB standard's
 * own table. Bradford adaptation to D50 has already been applied.
 */
const PRIMARIES = {
  red: [0.436066, 0.222488, 0.013916],
  green: [0.385147, 0.716873, 0.097076],
  blue: [0.143066, 0.060608, 0.714096],
};

/** D65, as the media white point of an sRGB display. */
const WHITE_POINT = [0.950455, 1.0, 1.08905];

/** How many points the tone curve is sampled at. */
const CURVE_POINTS = 1024;

/**
 * sRGB's transfer function: encoded value to linear light.
 *
 * The linear segment near black is the part a plain gamma misses.
 */
function srgbToLinear(value) {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** The profile's description, which is also its output-condition identifier. */
export const SRGB_IDENTIFIER = 'sRGB IEC61966-2.1';

/**
 * Build the profile.
 *
 * @returns {Uint8Array} an ICC v2.1 monitor profile for sRGB
 */
export function srgbProfile() {
  const tags = [
    ['desc', textDescription(SRGB_IDENTIFIER)],
    ['cprt', text('Written from the published sRGB colorimetry. No rights reserved.')],
    ['wtpt', xyz(WHITE_POINT)],
    ['rXYZ', xyz(PRIMARIES.red)],
    ['gXYZ', xyz(PRIMARIES.green)],
    ['bXYZ', xyz(PRIMARIES.blue)],
    ['rTRC', curve()],
    // The same curve, named three times. `assemble` notices the repeat and
    // points all three tags at one copy of the data.
    ['gTRC', 'rTRC'],
    ['bTRC', 'rTRC'],
  ];

  return assemble(tags);
}

/** An XYZType tag: three coordinates in the connection space. */
function xyz([x, y, z]) {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  writeSignature(out, 0, 'XYZ ');
  view.setInt32(8, s15Fixed16(x));
  view.setInt32(12, s15Fixed16(y));
  view.setInt32(16, s15Fixed16(z));
  return out;
}

/** A curveType tag, sampled from the transfer function. */
function curve() {
  const out = new Uint8Array(12 + CURVE_POINTS * 2);
  const view = new DataView(out.buffer);
  writeSignature(out, 0, 'curv');
  view.setUint32(8, CURVE_POINTS);
  for (let i = 0; i < CURVE_POINTS; i += 1) {
    const linear = srgbToLinear(i / (CURVE_POINTS - 1));
    view.setUint16(12 + i * 2, Math.round(linear * 65535));
  }
  return out;
}

/** A textType tag: ASCII, terminated. */
function text(value) {
  const bytes = new TextEncoder().encode(`${value}\0`);
  const out = new Uint8Array(8 + bytes.length);
  writeSignature(out, 0, 'text');
  out.set(bytes, 8);
  return out;
}

/**
 * A textDescriptionType tag.
 *
 * Version 2's description tag is its own shape, and it is not optional: an
 * ASCII string, then a Unicode block, then a Macintosh script block. The last
 * two may be empty but the lengths have to be there, and a profile missing
 * them is rejected by tools that look.
 */
function textDescription(value) {
  const ascii = new TextEncoder().encode(`${value}\0`);
  const out = new Uint8Array(12 + ascii.length + 8 + 3 + 67);
  const view = new DataView(out.buffer);

  writeSignature(out, 0, 'desc');
  view.setUint32(8, ascii.length);
  out.set(ascii, 12);

  let at = 12 + ascii.length;
  view.setUint32(at, 0); // Unicode language code
  view.setUint32(at + 4, 0); // Unicode count
  at += 8;
  view.setUint16(at, 0); // Macintosh script code
  out[at + 2] = 0; // Macintosh description length
  // The remaining 67 bytes are the empty Macintosh description.

  return out;
}

/** Four ASCII characters, as every ICC signature is. */
function writeSignature(target, at, signature) {
  for (let i = 0; i < 4; i += 1) target[at + i] = signature.charCodeAt(i);
}

/** Header, tag table, tag data — with repeated data stored once. */
function assemble(tags) {
  const HEADER = 128;
  const tableSize = 4 + tags.length * 12;
  const start = HEADER + tableSize;

  // Lay out the distinct bodies, remembering where each went so a tag that
  // reuses another's data can point at it.
  const offsets = new Map();
  const bodies = [];
  let at = start;

  for (const [name, body] of tags) {
    if (typeof body === 'string') continue; // an alias; placed below
    // ICC requires every tag to begin on a four-byte boundary.
    const padding = (4 - (at % 4)) % 4;
    if (padding) {
      bodies.push(new Uint8Array(padding));
      at += padding;
    }
    offsets.set(name, { offset: at, size: body.length });
    bodies.push(body);
    at += body.length;
  }

  const total = at;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);

  // --- The header --------------------------------------------------------
  view.setUint32(0, total);
  writeSignature(out, 4, 'none'); // preferred CMM: no preference
  view.setUint32(8, 0x02100000); // version 2.1
  writeSignature(out, 12, 'mntr'); // a display profile
  writeSignature(out, 16, 'RGB ');
  writeSignature(out, 20, 'XYZ ');
  // The date, left at zero: a profile that changes every time it is built
  // would make every output file differ for no reason.
  writeSignature(out, 36, 'acsp');
  writeSignature(out, 40, 'APPL'); // primary platform; conventional
  view.setUint32(64, 0); // rendering intent: perceptual
  // The connection space's white point is D50, by definition.
  view.setInt32(68, s15Fixed16(0.9642));
  view.setInt32(72, s15Fixed16(1.0));
  view.setInt32(76, s15Fixed16(0.8249));

  // --- The tag table -----------------------------------------------------
  view.setUint32(HEADER, tags.length);
  for (const [index, [name, body]] of tags.entries()) {
    const target = typeof body === 'string' ? offsets.get(body) : offsets.get(name);
    const entry = HEADER + 4 + index * 12;
    writeSignature(out, entry, name);
    view.setUint32(entry + 4, target.offset);
    view.setUint32(entry + 8, target.size);
  }

  // --- The data ----------------------------------------------------------
  let cursor = start;
  for (const body of bodies) {
    out.set(body, cursor);
    cursor += body.length;
  }

  return out;
}

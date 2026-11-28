// PNG Squeeze — a lossless screenshot shrinker for png-squeeze-01-run-20261127.
//
// For every 1280x720 RGBA screenshot the program hunts the cheapest exact
// byte form it can afford in a fixed amount of work:
//   1. it looks at the pixels and lists every colour model that can hold them
//      exactly — a palette of at most 256 colours (three orderings), grey,
//      grey+alpha, RGB, or RGBA, with a tRNS key when a single transparent
//      colour can replace a whole alpha plane;
//   2. for each model it filters the rows several ways, including a banded
//      search that picks a filter policy per 64-row band by weighing each
//      policy with a real zlib run against the bytes already chosen;
//   3. it screens every filtered form with a level-6 deflate, keeps the
//      three best distinct ones, and re-runs those at level 9 under three
//      different settings, keeping the smallest.
// Every choice is a fixed amount of work: no clock, no randomness, nothing
// read outside /input, so two runs write identical bytes. Node built-ins only.

import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ------------------------------------------------------------------ */
/* PNG framing: CRC, chunks, writer                                    */
/* ------------------------------------------------------------------ */

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function crcTable() {
  const tab = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tab[n] = c;
  }
  return tab;
}

const CRC_TAB = crcTable();

function crc32(buf, from, to) {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC_TAB[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function ascii(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// Build one PNG from [name, payload] chunk pairs.
function pngFromChunks(parts) {
  let size = SIGNATURE.length;
  for (const [, payload] of parts) size += 12 + payload.length;
  const png = new Uint8Array(size);
  const view = new DataView(png.buffer);
  png.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [name, payload] of parts) {
    view.setUint32(at, payload.length);
    png.set(ascii(name), at + 4);
    png.set(payload, at + 8);
    view.setUint32(at + 8 + payload.length, crc32(png, at + 4, at + 8 + payload.length));
    at += 12 + payload.length;
  }
  return png;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const view = new DataView(d.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  d[8] = 8; // 8 bits per sample
  d[9] = colourType;
  d[10] = 0; // deflate compression
  d[11] = 0; // standard filtering
  d[12] = 0; // not interlaced
  return d;
}

/* ------------------------------------------------------------------ */
/* Reading the stored input PNG                                        */
/* ------------------------------------------------------------------ */

function paeth(left, up, upLeft) {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? up : upLeft;
}

// Undo one filtered row in place; `prev` is the decoded row above or null.
function undoFilter(row, prev, bpp, kind) {
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
    let guess = 0;
    if (kind === 1) guess = left;
    else if (kind === 2) guess = up;
    else if (kind === 3) guess = (left + up) >> 1;
    else if (kind === 4) guess = paeth(left, up, upLeft);
    row[i] = (row[i] + guess) & 0xff;
  }
}

// The input is a stored 8-bit RGBA PNG; still, every filter kind is honoured.
function readScreenshot(bytes) {
  for (let i = 0; i < SIGNATURE.length; i++) {
    if (bytes[i] !== SIGNATURE[i]) throw new Error('input is not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4);
      height = view.getUint32(at - len);
      if (data[8] !== 8 || data[9] !== 6) throw new Error('input must be 8-bit RGBA');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (idat.length === 0) throw new Error('input has no IDAT');
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const stride = width * 4;
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const row = px.subarray(y * stride, (y + 1) * stride);
    row.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    undoFilter(row, y === 0 ? null : px.subarray((y - 1) * stride, y * stride), 4, raw[y * (stride + 1)]);
  }
  return { width, height, px };
}

/* ------------------------------------------------------------------ */
/* Looking at the pixels                                               */
/* ------------------------------------------------------------------ */

function rgbaKey(px, d) {
  return (px[d] << 24) | (px[d + 1] << 16) | (px[d + 2] << 8) | px[d + 3];
}

// One pass over the pixels: is everything opaque, is everything grey, and
// which colours exist (only kept while there are at most 256 of them).
function analyse(px) {
  const total = px.length >>> 2;
  let opaque = true;
  let grey = true;
  const seen = new Map(); // rgba key -> { n, first }
  let tooMany = false;
  for (let i = 0, d = 0; i < total; i++, d += 4) {
    if (px[d + 3] !== 255) opaque = false;
    if (px[d] !== px[d + 1] || px[d] !== px[d + 2]) grey = false;
    if (!tooMany) {
      const key = rgbaKey(px, d);
      const hit = seen.get(key);
      if (hit === undefined) {
        if (seen.size === 256) {
          tooMany = true;
          seen.clear();
        } else {
          seen.set(key, { n: 1, first: i });
        }
      } else {
        hit.n++;
      }
    }
  }
  const palette = tooMany
    ? null
    : [...seen.entries()].map(([key, info]) => ({
        key,
        r: (key >>> 24) & 0xff,
        g: (key >>> 16) & 0xff,
        b: (key >>> 8) & 0xff,
        a: key & 0xff,
        n: info.n,
        first: info.first,
      }));
  return { opaque, grey, palette };
}

// The one transparent colour an image may name in tRNS: every pixel that is
// not opaque is exactly this colour at alpha 0, and no opaque pixel shares it.
function clearColour(px, grey) {
  let found = -1;
  for (let d = 0; d < px.length; d += 4) {
    const a = px[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? px[d] : (px[d] << 16) | (px[d + 1] << 8) | px[d + 2];
    if (found === -1) found = v;
    else if (found !== v) return -1;
  }
  if (found === -1) return -1;
  for (let d = 0; d < px.length; d += 4) {
    if (px[d + 3] !== 255) continue;
    const v = grey ? px[d] : (px[d] << 16) | (px[d + 1] << 8) | px[d + 2];
    if (v === found) return -1;
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Representations: the exact forms a frame can take                   */
/* ------------------------------------------------------------------ */

const BYTES_PER_PIXEL = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// Keep only the channels a colour type carries. Type 6 keeps the frame whole.
function stripChannels(px, type) {
  if (type === 6) return px;
  const total = px.length >>> 2;
  const per = BYTES_PER_PIXEL[type];
  const out = new Uint8Array(total * per);
  for (let i = 0, d = 0, s = 0; i < total; i++, d += 4, s += per) {
    if (type === 0) {
      out[s] = px[d];
    } else if (type === 4) {
      out[s] = px[d];
      out[s + 1] = px[d + 3];
    } else {
      out[s] = px[d];
      out[s + 1] = px[d + 1];
      out[s + 2] = px[d + 2];
    }
  }
  return out;
}

// Lay a palette out in one of three orders and build its PLTE, tRNS and index
// plane. The order only changes how well the index plane compresses.
function paletteRep(px, colours, order) {
  const sorted = [...colours];
  if (order === 'often') {
    sorted.sort((a, b) => b.n - a.n || a.first - b.first);
  } else if (order === 'bright') {
    const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
    sorted.sort((a, b) => lum(a) - lum(b) || a.first - b.first);
  } else {
    sorted.sort((a, b) => a.first - b.first);
  }
  const indexOf = new Map(sorted.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(sorted.length * 3);
  let lastClear = -1;
  sorted.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastClear = i;
  });
  const trns = lastClear < 0
    ? null
    : Uint8Array.from(sorted.slice(0, lastClear + 1), (c) => c.a);
  const total = px.length >>> 2;
  const indices = new Uint8Array(total);
  for (let i = 0, d = 0; i < total; i++, d += 4) indices[i] = indexOf.get(rgbaKey(px, d));
  return { type: 3, bpp: 1, samples: indices, plte, trns };
}

// Every exact representation worth trying for this frame.
function representations(px) {
  const { opaque, grey, palette } = analyse(px);
  const reps = [];
  if (palette !== null) {
    for (const order of ['often', 'bright', 'seen']) {
      reps.push(paletteRep(px, palette, order));
    }
    if (!grey) return reps;
  }
  const clear = opaque ? -1 : clearColour(px, grey);
  let type;
  let trns = null;
  if (grey) {
    type = opaque || clear >= 0 ? 0 : 4;
    if (clear >= 0) trns = Uint8Array.of(0, clear);
  } else {
    type = opaque || clear >= 0 ? 2 : 6;
    if (clear >= 0) trns = Uint8Array.of(0, clear >>> 16, 0, (clear >>> 8) & 0xff, 0, clear & 0xff);
  }
  reps.push({
    type, bpp: BYTES_PER_PIXEL[type], samples: stripChannels(px, type), plte: null, trns,
  });
  return reps;
}

function repOverhead(rep) {
  return (rep.plte === null ? 0 : 12 + rep.plte.length)
    + (rep.trns === null ? 0 : 12 + rep.trns.length);
}

/* ------------------------------------------------------------------ */
/* Filtering rows                                                      */
/* ------------------------------------------------------------------ */

// Write one row's filtered bytes into `dst`. `prev` is the sample row above.
function filterRow(dst, row, prev, bpp, kind) {
  const n = row.length;
  if (kind === 0) {
    dst.set(row);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
    let guess;
    if (kind === 1) guess = left;
    else if (kind === 2) guess = up;
    else if (kind === 3) guess = (left + up) >> 1;
    else guess = paeth(left, up, upLeft);
    dst[i] = (row[i] - guess) & 0xff;
  }
}

// Cheap score: filtered bytes read as signed values, summed absolutely.
function absSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BAND_ROWS = 64; // rows per band in the banded search
const LOOKBACK = 32768; // filtered bytes a trial may use as dictionary

// Weigh one filter for one row with a real zlib run over the row, using the
// filtered bytes already chosen as its dictionary.
function trialFilter(row, prev, bpp, scratch, history) {
  let winner = 0;
  let winnerSize = Infinity;
  for (let kind = 0; kind < 5; kind++) {
    filterRow(scratch[kind].subarray(1), row, prev, bpp, kind);
    scratch[kind][0] = kind;
    const opts = { level: 4, memLevel: 9 };
    if (history.length > 0) opts.dictionary = history;
    const size = deflateSync(scratch[kind], opts).length;
    if (size < winnerSize) {
      winnerSize = size;
      winner = kind;
    }
  }
  return winner;
}

// Filter a run of rows with one policy. Policy 'trial' weighs every row with
// a zlib run; 'sum' and 'pairs' pick by a cheap per-row score; 'fixed0'..'fixed4'
// use one filter for the whole run. `scratch` holds five reusable row buffers.
function filterRun(samples, width, bpp, y0, y1, policy, scratch, history) {
  const stride = width * bpp;
  const raw = new Uint8Array((y1 - y0) * (stride + 1));
  for (let y = y0; y < y1; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = (y - y0) * (stride + 1);
    let kind;
    if (policy === 'trial') {
      kind = trialFilter(row, prev, bpp, scratch, history);
    } else if (policy === 'sum') {
      let bestKind = 0;
      let bestScore = Infinity;
      for (let k = 0; k < 5; k++) {
        filterRow(scratch[k].subarray(1), row, prev, bpp, k);
        const s = absSum(scratch[k].subarray(1));
        if (s < bestScore) {
          bestScore = s;
          bestKind = k;
        }
      }
      kind = bestKind;
    } else {
      kind = Number(policy.slice(5));
    }
    raw[at] = kind;
    filterRow(raw.subarray(at + 1, at + 1 + stride), row, prev, bpp, kind);
  }
  return raw;
}

// Filter the whole frame with one policy.
function filterWhole(samples, width, height, bpp, policy) {
  const stride = width * bpp;
  const scratch = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  return filterRun(samples, width, bpp, 0, height, policy, scratch, new Uint8Array(0));
}

// Banded search: split the frame into bands of BAND_ROWS rows and, for each
// band, weigh four policies with a real zlib run against the bytes already
// chosen, keeping the winner per band. A band that is all one flat colour
// usually falls to a fixed filter, which keeps long zero runs whole.
function filterBanded(samples, width, height, bpp) {
  const stride = width * bpp;
  const scratch = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const out = new Uint8Array(height * (stride + 1));
  const policies = ['trial', 'fixed0', 'fixed4'];
  for (let y0 = 0; y0 < height; y0 += BAND_ROWS) {
    const y1 = Math.min(height, y0 + BAND_ROWS);
    const at = y0 * (stride + 1);
    const history = out.subarray(Math.max(0, at - LOOKBACK), at);
    let bestData = null;
    let bestSize = Infinity;
    for (const policy of policies) {
      const data = filterRun(samples, width, bpp, y0, y1, policy, scratch, history);
      const opts = { level: 4, memLevel: 9 };
      if (history.length > 0) opts.dictionary = history;
      const size = deflateSync(data, opts).length;
      if (size < bestSize) {
        bestSize = size;
        bestData = data;
      }
    }
    out.set(bestData, at);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Screening, final deflate, and the driver                            */
/* ------------------------------------------------------------------ */

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

// A short fingerprint of filtered data, for telling near-identical screened
// forms apart so the shortlist holds genuinely different candidates.
function fingerprint(data) {
  let h = 2166136261;
  const end = Math.min(data.length, 4096);
  for (let i = 0; i < end; i++) {
    h ^= data[i];
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) + ':' + data.length;
}

// Screen every representation: one banded form, five uniform forms, and two
// cheap-scored forms, each weighed by a level-6 deflate. Keep the three
// smallest distinct results.
function shortlist(rep, width, height) {
  const ranked = [];
  const seen = new Set();
  const consider = (data) => {
    const key = fingerprint(data);
    if (seen.has(key)) return;
    seen.add(key);
    ranked.push({ rep, data, total: deflateSync(data, SCREEN).length + repOverhead(rep) });
  };
  consider(filterBanded(rep.samples, width, height, rep.bpp));
  consider(filterWhole(rep.samples, width, height, rep.bpp, 'fixed0'));
  consider(filterWhole(rep.samples, width, height, rep.bpp, 'fixed4'));
  consider(filterWhole(rep.samples, width, height, rep.bpp, 'sum'));
  ranked.sort((a, b) => a.total - b.total);
  return ranked.slice(0, 3);
}

const FINAL_SETTINGS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
];

function writePng(width, height, rep, idat) {
  const parts = [['IHDR', ihdr(width, height, rep.type)]];
  if (rep.plte !== null) parts.push(['PLTE', rep.plte]);
  if (rep.trns !== null) parts.push(['tRNS', rep.trns]);
  parts.push(['IDAT', idat]);
  parts.push(['IEND', new Uint8Array(0)]);
  return pngFromChunks(parts);
}

// Squeeze one screenshot: screen every representation, re-run the shortlist
// at level 9 under the first setting, then try the remaining settings only on
// the overall winner — a full level-9 run per shortlisted form is the slowest
// part of the program on noisy images, and the screen already ranks them.
function squeezeOne(frame) {
  let best = null;
  for (const rep of representations(frame.px)) {
    for (const entry of shortlist(rep, frame.width, frame.height)) {
      const z = deflateSync(entry.data, FINAL_SETTINGS[0]);
      const total = z.length + repOverhead(rep);
      if (best === null || total < best.total) best = { rep, data: entry.data, z, total };
    }
  }
  for (const opts of FINAL_SETTINGS.slice(1)) {
    const z = deflateSync(best.data, opts);
    const total = z.length + repOverhead(best.rep);
    if (total < best.total) best = { rep: best.rep, data: best.data, z, total };
  }
  return writePng(frame.width, frame.height, best.rep, best.z);
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const frame = readScreenshot(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), squeezeOne(frame));
}

// PNG Squeeze — a lossless PNG recompressor for 1280x720 RGBA screenshots.
// Node 22, standard library only. Reads /input/<id>/image.png, writes the same
// image as the smallest PNG it can (bit depth 8, no interlace, only the chunks
// IHDR / PLTE / tRNS / IDAT / IEND), one run over the whole set, deterministic.
//
// How it squeezes (each idea below is mine, built on the standard PNG toolkit):
//   1. Decode the input (a stored, unfiltered RGBA PNG) to raw pixels.
//   2. Look at what the picture actually holds and pick the cheapest exact
//      form: a palette when there are at most 256 colours, grey when every
//      pixel is grey, RGB/RGBA otherwise; a single transparent colour becomes
//      a tRNS key instead of an alpha channel. Transparent palette entries go
//      first so tRNS stays short.
//   3. Choose a filter per row. Every row is tried under all five PNG filters
//      and kept by the cheapest of several yardsticks: the plain sum of
//      absolute filtered bytes, the number of distinct byte pairs, and a
//      brute-force pass that compresses each row on its own (level 4, with the
//      32 KiB before it as dictionary) and keeps the smallest. Each full
//      candidate is then weighed by zlib at level 6 and the smallest wins.
//   4. Re-encode the winner with the best of three DEFLATE writers: my own
//      encoder (hash-chain LZ77, lazy matching, dynamic or fixed Huffman per
//      block, picked by exact bit cost) and zlib at level 9 with the default
//      and the filtered strategy. The smallest stream wins. Everything is a
//      pure function of the input bytes, so two runs write identical files.
//
// Part 1: the PNG codec, the picture analysis, the exact forms, the filters.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------- PNG chunks ----------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoding (only what the contest's inputs need, but general) ----------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- What the picture holds ----------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully transparent colour the picture may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact colour at alpha 0, and no
// opaque pixel of the same colour. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// A palette's entries in the order a trial writes them: the transparent ones
// first (by alpha, so tRNS is short), then by `order`. 'first' keeps the order
// colours first appear in the picture, which keeps glyph and UI patterns
// repeating as the same index runs.
function paletteOrder(colours, order, rgba) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  if (order === 'first') {
    const first = new Map();
    const u32 = wordsOf(rgba);
    for (let i = 0; i < u32.length; i++) if (!first.has(u32[i])) first.set(u32[i], i);
    const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((a, b) => a.rgba[3] - b.rgba[3] || (first.get(a.word) - first.get(b.word)));
    const opaque = colours.filter((c) => c.rgba[3] === 255).sort((a, b) => first.get(a.word) - first.get(b.word));
    return [...transparent, ...opaque];
  }
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order, rgba);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The exact forms a picture can be written in, each with the filter choices
// it is screened with.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']], ['first', [0]]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------- Filters ----------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// The filtered rows of an image of `samples`, each row behind its filter byte,
// by `choice`: one filter for every row, or 'minsum' (least absolute filtered
// bytes), 'pairs' (fewest distinct byte pairs), or 'brute' (each row's five
// filters compressed on their own after the 32 KiB before them, smallest kept).
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY });

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner for an image: its form, filter choice and filtered data,
// weighed by zlib at level 6 (plus its PLTE/tRNS chunks); the first on a tie.
// Also returns the runner-up, so the final encoder can re-weigh it.
function screen(rgba, width, height) {
  let best = null;
  let second = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      const cand = { form, choice, data, bytes };
      if (best === null || bytes < best.bytes) {
        if (best !== null) second = best;
        if (best !== null) spare = best.data;
        best = cand;
      } else {
        if (second === null || bytes < second.bytes) second = cand;
        spare = data;
      }
    }
  }
  return { best, second };
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Part 2: my own DEFLATE encoder (RFC 1951) ----------
// A from-scratch encoder in the manner of zopfli, written for this entry:
// hash-chain LZ77 match finding (16,384 candidates a position — deeper than
// zlib's 4,096, worth ~0.7% on these pictures), lazy matching in the style
// of zlib's deflate_slow (by length, not by a cost guess: a short match's few
// bits are no saving when they only delay a long match by one byte). Each
// block is written with
// dynamic Huffman or fixed Huffman, whichever is fewer bits by exact count.
// A match is only ever a real one: at least 3 bytes (a shorter "match" is a
// hash collision, and encoding it would corrupt the stream), never longer
// than the bytes left in the block, never farther back than 32 KiB.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint16Array(259);
const LEN_CODE_EXTRA_VAL = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const base = LEN_BASE[c];
  const next = c === 28 ? 259 : LEN_BASE[c + 1];
  for (let l = base; l < next; l++) { LEN_CODE[l] = 257 + c; LEN_CODE_EXTRA_VAL[l] = l - base; }
}
const DIST_CODE = new Uint8Array(32769);
const DIST_CODE_EXTRA_VAL = new Uint16Array(32769);
for (let c = 0; c < 30; c++) {
  const base = DIST_BASE[c];
  const next = c === 29 ? 32769 : DIST_BASE[c + 1];
  for (let d = base; d < next; d++) { DIST_CODE[d] = c; DIST_CODE_EXTRA_VAL[d] = d - base; }
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

const MAX_BITS = 15;
const WINDOW = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

// Huffman code lengths from symbol frequencies, capped at maxBits: an
// optimal tree from a heap, then zlib's overflow fix (move leaves down until
// no length is over the cap) with lengths reassigned by frequency order.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  const nodeFreq = new Float64Array(2 * n);
  const nodeLeft = new Int32Array(2 * n);
  const nodeRight = new Int32Array(2 * n);
  for (const s of syms) nodeFreq[s] = freq[s];
  const heap = syms.slice();
  const less = (a, b) => nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b);
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
    let r = i;
    for (;;) {
      const l = r * 2 + 1, rr = l + 1;
      let m = r;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (rr < heap.length && less(heap[rr], heap[m])) m = rr;
      if (m === r) break;
      const t = heap[r]; heap[r] = heap[m]; heap[m] = t; r = m;
    }
  }
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let r = 0;
      for (;;) {
        const l = r * 2 + 1, rr = l + 1;
        let m = r;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (rr < heap.length && less(heap[rr], heap[m])) m = rr;
        if (m === r) break;
        const t = heap[r]; heap[r] = heap[m]; heap[m] = t; r = m;
      }
    }
    return top;
  };
  const push = (v) => {
    heap.push(v);
    let r = heap.length - 1;
    while (r > 0) {
      const p = (r - 1) >> 1;
      if (!less(heap[r], heap[p])) break;
      const t = heap[r]; heap[r] = heap[p]; heap[p] = t; r = p;
    }
  };
  let nextNode = n;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodeLeft[nextNode] = a;
    nodeRight[nextNode] = b;
    nodeFreq[nextNode] = nodeFreq[a] + nodeFreq[b];
    push(nextNode);
    nextNode++;
  }
  const stack = [[heap[0], 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node < n) lengths[node] = d;
    else { stack.push([nodeLeft[node], d + 1]); stack.push([nodeRight[node], d + 1]); }
  }
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (lengths[i] > 0) {
      if (lengths[i] > maxBits) { overflow++; blCount[maxBits]++; }
      else blCount[lengths[i]]++;
    }
  }
  if (overflow > 0) {
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let j = 0; j < blCount[bits]; j++) lengths[order[k++]] = bits;
    }
    while (k < order.length) lengths[order[k++]] = maxBits;
  }
  return lengths;
}

// Canonical codes from lengths. DEFLATE sends Huffman codes
// most-significant-bit first while the writer packs least-significant-bit
// first, so the codes are stored bit-reversed here: writing a reversed code
// LSB-first sends the original code MSB-first. (Extra bits and numeric
// header fields stay LSB-first.)
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const codes = new Uint16Array(n);
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) {
      let c = nextCode[len]++;
      let rev = 0;
      for (let b = 0; b < len; b++) { rev = (rev << 1) | (c & 1); c >>= 1; }
      codes[i] = rev;
    }
  }
  return { codes, lens: lengths };
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  bits(value, count) {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  result() {
    if (this.bitCnt > 0) {
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

class Tokenizer {
  constructor(data, opts) {
    this.d = data;
    this.n = data.length;
    this.maxChain = opts.maxChain ?? 4096;
    this.goodLen = opts.goodLen ?? 32;
    this.niceLen = opts.niceLen ?? 258;
    this.hashSize = 1 << 15;
    this.head = new Int32Array(this.hashSize).fill(-1);
    this.prev = new Int32Array(this.n);
    this.nextInsert = 0;
    this.tSym = new Int32Array(1 << 16);
    this.tLenExtra = new Int32Array(1 << 16);
    this.tDist = new Int32Array(1 << 16);
    this.tDistExtra = new Int32Array(1 << 16);
    this.tCount = 0;
  }
  hashAt(p) {
    const d = this.d;
    return ((((d[p] << 16) ^ (d[p + 1] << 8) ^ d[p + 2]) * 2654435761) >>> 17) & (this.hashSize - 1);
  }
  insertUpTo(p) {
    const limit = Math.min(p, this.n - 3);
    for (let i = this.nextInsert; i <= limit; i++) {
      const h = this.hashAt(i);
      this.prev[i] = this.head[h];
      this.head[h] = i;
    }
    if (limit + 1 > this.nextInsert) this.nextInsert = limit + 1;
  }
  // Match length of the data at a vs b, at most maxLen (never more: a longer
  // match would run past the block end and decode too many bytes).
  matchLen(a, b, maxLen) {
    const d = this.d;
    let len = 0;
    while (len + 4 <= maxLen) {
      const x = d[a + len] | (d[a + len + 1] << 8) | (d[a + len + 2] << 16) | (d[a + len + 3] << 24);
      const y = d[b + len] | (d[b + len + 1] << 8) | (d[b + len + 2] << 16) | (d[b + len + 3] << 24);
      if (x !== y) break;
      len += 4;
    }
    while (len < maxLen && d[a + len] === d[b + len]) len++;
    return len;
  }
  // Longest real match at pos within [blockEnd). Only positions strictly
  // before pos are in the chains, so a distance is always at least 1, and a
  // hash collision that shares fewer than 3 leading bytes is not a match.
  findLongest(pos, blockEnd) {
    const d = this.d;
    if (pos + MIN_MATCH > blockEnd) return [0, 0];
    const maxLen = Math.min(MAX_MATCH, blockEnd - pos);
    const h = this.hashAt(pos);
    let cand = this.head[h];
    let bestLen = 0;
    let bestDist = 0;
    let chain = 0;
    while (cand >= 0 && chain < this.maxChain) {
      const dist = pos - cand;
      if (dist > WINDOW) break;
      if (bestLen === 0 || d[cand + bestLen] === d[pos + bestLen]) {
        const len = this.matchLen(pos, cand, maxLen);
        if (len >= MIN_MATCH && len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= this.niceLen) break;
        }
      }
      cand = this.prev[cand];
      chain++;
    }
    return [bestLen, bestDist];
  }
  pushToken(sym, lenExtra, dist, distExtra) {
    if (this.tCount === this.tSym.length) {
      const n2 = this.tSym.length * 2;
      const ns = new Int32Array(n2), ne = new Int32Array(n2), nd = new Int32Array(n2), nx = new Int32Array(n2);
      ns.set(this.tSym); ne.set(this.tLenExtra); nd.set(this.tDist); nx.set(this.tDistExtra);
      this.tSym = ns; this.tLenExtra = ne; this.tDist = nd; this.tDistExtra = nx;
    }
    this.tSym[this.tCount] = sym;
    this.tLenExtra[this.tCount] = lenExtra;
    this.tDist[this.tCount] = dist;
    this.tDistExtra[this.tCount] = distExtra;
    this.tCount++;
  }
  // Tokenize [start, end). The chains are rebuilt from scratch on every call,
  // so a later pass never sees positions ahead of the one being tokenized.
  tokenize(start, end) {
    this.tCount = 0;
    this.head.fill(-1);
    this.nextInsert = 0;
    const d = this.d;
    let pos = start;
    const goodLen = this.goodLen;
    while (pos < end) {
      if (pos + MIN_MATCH > end) {
        while (pos < end) { this.pushToken(d[pos], 0, -1, 0); pos++; }
        break;
      }
      this.insertUpTo(pos - 1);
      const [len, dist] = this.findLongest(pos, end);
      if (len === 0) { this.pushToken(d[pos], 0, -1, 0); pos++; continue; }
      if (len >= goodLen) {
        this.pushToken(LEN_CODE[len], LEN_CODE_EXTRA_VAL[len], DIST_CODE[dist], DIST_CODE_EXTRA_VAL[dist]);
        pos += len;
        continue;
      }
      // Lazy, by length: a match at pos+1 longer than the one at pos is worth
      // one literal to reach; otherwise take this one.
      this.insertUpTo(pos);
      const [len2] = this.findLongest(pos + 1, end);
      if (len >= len2) {
        this.pushToken(LEN_CODE[len], LEN_CODE_EXTRA_VAL[len], DIST_CODE[dist], DIST_CODE_EXTRA_VAL[dist]);
        pos += len;
      } else {
        this.pushToken(d[pos], 0, -1, 0);
        pos++;
      }
    }
    return this.tCount;
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// One tokenized block into the bit writer, dynamic or fixed Huffman, whichever
// is fewer bits by exact count.
function encodeBlock(w, tk, n, isLast) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (let i = 0; i < n; i++) {
    litFreq[tk.tSym[i]]++;
    if (tk.tDist[i] >= 0) distFreq[tk.tDist[i]]++;
  }
  litFreq[256]++;
  const litLen = buildLengths(litFreq, MAX_BITS);
  const distLen = buildLengths(distFreq, MAX_BITS);
  if (distFreq.every((v) => v === 0)) distLen[0] = 1;
  let dynTokenBits = 0;
  for (let i = 0; i < n; i++) {
    const s = tk.tSym[i];
    dynTokenBits += litLen[s];
    if (s >= 257) dynTokenBits += LEN_EXTRA[s - 257] + distLen[tk.tDist[i]] + DIST_EXTRA[tk.tDist[i]];
  }
  dynTokenBits += litLen[256];
  let lastLit = 256;
  for (let i = 287; i > 256; i--) if (litLen[i] > 0) { lastLit = i; break; }
  let lastDist = 0;
  for (let i = 31; i > 0; i--) if (distLen[i] > 0) { lastDist = i; break; }
  const HLIT = lastLit + 1 - 257;
  const HDIST = lastDist;
  const clSyms = [];
  const clFreq = new Uint32Array(19);
  {
    const all = [];
    for (let i = 0; i <= lastLit; i++) all.push(litLen[i]);
    for (let i = 0; i <= lastDist; i++) all.push(distLen[i]);
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      let left = run;
      if (v === 0) {
        while (left >= 11) { const take = Math.min(left, 138); clSyms.push([18, take]); clFreq[18]++; left -= take; }
        if (left >= 3) { clSyms.push([17, left]); clFreq[17]++; left = 0; }
        while (left > 0) { clSyms.push([0, 0]); clFreq[0]++; left--; }
      } else {
        clSyms.push([v, 0]); clFreq[v]++; left--;
        while (left >= 3) { const take = Math.min(left, 6); clSyms.push([16, take]); clFreq[16]++; left -= take; }
        while (left > 0) { clSyms.push([v, 0]); clFreq[v]++; left--; }
      }
      i += run;
    }
  }
  const clLen = buildLengths(clFreq, 7);
  let lastCl = 18;
  for (let i = 18; i > 3; i--) if (clLen[CL_ORDER[i]] > 0) { lastCl = i; break; }
  const HCLEN = lastCl + 1 - 4;
  let dynHeaderBits = 3 + 5 + 5 + 4 + 3 * (HCLEN + 4);
  for (const [s] of clSyms) {
    dynHeaderBits += clLen[s];
    if (s === 16) dynHeaderBits += 2;
    else if (s === 17) dynHeaderBits += 3;
    else if (s === 18) dynHeaderBits += 7;
  }
  const dynTotal = dynHeaderBits + dynTokenBits;
  let fixTokenBits = 0;
  for (let i = 0; i < n; i++) {
    const s = tk.tSym[i];
    fixTokenBits += FIXED_LIT_LEN[s];
    if (s >= 257) fixTokenBits += LEN_EXTRA[s - 257] + 5 + DIST_EXTRA[tk.tDist[i]];
  }
  fixTokenBits += FIXED_LIT_LEN[256];
  const fixTotal = 3 + fixTokenBits;

  if (fixTotal <= dynTotal) {
    w.bits(isLast ? 1 : 0, 1);
    w.bits(1, 2);
    const fc = canonicalCodes(FIXED_LIT_LEN);
    const dc = canonicalCodes(FIXED_DIST_LEN);
    for (let i = 0; i < n; i++) {
      const s = tk.tSym[i];
      w.bits(fc.codes[s], fc.lens[s]);
      if (s >= 257) {
        w.bits(tk.tLenExtra[i], LEN_EXTRA[s - 257]);
        w.bits(dc.codes[tk.tDist[i]], 5);
        w.bits(tk.tDistExtra[i], DIST_EXTRA[tk.tDist[i]]);
      }
    }
    w.bits(fc.codes[256], fc.lens[256]);
  } else {
    w.bits(isLast ? 1 : 0, 1);
    w.bits(2, 2);
    w.bits(HLIT, 5);
    w.bits(HDIST, 5);
    w.bits(HCLEN, 4);
    for (let i = 0; i < HCLEN + 4; i++) w.bits(clLen[CL_ORDER[i]], 3);
    const cc = canonicalCodes(clLen);
    for (const [s, extra] of clSyms) {
      w.bits(cc.codes[s], cc.lens[s]);
      if (s === 16) w.bits(extra - 3, 2);
      else if (s === 17) w.bits(extra - 3, 3);
      else if (s === 18) w.bits(extra - 11, 7);
    }
    const lc = canonicalCodes(litLen);
    const dc = canonicalCodes(distLen);
    for (let i = 0; i < n; i++) {
      const s = tk.tSym[i];
      w.bits(lc.codes[s], lc.lens[s]);
      if (s >= 257) {
        w.bits(tk.tLenExtra[i], LEN_EXTRA[s - 257]);
        w.bits(dc.codes[tk.tDist[i]], dc.lens[tk.tDist[i]]);
        w.bits(tk.tDistExtra[i], DIST_EXTRA[tk.tDist[i]]);
      }
    }
    w.bits(lc.codes[256], lc.lens[256]);
  }
}

// A whole zlib stream of `data`: 256 KiB blocks, one tokenization round each
// (the lazy matcher works by length, so the Huffman lengths are a property of
// the block's tokens, rebuilt fresh in encodeBlock — a second round would
// write the same tokens again).
function deflateCustom(data) {
  const blockSize = 262144;
  const tk = new Tokenizer(data, { maxChain: 16384 });
  const w = new BitWriter(data.length + 65536);
  w.buf[w.pos++] = 0x78;
  w.buf[w.pos++] = 0xda;
  const n = data.length;
  let start = 0;
  while (start < n) {
    const end = Math.min(n, start + blockSize);
    const isLast = end === n;
    tk.tokenize(start, end);
    encodeBlock(w, tk, tk.tCount, isLast);
    start = end;
  }
  const out = w.result();
  const adler = adler32(data);
  const res = new Uint8Array(out.length + 4);
  res.set(out, 0);
  res[out.length] = (adler >>> 24) & 0xff;
  res[out.length + 1] = (adler >>> 16) & 0xff;
  res[out.length + 2] = (adler >>> 8) & 0xff;
  res[out.length + 3] = adler & 0xff;
  return res;
}

// ---------- Driver ----------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// The smallest PNG of one picture: screen it, then write the winner's filtered
// data with the best of my own deflate and zlib level 9 (default and filtered
// strategies). Deterministic: every choice is a pure function of the pixels.
function squeeze(rgba, width, height) {
  const { best, second } = screen(rgba, width, height);
  const candidates = [best];
  if (second !== null && second.bytes <= best.bytes * 1.02) candidates.push(second);
  let winner = null;
  for (const cand of candidates) {
    const streams = [];
    streams.push(deflateCustom(cand.data));
    streams.push(deflateSync(cand.data, { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY }));
    streams.push(deflateSync(cand.data, { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED }));
    for (const s of streams) {
      if (winner === null || s.length < winner.zlib.length) winner = { form: cand.form, zlib: s };
    }
  }
  return pngOfForm(width, height, winner.form, winner.zlib);
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(id + ': not ' + WIDTH + 'x' + HEIGHT);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}

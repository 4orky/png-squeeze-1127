// Shrink each stored screenshot PNG to the smallest lossless file that still
// decodes to the very same pixels. The runner hands us a folder of 1280x720
// RGBA pictures under the input root and expects one re-encoded picture per
// id under the output root, all eight done well inside sixty seconds.
// How a picture gets squeezed, in plain terms: first the file is decoded to
// raw RGBA with our own reader, then the pixels are studied to see which
// colour layout fits them best (a palette when few colours show up, grey or
// grey-plus-alpha for monochrome shots, plain RGB when only one see-through
// value exists, full RGBA otherwise). Every layout is tried against several
// row-filter rules at a middling compression level, the best few are kept,
// the winning layout gets its row filters re-picked by measuring the true
// compressed size of each row, and the survivors are squeezed once more at
// the strongest level with a couple of memory and strategy settings. The
// smallest result wins, and because every choice follows from the pixels
// alone, running the program twice writes identical bytes.
// Nothing here reaches the network, nothing rolls dice, and only the Node
// standard library is touched.

import * as zlib from 'node:zlib';
import * as fs from 'node:fs';
import * as path from 'node:path';

const inRoot = process.env['MAKEFUN_INPUT_DIR'] ?? '/input';
const outRoot = process.env['MAKEFUN_OUTPUT_DIR'] ?? '/output';

const MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// CRC-32 (the reflected flavour PNG uses), table-driven for speed.
function buildCrcTable(): Uint32Array {
  const tab = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let cur = n;
    for (let k = 0; k < 8; k += 1) {
      cur = (cur & 1) !== 0 ? 0xedb88320 ^ (cur >>> 1) : cur >>> 1;
    } // bit loop
    tab[n] = cur;
  } // table row
  return tab;
} // crc table builder
const crcTab = buildCrcTable();

function crcOf(buf: Uint8Array, from: number, to: number): number {
  let acc = 0xffffffff;
  for (let i = from; i < to; i += 1) acc = crcTab[(acc ^ buf[i]) & 0xff] ^ (acc >>> 8);
  return (acc ^ 0xffffffff) >>> 0;
} // crc value

// One PNG chunk: four-byte big-endian length, four ASCII tag bytes, the
// payload, then the CRC of tag plus payload, also big-endian.
function packChunk(tag: string, payload: Uint8Array): Buffer {
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length, 0);
  chunk.write(tag, 4, 4, 'ascii');
  chunk.set(payload, 8);
  chunk.writeUInt32BE(crcOf(chunk, 4, 8 + payload.length), 8 + payload.length);
  return chunk;
} // chunk packed

function headerPayload(w: number, h: number, ct: number): Buffer {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  head[9] = ct;
  return head;
} // header bytes

function buildPng(w: number, h: number, ct: number, pal: Uint8Array | null, trns: Uint8Array | null, idat: Uint8Array): Buffer {
  const pieces: Buffer[] = [Buffer.from(MAGIC), packChunk('IHDR', headerPayload(w, h, ct))];
  if (pal !== null) pieces.push(packChunk('PLTE', pal));
  if (trns !== null) pieces.push(packChunk('tRNS', trns));
  pieces.push(packChunk('IDAT', idat));
  pieces.push(packChunk('IEND', new Uint8Array(0)));
  return Buffer.concat(pieces);
} // png assembled

// The Paeth predictor: of the three neighbours, pick the one closest to
// left + up - upLeft.
function paethPick(left: number, up: number, upLeft: number): number {
  const guess = left + up - upLeft;
  const dl = Math.abs(guess - left);
  const du = Math.abs(guess - up);
  const dc = Math.abs(guess - upLeft);
  if (dl <= du && dl <= dc) return left;
  return du <= dc ? up : upLeft;
} // paeth choice

type Picture = { w: number; h: number; px: Uint8Array };

// Undo the five PNG row filters on the inflated scanlines.
function unfilterRows(raw: Uint8Array, w: number, h: number, bpp: number): Uint8Array {
  const stride = w * bpp;
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y += 1) {
    const kind = raw[y * (stride + 1)];
    const srcAt = y * (stride + 1) + 1;
    const dstAt = y * stride;
    const prevAt = dstAt - stride;
    switch (kind) {
      case 0:
        samples.set(raw.subarray(srcAt, srcAt + stride), dstAt);
        break;
      case 1:
        for (let i = 0; i < stride; i += 1) {
          const l = i >= bpp ? samples[dstAt + i - bpp] : 0;
          samples[dstAt + i] = (raw[srcAt + i] + l) & 0xff;
        } // sub row
        break;
      case 2:
        for (let i = 0; i < stride; i += 1) {
          const u = y > 0 ? samples[prevAt + i] : 0;
          samples[dstAt + i] = (raw[srcAt + i] + u) & 0xff;
        } // up row
        break;
      case 3:
        for (let i = 0; i < stride; i += 1) {
          const l = i >= bpp ? samples[dstAt + i - bpp] : 0;
          const u = y > 0 ? samples[prevAt + i] : 0;
          samples[dstAt + i] = (raw[srcAt + i] + ((l + u) >> 1)) & 0xff;
        } // average row
        break;
      case 4:
        for (let i = 0; i < stride; i += 1) {
          const l = i >= bpp ? samples[dstAt + i - bpp] : 0;
          const u = y > 0 ? samples[prevAt + i] : 0;
          const c = y > 0 && i >= bpp ? samples[prevAt + i - bpp] : 0;
          samples[dstAt + i] = (raw[srcAt + i] + paethPick(l, u, c)) & 0xff;
        } // paeth row
        break;
      default:
        throw new Error('row filter not recognised: ' + kind);
    } // filter switch
  } // row loop
  return samples;
} // rows unfiltered

// Expand decoded samples of any colour type to plain RGBA pixels.
function toRgba(samples: Uint8Array, w: number, h: number, ct: number, pal: Uint8Array | null, trns: Uint8Array | null): Uint8Array {
  const total = w * h;
  const px = new Uint8Array(total * 4);
  if (ct === 6) {
    px.set(samples);
    return px;
  } // already RGBA
  if (ct === 2) {
    let tkey = -1;
    if (trns !== null) tkey = (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let p = 0; p < total; p += 1) {
      const s = p * 3;
      const d = p * 4;
      px[d] = samples[s];
      px[d + 1] = samples[s + 1];
      px[d + 2] = samples[s + 2];
      px[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === tkey ? 0 : 255;
    } // rgb pixels
    return px;
  } // rgb
  if (ct === 0) {
    let tkey = -1;
    if (trns !== null) tkey = trns[1];
    for (let p = 0; p < total; p += 1) {
      const g = samples[p];
      const d = p * 4;
      px[d] = g;
      px[d + 1] = g;
      px[d + 2] = g;
      px[d + 3] = g === tkey ? 0 : 255;
    } // grey pixels
    return px;
  } // grey
  if (ct === 4) {
    for (let p = 0; p < total; p += 1) {
      const s = p * 2;
      const d = p * 4;
      px[d] = samples[s];
      px[d + 1] = samples[s];
      px[d + 2] = samples[s];
      px[d + 3] = samples[s + 1];
    } // grey plus alpha pixels
    return px;
  } // grey alpha
  if (pal === null) throw new Error('indexed picture arrived with no palette');
  const entries = pal.length / 3;
  for (let p = 0; p < total; p += 1) {
    const e = samples[p];
    if (e >= entries) throw new Error('palette index out of range: ' + e);
    const d = p * 4;
    px[d] = pal[e * 3];
    px[d + 1] = pal[e * 3 + 1];
    px[d + 2] = pal[e * 3 + 2];
    px[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
  } // indexed pixels
  return px;
} // rgba ready

function readPng(data: Uint8Array): Picture {
  for (let i = 0; i < 8; i += 1) {
    if (data[i] !== MAGIC[i]) throw new Error('input is not a PNG file');
  } // signature check
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let pos = 8;
  let w = 0;
  let h = 0;
  let ct = -1;
  let pal: Uint8Array | null = null;
  let trns = null as Uint8Array | null;
  const idatBits: Uint8Array[] = [];
  let finished = false;
  while (pos < data.length) {
    if (finished) throw new Error('trailing bytes after the IEND chunk');
    const len = view.getUint32(pos);
    const tag = String.fromCharCode(data[pos + 4], data[pos + 5], data[pos + 6], data[pos + 7]);
    if (crcOf(data, pos + 4, pos + 8 + len) !== view.getUint32(pos + 8 + len)) {
      throw new Error('chunk checksum mismatch in ' + tag);
    } // crc guard
    const payload = data.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (tag === 'IHDR') {
      const dv = new DataView(payload.buffer, payload.byteOffset, 13);
      w = dv.getUint32(0);
      h = dv.getUint32(4);
      if (payload[8] !== 8 || payload[12] !== 0) throw new Error('bit depth or interlace not handled');
      ct = payload[9];
    } else if (tag === 'PLTE') {
      pal = payload;
    } else if (tag === 'tRNS') {
      trns = payload;
    } else if (tag === 'IDAT') {
      idatBits.push(payload);
    } else if (tag === 'IEND') {
      finished = true;
    } else { // unknown chunk
      throw new Error('chunk not supported here: ' + tag);
    } // chunk dispatch
  } // chunk walk
  if (!finished || idatBits.length === 0) throw new Error('PNG ends before its picture data');
  const perType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = perType[ct];
  if (bpp === undefined) throw new Error('colour type not handled: ' + ct);
  const stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatBits));
  if (raw.length !== h * (stride + 1)) throw new Error('inflated size does not match the dimensions');
  const samples = unfilterRows(raw, w, h, bpp);
  return { w, h, px: toRgba(samples, w, h, ct, pal, trns) };
} // png read

// Apply one PNG row filter to a scanline, writing the filtered bytes out.
function filterLine(kind: number, line: Uint8Array, above: Uint8Array | null, bpp: number, dest: Uint8Array): void {
  const n = line.length;
  switch (kind) {
    case 0:
      dest.set(line);
      break;
    case 1:
      for (let i = 0; i < n; i += 1) dest[i] = (line[i] - (i >= bpp ? line[i - bpp] : 0)) & 0xff;
      break;
    case 2:
      for (let i = 0; i < n; i += 1) dest[i] = (line[i] - (above === null ? 0 : above[i])) & 0xff;
      break;
    case 3:
      for (let i = 0; i < n; i += 1) {
        dest[i] = (line[i] - (((i >= bpp ? line[i - bpp] : 0) + (above === null ? 0 : above[i])) >> 1)) & 0xff;
      } // average filter
      break;
    default:
      for (let i = 0; i < n; i += 1) {
        const l = i >= bpp ? line[i - bpp] : 0;
        const u = above === null ? 0 : above[i];
        const c = above !== null && i >= bpp ? above[i - bpp] : 0;
        dest[i] = (line[i] - paethPick(l, u, c)) & 0xff;
      } // paeth filter
      break;
  } // filter kind
} // line filtered

// Rough cost guess for a filtered row: bytes near zero are cheap to squeeze,
// so add up each byte's distance from zero (wrapping past 127 back down).
function lineRoughness(row: Uint8Array): number {
  let sum = 0;
  for (const v of row) sum += v < 128 ? v : 256 - v;
  return sum;
} // roughness total

// How many different adjacent byte pairs a filtered row holds; fewer
// distinct pairs usually means the compressor finds more repeats.
function pairVariety(row: Uint8Array): number {
  const seenPairs = new Set<number>();
  for (let i = 1; i < row.length; i += 1) seenPairs.add((row[i - 1] << 8) | row[i]);
  return seenPairs.size;
} // pair count

type FilterMode = number | 'minsum' | 'pairs' | 'brute';

// Filter every row of a picture's samples. A number picks one filter for all
// rows; 'minsum' and 'pairs' pick per row by the cheap guesses above, and
// 'brute' picks per row by really compressing each candidate row at level 4
// with the bytes already written as its dictionary.
function filterAll(samples: Uint8Array, w: number, h: number, bpp: number, mode: FilterMode): Uint8Array {
  const stride = w * bpp;
  const filtered = new Uint8Array(h * (stride + 1));
  const bench: Uint8Array[] = [];
  for (let t = 0; t < 5; t += 1) bench.push(new Uint8Array(stride + 1));
  for (let y = 0; y < h; y += 1) {
    const line = samples.subarray(y * stride, (y + 1) * stride);
    const above = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const rowAt = y * (stride + 1);
    if (typeof mode === 'number') {
      filtered[rowAt] = mode;
      filterLine(mode, line, above, bpp, filtered.subarray(rowAt + 1, rowAt + 1 + stride));
      continue; // one filter for the whole picture
    } // fixed plan
    let pick = 0;
    let best = Number.POSITIVE_INFINITY;
    for (let t = 0; t < 5; t += 1) {
      bench[t][0] = t;
      filterLine(t, line, above, bpp, bench[t].subarray(1));
      let cost = 0;
      if (mode === 'minsum') cost = lineRoughness(bench[t].subarray(1));
      else if (mode === 'pairs') cost = pairVariety(bench[t].subarray(1));
      else { // true-cost mode
        const start = Math.max(0, rowAt - 32768);
        const dict = filtered.subarray(start, rowAt);
        cost = dict.length === 0
          ? zlib.deflateSync(bench[t], { level: 4, memLevel: 8 }).length
          : zlib.deflateSync(bench[t], { level: 4, memLevel: 8, dictionary: dict }).length;
      } // cost by mode
      if (cost < best) {
        best = cost;
        pick = t;
      } // keep the cheapest filter
    } // five candidates
    filtered[rowAt] = pick;
    filtered.set(bench[pick].subarray(1), rowAt + 1);
  } // row loop
  return filtered;
} // rows filtered

type Swatch = { r: number; g: number; b: number; a: number; key: number; n: number };

// Study the pixels: fully opaque throughout? monochrome throughout? And,
// when the picture uses at most 256 distinct colours, list them with their
// counts in first-appearance order.
function survey(px: Uint8Array): { solid: boolean; gray: boolean; swatches: Swatch[] | null } {
  let solid = true;
  let gray = true;
  const tally = new Map<number, number>();
  let overflow = false;
  for (let d = 0; d < px.length; d += 4) {
    if (px[d + 3] !== 255) solid = false;
    if (px[d] !== px[d + 1] || px[d] !== px[d + 2]) gray = false;
    if (!overflow) {
      const key = ((px[d] << 24) | (px[d + 1] << 16) | (px[d + 2] << 8) | px[d + 3]) >>> 0;
      const prev = tally.get(key);
      if (prev === undefined) {
        if (tally.size === 256) overflow = true;
        else tally.set(key, 1);
      } else { // seen before
        tally.set(key, prev + 1);
      } // tally branch
    } // counting, until too many colours
  } // pixel scan
  if (overflow) return { solid, gray, swatches: null };
  const swatches: Swatch[] = [];
  for (const [key, n] of tally) {
    swatches.push({ r: (key >>> 24) & 0xff, g: (key >>> 16) & 0xff, b: (key >>> 8) & 0xff, a: key & 0xff, key, n });
  } // swatch list
  return { solid, gray, swatches };
} // survey done

// The one see-through value that could stand in as a tRNS key, or null when
// the picture has no single such value: every partly transparent pixel must
// be fully clear of that one value, and no opaque pixel may share the value.
function loneClearValue(px: Uint8Array, gray: boolean): number | null {
  let found = -1;
  for (let d = 0; d < px.length; d += 4) {
    const al = px[d + 3];
    if (al === 255) continue;
    if (al !== 0) return null;
    const v = gray ? px[d] : (px[d] << 16) | (px[d + 1] << 8) | px[d + 2];
    if (found === -1) found = v;
    else if (found !== v) return null;
  } // first pass over see-through pixels
  if (found === -1) return null;
  for (let d = 0; d < px.length; d += 4) {
    if (px[d + 3] !== 255) continue;
    const v = gray ? px[d] : (px[d] << 16) | (px[d + 1] << 8) | px[d + 2];
    if (v === found) return null;
  } // opaque pixels must not share the value
  return found;
} // clear value found

type Layout = {
  ct: number; bpp: number;
  data: Uint8Array;
  pal: Uint8Array | null; trns: Uint8Array | null;
  plans: FilterMode[];
}; // layout shape

// Build the palette layout for a picture: order the colours, lay out the
// PLTE bytes, collect the alpha bytes for tRNS, and map every pixel to its
// palette slot. See-through colours sort first (by alpha), opaque ones
// after; within each group the order is by brightness when byLuma is set,
// otherwise by how often the colour appears.
function paletted(px: Uint8Array, swatches: Swatch[], byLuma: boolean): Layout {
  const luma = (s: Swatch): number => s.r * 299 + s.g * 587 + s.b * 114;
  const entries = [...swatches].sort((p, q) => {
    const pg = p.a === 255 ? 1 : 0;
    const qg = q.a === 255 ? 1 : 0;
    if (pg !== qg) return pg - qg;
    if (pg === 0 && p.a !== q.a) return p.a - q.a;
    if (byLuma) {
      const dl = luma(p) - luma(q);
      return dl !== 0 ? dl : p.key - q.key;
    } // brightness order
    if (p.n !== q.n) return q.n - p.n;
    return p.key - q.key;
  }); // palette ordering
  const slot = new Map<number, number>();
  entries.forEach((s, i) => slot.set(s.key, i));
  const pal = new Uint8Array(entries.length * 3);
  let clearCount = 0;
  entries.forEach((s, i) => {
    pal[i * 3] = s.r;
    pal[i * 3 + 1] = s.g;
    pal[i * 3 + 2] = s.b;
    if (s.a !== 255) clearCount = i + 1;
  }); // palette bytes and clear run
  const trns = clearCount === 0 ? null : Uint8Array.from(entries.slice(0, clearCount), (s) => s.a);
  const total = px.length / 4;
  const idx = new Uint8Array(total);
  for (let p = 0, d = 0; p < total; p += 1, d += 4) {
    const key = ((px[d] << 24) | (px[d + 1] << 16) | (px[d + 2] << 8) | px[d + 3]) >>> 0;
    idx[p] = slot.get(key)!;
  } // pixel to slot mapping
  return { // palette layout
    ct: 3,
    bpp: 1,
    data: idx,
    pal,
    trns,
    plans: byLuma ? [0, 'minsum'] : [0],
  }; // palette layout built
} // paletted done

// Pull the plain channel bytes for a direct (non-palette) layout out of RGBA.
function extractChannels(px: Uint8Array, ct: number): Uint8Array {
  const total = px.length / 4;
  const perType: Record<number, number> = { 0: 1, 4: 2, 2: 3, 6: 4 };
  const ch = perType[ct]!;
  if (ct === 6) return px;
  const channels = new Uint8Array(total * ch);
  for (let p = 0, d = 0, s = 0; p < total; p += 1, d += 4, s += ch) {
    if (ct === 0) channels[s] = px[d];
    else if (ct === 4) {
      channels[s] = px[d];
      channels[s + 1] = px[d + 3];
    } else { // rgb channels
      channels[s] = px[d];
      channels[s + 1] = px[d + 1];
      channels[s + 2] = px[d + 2];
    } // channel pick
  } // channel loop
  return channels;
} // channels pulled

// Every layout worth trying for a picture, in try order. Few-colour
// pictures only get the two palette orders (a monochrome one also gets its
// grey layout); anything else gets one direct layout with the full set of
// filter plans.
function candidateForms(px: Uint8Array): Layout[] {
  const { solid, gray, swatches } = survey(px);
  const layouts: Layout[] = [];
  if (swatches !== null) {
    layouts.push(paletted(px, swatches, false));
    layouts.push(paletted(px, swatches, true));
    if (!gray) return layouts;
  } // palette layouts first
  const key = solid ? null : loneClearValue(px, gray);
  let ct = 0;
  let trns = null as Uint8Array | null;
  if (gray) {
    ct = solid || key !== null ? 0 : 4;
    if (key !== null) {
      trns = Uint8Array.of(0, key);
    } // grey key
  } else { // colour picture
    ct = solid || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    } // rgb key
  } // direct layout kind
  const perType: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
  layouts.push({
    ct,
    bpp: perType[ct]!,
    data: extractChannels(px, ct),
    pal: null,
    trns,
    plans: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  }); // direct layout added
  return layouts;
} // layouts listed

// Bytes the sidecar chunks (PLTE, tRNS) add to a layout's total file size.
function sidecarSize(layout: Layout): number {
  const palCost = layout.pal === null ? 0 : 12 + layout.pal.length;
  const trnsCost = layout.trns === null ? 0 : 12 + layout.trns.length;
  return palCost + trnsCost;
} // sidecar total

type Scored = { layout: Layout; raw: Uint8Array; l6: number; brute?: boolean };

// Squeeze one picture: screen every layout and filter plan at level 6,
// keep the few within five percent of the best, re-pick the winning
// layout's row filters by true cost, then squeeze the survivors at level 9
// under both memory levels and both strategies and keep the smallest file.
function squeeze(px: Uint8Array, w: number, h: number): Uint8Array {
  const layouts = candidateForms(px);
  const scored: Scored[] = [];
  for (const layout of layouts) {
    for (const plan of layout.plans) {
      if (plan === 'brute') continue;
      const raw = filterAll(layout.data, w, h, layout.bpp, plan);
      const z = zlib.deflateSync(raw, { level: 6, memLevel: 8, strategy: zlib.constants.Z_DEFAULT_STRATEGY });
      scored.push({ layout, raw, l6: z.length + sidecarSize(layout) });
    } // plans of one layout
  } // screening pass
  scored.sort((a, b) => a.l6 - b.l6);
  const bestL6 = scored[0].l6;
  const shortlist = scored.filter((c) => c.l6 <= bestL6 * 1.05).slice(0, 3);
  const head = scored[0].layout;
  const bruteRaw = filterAll(head.data, w, h, head.bpp, 'brute');
  const bruteL6 = zlib.deflateSync(bruteRaw, { level: 6, memLevel: 8, strategy: zlib.constants.Z_DEFAULT_STRATEGY }).length + sidecarSize(head);
  const finals: Scored[] = [...shortlist];
  if (bruteL6 <= bestL6 * 1.05) finals.push({ layout: head, raw: bruteRaw, l6: bruteL6, brute: true });
  let smallestTotal = Number.POSITIVE_INFINITY;
  let bestOne: Scored | null = null;
  let bestStream: Buffer | null = null;
  const ranked = finals.slice().sort((a, b) => a.l6 - b.l6);
  for (const entry of finals) {
    const wide = entry.brute === true || ranked.indexOf(entry) < 2;
    const variants = [
      { memLevel: 8, strategy: zlib.constants.Z_DEFAULT_STRATEGY },
      { memLevel: 8, strategy: zlib.constants.Z_FILTERED },
    ]; // level 9 variants
    if (wide) {
      variants.push({ memLevel: 9, strategy: zlib.constants.Z_DEFAULT_STRATEGY }, { memLevel: 9, strategy: zlib.constants.Z_FILTERED });
    } // the best few also try the deeper memory level
    for (const opt of variants) {
      const z = zlib.deflateSync(entry.raw, { level: 9, memLevel: opt.memLevel, strategy: opt.strategy });
      const total = z.length + sidecarSize(entry.layout);
      if (total >= smallestTotal) continue;
      smallestTotal = total;
      bestOne = entry;
      bestStream = z;
    } // level 9 variants
  } // finalists
  const win = bestOne!.layout;
  return buildPng(w, h, win.ct, win.pal, win.trns, bestStream!);
} // picture squeezed

for (const id of fs.readdirSync(inRoot).sort()) {
  const pic = readPng(new Uint8Array(fs.readFileSync(path.join(inRoot, id, 'image.png'))));
  fs.mkdirSync(path.join(outRoot, id), { recursive: true });
  fs.writeFileSync(path.join(outRoot, id, 'image.png'), squeeze(pic.px, pic.w, pic.h));
} // whole set

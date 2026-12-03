/**
 * GEE Tile Merger, core.
 * Joins GeoTIFF tiles that sit on one pixel grid into a single tiled, Deflate-compressed GeoTIFF.
 * Pixels are copied as they are (no resampling). The output is written tile by tile to a sink,
 * so the full mosaic never has to be held in memory.
 * Created by M Ihsanur Adib.
 *
 * Works in the browser and in Node 18+ (uses CompressionStream, Blob and Response).
 * The GeoTIFF reader (geotiff.js 2.x) is passed in by the caller.
 */

export const TILE = 256;
const TIFF_MAX = 4294967295;

const ARRAYS = {
  '1-8': Uint8Array, '1-16': Uint16Array, '1-32': Uint32Array,
  '2-8': Int8Array, '2-16': Int16Array, '2-32': Int32Array,
  '3-32': Float32Array, '3-64': Float64Array
};

export function arrayType(sampleFormat, bits) {
  const T = ARRAYS[sampleFormat + '-' + bits];
  if (!T) throw new Error('Unsupported pixel type (sample format ' + sampleFormat + ', ' + bits + ' bit).');
  return T;
}

export function typeName(sampleFormat, bits) {
  return (sampleFormat === 3 ? 'float' : sampleFormat === 2 ? 'int' : 'uint') + bits;
}

export function defaultNoData(sampleFormat) {
  return sampleFormat === 3 ? -9999 : 0;
}

// ---- Reading --------------------------------------------------------------

// Opens one tile (ArrayBuffer or Blob/File) and returns its grid, pixel type and georeferencing.
export async function openTile(GeoTIFF, source) {
  const tiff = source instanceof ArrayBuffer ? await GeoTIFF.fromArrayBuffer(source) : await GeoTIFF.fromBlob(source);
  const image = await tiff.getImage();
  const fd = image.fileDirectory;
  const res = image.getResolution();
  const origin = image.getOrigin();
  const bits = fd.BitsPerSample ? fd.BitsPerSample[0] : 8;
  const sampleFormat = fd.SampleFormat ? fd.SampleFormat[0] : 1;
  return {
    image,
    width: image.getWidth(),
    height: image.getHeight(),
    spp: image.getSamplesPerPixel(),
    bits,
    sampleFormat,
    x: origin[0],
    y: origin[1],
    sx: Math.abs(res[0]),
    sy: Math.abs(res[1]),
    nodata: image.getGDALNoData(),
    geo: {
      keys: fd.GeoKeyDirectory ? Array.from(fd.GeoKeyDirectory) : null,
      doubles: fd.GeoDoubleParams ? Array.from(fd.GeoDoubleParams) : null,
      ascii: typeof fd.GeoAsciiParams === 'string' ? fd.GeoAsciiParams : null
    }
  };
}

// GeoKeys for an EPSG code (EPSG 4000-4999 are geographic, everything else is treated as projected).
export function geoFromEpsg(crs) {
  const code = Number(String(crs).replace(/^EPSG:/i, ''));
  if (!(code > 0)) throw new Error('Unknown coordinate system: ' + crs);
  const geographic = code >= 4000 && code < 5000;
  return {
    keys: [1, 1, 0, 3, 1024, 0, 1, geographic ? 2 : 1, 1025, 0, 1, 1, geographic ? 2048 : 3072, 0, 1, code],
    doubles: null,
    ascii: null
  };
}

export function isNpy(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(6, buffer.byteLength));
  return b.length === 6 && b[0] === 0x93 && String.fromCharCode(b[1], b[2], b[3], b[4], b[5]) === 'NUMPY';
}

const NPY_TYPES = {u1: [1, 8], u2: [1, 16], u4: [1, 32], i1: [2, 8], i2: [2, 16], i4: [2, 32], f4: [3, 32], f8: [3, 64]};

/**
 * Reads a NumPy .npy buffer as Earth Engine writes it: a (rows, cols) array of records with one field per
 * band, or a plain (rows, cols) / (rows, cols, bands) array. Returns pixel-interleaved samples.
 */
export function openNpy(buffer) {
  const view = new DataView(buffer);
  const major = view.getUint8(6);
  const headerLen = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const start = major === 1 ? 10 : 12;
  const header = new TextDecoder('latin1').decode(new Uint8Array(buffer, start, headerLen));
  if (/'fortran_order':\s*True/.test(header)) throw new Error('Column-major .npy tiles are not supported.');
  const shape = (header.match(/'shape':\s*\(([^)]*)\)/) || [])[1];
  if (!shape) throw new Error('Unreadable .npy header.');
  const dims = shape.split(',').map((s) => s.trim()).filter((s) => s).map(Number);
  let fields;
  const list = header.match(/'descr':\s*\[(.*)\]\s*,\s*'fortran_order'/s);
  if (list) {
    fields = [];
    const re = /\(\s*'([^']*)'\s*,\s*'([<>|=])([a-z]\d)'\s*\)/g;
    let m;
    while ((m = re.exec(list[1]))) fields.push({name: m[1], order: m[2], code: m[3]});
    if (!fields.length) throw new Error('Unsupported .npy record layout.');
  } else {
    const m = header.match(/'descr':\s*'([<>|=])([a-z]\d)'/);
    if (!m) throw new Error('Unsupported .npy data type.');
    const n = dims.length === 3 ? dims[2] : 1;
    fields = Array.from({length: n}, () => ({name: null, order: m[1], code: m[2]}));
  }
  const code = fields[0].code;
  if (fields.some((f) => f.code !== code)) throw new Error('All bands of a tile must have the same data type.');
  const type = NPY_TYPES[code];
  if (!type) throw new Error('Unsupported .npy data type ' + code + '.');
  const [sampleFormat, bits] = type;
  const Arr = arrayType(sampleFormat, bits);
  const height = dims[0], width = dims[1], spp = fields.length;
  const count = width * height * spp;
  const offset = start + headerLen;
  let data;
  if (offset % Arr.BYTES_PER_ELEMENT === 0) {
    data = new Arr(buffer, offset, count);
  } else {
    data = new Arr(buffer.slice(offset, offset + count * Arr.BYTES_PER_ELEMENT));
  }
  if (fields[0].order === '>' && bits > 8) {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const get = {16: 'getUint16', 32: sampleFormat === 3 ? 'getFloat32' : 'getUint32', 64: 'getFloat64'}[bits];
    const set = get.replace('get', 'set');
    for (let i = 0; i < count; i++) dv[set](i * (bits / 8), dv[get](i * (bits / 8), false), true);
  }
  return {width, height, spp, bits, sampleFormat, data,
    bandNames: fields[0].name !== null ? fields.map((f) => f.name) : null};
}

// For tiles already on disk: the bounding grid of all files, read from their headers only.
export async function layoutFromFiles(GeoTIFF, files) {
  const infos = [];
  for (const f of files) infos.push(await openTile(GeoTIFF, f));
  const first = infos[0];
  let xmin = Infinity, ymax = -Infinity, xmax = -Infinity, ymin = Infinity;
  for (const t of infos) {
    if (Math.abs(t.sx - first.sx) > first.sx * 1e-6 || Math.abs(t.sy - first.sy) > first.sy * 1e-6) {
      throw new Error('The files have different pixel sizes, so they cannot be joined without resampling.');
    }
    xmin = Math.min(xmin, t.x);
    ymax = Math.max(ymax, t.y);
    xmax = Math.max(xmax, t.x + t.width * t.sx);
    ymin = Math.min(ymin, t.y - t.height * t.sy);
  }
  return {
    layout: {
      x0: xmin, y0: ymax, sx: first.sx, sy: first.sy,
      width: Math.round((xmax - xmin) / first.sx), height: Math.round((ymax - ymin) / first.sy)
    },
    infos
  };
}

// ---- Compression ------------------------------------------------------------

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// TIFF predictor 2 (horizontal differencing), in place, for integer samples.
function differenceRows(buf, spp) {
  const rowLen = TILE * spp;
  for (let r = 0; r < TILE; r++) {
    const base = r * rowLen;
    for (let i = rowLen - 1; i >= spp; i--) buf[base + i] -= buf[base + i - spp];
  }
}

function asBytes(typed) {
  return new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
}

// ---- Writing ------------------------------------------------------------------

/**
 * Streams a mosaic into a sink. sink.write(position, Uint8Array) must accept any position
 * (positions only grow, except the 16-byte header written last at 0).
 */
export class MosaicWriter {
  constructor({layout, spp, bits, sampleFormat, nodata, bandNames, geo, rgb, sink, bigTiff}) {
    this.forceBig = bigTiff === true;
    this.layout = layout;
    this.spp = spp;
    this.bits = bits;
    this.sampleFormat = sampleFormat;
    this.Arr = arrayType(sampleFormat, bits);
    this.nodata = nodata;
    this.bandNames = bandNames && bandNames.length === spp ? bandNames : null;
    this.geo = geo;
    this.rgb = !!rgb && spp === 3 && bits === 8 && sampleFormat === 1;
    this.sink = sink;
    this.predictor = sampleFormat === 3 ? 1 : 2;
    this.tilesX = Math.ceil(layout.width / TILE);
    this.tilesY = Math.ceil(layout.height / TILE);
    this.count = this.tilesX * this.tilesY;
    this.offsets = new Float64Array(this.count).fill(-1);
    this.lengths = new Float64Array(this.count);
    this.partial = new Map();
    this.pos = 16;            // room for a classic or BigTIFF header
    this.bytesOut = 0;
  }

  emptyTile() {
    const buf = new this.Arr(TILE * TILE * this.spp);
    if (this.nodata !== 0) buf.fill(this.nodata);
    return buf;
  }

  // Pixels of the tile that fall inside the image (edge tiles are partly outside).
  inImage(tx, ty) {
    const w = Math.min(TILE, this.layout.width - tx * TILE);
    const h = Math.min(TILE, this.layout.height - ty * TILE);
    return w * h;
  }

  async writeTile(index, buf) {
    if (this.predictor === 2) differenceRows(buf, this.spp);
    const bytes = await deflate(asBytes(buf));
    await this.sink.write(this.pos, bytes);
    this.offsets[index] = this.pos;
    this.lengths[index] = bytes.length;
    this.pos += bytes.length;
    this.bytesOut = this.pos;
  }

  /**
   * Places one decoded source tile (pixel-interleaved typed array, w x h) whose top-left pixel is
   * at (col0, row0) of the mosaic. Output tiles that become complete are written right away.
   */
  async place(data, w, h, col0, row0) {
    const spp = this.spp;
    const L = this.layout;
    const c0 = Math.max(0, col0), r0 = Math.max(0, row0);
    const c1 = Math.min(L.width, col0 + w), r1 = Math.min(L.height, row0 + h);
    if (c1 <= c0 || r1 <= r0) return;
    for (let ty = Math.floor(r0 / TILE); ty <= Math.floor((r1 - 1) / TILE); ty++) {
      for (let tx = Math.floor(c0 / TILE); tx <= Math.floor((c1 - 1) / TILE); tx++) {
        const index = ty * this.tilesX + tx;
        if (this.offsets[index] >= 0) continue;              // already written (overlapping input)
        const ax = Math.max(c0, tx * TILE), bx = Math.min(c1, (tx + 1) * TILE);
        const ay = Math.max(r0, ty * TILE), by = Math.min(r1, (ty + 1) * TILE);
        const need = this.inImage(tx, ty);
        let p = this.partial.get(index);
        const whole = !p && (bx - ax) * (by - ay) === need;
        if (!p) {
          p = {buf: this.emptyTile(), mask: whole ? null : new Uint8Array(TILE * TILE), filled: 0};
          if (!whole) this.partial.set(index, p);
        }
        for (let y = ay; y < by; y++) {
          const src = ((y - row0) * w + (ax - col0)) * spp;
          const dst = ((y - ty * TILE) * TILE + (ax - tx * TILE)) * spp;
          p.buf.set(data.subarray(src, src + (bx - ax) * spp), dst);
          if (p.mask) {
            const m0 = (y - ty * TILE) * TILE + (ax - tx * TILE);
            for (let m = m0; m < m0 + (bx - ax); m++) {
              if (!p.mask[m]) { p.mask[m] = 1; p.filled++; }
            }
          }
        }
        if (whole) {
          await this.writeTile(index, p.buf);
        } else if (p.filled >= need) {
          this.partial.delete(index);
          await this.writeTile(index, p.buf);
        }
      }
    }
  }

  // Writes what is left (partly filled tiles, one shared no-data tile), the directory and the header.
  async finish() {
    for (const [index, p] of this.partial) await this.writeTile(index, p.buf);
    this.partial.clear();
    let emptyAt = -1, emptyLen = 0;
    for (let i = 0; i < this.count; i++) {
      if (this.offsets[i] >= 0) continue;
      if (emptyAt < 0) {
        await this.writeTile(i, this.emptyTile());
        emptyAt = this.offsets[i];
        emptyLen = this.lengths[i];
      } else {
        this.offsets[i] = emptyAt;
        this.lengths[i] = emptyLen;
      }
    }
    if (this.pos % 2) {                       // the directory must start on a word boundary
      await this.sink.write(this.pos, new Uint8Array(1));
      this.pos += 1;
    }
    const ifdAt = this.pos;
    // Classic TIFF while every offset fits in 32 bits, BigTIFF beyond 4 GB.
    let big = false;
    let ifd = buildDirectory(this.entries(false), ifdAt, false);
    if (this.forceBig || ifdAt + ifd.length > TIFF_MAX) {
      big = true;
      ifd = buildDirectory(this.entries(true), ifdAt, true);
    }
    await this.sink.write(ifdAt, ifd);
    this.pos += ifd.length;
    await this.sink.write(0, header(ifdAt, big));
    this.bytesOut = this.pos;
    return {bytes: this.pos, bigTiff: big, tiles: this.count};
  }

  entries(big) {
    const spp = this.spp;
    const L = this.layout;
    const list = [
      [256, LONG, [L.width]],
      [257, LONG, [L.height]],
      [258, SHORT, new Array(spp).fill(this.bits)],
      [259, SHORT, [8]],                                     // Deflate
      [262, SHORT, [this.rgb ? 2 : 1]],
      [277, SHORT, [spp]],
      [284, SHORT, [1]],                                     // pixel interleaved
      [317, SHORT, [this.predictor]],
      [322, SHORT, [TILE]],
      [323, SHORT, [TILE]],
      [324, big ? LONG8 : LONG, Array.from(this.offsets)],
      [325, big ? LONG8 : LONG, Array.from(this.lengths)]
    ];
    const extra = spp - (this.rgb ? 3 : 1);
    if (extra > 0) list.push([338, SHORT, new Array(extra).fill(0)]);
    list.push([339, SHORT, new Array(spp).fill(this.sampleFormat)]);
    list.push([33550, DOUBLE, [L.sx, L.sy, 0]]);
    list.push([33922, DOUBLE, [0, 0, 0, L.x0, L.y0, 0]]);
    if (this.geo && this.geo.keys) list.push([34735, SHORT, this.geo.keys]);
    if (this.geo && this.geo.doubles) list.push([34736, DOUBLE, this.geo.doubles]);
    if (this.geo && this.geo.ascii) list.push([34737, ASCII, this.geo.ascii]);
    if (this.bandNames) list.push([42112, ASCII, gdalMetadata(this.bandNames)]);
    if (this.nodata !== null && this.nodata !== undefined) list.push([42113, ASCII, String(this.nodata)]);
    return list;
  }
}

const ASCII = 2, SHORT = 3, LONG = 4, DOUBLE = 12, LONG8 = 16;
const SIZE = {2: 1, 3: 2, 4: 4, 12: 8, 16: 8};

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function gdalMetadata(names) {
  return '<GDALMetadata>\n' + names.map((n, i) =>
    '  <Item name="DESCRIPTION" sample="' + i + '" role="description">' + xmlEscape(n) + '</Item>\n').join('') +
    '</GDALMetadata>';
}

function header(ifdAt, big) {
  const b = new Uint8Array(16);
  const v = new DataView(b.buffer);
  b[0] = 0x49; b[1] = 0x49;                    // "II", little-endian
  if (big) {
    v.setUint16(2, 43, true);
    v.setUint16(4, 8, true);
    v.setUint16(6, 0, true);
    v.setBigUint64(8, BigInt(ifdAt), true);
  } else {
    v.setUint16(2, 42, true);
    v.setUint32(4, ifdAt, true);
  }
  return b;
}

function encodeValues(type, values) {
  if (type === ASCII) {
    const s = String(values);
    const out = new Uint8Array(s.length + 1);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }
  const size = SIZE[type];
  const out = new Uint8Array(values.length * size);
  const v = new DataView(out.buffer);
  values.forEach((x, i) => {
    if (type === SHORT) v.setUint16(i * size, x, true);
    else if (type === LONG) v.setUint32(i * size, x, true);
    else if (type === DOUBLE) v.setFloat64(i * size, x, true);
    else v.setBigUint64(i * size, BigInt(x), true);
  });
  return out;
}

// One image file directory at absolute position `at`, followed by the values that do not fit inline.
function buildDirectory(entries, at, big) {
  entries.sort((a, b) => a[0] - b[0]);
  const entrySize = big ? 20 : 12;
  const inline = big ? 8 : 4;
  const headSize = (big ? 8 : 2) + entries.length * entrySize + (big ? 8 : 4);
  const encoded = entries.map(([tag, type, values]) => ({tag, type, bytes: encodeValues(type, values),
    count: type === ASCII ? String(values).length + 1 : values.length}));
  let extra = 0;
  for (const e of encoded) {
    if (e.bytes.length > inline) extra += e.bytes.length + (e.bytes.length % 2);
  }
  const out = new Uint8Array(headSize + extra);
  const v = new DataView(out.buffer);
  let p = 0;
  if (big) { v.setBigUint64(0, BigInt(entries.length), true); p = 8; } else { v.setUint16(0, entries.length, true); p = 2; }
  let dataPos = headSize;
  for (const e of encoded) {
    v.setUint16(p, e.tag, true);
    v.setUint16(p + 2, e.type, true);
    if (big) v.setBigUint64(p + 4, BigInt(e.count), true); else v.setUint32(p + 4, e.count, true);
    const valueAt = p + (big ? 12 : 8);
    if (e.bytes.length <= inline) {
      out.set(e.bytes, valueAt);
    } else {
      if (big) v.setBigUint64(valueAt, BigInt(at + dataPos), true); else v.setUint32(valueAt, at + dataPos, true);
      out.set(e.bytes, dataPos);
      dataPos += e.bytes.length + (e.bytes.length % 2);
    }
    p += entrySize;
  }
  return out;                                   // next-directory offset stays 0 (single image)
}

// ---- The whole job ------------------------------------------------------------

/**
 * sources: [{name, load: () => Promise<ArrayBuffer|Blob>, col, row}], processed in order with a little prefetch.
 *   GeoTIFF tiles are placed by their own georeferencing; .npy tiles (no coordinates) by col/row,
 *   which then needs `geo` (see geoFromEpsg).
 * layout: {x0, y0, sx, sy, width, height} of the mosaic grid.
 * onProgress({done, total, bytesIn, bytesOut, name}) is called after each source.
 */
export async function mergeTiles({GeoTIFF, sources, layout, bandNames, nodata, rgb, sink, onProgress,
                                  prefetch = 2, bigTiff, geo}) {
  const total = sources.length;
  const inflight = new Map();
  const start = (i) => {
    const p = Promise.resolve().then(() => sources[i].load());
    p.catch(() => {});                          // awaited below; avoids an unhandled-rejection warning
    inflight.set(i, p);
  };
  for (let i = 0; i < Math.min(prefetch, total); i++) start(i);

  let writer = null;
  let first = null;
  let bytesIn = 0;
  for (let i = 0; i < total; i++) {
    const raw = await inflight.get(i);
    inflight.delete(i);
    if (i + prefetch < total) start(i + prefetch);
    bytesIn += raw.byteLength !== undefined ? raw.byteLength : raw.size;
    const src = sources[i];
    let t, data, col, row;
    if (raw instanceof ArrayBuffer && isNpy(raw)) {
      if (!geo || src.col === undefined || src.row === undefined) {
        throw new Error(src.name + ' is a .npy tile without coordinates. Open the join link from the app instead.');
      }
      const n = openNpy(raw);
      t = Object.assign(n, {sx: layout.sx, sy: layout.sy, nodata: null, geo});
      data = n.data;
      col = src.col;
      row = src.row;
    } else {
      t = await openTile(GeoTIFF, raw);
      const fx = (t.x - layout.x0) / layout.sx;
      const fy = (layout.y0 - t.y) / layout.sy;
      if (Math.abs(fx - Math.round(fx)) > 0.01 || Math.abs(fy - Math.round(fy)) > 0.01) {
        throw new Error(src.name + ' is not on the same pixel grid as the other tiles.');
      }
      col = Math.round(fx);
      row = Math.round(fy);
      data = await t.image.readRasters({interleave: true});
    }
    if (!first) {
      first = t;
      const nd = nodata !== null && nodata !== undefined && nodata !== '' ? Number(nodata) :
          t.nodata !== null ? t.nodata : defaultNoData(t.sampleFormat);
      writer = new MosaicWriter({layout, spp: t.spp, bits: t.bits, sampleFormat: t.sampleFormat,
        nodata: nd, bandNames: bandNames || t.bandNames, geo: geo || t.geo, rgb, sink, bigTiff});
    } else {
      checkSame(first, t, src.name);
    }
    const typed = data instanceof writer.Arr ? data : new writer.Arr(data);
    await writer.place(typed, t.width, t.height, col, row);
    if (onProgress) onProgress({done: i + 1, total, bytesIn, bytesOut: writer.bytesOut, name: sources[i].name});
  }
  if (!writer) throw new Error('No tiles to join.');
  const result = await writer.finish();
  return Object.assign(result, {
    width: layout.width, height: layout.height, bands: writer.spp, type: typeName(writer.sampleFormat, writer.bits),
    nodata: writer.nodata
  });
}

function checkSame(a, b, name) {
  if (a.spp !== b.spp) throw new Error(name + ' has ' + b.spp + ' bands, the first tile has ' + a.spp + '.');
  if (a.bits !== b.bits || a.sampleFormat !== b.sampleFormat) {
    throw new Error(name + ' is ' + typeName(b.sampleFormat, b.bits) + ', the first tile is ' +
        typeName(a.sampleFormat, a.bits) + '.');
  }
  if (Math.abs(a.sx - b.sx) > a.sx * 1e-6 || Math.abs(a.sy - b.sy) > a.sy * 1e-6) {
    throw new Error(name + ' has a different pixel size from the first tile.');
  }
  if (JSON.stringify(a.geo.keys) !== JSON.stringify(b.geo.keys)) {
    throw new Error(name + ' uses a different coordinate system from the first tile.');
  }
}

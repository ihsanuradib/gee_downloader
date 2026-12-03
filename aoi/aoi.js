// AOI loader for the GEE Data Downloader. Reads polygon files in the browser (shapefile, GeoJSON,
// Esri JSON, KML, KMZ), converts them to WGS84 and packs them into a link that opens the app with
// that area. Nothing is uploaded. Needs proj4 (passed in) and, for KML, a DOMParser.

export const APP_URL = 'https://ee-ihsanuradib1.projects.earthengine.app/view/geedownloader';
export const MAX_VERTICES = 5000;    // corners sent to the app; every Earth Engine request carries them
export const MAX_CHARS = 40000;      // length of the packed area in the link
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const SCALE = 1e5;                   // coordinates in 0.00001 degree steps, about 1 m
const WANTED = /\.(shp|dbf|prj|cpg|geojson|json|kml|kmz|zip)$/i;

// ---- Small helpers --------------------------------------------------------------------
function u8Of(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function viewOf(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

function extOf(name) {
  const m = /\.([^./\\]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

function baseOf(name) {
  return name.replace(/\.[^./\\]+$/, '');
}

function shortName(name) {
  return baseOf(name.split(/[\\/]/).pop());
}

// ---- Zip and KMZ ------------------------------------------------------------------------
async function inflateRaw(data) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Files inside a zip whose names pass keep(name), as [{name, bytes}]. Stored and deflated entries only.
export async function unzip(bytes, keep) {
  const u8 = u8Of(bytes);
  const dv = viewOf(u8);
  let end = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('This is not a zip file.');
  const count = dv.getUint16(end + 10, true);
  let p = dv.getUint32(end + 16, true);
  const text = new TextDecoder();
  const out = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) throw new Error('The zip file is damaged.');
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const local = dv.getUint32(p + 42, true);
    const name = text.decode(u8.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    if (name.endsWith('/') || /(^|\/)__MACOSX\//.test(name) || (keep && !keep(name))) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = u8.subarray(start, start + size);
    if (method === 0) out.push({name, bytes: data});
    else if (method === 8) out.push({name, bytes: await inflateRaw(data)});
    else throw new Error(name + ' is packed with a zip method this page cannot read. Zip it again with Windows.');
  }
  return out;
}

// ---- Shapefile -----------------------------------------------------------------------------
// {type, shapes}: one entry per record, null for empty shapes, {type} for non-polygon shapes,
// {type, rings} for polygons (rings as [[x, y], ...] in the file's own coordinates).
export function parseShp(bytes) {
  const u8 = u8Of(bytes);
  const dv = viewOf(u8);
  if (u8.length < 100 || dv.getInt32(0, false) !== 9994) throw new Error('This .shp file is damaged.');
  const type = dv.getInt32(32, true);
  const shapes = [];
  let p = 100;
  while (p + 12 <= u8.length) {
    const len = dv.getInt32(p + 4, false) * 2;
    const c = p + 8;
    p = c + len;
    if (len < 4 || p > u8.length) break;
    const st = dv.getInt32(c, true);
    if (st === 0) {
      shapes.push(null);
      continue;
    }
    if (st !== 5 && st !== 15 && st !== 25) {
      shapes.push({type: st});
      continue;
    }
    const nParts = dv.getInt32(c + 36, true);
    const nPoints = dv.getInt32(c + 40, true);
    const pts = c + 44 + 4 * nParts;
    const rings = [];
    for (let i = 0; i < nParts; i++) {
      const a = dv.getInt32(c + 44 + 4 * i, true);
      const b = i + 1 < nParts ? dv.getInt32(c + 48 + 4 * i, true) : nPoints;
      const ring = [];
      for (let k = a; k < b; k++) ring.push([dv.getFloat64(pts + 16 * k, true), dv.getFloat64(pts + 16 * k + 8, true)]);
      rings.push(ring);
    }
    shapes.push({type: st, rings});
  }
  return {type, shapes};
}

// .cpg text to a TextDecoder label (ArcGIS writes e.g. UTF-8, 1252, ANSI 1252, 88591).
function encodingOf(cpg) {
  const t = String(cpg || '').trim().toLowerCase();
  if (!t) return null;
  if (/^(utf-?8|65001)$/.test(t)) return 'utf-8';
  if (/^(ansi\s*)?\d{3,4}$/.test(t)) return 'windows-' + t.replace(/\D/g, '');
  const iso = /^8859-?(\d+)$/.exec(t);
  if (iso) return 'iso-8859-' + iso[1];
  return t;
}

function decoderFor(u8, cpg) {
  const label = encodingOf(cpg);
  if (label) {
    try { return new TextDecoder(label); } catch (e) { /* unknown label: guess below */ }
  }
  try {
    new TextDecoder('utf-8', {fatal: true}).decode(u8);
    return new TextDecoder('utf-8');
  } catch (e) {
    return new TextDecoder('windows-1252');
  }
}

function dbfValue(type, raw) {
  if (raw === '') return null;
  if (type === 'N' || type === 'F') {
    const v = Number(raw);
    return Number.isFinite(v) ? v : raw;
  }
  if (type === 'D' && /^\d{8}$/.test(raw)) return raw.slice(0, 4) + '-' + raw.slice(4, 6) + '-' + raw.slice(6);
  if (type === 'L') return /^[TtYy]$/.test(raw) ? true : /^[FfNn]$/.test(raw) ? false : null;
  return raw;
}

// {fields, rows}: rows in record order, so row i belongs to shape i.
export function parseDbf(bytes, cpg) {
  const u8 = u8Of(bytes);
  const dv = viewOf(u8);
  const count = dv.getUint32(4, true);
  const headerLen = dv.getUint16(8, true);
  const recLen = dv.getUint16(10, true);
  const fields = [];
  for (let p = 32; p + 32 <= headerLen && u8[p] !== 0x0d; p += 32) {
    let name = '';
    for (let i = 0; i < 11 && u8[p + i]; i++) name += String.fromCharCode(u8[p + i]);
    fields.push({name, type: String.fromCharCode(u8[p + 11]), len: u8[p + 16]});
  }
  const decoder = decoderFor(u8.subarray(headerLen), cpg);
  const rows = [];
  for (let r = 0; r < count; r++) {
    const base = headerLen + r * recLen;
    if (base + recLen > u8.length) break;
    const row = {};
    let off = base + 1;
    for (const f of fields) {
      row[f.name] = dbfValue(f.type, decoder.decode(u8.subarray(off, off + f.len)).trim());
      off += f.len;
    }
    rows.push(row);
  }
  return {fields: fields.map((f) => f.name), rows};
}

// ---- Rings and polygons --------------------------------------------------------------
// [[x, y], ...] with numbers only and the first point repeated at the end; null if too short.
function closeRing(ring) {
  const out = [];
  for (const p of ring || []) {
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) out.push([x, y]);
  }
  if (out.length && (out[0][0] !== out[out.length - 1][0] || out[0][1] !== out[out.length - 1][1])) out.push(out[0].slice());
  return out.length >= 4 ? out : null;
}

function signedArea(ring) {
  let s = 0;
  for (let i = 0; i < ring.length - 1; i++) s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  return s / 2;
}

function inRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Shapefile and Esri JSON rings: outer rings run clockwise, holes counter-clockwise.
// Each hole goes to the smallest outer ring around it.
export function groupRings(rings) {
  const outers = [];
  const holes = [];
  for (const r of rings) {
    const ring = closeRing(r);
    if (ring) (signedArea(ring) < 0 ? outers : holes).push(ring);
  }
  if (!outers.length) return holes.map((h) => [h]);   // written the other way round: treat all as outer rings
  const polys = outers.map((o) => ({rings: [o], size: Math.abs(signedArea(o))}));
  for (const h of holes) {
    let owner = null;
    for (const p of polys) {
      if (inRing(h[0], p.rings[0]) && (!owner || p.size < owner.size)) owner = p;
    }
    if (owner) owner.rings.push(h);
    else polys.push({rings: [h], size: Math.abs(signedArea(h))});
  }
  return polys.map((p) => p.rings);
}

function polygonOf(rings) {
  const out = [];
  for (const r of rings || []) {
    const ring = closeRing(r);
    if (ring) out.push(ring);
    else if (!out.length) return null;    // no outer ring
  }
  return out.length ? out : null;
}

// ---- Projections ----------------------------------------------------------------------
// proj4 definitions for EPSG codes common in Indonesia; anything else needs a .prj.
export function epsgDef(code) {
  const c = Number(code);
  if (c === 4326 || c === 4755 || c === 4979) return '+proj=longlat +datum=WGS84 +no_defs';
  if (c === 3857 || c === 900913) return 'EPSG:3857';
  if (c > 32600 && c <= 32660) return '+proj=utm +zone=' + (c - 32600) + ' +datum=WGS84 +units=m +no_defs';
  if (c > 32700 && c <= 32760) return '+proj=utm +zone=' + (c - 32700) + ' +south +datum=WGS84 +units=m +no_defs';
  if (c >= 23830 && c <= 23845) {
    return '+proj=tmerc +lat_0=0 +lon_0=' + (94.5 + 3 * (c - 23830)) +
        ' +k=0.9999 +x_0=200000 +y_0=1500000 +ellps=WGS84 +units=m +no_defs';
  }
  return null;
}

function crsFromEpsg(code) {
  const def = epsgDef(code);
  return def ? {def, label: 'EPSG:' + Number(code)} : {def: null, label: 'EPSG:' + Number(code) + ' (not supported)'};
}

function prjLabel(wkt) {
  const m = /^\s*(?:PROJCS|GEOGCS|PROJCRS|GEOGCRS|GEODCRS)\s*\[\s*"([^"]+)"/i.exec(wkt);
  return m ? m[1].replace(/_/g, ' ') : 'from the .prj file';
}

function looksGeographic(features) {
  for (const f of features) {
    for (const poly of f.polygons) {
      for (const ring of poly) {
        for (const p of ring) if (Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) return false;
      }
    }
  }
  return true;
}

// True when the layer has no projection and its numbers are not degrees: ask for an EPSG code.
export function needsCrs(layer) {
  return (!layer.crs || !layer.crs.def) && !looksGeographic(layer.features);
}

// The layer's features with WGS84 longitude / latitude rings.
export function toWgs84(layer, proj4, epsg) {
  let crs = layer.crs;
  if (epsg) crs = crsFromEpsg(epsg);
  if (crs && !crs.def) throw new Error(crs.label + ': use a .prj file or another EPSG code.');
  if (!crs) {
    if (!looksGeographic(layer.features)) throw new Error('This file has no projection. Type its EPSG code.');
    return layer.features;
  }
  let fwd;
  try {
    fwd = proj4(crs.def, 'EPSG:4326').forward;
  } catch (e) {
    throw new Error('Unknown projection (' + crs.label + '). Export the file in WGS 84 or UTM and try again.');
  }
  const out = layer.features.map((f) => ({
    props: f.props,
    polygons: f.polygons.map((poly) => poly.map((ring) => ring.map((p) => {
      const q = fwd([p[0], p[1]]);
      return [q[0], q[1]];
    })))
  }));
  for (const f of out) {
    for (const poly of f.polygons) {
      for (const ring of poly) {
        for (const p of ring) {
          if (!(Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90)) {
            throw new Error('The coordinates do not fit the projection ' + crs.label + '. Check the .prj or the EPSG code.');
          }
        }
      }
    }
  }
  return out;
}

// ---- Readers -----------------------------------------------------------------------------
function fieldsOf(features) {
  const seen = new Set();
  for (const f of features) {
    for (const [k, v] of Object.entries(f.props || {})) if (v === null || typeof v !== 'object') seen.add(k);
  }
  return [...seen];
}

function shapefileLayer(name, files) {
  const shp = parseShp(files.shp);
  const dbf = files.dbf ? parseDbf(files.dbf, files.cpg ? new TextDecoder().decode(files.cpg) : null) : {fields: [], rows: []};
  const features = [];
  let skipped = 0;
  shp.shapes.forEach((s, i) => {
    if (!s) return;
    if (!s.rings) {
      skipped++;
      return;
    }
    const polygons = groupRings(s.rings);
    if (polygons.length) features.push({props: dbf.rows[i] || {}, polygons});
  });
  const prj = files.prj ? new TextDecoder().decode(files.prj).trim() : '';
  return {name, kind: 'Shapefile', fields: dbf.fields, features, skipped,
          crs: prj ? {def: prj, label: prjLabel(prj)} : null};
}

function geojsonLayer(name, obj) {
  const features = [];
  let skipped = 0;
  // Esri JSON (ArcGIS Features To JSON without the GeoJSON option)
  if (Array.isArray(obj.features) && (obj.geometryType || obj.spatialReference)) {
    for (const f of obj.features) {
      const rings = f.geometry && f.geometry.rings;
      if (!rings) {
        skipped++;
        continue;
      }
      const polygons = groupRings(rings);
      if (polygons.length) features.push({props: f.attributes || {}, polygons});
    }
    const sr = obj.spatialReference || {};
    const code = sr.latestWkid || sr.wkid;
    const crs = code ? crsFromEpsg(code) : sr.wkt ? {def: sr.wkt, label: prjLabel(sr.wkt)} : null;
    return {name, kind: 'Esri JSON', fields: fieldsOf(features), features, skipped, crs: code === 4326 ? null : crs};
  }
  const add = (geom, props) => {
    if (!geom) return;
    if (geom.type === 'Polygon') {
      const poly = polygonOf(geom.coordinates);
      if (poly) features.push({props, polygons: [poly]});
    } else if (geom.type === 'MultiPolygon') {
      const polys = (geom.coordinates || []).map(polygonOf).filter(Boolean);
      if (polys.length) features.push({props, polygons: polys});
    } else if (geom.type === 'GeometryCollection') {
      (geom.geometries || []).forEach((g) => add(g, props));
    } else {
      skipped++;
    }
  };
  if (obj.type === 'FeatureCollection') (obj.features || []).forEach((f) => add(f && f.geometry, (f && f.properties) || {}));
  else if (obj.type === 'Feature') add(obj.geometry, obj.properties || {});
  else add(obj, {});
  let crs = null;
  const crsName = obj.crs && obj.crs.properties && String(obj.crs.properties.name || '');
  const m = crsName ? /EPSG:{1,2}(\d+)/i.exec(crsName) : null;
  if (m && Number(m[1]) !== 4326) crs = crsFromEpsg(m[1]);
  return {name, kind: 'GeoJSON', fields: fieldsOf(features), features, skipped, crs};
}

function kmlLayer(name, text, DOMParserImpl) {
  const doc = new DOMParserImpl().parseFromString(text, 'text/xml');
  const all = (el, tag) => Array.from(el.getElementsByTagNameNS('*', tag));
  const textOf = (el) => (el && el.textContent ? el.textContent.trim() : '');
  const coords = (el) => textOf(el).split(/\s+/).filter(Boolean).map((t) => t.split(',').map(Number));
  const features = [];
  let skipped = 0;
  const placemarks = all(doc, 'Placemark');
  if (!placemarks.length && !all(doc, 'kml').length && !all(doc, 'Document').length) {
    throw new Error(name + ' is not a KML file.');
  }
  for (const pm of placemarks) {
    const props = {};
    const nameEl = Array.from(pm.childNodes).find((n) => n.localName === 'name');
    if (nameEl) props.name = textOf(nameEl);
    for (const d of all(pm, 'Data')) props[d.getAttribute('name')] = textOf(all(d, 'value')[0]);
    for (const d of all(pm, 'SimpleData')) props[d.getAttribute('name')] = textOf(d);
    const polygons = [];
    for (const pg of all(pm, 'Polygon')) {
      const outer = all(pg, 'outerBoundaryIs')[0];
      const rings = [outer ? coords(all(outer, 'coordinates')[0]) : []];
      for (const inner of all(pg, 'innerBoundaryIs')) rings.push(coords(all(inner, 'coordinates')[0]));
      const poly = polygonOf(rings);
      if (poly) polygons.push(poly);
    }
    if (polygons.length) features.push({props, polygons});
    else skipped++;
  }
  return {name, kind: 'KML', fields: fieldsOf(features), features, skipped, crs: null};
}

// files: [{name, bytes}] as dropped (zip and kmz are opened here). Returns {layers, notes}.
// Each layer: {name, kind, fields, features: [{props, polygons}], skipped, crs: {def, label} | null}.
export async function readFiles(files, DOMParserImpl) {
  let list = [];
  const notes = [];
  for (const f of files) {
    const ext = extOf(f.name);
    if (ext === 'zip' || ext === 'kmz') {
      const inner = await unzip(f.bytes, (n) => WANTED.test(n) && !/\.(zip|kmz)$/i.test(n));
      if (!inner.length) notes.push(f.name + ' has no shapefile, GeoJSON or KML inside.');
      list = list.concat(inner.map((e) => ({name: e.name, bytes: e.bytes, from: f.name})));
    } else if (WANTED.test(f.name)) {
      list.push(f);
    }
  }
  const layers = [];
  const shapefiles = new Map();
  for (const f of list) {
    const ext = extOf(f.name);
    if (['shp', 'dbf', 'prj', 'cpg'].includes(ext)) {
      const key = baseOf(f.name).toLowerCase();
      if (!shapefiles.has(key)) shapefiles.set(key, {name: shortName(f.name)});
      shapefiles.get(key)[ext] = u8Of(f.bytes);
    }
  }
  for (const s of shapefiles.values()) {
    if (!s.shp) {
      notes.push(s.name + ': the .shp file is missing (select .shp, .dbf and .prj together, or a .zip).');
      continue;
    }
    layers.push(shapefileLayer(s.name, s));
  }
  for (const f of list) {
    const ext = extOf(f.name);
    if (ext === 'geojson' || ext === 'json') {
      let obj;
      try {
        obj = JSON.parse(new TextDecoder().decode(u8Of(f.bytes)));
      } catch (e) {
        notes.push(f.name + ' is not valid JSON.');
        continue;
      }
      layers.push(geojsonLayer(shortName(f.name), obj));
    } else if (ext === 'kml') {
      if (!DOMParserImpl) throw new Error('KML needs a browser.');
      // A KMZ holds doc.kml: name the layer after the KMZ instead.
      const name = f.from && /\.kmz$/i.test(f.from) ? shortName(f.from) : shortName(f.name);
      layers.push(kmlLayer(name, new TextDecoder().decode(u8Of(f.bytes)), DOMParserImpl));
    }
  }
  return {layers, notes};
}

// ---- Selection ------------------------------------------------------------------------------
export function distinctValues(features, field) {
  const seen = new Map();
  for (const f of features) {
    const v = f.props ? f.props[field] : undefined;
    if (v === undefined || v === null || v === '') continue;
    seen.set(String(v), (seen.get(String(v)) || 0) + 1);
  }
  return [...seen.keys()].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
}

export function filterFeatures(features, field, value) {
  if (!field || value === null || value === undefined || value === '') return features;
  return features.filter((f) => f.props && String(f.props[field]) === String(value));
}

// ---- Size, simplifying and packing -----------------------------------------------------
const rad = (d) => d * Math.PI / 180;

function ringArea(ring, r2) {
  let s = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    s += rad(ring[i + 1][0] - ring[i][0]) * (2 + Math.sin(rad(ring[i][1])) + Math.sin(rad(ring[i + 1][1])));
  }
  return Math.abs(s * r2 / 2);
}

// Area in km2 (holes subtracted): spherical formula with the WGS84 radius of curvature at the
// middle latitude (sqrt of meridian x prime vertical), close to the ellipsoid area for one region.
export function areaKm2(polygons) {
  if (!polygons.length) return 0;
  const b = boundsOf(polygons);
  const sin2 = Math.sin(rad((b[1] + b[3]) / 2)) ** 2;
  const a = 6378137;
  const e2 = 0.00669437999014;
  const w = 1 - e2 * sin2;
  const r2 = (a * (1 - e2) / Math.pow(w, 1.5)) * (a / Math.sqrt(w));
  let s = 0;
  for (const poly of polygons) poly.forEach((ring, i) => { s += (i === 0 ? 1 : -1) * ringArea(ring, r2); });
  return s / 1e6;
}

export function boundsOf(polygons) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const poly of polygons) {
    for (const p of poly[0]) {
      b[0] = Math.min(b[0], p[0]);
      b[1] = Math.min(b[1], p[1]);
      b[2] = Math.max(b[2], p[0]);
      b[3] = Math.max(b[3], p[1]);
    }
  }
  return b;
}

export function vertexCount(polygons) {
  let n = 0;
  for (const poly of polygons) for (const ring of poly) n += ring.length - 1;
  return n;
}

// Rounds to the link's 0.00001 degree grid and drops repeated points; null if the ring collapses.
function roundRing(ring) {
  const out = [];
  for (const p of ring) {
    const q = [Math.round(p[0] * SCALE) / SCALE, Math.round(p[1] * SCALE) / SCALE];
    const last = out[out.length - 1];
    if (!last || last[0] !== q[0] || last[1] !== q[1]) out.push(q);
  }
  if (out.length > 1 && out[0][0] === out[out.length - 1][0] && out[0][1] === out[out.length - 1][1]) out.pop();
  if (out.length < 3) return null;
  out.push(out[0].slice());
  return out;
}

// Douglas-Peucker on a closed ring, tolerance in metres; null if fewer than 3 corners remain.
function simplifyRing(ring, tol, kx, ky) {
  const n = ring.length;
  if (tol <= 0 || n <= 5) return ring;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  let far = 1;
  let farD = -1;
  for (let i = 1; i < n - 1; i++) {
    const dx = (ring[i][0] - ring[0][0]) * kx;
    const dy = (ring[i][1] - ring[0][1]) * ky;
    const d = dx * dx + dy * dy;
    if (d > farD) {
      farD = d;
      far = i;
    }
  }
  keep[far] = 1;
  const stack = [[0, far], [far, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = ring[a][0] * kx;
    const ay = ring[a][1] * ky;
    const bx = ring[b][0] * kx - ax;
    const by = ring[b][1] * ky - ay;
    const len2 = bx * bx + by * by;
    let best = -1;
    let bestD = tol * tol;
    for (let i = a + 1; i < b; i++) {
      const px = ring[i][0] * kx - ax;
      const py = ring[i][1] * ky - ay;
      let t = len2 > 0 ? (px * bx + py * by) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const dx = px - t * bx;
      const dy = py - t * by;
      const d = dx * dx + dy * dy;
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best > 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  const out = ring.filter((_, i) => keep[i]);
  return out.length >= 4 ? out : null;
}

function simplified(polygons, tol, kx, ky) {
  const out = [];
  for (const poly of polygons) {
    const rings = [];
    for (let i = 0; i < poly.length; i++) {
      const r = simplifyRing(poly[i], tol, kx, ky);
      if (r) rings.push(r);
      else if (i === 0) break;     // the outer ring collapsed: drop the polygon
    }
    if (rings.length) out.push(rings);
  }
  return out;
}

function encodeNumber(n, out) {
  let v = n < 0 ? -2 * n - 1 : 2 * n;
  while (v >= 32) {
    out.push(ALPHABET[32 + (v % 32)]);
    v = Math.floor(v / 32);
  }
  out.push(ALPHABET[v]);
}

// '1:' + polygons joined by '~', rings by '.', each ring as varint deltas in 0.00001 degree
// (the closing point is implied). Only A-Z a-z 0-9 - _ . ~ : so it survives the app's #key=value; link.
export function encodeAoi(polygons) {
  return '1:' + polygons.map((poly) => poly.map((ring) => {
    const out = [];
    let px = 0;
    let py = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      const x = Math.round(ring[i][0] * SCALE);
      const y = Math.round(ring[i][1] * SCALE);
      encodeNumber(x - px, out);
      encodeNumber(y - py, out);
      px = x;
      py = y;
    }
    return out.join('');
  }).join('.')).join('~');
}

export function decodeAoi(text) {
  const m = /^1:([A-Za-z0-9\-_.~]+)$/.exec(text);
  if (!m) throw new Error('Not an area link.');
  return m[1].split('~').map((poly) => poly.split('.').map((code) => {
    const nums = [];
    let v = 0;
    let mult = 1;
    for (const ch of code) {
      const c = ALPHABET.indexOf(ch);
      v += (c % 32) * mult;
      if (c >= 32) {
        mult *= 32;
        continue;
      }
      nums.push(v % 2 ? -(v + 1) / 2 : v / 2);
      v = 0;
      mult = 1;
    }
    const ring = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i + 1 < nums.length; i += 2) {
      x += nums[i];
      y += nums[i + 1];
      ring.push([x / SCALE, y / SCALE]);
    }
    ring.push(ring[0].slice());
    return ring;
  }));
}

// All polygons of the chosen features as one packed area. Simplifies only when the area is too
// detailed for the link: {text, polygons, tolerance (m), vertices, verticesIn}.
export function packAoi(features) {
  const polygons = [];
  for (const f of features) {
    for (const poly of f.polygons) {
      const rings = [];
      for (let i = 0; i < poly.length; i++) {
        const r = roundRing(poly[i]);
        if (r) rings.push(r);
        else if (i === 0) break;
      }
      if (rings.length) polygons.push(rings);
    }
  }
  if (!polygons.length) throw new Error('No polygons left to send.');
  const b = boundsOf(polygons);
  const lat0 = (b[1] + b[3]) / 2;
  const ky = 110574;
  const kx = 111320 * Math.cos(rad(lat0));
  const verticesIn = vertexCount(polygons);
  const build = (tol) => {
    const polys = tol > 0 ? simplified(polygons, tol, kx, ky) : polygons;
    return {polygons: polys, vertices: vertexCount(polys), text: polys.length ? encodeAoi(polys) : ''};
  };
  const fits = (r) => r.polygons.length > 0 && r.vertices <= MAX_VERTICES && r.text.length <= MAX_CHARS;
  let res = build(0);
  if (fits(res)) return {...res, tolerance: 0, verticesIn};
  let lo = 0;
  let hi = 1;
  while (!fits(build(hi))) {
    lo = hi;
    hi *= 2;
    if (hi > 200000) throw new Error('This boundary has too many separate parts to fit in a link.');
  }
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2;
    if (fits(build(mid))) hi = mid;
    else lo = mid;
  }
  res = build(hi);
  return {...res, tolerance: hi, verticesIn};
}

// The app link: #aoi=...;aoiname=... (Earth Engine Apps split #key=value;key=value, then decode each part).
export function appLink(text, name) {
  const clean = String(name || '').trim().slice(0, 80) || 'Boundary';
  return APP_URL + '#aoi=' + encodeURIComponent(text) + ';aoiname=' + encodeURIComponent(clean);
}

/**
 * GEE Data Downloader
 * Pull Sentinel-2, Landsat, Sentinel-1, AlphaEarth embeddings or any Earth Engine dataset
 * over an area of interest, by single date (clearest inside the AOI first), month, quarter
 * or year, then export to Google Drive or download directly.
 * Created by M Ihsanur Adib.
 *
 * Notes
 * - Export to Drive works when this script runs in the Code Editor: each export becomes a task
 *   in the Tasks tab (click RUN). Published Earth Engine Apps cannot start export tasks, so use
 *   Download there.
 * - Direct download is split into tiles of up to about 40 MB each (the limit is 48 MB per request).
 *   Each link is a .zip holding one GeoTIFF: a plain GeoTIFF link would save as <id>_getPixels.tiff.
 * - A shapefile must first be uploaded as a table asset (Assets > NEW > Shape files).
 * - No-data value in the outputs: 0 for integer files; for float files -Infinity in downloads and
 *   -9999 in Drive exports. Both are written into the file header, so GIS software hides them.
 */

// ===========================================================================
// 0. SETTINGS
// ===========================================================================
var MAX_DOWNLOAD_BYTES = 40e6;
var MAX_TILES = 100;
var MAX_PERIODS = 120;
var MAX_ROWS = 40;
var MAX_DATE_RANGE_DAYS = 731;
var SEARCH_PART_DAYS = 61;         // the day search runs in parts of this length...
var SEARCH_PARALLEL = 6;           // ...this many requests at a time
var STAT_PIXELS = 250000;          // pixels used to measure cloud and coverage inside the AOI
var DEFAULT_START = '2025-01-01';
var DEFAULT_END = '2025-12-31';
var CS_PLUS = 'GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED';
var PREVIEW_PREFIX = 'p_';   // preview-only copies of the source bands, never exported
var CLOUD_GREY = 'c8c8c8';   // masked clouds on the map
// Web page that joins the tiles of one download back into a single GeoTIFF, in the browser.
var MERGER_URL = 'https://ihsanuradib.github.io/gee_downloader/merge/';

var AE_BANDS = [];
for (var a = 0; a < 64; a++) AE_BANDS.push('A' + (a < 10 ? '0' : '') + a);

var DATASETS = {
  s2: {
    label: 'Sentinel-2 SR Harmonized (10 m, 2017+)',
    ids: ['COPERNICUS/S2_SR_HARMONIZED'],
    kind: 'optical', scale: 10, prefix: 'S2', cloudProp: 'CLOUDY_PIXEL_PERCENTAGE',
    allBands: ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B8A', 'B9', 'B11', 'B12'],
    idx: {blue: 'B2', green: 'B3', red: 'B4', nir: 'B8', swir1: 'B11', swir2: 'B12'},
    composites: [
      ['True colour', ['B4', 'B3', 'B2']],
      ['False colour NIR', ['B8', 'B4', 'B3']],
      ['SWIR', ['B12', 'B8A', 'B4']],
      ['Agriculture', ['B11', 'B8', 'B2']],
      ['Land / water', ['B8', 'B11', 'B4']],
      ['Healthy vegetation', ['B8', 'B11', 'B2']],
      ['Geology', ['B12', 'B11', 'B2']]
    ]
  },
  l89: {
    label: 'Landsat 8 + 9 SR, Collection 2 (30 m, 2013+)',
    ids: ['LANDSAT/LC08/C02/T1_L2', 'LANDSAT/LC09/C02/T1_L2'],
    kind: 'optical', scale: 30, prefix: 'L89', cloudProp: 'CLOUD_COVER',
    allBands: ['SR_B1', 'SR_B2', 'SR_B3', 'SR_B4', 'SR_B5', 'SR_B6', 'SR_B7', 'ST_B10'],
    idx: {blue: 'SR_B2', green: 'SR_B3', red: 'SR_B4', nir: 'SR_B5', swir1: 'SR_B6', swir2: 'SR_B7'},
    composites: [
      ['True colour', ['SR_B4', 'SR_B3', 'SR_B2']],
      ['False colour NIR', ['SR_B5', 'SR_B4', 'SR_B3']],
      ['SWIR', ['SR_B7', 'SR_B5', 'SR_B4']],
      ['Agriculture', ['SR_B6', 'SR_B5', 'SR_B2']],
      ['Land / water', ['SR_B5', 'SR_B6', 'SR_B4']],
      ['Healthy vegetation', ['SR_B5', 'SR_B6', 'SR_B2']],
      ['Geology', ['SR_B7', 'SR_B6', 'SR_B2']]
    ]
  },
  l457: {
    label: 'Landsat 4, 5, 7 SR, Collection 2 (30 m, 1982-2023)',
    ids: ['LANDSAT/LT04/C02/T1_L2', 'LANDSAT/LT05/C02/T1_L2', 'LANDSAT/LE07/C02/T1_L2'],
    kind: 'optical', scale: 30, prefix: 'L457', cloudProp: 'CLOUD_COVER',
    allBands: ['SR_B1', 'SR_B2', 'SR_B3', 'SR_B4', 'SR_B5', 'SR_B7', 'ST_B6'],
    idx: {blue: 'SR_B1', green: 'SR_B2', red: 'SR_B3', nir: 'SR_B4', swir1: 'SR_B5', swir2: 'SR_B7'},
    composites: [
      ['True colour', ['SR_B3', 'SR_B2', 'SR_B1']],
      ['False colour NIR', ['SR_B4', 'SR_B3', 'SR_B2']],
      ['SWIR', ['SR_B7', 'SR_B4', 'SR_B3']],
      ['Agriculture', ['SR_B5', 'SR_B4', 'SR_B1']],
      ['Land / water', ['SR_B4', 'SR_B5', 'SR_B3']],
      ['Healthy vegetation', ['SR_B4', 'SR_B5', 'SR_B1']],
      ['Geology', ['SR_B7', 'SR_B5', 'SR_B1']]
    ]
  },
  s1: {
    label: 'Sentinel-1 GRD, IW mode, dB (10 m, 2014+)',
    ids: ['COPERNICUS/S1_GRD'],
    kind: 'radar', scale: 10, prefix: 'S1', cloudProp: null,
    allBands: ['VV', 'VH', 'angle'],
    composites: [
      ['VV, VH, VV-VH', ['VV', 'VH', 'DIFF']],
      ['VV, VH, VV', ['VV', 'VH', 'VV']]
    ]
  },
  ae: {
    label: 'Google AlphaEarth Satellite Embedding (10 m, annual, 2017+)',
    ids: ['GOOGLE/SATELLITE_EMBEDDING/V1/ANNUAL'],
    kind: 'embedding', scale: 10, prefix: 'AE', cloudProp: null,
    allBands: AE_BANDS,
    composites: [
      ['Embedding view 1', ['A01', 'A16', 'A09']],
      ['Embedding view 2', ['A00', 'A01', 'A02']]
    ]
  },
  custom: {
    label: 'Custom dataset (any Image or ImageCollection ID)',
    ids: [],
    kind: 'custom', scale: 30, prefix: 'DATA', cloudProp: null,
    allBands: null,
    composites: []
  }
};

var PALETTES = {
  'Grayscale': ['000000', 'ffffff'],
  'Vegetation (red to green)': ['a50026', 'f46d43', 'fee08b', 'd9ef8b', '66bd63', '006837'],
  'Water / moisture (brown to blue)': ['8c510a', 'dfc27d', 'f5f5f5', '92c5de', '2166ac'],
  'Burn (red to green)': ['7f0000', 'd7301f', 'fdae61', 'ffffbf', 'a6d96a', '1a9850'],
  'Viridis': ['440154', '3b528b', '21918c', '5ec962', 'fde725'],
  'Terrain': ['1a9850', '91cf60', 'd9ef8b', 'fee08b', 'd8b365', '8c510a', 'ffffff'],
  'Diverging (red to blue)': ['b2182b', 'ef8a62', 'fddbc7', 'f7f7f7', 'd1e5f0', '67a9cf', '2166ac']
};
var INDEX_PALETTE = {
  NDVI: 'Vegetation (red to green)', NDWI: 'Water / moisture (brown to blue)',
  NDMI: 'Water / moisture (brown to blue)', NBR: 'Burn (red to green)'
};
var DS_ORDER = ['s2', 'l89', 'l457', 's1', 'ae', 'custom'];

var INDICES = {NDVI: ['nir', 'red'], NDWI: ['green', 'nir'], NDMI: ['nir', 'swir1'], NBR: ['nir', 'swir2']};
var INDEX_NAMES = ['NDVI', 'NDWI', 'NDMI', 'NBR'];

// ===========================================================================
// 1. STYLE AND SMALL HELPERS
// ===========================================================================
var C = {green: '#1b5e20', text: '#333333', muted: '#6b6b6b', error: '#b71c1c', ok: '#1b5e20', border: '#d6d6d6'};
var S = {
  title: {fontSize: '20px', fontWeight: 'bold', color: C.green, margin: '4px 8px 2px 8px'},
  subtitle: {fontSize: '12px', color: C.muted, margin: '0 8px 6px 8px'},
  section: {fontSize: '14px', fontWeight: 'bold', color: C.green, margin: '14px 8px 4px 8px'},
  body: {fontSize: '12px', color: C.text, margin: '2px 8px'},
  muted: {fontSize: '12px', color: C.muted, margin: '2px 8px'},
  small: {fontSize: '11px', color: C.muted, margin: '0 8px 4px 8px'},
  error: {fontSize: '12px', color: C.error, margin: '2px 8px'},
  fieldLabel: {fontSize: '12px', color: C.muted, width: '112px', margin: '10px 4px 0 8px'}
};

function wide() {
  return {stretch: 'horizontal', margin: '4px 8px'};
}

function fieldRow(label, widget) {
  return ui.Panel([ui.Label(label, S.fieldLabel), widget], ui.Panel.Layout.flow('horizontal'), {margin: '0'});
}

function show(widget, visible) {
  widget.style().set('shown', visible);
}

function fmt(x, digits) {
  if (x === null || x === undefined || isNaN(x)) return 'n/a';
  return Number(x).toLocaleString('en-US', {minimumFractionDigits: digits, maximumFractionDigits: digits});
}

function pad(n, width) {
  var s = String(n);
  while (s.length < width) s = '0' + s;
  return s;
}

function parseDate(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  var p = str.split('-');
  var d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
  return d.toISOString().slice(0, 10) === str ? d : null;
}

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(d, n) {
  return new Date(d.getTime() + n * 86400000);
}

function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9_\-]/g, '_').slice(0, 100);
}

// Splits the date range into calendar months, quarters or years (end is exclusive).
function buildPeriods(step, start, endExclusive) {
  var out = [];
  var y = start.getUTCFullYear();
  var m = start.getUTCMonth();
  var cur = step === 'year' ? Date.UTC(y, 0, 1) :
            step === 'quarter' ? Date.UTC(y, Math.floor(m / 3) * 3, 1) : Date.UTC(y, m, 1);
  while (cur < endExclusive.getTime() && out.length <= MAX_PERIODS) {
    var cd = new Date(cur);
    var cy = cd.getUTCFullYear();
    var cm = cd.getUTCMonth();
    var next = step === 'year' ? Date.UTC(cy + 1, 0, 1) :
               step === 'quarter' ? Date.UTC(cy, cm + 3, 1) : Date.UTC(cy, cm + 1, 1);
    var label = step === 'year' ? String(cy) :
                step === 'quarter' ? cy + '-Q' + (Math.floor(cm / 3) + 1) : cy + '-' + pad(cm + 1, 2);
    out.push({
      label: label,
      start: ymd(new Date(Math.max(cur, start.getTime()))),
      end: ymd(new Date(Math.min(next, endExclusive.getTime())))
    });
    cur = next;
  }
  return out;
}

// ===========================================================================
// 2. EARTH ENGINE PROCESSING
// ===========================================================================
function withPrefix(names) {
  return names.map(function(b) { return PREVIEW_PREFIX + b; });
}

// 1 = clear, 0 = cloud, masked = no data.
function clearBand(job, img) {
  var ds = job.ds;
  if (ds.kind === 'optical') {
    var clear;
    if (job.key === 's2') {
      clear = img.select('cs_cdf').gte(job.csThreshold);
    } else {
      var qa = img.select('QA_PIXEL');
      var cloudy = qa.bitwiseAnd(2).neq(0)       // bit 1 dilated cloud
          .or(qa.bitwiseAnd(4).neq(0))           // bit 2 cirrus
          .or(qa.bitwiseAnd(8).neq(0))           // bit 3 cloud
          .or(qa.bitwiseAnd(16).neq(0));         // bit 4 cloud shadow
      clear = cloudy.not().updateMask(qa.bitwiseAnd(1).eq(0));   // bit 0 fill
    }
    return clear.updateMask(img.select(ds.idx.red).mask());
  }
  if (ds.kind === 'radar') return ee.Image(1).updateMask(img.select('VV').mask());
  if (ds.kind === 'embedding') return ee.Image(1).updateMask(img.select('A00').mask());
  var first = (job.bands ? img.select(job.bands) : img).select([0]);
  return ee.Image(1).updateMask(first.mask());
}

// Search-only version of an image: just the 'clear' band and the metadata. Ranking days and
// measuring coverage needs nothing else, and carrying every band made long searches run out of memory.
function clearOnly(job, img) {
  return ee.Image(clearBand(job, img).rename('clear').toByte().copyProperties(img, img.propertyNames()));
}

// Every prepared image carries: all bands of the dataset, the index bands (optical data), preview-only
// copies of the source bands (p_*, used by the map layers) and a 'clear' band
// (1 = clear, 0 = cloud, masked = no data). Each download selects only the bands it needs.
function prepImage(job, img) {
  var ds = job.ds;
  var out, vis;
  var clear = clearBand(job, img);
  var extra = [];

  if (ds.kind === 'optical') {
    var refl;
    if (job.key === 's2') {
      refl = img.select(ds.allBands).divide(10000);
    } else {
      refl = img.select('SR_B.').multiply(0.0000275).add(-0.2)
          .addBands(img.select('ST_B.*').multiply(0.00341802).add(149.0));
    }
    out = (job.reflectance ? refl : img).select(job.bands);
    job.indices.forEach(function(name) {
      var pair = INDICES[name];
      extra.push(refl.normalizedDifference([ds.idx[pair[0]], ds.idx[pair[1]]]).rename(name));
    });
    var reflNames = ds.allBands.slice();
    vis = refl.select(reflNames).rename(withPrefix(reflNames));
  } else if (ds.kind === 'radar') {
    out = img.select(job.bands);
    vis = img.select(['VV', 'VH'])
        .addBands(img.select('VV').subtract(img.select('VH')))
        .rename(withPrefix(['VV', 'VH', 'DIFF']));
  } else if (ds.kind === 'embedding') {
    out = img.select(job.bands);
    vis = img.select(AE_BANDS).rename(withPrefix(AE_BANDS));
  } else {
    out = job.bands ? img.select(job.bands) : img;
    vis = null;
  }

  var result = out;
  extra.forEach(function(e) { result = result.addBands(e); });
  if (vis) result = result.addBands(vis);
  result = result.addBands(clear.rename('clear').toByte());
  return ee.Image(result.copyProperties(img, img.propertyNames()));
}

// Bands a user can export: everything except 'clear' and the p_* preview copies.
function exportBandNames(img) {
  return img.bandNames().remove('clear').filter(ee.Filter.stringStartsWith('item', PREVIEW_PREFIX).not());
}

// light = true gives the search-only collection (clear band + metadata). start/end narrow the dates
// to one result (a day or a period): linking and preparing only those scenes, instead of the whole
// search range, makes every map tile and download of that result lighter.
function loadCollection(job, light, start, end) {
  var ds = job.ds;
  var col = null;
  var ids = job.key === 'custom' ? [job.customId] : ds.ids;
  ids.forEach(function(id) {
    var c = ee.ImageCollection(id).filterBounds(job.aoi);
    if (!job.ignoreDates) c = c.filterDate(start || job.start, end || job.end);
    if (ds.cloudProp) c = c.filter(ee.Filter.lte(ds.cloudProp, job.sceneMax));
    if (job.key === 's1') {
      c = c.filter(ee.Filter.eq('instrumentMode', 'IW'))
          .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VV'))
          .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VH'));
      if (job.orbit !== 'BOTH') c = c.filter(ee.Filter.eq('orbitProperties_pass', job.orbit));
    }
    col = col ? col.merge(c) : c;
  });
  if (job.key === 's2') col = col.linkCollection(ee.ImageCollection(CS_PLUS), ['cs_cdf']);
  return col.map(function(img) { return light ? clearOnly(job, img) : prepImage(job, img); });
}

function maskCloudy(img) {
  return img.updateMask(img.select('clear').eq(1));
}

// One mosaic per acquisition day; where scenes overlap, clear pixels win.
function dailyMosaics(job, col) {
  var days = ee.List(col.aggregate_array('system:time_start'))
      .map(function(t) { return ee.Date(t).format('YYYY-MM-dd'); })
      .distinct();
  return ee.ImageCollection.fromImages(days.map(function(dayStr) {
    var d = ee.Date.parse('YYYY-MM-dd', dayStr);
    var sub = col.filterDate(d, d.advance(1, 'day'));
    var sceneCloud = job.ds.cloudProp ? sub.aggregate_mean(job.ds.cloudProp) : -1;
    return sub.qualityMosaic('clear').set({
      'system:time_start': d.millis(), date: dayStr, n_scenes: sub.size(), scene_cloud: sceneCloud
    });
  }));
}

// cov = share of the AOI with data, clr = share of the AOI with data and no cloud.
function aoiStats(job, img) {
  var c = img.select('clear');
  var s = c.gte(0).unmask(0).rename('v').addBands(c.unmask(0).rename('k')).reduceRegion({
    reducer: ee.Reducer.mean(), geometry: job.aoi, scale: job.statScale, bestEffort: true, maxPixels: 1e8
  });
  return img.set({cov: s.get('v'), clr: s.get('k')});
}

function dailyWithStats(job, col) {
  return dailyMosaics(job, col).map(function(img) { return aoiStats(job, img); });
}

function dayMosaic(job, dateStr, light) {
  var d = ee.Date(dateStr);
  return loadCollection(job, light, d, d.advance(1, 'day')).qualityMosaic('clear');
}

function dailyImage(job, dateStr) {
  var img = dayMosaic(job, dateStr, false);
  return job.maskOutput ? maskCloudy(img) : img;
}

// The masked cloud pixels of a single-date image, drawn in grey under the map layers so the holes
// do not show the dark basemap. Null when nothing is masked for clouds.
function cloudsOf(job, dateStr) {
  if (!job.maskOutput || job.ds.kind !== 'optical') return null;
  return dayMosaic(job, dateStr, true).select('clear').eq(0).selfMask();
}

function compositeOf(job, sub) {
  if (job.ds.kind === 'embedding' || job.ignoreDates) return sub.mosaic();
  return sub.map(maskCloudy).median();
}

// ---- Output files ---------------------------------------------------------
// A result can be written as several "products" (files), each with its own content, type and name:
//   bands  = every band of the dataset        custom = the bands (and indices) the user typed
//   combo  = the bands of one composite layer, real values
//   index  = one index                        rgb8   = one map layer as 8-bit RGB, as shown on screen
function shortBand(b) {
  return String(b).replace(/^p_/, '').replace(/^SR_/, '');
}

function bandsLabel(list) {
  var s = list.map(shortBand);
  if (s.length <= 8) return s.join('-');
  return s[0] + '-to-' + s[s.length - 1] + '_' + s.length + 'bands';
}

function isIndex(b) {
  return INDEX_NAMES.indexOf(b) >= 0;
}

// Integer bands stay in the dataset's own type; indices and preview copies are float.
function typeOf(job, bands) {
  var float = bands.some(function(b) { return isIndex(b) || String(b).indexOf(PREVIEW_PREFIX) === 0; });
  return float ? 'float' : job.bandsType;
}

// Finds a band by exact name (any case) or by number: 8 -> B8 or SR_B8, 8A -> B8A, 10 -> ST_B10, 1 -> A01.
function matchBand(known, token) {
  var up = String(token).toUpperCase();
  var find = function(name) {
    var hit = null;
    known.forEach(function(b) { if (!hit && b.toUpperCase() === name) hit = b; });
    return hit;
  };
  var exact = find(up);
  if (exact) return exact;
  var m = /^(?:SR_|ST_)?B?0*(\d+A?)$/.exec(up) || /^A0*(\d+)$/.exec(up);
  if (!m) return null;
  var n = m[1];
  var candidates = ['B' + n, 'SR_B' + n, 'ST_B' + n, 'A' + pad(n, 2)];
  for (var i = 0; i < candidates.length; i++) {
    var c = find(candidates[i]);
    if (c) return c;
  }
  return null;
}

// Reads the custom band list, e.g. "11,8,2", "1,2,3,4,5" or "B4, B8, NDVI".
function parseCustomBands(job, text) {
  var tokens = String(text || '').split(/[\s,;]+/).filter(function(t) { return t.length > 0; });
  if (!tokens.length) return {error: 'Type the bands for the custom file, for example 11,8,2 or B4,B8,NDVI.'};
  var known = (job.bands || job.knownBands || []).concat(job.indices);
  var bands = [];
  var bad = [];
  tokens.forEach(function(t) {
    var b = matchBand(known, t);
    if (!b && !known.length) b = t;   // band names of this dataset are not known yet: use them as typed
    if (!b) bad.push(t);
    else if (bands.indexOf(b) < 0) bands.push(b);
  });
  if (bad.length) return {error: 'Unknown band(s): ' + bad.join(', ') + '. Available: ' + listText(known) + '.'};
  return {bands: bands};
}

function listText(list) {
  return list.length > 16 ? list[0] + ' to ' + list[list.length - 1] : list.join(', ');
}

function camel(text) {
  return String(text).replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').map(function(w) {
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join('');
}

function bytesPer(type) {
  return type === 'uint8' ? 1 : type === 'uint16' ? 2 : 4;
}

// Float downloads use -Infinity because Earth Engine always writes -Infinity as the no-data value in
// the header of a float GeoTIFF it serves: any other fill value (such as -9999) would show up in GIS
// software as real data. Drive exports take the no-data value from formatOptions, so they keep -9999.
function noDataFor(type, drive) {
  if (type !== 'float') return 0;
  return drive ? -9999 : '-Infinity';
}

// The value masked pixels are filled with. They are filled rather than left masked because Earth
// Engine sends a fully masked tile as uint8, which would not join with the float tiles around it.
// log(0) is how Earth Engine computes -Infinity (it cannot be sent as a number).
function noDataFill(type, drive) {
  return type === 'float' && !drive ? ee.Number(0).log() : noDataFor(type, drive);
}

function comboImage(img, bands) {
  var tags = bands.length === 1 ? [''] : ['R_', 'G_', 'B_'];
  return ee.Image.cat(bands.map(function(b, i) {
    return img.select([b]).rename(tags[i] + shortBand(b));
  }));
}

// The bands of one map layer renamed to r, g, b (or v for a single band with a palette).
function viewOf(img, spec) {
  var names = spec.palette ? ['v'] : ['r', 'g', 'b'];
  return ee.Image.cat(spec.bands.map(function(b, i) { return img.select([b]).rename(names[i]); }));
}

// Same stretch as the map layer (auto 2-98% inside the AOI, or manual), scaled to 1-255; 0 = no data.
function rgb8Image(job, img, spec) {
  var names = spec.palette ? ['v'] : ['r', 'g', 'b'];
  var view = viewOf(img, spec);
  var manual = stretchSelect.getValue() === 'manual';
  var lo = Number(minBox.getValue());
  var hi = Number(maxBox.getValue());
  var stats = manual ? null : view.reduceRegion({
    reducer: ee.Reducer.percentile([2, 98]), geometry: job.aoi, scale: job.statScale, bestEffort: true, maxPixels: 1e8
  });
  // An empty AOI gives null percentiles: fall back to 0..1 like the preview does.
  var stat = function(key, fallback) {
    return ee.Number(ee.Algorithms.If(stats.get(key), stats.get(key), fallback));
  };
  var lowOf = function(n) { return manual ? ee.Number(lo) : stat(n + '_p2', 0); };
  var highOf = function(n) { return manual ? ee.Number(hi) : stat(n + '_p98', 1); };
  if (spec.linked && !manual) {
    var low = lowOf('r').min(lowOf('g')).min(lowOf('b'));
    var high = highOf('r').max(highOf('g')).max(highOf('b'));
    lowOf = function() { return low; };
    highOf = function() { return high; };
  }
  var scaled = ee.Image.cat(names.map(function(n) {
    var l = lowOf(n);
    var h = highOf(n).max(l.add(0.001));
    return view.select(n).unitScale(l, h).clamp(0, 1);
  }));
  // Palette colours can contain 0 (black), so lift them to 1: 0 stays reserved for no data.
  if (spec.palette) return scaled.visualize({min: 0, max: 1, palette: spec.palette}).max(1);
  return scaled.multiply(254).add(1).round();
}

// drive = true for Export.image.toDrive (its no-data value differs for float files, see noDataFor).
function productImage(job, img, def, drive) {
  var out;
  if (def.kind === 'bands') out = job.bands ? img.select(job.bands) : img.select(exportBandNames(img));
  else if (def.kind === 'custom') out = img.select(def.bands);
  else if (def.kind === 'index') out = img.select([def.name]);
  else if (def.kind === 'combo') out = comboImage(img, def.bands);
  else out = rgb8Image(job, img, def.spec);
  if (job.clip) out = out.clip(job.aoi);
  if (def.type === 'uint8') return out.unmask(0, false).toUint8();
  if (def.type === 'uint16') return out.unmask(0, false).toUint16();
  return out.unmask(noDataFill('float', drive), false).toFloat();
}

// ===========================================================================
// 3. MAP
// ===========================================================================
var map = Map;
map.setOptions('HYBRID');
map.setCenter(118, -2, 5);
map.setControlVisibility({
  layerList: true, zoomControl: true, scaleControl: true,
  mapTypeControl: true, fullscreenControl: true, drawingToolsControl: false
});

// One map layer per ticked view, kept below the AOI outline and in the order of the list.
var previewLayers = [];
function clearPreviewLayers() {
  previewLayers.forEach(function(layer) { map.layers().remove(layer); });
  previewLayers = [];
}
function addPreviewLayer(layer) {
  map.layers().insert(previewLayers.length, layer);
  previewLayers.push(layer);
}

// ===========================================================================
// 4. SIDE PANEL
// ===========================================================================
var side = ui.Panel({style: {width: '390px', padding: '6px'}});
side.add(ui.Label('GEE Data Downloader', S.title));
side.add(ui.Label('Pull Sentinel-2, Landsat, Sentinel-1, AlphaEarth or any Earth Engine dataset ' +
    'for your area by date, month, quarter or year, then send it to Drive or download it.', S.subtitle));

// ---- 4.1 Dataset ----------------------------------------------------------
side.add(ui.Label('1. Dataset', S.section));
var dsSelect = ui.Select({
  items: DS_ORDER.map(function(k) { return {label: DATASETS[k].label, value: k}; }),
  value: 's2',
  style: wide(),
  onChange: function(k) { onDatasetChange(k); }
});
side.add(dsSelect);

var sceneCloudSlider = ui.Slider({min: 0, max: 100, value: 80, step: 5, style: wide()});
var sceneCloudRow = fieldRow('Max scene cloud %', sceneCloudSlider);
var sceneCloudNote = ui.Label('Scene-level filter from metadata. Keep it high: a cloudy scene can still be ' +
    'clear over your AOI. The AOI cloud check happens in step 3.', S.small);
var csSlider = ui.Slider({min: 0.4, max: 0.8, value: 0.6, step: 0.05, style: wide()});
var csRow = fieldRow('Clear threshold', csSlider);
var csNote = ui.Label('Cloud Score+ threshold, 0.6 recommended. Higher = stricter cloud mask.', S.small);
var orbitSelect = ui.Select({
  items: [
    {label: 'Ascending + descending', value: 'BOTH'},
    {label: 'Ascending only', value: 'ASCENDING'},
    {label: 'Descending only', value: 'DESCENDING'}
  ],
  value: 'BOTH',
  style: wide()
});
var orbitRow = fieldRow('Orbit pass', orbitSelect);
var customBox = ui.Textbox({placeholder: 'e.g. COPERNICUS/DEM/GLO30', style: wide()});
var customRow = fieldRow('Dataset ID', customBox);
var ignoreDatesCheck = ui.Checkbox({
  label: 'Ignore dates, mosaic every image over the AOI (for DEMs and other static tiles)',
  value: false, style: {margin: '4px 8px', fontSize: '12px'}
});
var dsNote = ui.Label('', S.small);
[sceneCloudRow, sceneCloudNote, csRow, csNote, orbitRow, customRow, ignoreDatesCheck, dsNote]
    .forEach(function(w) { side.add(w); });

// ---- 4.2 Area of interest -------------------------------------------------
side.add(ui.Label('2. Area of interest', S.section));
side.add(ui.Label('Draw on the map, or load a shapefile uploaded as a table asset.', S.muted));

var drawingTools = map.drawingTools();
drawingTools.setShown(false);
drawingTools.setLinked(false);
while (drawingTools.layers().length() > 0) {
  drawingTools.layers().remove(drawingTools.layers().get(0));
}
var drawLayer = ui.Map.GeometryLayer({geometries: null, name: 'Drawn AOI', color: 'FFD600'});
drawingTools.layers().add(drawLayer);

var aoi = null;
var aoiName = 'AOI';
var aoiKm2 = null;
var aoiDisplay = null;
var assetFc = null;
var assetValues = [];

function clearDrawn() {
  var geoms = drawLayer.geometries();
  while (geoms.length() > 0) geoms.remove(geoms.get(0));
}

function clearAssetDisplay() {
  if (aoiDisplay) map.layers().remove(aoiDisplay);
  aoiDisplay = null;
}

function startDraw(shape) {
  drawingTools.stop();
  clearDrawn();
  clearAssetDisplay();
  showAoiCheck.setValue(true);
  drawingTools.setShape(shape);
  drawingTools.draw();
  aoiInfo.setValue(shape === 'rectangle' ?
      'Click and drag on the map to draw a rectangle.' :
      'Click to add corners, click the first corner again to finish.');
}

function setAoi(geom, name, displayFc) {
  aoi = geom;
  aoiName = name;
  aoiKm2 = null;
  clearAssetDisplay();
  if (displayFc) {
    aoiDisplay = ui.Map.Layer(displayFc.style({color: 'FFD600', fillColor: 'FFD60022', width: 2}), {}, 'AOI',
        showAoiCheck.getValue());
    map.layers().add(aoiDisplay);
  }
  aoiInfo.setValue('Measuring the area...');
  ee.Dictionary({km2: geom.area(1).divide(1e6), c: geom.centroid(1).coordinates()})
    .evaluate(function(r, err) {
      if (err) {
        aoiInfo.setValue('Could not read the area: ' + err);
        return;
      }
      aoiKm2 = r.km2;
      var lon = r.c[0];
      var lat = r.c[1];
      var zone = Math.floor((lon + 180) / 6) + 1;
      crsBox.setValue('EPSG:' + ((lat >= 0 ? 32600 : 32700) + zone));
      aoiInfo.setValue(name + ': ' + fmt(r.km2, 2) + ' km2, centre ' + fmt(lat, 4) + ', ' + fmt(lon, 4) +
          ' (UTM ' + zone + (lat >= 0 ? 'N' : 'S') + ')');
    });
}

function onDrawDone() {
  drawingTools.stop();
  if (drawLayer.geometries().length() === 0) return;
  assetFc = null;
  show(fieldSelect, false);
  show(assetValueSelect, false);
  setAoi(drawLayer.toGeometry(), 'Drawn area', null);
}
drawingTools.onDraw(ui.util.debounce(onDrawDone, 300));
drawingTools.onEdit(ui.util.debounce(onDrawDone, 300));

side.add(ui.Panel([
  ui.Button({label: 'Rectangle', onClick: function() { startDraw('rectangle'); }}),
  ui.Button({label: 'Polygon', onClick: function() { startDraw('polygon'); }}),
  ui.Button({label: 'Clear', onClick: function() {
    drawingTools.stop();
    clearDrawn();
    clearAssetDisplay();
    aoi = null;
    aoiKm2 = null;
    assetFc = null;
    show(fieldSelect, false);
    show(assetValueSelect, false);
    aoiInfo.setValue('No area yet.');
  }})
], ui.Panel.Layout.flow('horizontal'), {margin: '0 4px'}));

var assetBox = ui.Textbox({placeholder: 'projects/your-project/assets/your_shapefile', style: wide()});
side.add(ui.Panel([
  assetBox,
  ui.Button({label: 'Load', onClick: loadAsset, style: {margin: '4px 8px 4px 0'}})
], ui.Panel.Layout.flow('horizontal'), {margin: '0'}));

var fieldSelect = ui.Select({placeholder: 'Pick features by field (optional)', style: wide(), onChange: onFieldChange});
var assetValueSelect = ui.Select({placeholder: 'Value', style: wide(), onChange: onAssetValueChange});
show(fieldSelect, false);
show(assetValueSelect, false);
side.add(fieldSelect);
side.add(assetValueSelect);
var aoiInfo = ui.Label('No area yet.', S.body);
side.add(aoiInfo);
var showAoiCheck = ui.Checkbox({
  label: 'Show AOI on map',
  value: true,
  style: {margin: '4px 8px', fontSize: '12px'},
  onChange: function(visible) {
    drawLayer.setShown(visible);
    if (aoiDisplay) aoiDisplay.setShown(visible);
  }
});
side.add(showAoiCheck);

var ALL_FEATURES = '(all features)';

function loadAsset() {
  var id = assetBox.getValue() ? assetBox.getValue().trim() : '';
  if (!id) {
    aoiInfo.setValue('Type the asset ID of your uploaded shapefile first.');
    return;
  }
  var fc = ee.FeatureCollection(id);
  aoiInfo.setValue('Loading asset...');
  ee.Dictionary({n: fc.size(), props: fc.first().propertyNames()}).evaluate(function(r, err) {
    if (err) {
      aoiInfo.setValue('Cannot load the asset (' + err + '). Check the ID and that it is a table you can read. ' +
          'For a published app, share the asset as public (Anyone can read).');
      return;
    }
    assetFc = fc;
    drawingTools.stop();
    clearDrawn();
    var props = r.props.filter(function(p) { return p.indexOf('system:') !== 0; }).sort();
    fieldSelect.items().reset([ALL_FEATURES].concat(props));
    fieldSelect.setValue(ALL_FEATURES, false);
    show(fieldSelect, props.length > 0);
    show(assetValueSelect, false);
    var shortName = id.split('/').pop();
    setAoi(fc.geometry(), shortName + ' (' + r.n + ' features)', fc);
    map.centerObject(fc);
  });
}

function onFieldChange(field) {
  if (!assetFc || !field) return;
  if (field === ALL_FEATURES) {
    show(assetValueSelect, false);
    setAoi(assetFc.geometry(), 'All features', assetFc);
    return;
  }
  assetValueSelect.items().reset([]);
  assetFc.aggregate_array(field).distinct().sort().slice(0, 1000).evaluate(function(vals, err) {
    if (err) {
      aoiInfo.setValue('Cannot read field ' + field + ': ' + err);
      return;
    }
    assetValues = vals;
    assetValueSelect.items().reset(vals.map(function(v) { return String(v); }));
    assetValueSelect.setPlaceholder('Pick a value of ' + field);
    show(assetValueSelect, true);
  });
}

function onAssetValueChange(label) {
  if (!assetFc || !label) return;
  var field = fieldSelect.getValue();
  var idx = assetValues.map(function(v) { return String(v); }).indexOf(label);
  if (idx < 0) return;
  var sub = assetFc.filter(ee.Filter.eq(field, assetValues[idx]));
  setAoi(sub.geometry(), field + ' = ' + label, sub);
  map.centerObject(sub);
}

// ---- 4.3 Time -------------------------------------------------------------
side.add(ui.Label('3. Time', S.section));
var startBox = ui.Textbox({value: DEFAULT_START, placeholder: 'YYYY-MM-DD', style: wide()});
var endBox = ui.Textbox({value: DEFAULT_END, placeholder: 'YYYY-MM-DD', style: wide()});
side.add(fieldRow('Start date', startBox));
side.add(fieldRow('End date', endBox));

var stepSelect = ui.Select({
  items: [
    {label: 'Single dates (clearest in AOI first)', value: 'date'},
    {label: 'Monthly', value: 'month'},
    {label: 'Quarterly', value: 'quarter'},
    {label: 'Yearly', value: 'year'}
  ],
  value: 'date',
  style: wide(),
  onChange: function() { updateTimeControls(); }
});
var stepRow = fieldRow('Time step', stepSelect);
var methodSelect = ui.Select({
  items: [
    {label: 'Median composite, clouds masked', value: 'median'},
    {label: 'Clearest single day in the period', value: 'clearest'}
  ],
  value: 'median',
  style: wide(),
  onChange: function() { updateTimeControls(); }
});
var methodRow = fieldRow('Per period', methodSelect);
var aoiCloudSlider = ui.Slider({min: 0, max: 100, value: 20, step: 1, style: wide()});
var aoiCloudRow = fieldRow('Max cloud in AOI %', aoiCloudSlider);
var coverageSlider = ui.Slider({min: 0, max: 100, value: 80, step: 5, style: wide()});
var coverageRow = fieldRow('Min AOI coverage %', coverageSlider);
var timeNote = ui.Label('', S.small);
[stepRow, methodRow, aoiCloudRow, coverageRow, timeNote].forEach(function(w) { side.add(w); });

function updateTimeControls() {
  var key = dsSelect.getValue();
  var annualOnly = key === 'ae';
  var step = annualOnly ? 'year' : stepSelect.getValue();
  var method = methodSelect.getValue();
  var hasCloud = DATASETS[key].kind === 'optical';
  show(stepRow, !annualOnly);
  show(methodRow, step !== 'date' && !annualOnly);
  var dayPicking = step === 'date' || method === 'clearest';
  show(aoiCloudRow, step === 'date' && hasCloud);
  show(coverageRow, step === 'date');
  show(maskCheck, hasCloud && dayPicking && !annualOnly);
  var note;
  if (annualOnly) note = 'AlphaEarth is an annual product, so the time step is fixed to yearly.';
  else if (step === 'date') note = 'Lists every acquisition day, ranked by how much of your AOI is clear. ' +
      'Use a range of up to about one year for a fast search.';
  else if (method === 'median') note = 'One cloud-free composite per period (median of all clear pixels).';
  else note = 'One real acquisition day per period: the day with the largest clear share of the AOI.';
  timeNote.setValue(note);
}

// ---- 4.4 Output -----------------------------------------------------------
side.add(ui.Label('4. Output', S.section));
var valuesSelect = ui.Select({
  items: [
    {label: 'Original values (smaller files)', value: 'raw'},
    {label: 'Reflectance 0-1 (float)', value: 'refl'}
  ],
  value: 'raw',
  style: wide()
});
var valuesRow = fieldRow('Pixel values', valuesSelect);
side.add(valuesRow);

var maskCheck = ui.Checkbox({label: 'Mask clouds in single-day images', value: true, style: {margin: '4px 8px', fontSize: '12px'}});
var clipCheck = ui.Checkbox({label: 'Clip to AOI (outside the AOI = no data)', value: true, style: {margin: '4px 8px', fontSize: '12px'}});
side.add(maskCheck);
side.add(clipCheck);

var scaleBox = ui.Textbox({style: wide()});
var crsBox = ui.Textbox({value: 'EPSG:4326', style: wide()});
var prefixBox = ui.Textbox({style: wide()});
var folderBox = ui.Textbox({value: 'GEE_Downloads', style: wide()});
side.add(fieldRow('Pixel size (m)', scaleBox));
side.add(fieldRow('CRS', crsBox));
side.add(ui.Label('Set to the UTM zone of your AOI automatically. Change it if you need another CRS.', S.small));
side.add(fieldRow('File prefix', prefixBox));
side.add(fieldRow('Drive folder', folderBox));

function onDatasetChange(key) {
  var ds = DATASETS[key];
  scaleBox.setValue(String(ds.scale));
  prefixBox.setValue(ds.prefix);
  var optical = ds.kind === 'optical';
  show(sceneCloudRow, optical);
  show(sceneCloudNote, optical);
  show(csRow, key === 's2');
  show(csNote, key === 's2');
  show(orbitRow, key === 's1');
  show(customRow, key === 'custom');
  show(ignoreDatesCheck, key === 'custom');
  show(valuesRow, optical);
  if (key === 'custom') {
    dsNote.setValue('Any public or shared Image or ImageCollection. A single Image ignores the time settings.');
  } else if (key === 'ae') {
    dsNote.setValue('64-dimensional embeddings per 10 m pixel per year. Values are float, about -1 to 1.');
  } else if (key === 's1') {
    dsNote.setValue('Backscatter in dB, VV and VH, Interferometric Wide mode. No cloud masking needed.');
  } else {
    dsNote.setValue('');
  }
  updateTimeControls();
  if (currentJob && currentJob.key !== key) {
    currentJob = null;
    results = [];
    lastPreview = null;
    previewToken++;
    clearPreviewLayers();
    resultsPanel.clear();
    show(batchPanel, false);
    setStatus('Dataset changed. Click Search to load new results.', false);
  }
  setDownloadOptions(key);
  setDisplayOptions(key, datasetBands(ds));
}

// Bands a dataset offers before any search: its own bands plus the indices for optical data.
function datasetBands(ds) {
  if (!ds.allBands) return [];
  return ds.kind === 'optical' ? ds.allBands.concat(INDEX_NAMES) : ds.allBands.slice();
}

// ---- 4.5 Run and results --------------------------------------------------
side.add(ui.Label('5. Search and export', S.section));
var searchButton = ui.Button({label: 'Search', onClick: function() { runSearch(); }, style: {stretch: 'horizontal', margin: '4px 8px'}});
side.add(searchButton);
var statusLabel = ui.Label('', S.body);
side.add(statusLabel);

// ---- 4.6 Map layers -------------------------------------------------------
var SUB = {fontSize: '12px', fontWeight: 'bold', color: C.green, margin: '8px 8px 2px 8px'};
var GROUP = {fontSize: '11px', color: C.muted, margin: '4px 8px 0 8px'};
var CHECK = {margin: '2px 6px', fontSize: '12px'};
side.add(ui.Label('Map layers', SUB));

function onLayersChange() {
  updateDisplayControls();
  renderPreview();
}

var compositeHead = ui.Label('Composites', GROUP);
var compositePanel = ui.Panel([], ui.Panel.Layout.flow('horizontal', true), {margin: '0 4px'});
var indexHead = ui.Label('Indices', GROUP);
var indexPanel = ui.Panel([], ui.Panel.Layout.flow('horizontal', true), {margin: '0 4px'});
side.add(compositeHead);
side.add(compositePanel);
side.add(indexHead);
side.add(indexPanel);

function channelSelect(placeholder) {
  return ui.Select({
    placeholder: placeholder,
    style: {stretch: 'horizontal', margin: '2px 4px'},
    onChange: function() { renderPreview(); }
  });
}
var customRgbCheck = ui.Checkbox({label: 'Custom RGB', value: false, style: CHECK, onChange: onLayersChange});
side.add(customRgbCheck);
var rSel = channelSelect('Red');
var gSel = channelSelect('Green');
var bSel = channelSelect('Blue');
var rgbRow = ui.Panel([
  ui.Label('R', {fontSize: '12px', color: '#c62828', fontWeight: 'bold', margin: '10px 0 0 8px'}), rSel,
  ui.Label('G', {fontSize: '12px', color: '#2e7d32', fontWeight: 'bold', margin: '10px 0 0 4px'}), gSel,
  ui.Label('B', {fontSize: '12px', color: '#1565c0', fontWeight: 'bold', margin: '10px 0 0 4px'}), bSel
], ui.Panel.Layout.flow('horizontal'), {margin: '0'});
side.add(rgbRow);

var singleCheck = ui.Checkbox({label: 'Single band with a palette', value: false, style: CHECK, onChange: onLayersChange});
side.add(singleCheck);
var singleSel = channelSelect('Band');
var paletteSel = ui.Select({
  items: Object.keys(PALETTES),
  value: 'Grayscale',
  style: {stretch: 'horizontal', margin: '2px 8px 2px 4px'},
  onChange: function() { renderPreview(); }
});
var singleRow = ui.Panel([singleSel, paletteSel], ui.Panel.Layout.flow('horizontal'), {margin: '0 4px'});
side.add(singleRow);

var stretchSelect = ui.Select({
  items: [
    {label: 'Auto stretch per layer (2-98% inside the AOI)', value: 'auto'},
    {label: 'Manual min / max (all layers)', value: 'manual'}
  ],
  value: 'auto',
  style: wide(),
  onChange: function() {
    updateDisplayControls();
    renderPreview();
  }
});
side.add(stretchSelect);
var minBox = ui.Textbox({placeholder: 'min', style: {stretch: 'horizontal', margin: '4px'}, onChange: function() { renderPreview(); }});
var maxBox = ui.Textbox({placeholder: 'max', style: {stretch: 'horizontal', margin: '4px 8px 4px 4px'}, onChange: function() { renderPreview(); }});
var manualRow = ui.Panel([
  ui.Label('Min', {fontSize: '12px', color: C.muted, margin: '10px 0 0 8px'}), minBox,
  ui.Label('Max', {fontSize: '12px', color: C.muted, margin: '10px 0 0 4px'}), maxBox
], ui.Panel.Layout.flow('horizontal'), {margin: '0'});
side.add(manualRow);
var LAYERS_TIP = 'Each ticked layer is added to the map, but only the top one is switched on so the map loads ' +
    'faster. Switch layers on and off in the Layers menu at the top right of the map.';
var displayInfo = ui.Label(LAYERS_TIP, S.small);
side.add(displayInfo);

// ---- 4.7 Download content -------------------------------------------------
side.add(ui.Label('Download content', SUB));
var DOWNLOAD_ITEMS = [
  {label: 'Ticked layers, one file per layer', value: 'layers'},
  {label: 'Composites only (ticked composites)', value: 'combo'},
  {label: 'Indices only (ticked indices)', value: 'index'},
  {label: 'All bands in one file', value: 'all'},
  {label: 'Custom bands in one file', value: 'custom'},
  {label: 'Ticked layers as 8-bit pictures', value: 'rgb8'}
];
var downloadSelect = ui.Select({
  items: DOWNLOAD_ITEMS,
  value: 'layers',
  style: wide(),
  onChange: function() { updateDownloadControls(); }
});
side.add(downloadSelect);
var customBandsBox = ui.Textbox({
  placeholder: 'e.g. 11,8,2 or 1,2,3,4,5 or B4,B8,NDVI',
  style: wide(),
  onChange: function() { updateFilesHint(); }
});
var customBandsRow = fieldRow('Bands', customBandsBox);
var customBandsNote = ui.Label('', S.small);
side.add(customBandsRow);
side.add(customBandsNote);
var filesHint = ui.Label('', S.small);
side.add(filesHint);

var DOWNLOAD_NOTES = {
  layers: 'Composites keep the pixel values set in step 4 (original values = smaller files); indices are float.',
  combo: 'One file per ticked composite, custom RGB or single band layer.',
  index: 'One float file per ticked index.',
  all: 'Every band of the dataset in one file.',
  custom: 'Band names or numbers separated by commas, in the order you want them in the file. Indices can be added by name.',
  rgb8: '8-bit RGB as shown on the map (1-255, 0 = no data). For maps and slides, not for analysis.'
};

// The Indices option only exists for optical data.
function setDownloadOptions(key) {
  var optical = DATASETS[key].kind === 'optical';
  var items = DOWNLOAD_ITEMS.filter(function(it) { return optical || it.value !== 'index'; });
  var prev = downloadSelect.getValue();
  downloadSelect.items().reset(items);
  var keep = items.some(function(it) { return it.value === prev; });
  downloadSelect.setValue(keep ? prev : 'layers', false);
  updateDownloadControls();
}

function updateDownloadControls() {
  var custom = downloadSelect.getValue() === 'custom';
  show(customBandsRow, custom);
  show(customBandsNote, custom);
  updateFilesHint();
}

var batchPanel = ui.Panel([
  ui.Button({label: 'Export all to Drive', onClick: function() { exportAll(); }}),
  ui.Button({label: 'Download all', onClick: function() { downloadAll(); }})
], ui.Panel.Layout.flow('horizontal'), {margin: '0 4px', shown: false});
side.add(batchPanel);
var resultsPanel = ui.Panel();
side.add(resultsPanel);

function setStatus(text, isError) {
  statusLabel.setValue(text);
  statusLabel.style().set('color', isError ? C.error : C.text);
}

// ===========================================================================
// 5. SEARCH
// ===========================================================================
var currentJob = null;
var results = [];

function makeJob() {
  var key = dsSelect.getValue();
  var ds = DATASETS[key];
  if (!aoi) return setStatus('Draw an area or load an asset first.', true);
  if (aoiKm2 === null) return setStatus('Still measuring the area, try again in a moment.', true);
  var start = parseDate((startBox.getValue() || '').trim());
  var end = parseDate((endBox.getValue() || '').trim());
  if (!start || !end) return setStatus('Dates must be YYYY-MM-DD.', true);
  if (end < start) return setStatus('End date is before the start date.', true);
  var scale = Number(scaleBox.getValue());
  if (!(scale > 0)) return setStatus('Pixel size must be a positive number of metres.', true);
  var crs = (crsBox.getValue() || '').trim();
  if (!/^EPSG:\d+$/i.test(crs)) return setStatus('CRS must look like EPSG:32750 or EPSG:4326.', true);
  // Every band is loaded; each download picks the bands it needs (see Download content).
  var bands = ds.allBands ? ds.allBands.slice() : null;
  var customId = (customBox.getValue() || '').trim();
  if (key === 'custom' && !customId) return setStatus('Type the dataset ID.', true);

  var indices = ds.kind === 'optical' ? INDEX_NAMES.slice() : [];
  var reflectance = ds.kind === 'optical' && valuesSelect.getValue() === 'refl';
  var step = key === 'ae' ? 'year' : stepSelect.getValue();
  var endExclusive = addDays(end, 1);
  if (step === 'date' && (endExclusive - start) / 86400000 > MAX_DATE_RANGE_DAYS) {
    return setStatus('For single dates use a range of up to 2 years, or switch to monthly.', true);
  }
  return {
    key: key, ds: ds, aoi: aoi, aoiName: aoiName,
    startDate: start, endDate: endExclusive, start: ymd(start), end: ymd(endExclusive),
    step: step, method: key === 'ae' ? 'median' : methodSelect.getValue(),
    sceneMax: sceneCloudSlider.getValue(), csThreshold: csSlider.getValue(), orbit: orbitSelect.getValue(),
    maxAoiCloud: ds.kind === 'optical' ? aoiCloudSlider.getValue() : 100, minCoverage: coverageSlider.getValue(),
    bands: bands, indices: indices, reflectance: reflectance,
    bandsType: ds.kind === 'optical' && !reflectance ? 'uint16' : 'float',
    maskOutput: ds.kind === 'optical' && maskCheck.getValue(), clip: clipCheck.getValue(),
    scale: scale, crs: crs.toUpperCase(), statScale: Math.max(scale, Math.sqrt(aoiKm2 * 1e6 / STAT_PIXELS)),
    prefix: safeName((prefixBox.getValue() || ds.prefix).trim()), folder: (folderBox.getValue() || 'GEE_Downloads').trim(),
    customId: customId, isStatic: false, ignoreDates: key === 'custom' && ignoreDatesCheck.getValue()
  };
}

function runSearch() {
  var job = makeJob();
  if (!job) return;
  currentJob = job;
  results = [];
  resultsPanel.clear();
  show(batchPanel, false);
  setStatus('Searching...');
  if (job.key !== 'custom') {
    startJob(job);
    return;
  }
  ee.data.getAsset(job.customId, function(info, err) {
    if (err || !info) {
      setStatus('Cannot open ' + job.customId + ': ' + (err || 'not found'), true);
      return;
    }
    var type = String(info.type).toUpperCase().replace(/_/g, '');
    if (type === 'IMAGE') job.isStatic = true;
    else if (type !== 'IMAGECOLLECTION') {
      setStatus(job.customId + ' is a ' + info.type + ', not an image or image collection.', true);
      return;
    }
    startJob(job);
  });
}

function startJob(job) {
  if (job.isStatic) {
    job.col = ee.ImageCollection([prepImage(job, ee.Image(job.customId))]);
    showResults(job, [{
      title: job.customId, tag: 'image',
      info: 'Single image, the time settings are ignored.', image: job.col.first()
    }], 'Static image ready.');
    return;
  }
  job.col = loadCollection(job);
  job.searchCol = loadCollection(job, true);
  if (job.ignoreDates) {
    job.col.size().evaluate(function(n, err) {
      if (job !== currentJob) return;
      if (err) return setStatus(searchError(err), true);
      if (!n) return setStatus('No images of ' + job.customId + ' over this area.', true);
      showResults(job, [{
        title: job.customId, tag: 'mosaic',
        info: n + ' images over the AOI, mosaicked, dates ignored.', image: compositeOf(job, job.col)
      }], 'Mosaic ready.');
    });
    return;
  }
  if (job.step === 'date') searchDates(job);
  else searchPeriods(job);
}

// Earth Engine's limits for on-screen requests are much lower than for export tasks.
function searchError(err) {
  var heavy = /memory limit|timed out|too many concurrent|capacity/i.test(String(err));
  return 'Search failed: ' + err + (heavy ?
      ' Earth Engine was busy or the search was too heavy. Click Search again; if it fails again, shorten ' +
      'the date range, use a smaller AOI, or switch the time step to month or quarter.' : '');
}

// Evaluates the requests a few at a time (SEARCH_PARALLEL) and retries each failed one once: Earth
// Engine sometimes refuses a request when its servers are busy. done(values) on success, or
// done(null, error) with the first error that survived its retry.
function evaluateParts(job, objects, done) {
  var total = objects.length;
  var values = [];
  var next = 0;
  var finished = 0;
  var stopped = false;
  var launch = function(i, retried) {
    objects[i].evaluate(function(value, err) {
      if (stopped || job !== currentJob) return;
      if (err) {
        if (!retried) return launch(i, true);
        stopped = true;
        return done(null, err);
      }
      values[i] = value;
      finished++;
      if (finished === total) return done(values);
      if (total > 1) setStatus('Searching... ' + finished + ' of ' + total + ' parts done.');
      if (next < total) launch(next++, false);
    });
  };
  if (!total) return done([]);
  while (next < Math.min(SEARCH_PARALLEL, total)) launch(next++, false);
}

// Every acquisition day in the date range with its AOI cloud and coverage. The range is measured in
// parts of SEARCH_PART_DAYS: one request for a whole year took about 2 minutes and could run out of
// Earth Engine memory, while parts of 2 months finish in seconds each and run side by side.
function dailyRows(job, done) {
  var parts = [];
  for (var a = job.startDate; a < job.endDate; a = addDays(a, SEARCH_PART_DAYS)) {
    var b = addDays(a, SEARCH_PART_DAYS);
    if (b > job.endDate) b = job.endDate;
    parts.push(dailyWithStats(job, job.searchCol.filterDate(ymd(a), ymd(b)))
        .reduceColumns(ee.Reducer.toList(5), ['date', 'clr', 'cov', 'n_scenes', 'scene_cloud'])
        .get('list'));
  }
  evaluateParts(job, parts, function(lists, err) {
    if (err) return done(null, err);
    var rows = [];
    lists.forEach(function(list) { rows = rows.concat(list || []); });
    done(rows.map(function(r) {
      var clr = r[1] || 0;
      var cov = r[2] || 0;
      return {
        date: r[0], clr: clr, cov: cov, covPct: cov * 100, n: r[3], sceneCloud: r[4],
        cloudPct: cov > 0 ? (1 - clr / cov) * 100 : 100
      };
    }));
  });
}

function searchDates(job) {
  dailyRows(job, function(all, err) {
    if (err) {
      setStatus(searchError(err), true);
      return;
    }
    if (all.length === 0) {
      setStatus('No images found for this area and date range. Try a wider range or a higher scene cloud limit.', true);
      return;
    }
    var passed = all.filter(function(o) {
      return o.covPct >= job.minCoverage && o.cloudPct <= job.maxAoiCloud;
    });
    passed.sort(function(a, b) { return b.clr - a.clr || (a.date < b.date ? -1 : 1); });
    if (passed.length === 0) {
      all.sort(function(a, b) { return b.clr - a.clr; });
      var best = all[0];
      setStatus('Found ' + all.length + ' days but none passed your filters. Best day: ' + best.date +
          ' (AOI cloud ' + fmt(best.cloudPct, 1) + '%, coverage ' + fmt(best.covPct, 0) +
          '%). Raise the AOI cloud limit or lower the coverage limit.', true);
      return;
    }
    var items = passed.slice(0, MAX_ROWS).map(function(o) {
      var parts = [];
      if (job.ds.kind === 'optical') parts.push('AOI cloud ' + fmt(o.cloudPct, 1) + '%');
      parts.push('AOI coverage ' + fmt(o.covPct, 0) + '%');
      parts.push(o.n + (o.n > 1 ? ' scenes' : ' scene'));
      if (o.sceneCloud >= 0) parts.push('scene cloud ' + fmt(o.sceneCloud, 0) + '%');
      return {title: o.date, tag: o.date, info: parts.join(' | '), image: dailyImage(job, o.date),
          clouds: cloudsOf(job, o.date)};
    });
    showResults(job, items, all.length + ' days found, ' + passed.length + ' passed the filters' +
        (passed.length > MAX_ROWS ? ' (showing the best ' + MAX_ROWS + ')' : '') + '. Clearest first.');
  });
}

// Composite method: scene count and AOI coverage of one period (one request per period).
function periodInfo(job, p) {
  var sub = job.searchCol.filterDate(p.start, p.end);
  var n = sub.size();
  var cov = ee.Algorithms.If(n.gt(0), aoiStats(job, compositeOf(job, sub)).get('cov'), 0);
  return ee.Dictionary({n: n, cov: cov});
}

// Clearest-day method: picked from the day list, so a period costs no extra request.
function clearestIn(days, p) {
  var best = null;
  var n = 0;
  days.forEach(function(d) {
    if (d.date < p.start || d.date >= p.end) return;
    n += d.n;
    if (!best || d.clr > best.clr) best = d;
  });
  return best ? {n: n, best: {date: best.date, clr: best.clr, cov: best.cov}} : {n: 0};
}

function searchPeriods(job) {
  var periods = buildPeriods(job.step, job.startDate, job.endDate);
  if (periods.length > MAX_PERIODS) {
    setStatus('That is more than ' + MAX_PERIODS + ' periods. Shorten the date range.', true);
    return;
  }
  var show = function(infos, err) {
    if (err) {
      setStatus(searchError(err), true);
      return;
    }
    showPeriods(job, periods, infos);
  };
  if (job.method === 'clearest') {
    dailyRows(job, function(days, err) {
      show(err ? null : periods.map(function(p) { return clearestIn(days, p); }), err);
    });
  } else {
    evaluateParts(job, periods.map(function(p) { return periodInfo(job, p); }), show);
  }
}

function showPeriods(job, periods, infos) {
  var items = [];
  var empty = 0;
  periods.forEach(function(p, i) {
    var r = infos[i];
    if (!r || !r.n) {
      empty++;
      items.push({title: p.label, tag: p.label, info: 'No images in this period.', image: null});
      return;
    }
    if (job.method === 'clearest') {
      var b = r.best;
      var cloud = b.cov > 0 ? (1 - b.clr / b.cov) * 100 : 100;
      var info = 'Clearest day ' + b.date + ' | ' +
          (job.ds.kind === 'optical' ? 'AOI cloud ' + fmt(cloud, 1) + '% | ' : '') +
          'AOI coverage ' + fmt(b.cov * 100, 0) + '% | ' + r.n + ' scenes in period';
      items.push({title: p.label, tag: p.label + '_' + b.date, info: info, image: dailyImage(job, b.date),
          clouds: cloudsOf(job, b.date)});
    } else {
      var verb = job.ds.kind === 'embedding' ? 'mosaic' : 'composite';
      items.push({
        title: p.label, tag: p.label,
        info: r.n + ' images | ' + verb + ' fills ' + fmt((r.cov || 0) * 100, 1) + '% of the AOI',
        image: compositeOf(job, loadCollection(job, false, p.start, p.end))
      });
    }
  });
  showResults(job, items, periods.length + (periods.length === 1 ? ' period' : ' periods') +
      (empty ? ', ' + empty + ' without images' : '') + '.');
}

// ===========================================================================
// 6. RESULTS, PREVIEW, EXPORT, DOWNLOAD
// ===========================================================================
function showResults(job, items, message) {
  results = items;
  setStatus(message, false);
  resultsPanel.clear();
  items.forEach(function(item) { resultsPanel.add(resultRow(job, item)); });
  show(batchPanel, items.filter(function(i) { return i.image; }).length > 1);
  var first = null;
  for (var i = 0; i < items.length && !first; i++) {
    if (items[i].image) first = items[i];
  }
  if (!first) return;
  if (job.bands) {
    setDisplayOptions(job.key, job.bands.concat(job.indices));
    showPreview(job, first);
    return;
  }
  exportBandNames(first.image).evaluate(function(names, err) {
    if (job !== currentJob) return;
    if (!err && names && names.length) job.knownBands = names;   // real band names for the file names
    setDisplayOptions(job.key, err || !names ? [] : names);
    showPreview(job, first);
  });
}

// ---- Map layers -----------------------------------------------------------
var displayBands = [];
var displayKey = null;
var lastPreview = null;
var previewToken = 0;
var viewChecks = [];   // [{value, check}]: the dataset's composites and indices

function addViewCheck(panel, value, label, checked) {
  var check = ui.Checkbox({label: label, value: checked, style: CHECK, onChange: onLayersChange});
  viewChecks.push({value: value, check: check});
  panel.add(check);
}

// Fills the layer list. Ticks are kept while the dataset stays the same.
function setDisplayOptions(key, included) {
  var ds = DATASETS[key];
  var sameDataset = key === displayKey;
  displayKey = key;
  if (!sameDataset) {
    viewChecks = [];
    compositePanel.clear();
    indexPanel.clear();
    ds.composites.forEach(function(c, i) {
      addViewCheck(compositePanel, 'preset_' + i, c[0] + ' (' + c[1].map(shortBand).join(', ') + ')', i === 0);
    });
    if (ds.kind === 'optical') {
      INDEX_NAMES.forEach(function(n) { addViewCheck(indexPanel, 'idx_' + n, n, false); });
    }
    show(compositeHead, ds.composites.length > 0);
    show(compositePanel, ds.composites.length > 0);
    show(indexHead, ds.kind === 'optical');
    show(indexPanel, ds.kind === 'optical');
    customRgbCheck.setValue(false, false);
    singleCheck.setValue(false, false);
  }

  var old = sameDataset ? {r: rSel.getValue(), g: gSel.getValue(), b: bSel.getValue(), s: singleSel.getValue()} : {};
  var first = ds.composites.length ? ds.composites[0][1] : [];
  displayBands = included.slice();
  [rSel, gSel, bSel, singleSel].forEach(function(s) { s.items().reset(displayBands); });
  if (displayBands.length) {
    var pick = function(previous, preferred, i) {
      if (displayBands.indexOf(previous) >= 0) return previous;
      if (displayBands.indexOf(preferred) >= 0) return preferred;
      return displayBands[Math.max(0, Math.min(i, displayBands.length - 1))];
    };
    rSel.setValue(pick(old.r, first[0], 2), false);
    gSel.setValue(pick(old.g, first[1], 1), false);
    bSel.setValue(pick(old.b, first[2], 0), false);
    singleSel.setValue(pick(old.s, ds.idx ? ds.idx.nir : null, 0), false);
  }
  show(customRgbCheck, displayBands.length > 0);
  show(singleCheck, displayBands.length > 0);
  // Datasets without ready-made composites start with a custom RGB or a single band.
  if (!ds.composites.length && displayBands.length && !checkedViews().length) {
    if (displayBands.length >= 3) customRgbCheck.setValue(true, false);
    else singleCheck.setValue(true, false);
  }
  customBandsNote.setValue(displayBands.length ?
      'Available: ' + listText(displayBands) + '. Numbers work too: 11,8,2 = B11, B8, B2.' :
      'Type the band names of the dataset, separated by commas.');
  updateDisplayControls();
}

function checkedViews() {
  var out = viewChecks.filter(function(v) { return v.check.getValue(); }).map(function(v) { return v.value; });
  if (displayBands.length && customRgbCheck.getValue()) out.push('custom_rgb');
  if (displayBands.length && singleCheck.getValue()) out.push('single');
  return out;
}

function updateDisplayControls() {
  show(rgbRow, displayBands.length > 0 && customRgbCheck.getValue());
  show(singleRow, displayBands.length > 0 && singleCheck.getValue());
  show(manualRow, stretchSelect.getValue() === 'manual');
  updateFilesHint();
}

// One ticked layer: bands = what the map shows (p_* reflectance for ready-made composites),
// src = what a download of that layer writes (the dataset bands, in the pixel values set in step 4).
function specFor(job, v) {
  if (v.indexOf('preset_') === 0) {
    var c = job.ds.composites[Number(v.slice(7))];
    if (!c) return null;
    // A name made only of band names (e.g. 'VV, VH, VV-VH') would repeat the bands, so skip it.
    var known = (job.ds.allBands || []).concat(c[1]);
    var onlyBands = String(c[0]).split(/[^A-Za-z0-9]+/).filter(function(t) { return t; })
        .every(function(t) { return known.indexOf(t) >= 0; });
    var named = onlyBands ? '' : camel(c[0]) + '_';
    var src = c[1].map(function(b) { return job.bands && job.bands.indexOf(b) >= 0 ? b : PREVIEW_PREFIX + b; });
    // True colour gets one min/max for all three bands (see linkStretch); false colour composites keep
    // a stretch per band, which gives them their usual contrast.
    return {kind: 'preset', bands: withPrefix(c[1]), src: src, label: c[0], fileLabel: named + bandsLabel(c[1]),
            linked: c[0] === 'True colour'};
  }
  if (v.indexOf('idx_') === 0) {
    var n = v.slice(4);
    return job.indices.indexOf(n) >= 0 ?
        {kind: 'index', bands: [n], src: [n], palette: PALETTES[INDEX_PALETTE[n]], label: n, fileLabel: n} : null;
  }
  if (v === 'custom_rgb') {
    var b = [rSel.getValue(), gSel.getValue(), bSel.getValue()];
    return b[0] && b[1] && b[2] ?
        {kind: 'rgb', bands: b, src: b, label: 'RGB ' + b.join(', '), fileLabel: 'RGB_' + bandsLabel(b)} : null;
  }
  if (v === 'single') {
    var s = singleSel.getValue();
    var pal = paletteSel.getValue();
    return s ? {kind: 'single', bands: [s], src: [s], palette: PALETTES[pal] || PALETTES.Grayscale, paletteName: pal,
                label: s, fileLabel: shortBand(s)} : null;
  }
  return null;
}

function displaySpecs(job) {
  return checkedViews().map(function(v) { return specFor(job, v); }).filter(function(s) { return s; });
}

// The files one result will produce under the current Download content choice: {defs} or {error}.
function productDefs(job) {
  var mode = downloadSelect.getValue() || 'layers';
  if (mode === 'all') {
    var known = job.bands || job.knownBands;
    return {defs: [{kind: 'bands', suffix: known ? bandsLabel(known) : 'AllBands', type: job.bandsType}]};
  }
  if (mode === 'custom') {
    var parsed = parseCustomBands(job, customBandsBox.getValue());
    if (parsed.error) return parsed;
    return {defs: [{kind: 'custom', bands: parsed.bands, suffix: bandsLabel(parsed.bands), type: typeOf(job, parsed.bands)}]};
  }
  var specs = displaySpecs(job).filter(function(s) {
    if (mode === 'combo') return s.kind !== 'index';
    if (mode === 'index') return s.kind === 'index';
    return true;
  });
  if (!specs.length) {
    return {error: mode === 'index' ? 'Tick at least one index under Map layers (NDVI, NDWI, NDMI or NBR).' :
        mode === 'combo' ? 'Tick at least one composite, custom RGB or single band under Map layers.' :
        'Tick at least one layer under Map layers.'};
  }
  return {defs: specs.map(function(s) {
    if (mode === 'rgb8') {
      var pal = s.kind === 'single' ? '_' + camel(s.paletteName) : '';
      return {kind: 'rgb8', spec: s, suffix: s.fileLabel + pal + '_RGB8bit', type: 'uint8'};
    }
    if (s.kind === 'index') return {kind: 'index', name: s.src[0], suffix: s.fileLabel, type: 'float'};
    return {kind: 'combo', bands: s.src, suffix: s.fileLabel, type: typeOf(job, s.src)};
  })};
}

// productDefs plus the checks that only matter when the files are made.
function productPlan(job) {
  var plan = productDefs(job);
  if (plan.error) return plan;
  var needsStretch = plan.defs.some(function(d) { return d.kind === 'rgb8'; });
  if (needsStretch && stretchSelect.getValue() === 'manual') {
    var lo = Number(minBox.getValue());
    var hi = Number(maxBox.getValue());
    if (!(minBox.getValue() || '').trim() || !(maxBox.getValue() || '').trim() || isNaN(lo) || isNaN(hi) || hi <= lo) {
      return {error: 'Type a valid manual min and max first (max larger than min).'};
    }
  }
  return plan;
}

function updateFilesHint() {
  var mode = downloadSelect.getValue() || 'layers';
  if (!currentJob) {
    filesHint.setValue(DOWNLOAD_NOTES[mode]);
    return;
  }
  var plan = productDefs(currentJob);
  if (plan.error) {
    filesHint.setValue(plan.error);
    return;
  }
  var when = currentJob.step === 'date' ? 'DATE' : 'PERIOD';
  var names = plan.defs.map(function(d) {
    return safeName(currentJob.prefix + '_' + when + '_' + d.suffix) + '.tif (' + d.type + ')';
  });
  filesHint.setValue((plan.defs.length > 1 ? plan.defs.length + ' files per result: ' : 'File per result: ') +
      names.join(', ') + '. ' + DOWNLOAD_NOTES[mode]);
}

function shortNum(x) {
  var ax = Math.abs(x);
  return ax >= 100 ? x.toFixed(0) : ax >= 1 ? x.toFixed(2) : x.toFixed(3);
}

function showPreview(job, item) {
  lastPreview = {job: job, item: item};
  renderPreview();
}

// Draws every ticked layer of the previewed result. The auto stretch of all layers comes back in one request.
function renderPreview() {
  updateFilesHint();
  if (!lastPreview) return;
  var job = lastPreview.job;
  var item = lastPreview.item;
  var specs = displaySpecs(job);
  var token = ++previewToken;
  clearPreviewLayers();
  if (!specs.length) {
    displayInfo.setValue('Tick at least one layer to show it on the map.');
    return;
  }
  var src = job.clip ? item.image.clip(job.aoi) : item.image;
  var views = specs.map(function(spec) { return viewOf(src, spec); });
  var tip = specs.length > 1 ? ' ' + LAYERS_TIP : '';
  // Only the top layer is switched on: every layer that is on loads its own tiles, and many tiles
  // at once make Earth Engine refuse some of them ("memory capacity exceeded").
  var shownAt = specs.length - 1;
  if (item.clouds) {
    addPreviewLayer(ui.Map.Layer(job.clip ? item.clouds.clip(job.aoi) : item.clouds,
        {palette: [CLOUD_GREY]}, item.title + ' | Clouds (masked)'));
  }

  if (stretchSelect.getValue() === 'manual') {
    var minText = (minBox.getValue() || '').trim();
    var maxText = (maxBox.getValue() || '').trim();
    var lo = Number(minText);
    var hi = Number(maxText);
    if (!minText || !maxText || isNaN(lo) || isNaN(hi) || hi <= lo) {
      displayInfo.setValue('Type a min and a max (max must be larger than min).');
      return;
    }
    specs.forEach(function(spec, i) {
      var manualVis = {min: lo, max: hi};
      if (spec.palette) manualVis.palette = spec.palette;
      addPreviewLayer(ui.Map.Layer(views[i], manualVis, item.title + ' | ' + spec.label, i === shownAt));
    });
    displayInfo.setValue('Manual stretch ' + lo + ' to ' + hi + ' on ' +
        specs.map(function(s) { return s.label; }).join(', ') + '.' + tip);
    return;
  }

  displayInfo.setValue('Computing the stretch...');
  ee.List(views.map(function(view) {
    return view.reduceRegion({
      reducer: ee.Reducer.percentile([2, 98]), geometry: job.aoi, scale: job.statScale, bestEffort: true, maxPixels: 1e8
    });
  })).evaluate(function(stats, err) {
    if (token !== previewToken) return;
    if (err) {
      displayInfo.setValue('Could not compute the stretch: ' + err);
      return;
    }
    var parts = [];
    var firstRange = null;
    specs.forEach(function(spec, i) {
      var p = stats ? stats[i] : null;
      var names = spec.palette ? ['v'] : ['r', 'g', 'b'];
      var mins = [];
      var maxs = [];
      names.forEach(function(n) {
        var lo2 = p ? p[n + '_p2'] : null;
        var hi2 = p ? p[n + '_p98'] : null;
        lo2 = lo2 === null || lo2 === undefined || isNaN(lo2) ? 0 : lo2;
        hi2 = hi2 === null || hi2 === undefined || isNaN(hi2) ? 1 : hi2;
        if (hi2 <= lo2) hi2 = lo2 + (Math.abs(lo2) > 1 ? 1 : 0.001);
        mins.push(lo2);
        maxs.push(hi2);
      });
      // True colour: one range for the three bands. A stretch per band would lift each band by a
      // different amount and turn dark vegetation purple.
      if (spec.linked) {
        var low = Math.min.apply(null, mins);
        var high = Math.max.apply(null, maxs);
        mins = [low, low, low];
        maxs = [high, high, high];
      }
      var vis = spec.palette ? {min: mins[0], max: maxs[0], palette: spec.palette} : {min: mins, max: maxs};
      addPreviewLayer(ui.Map.Layer(views[i], vis, item.title + ' | ' + spec.label, i === shownAt));
      var range = [Math.min.apply(null, mins), Math.max.apply(null, maxs)];
      if (!firstRange) firstRange = range;
      parts.push(spec.label + ' ' + shortNum(range[0]) + ' to ' + shortNum(range[1]));
    });
    displayInfo.setValue('Auto stretch: ' + parts.join(' | ') + '.' + tip);
    if (firstRange && !(minBox.getValue() || '').trim() && !(maxBox.getValue() || '').trim()) {
      minBox.setValue(shortNum(firstRange[0]), false);
      maxBox.setValue(shortNum(firstRange[1]), false);
    }
  });
}

function resultRow(job, item) {
  item.links = ui.Panel([], ui.Panel.Layout.flow('vertical'), {margin: '0 4px'});
  var widgets = [
    ui.Label(item.title, {fontSize: '13px', fontWeight: 'bold', margin: '4px 8px 0 8px'}),
    ui.Label(item.info, S.small)
  ];
  if (item.image) {
    widgets.push(ui.Panel([
      ui.Button({label: 'Preview', onClick: function() { showPreview(job, item); }}),
      ui.Button({label: 'To Drive', onClick: function() { exportToDrive(job, item); }}),
      ui.Button({label: 'Download', onClick: function() { downloadLinks(job, item); }})
    ], ui.Panel.Layout.flow('horizontal'), {margin: '0 4px'}));
    widgets.push(item.links);
  }
  return ui.Panel(widgets, ui.Panel.Layout.flow('vertical'),
      {border: '1px solid ' + C.border, margin: '4px 8px', padding: '2px'});
}

function fileBase(job, item) {
  return safeName(job.prefix + '_' + item.tag);
}

// Returns the number of tasks created (0 when exports are not available).
function exportToDrive(job, item) {
  var plan = productPlan(job);
  if (plan.error) {
    item.links.add(ui.Label(plan.error, S.error));
    return 0;
  }
  var defs = plan.defs;
  var created = 0;
  for (var k = 0; k < defs.length; k++) {
    var def = defs[k];
    var name = safeName(fileBase(job, item) + '_' + def.suffix);
    try {
      Export.image.toDrive({
        image: productImage(job, item.image, def, true),
        description: name,
        folder: job.folder,
        fileNamePrefix: name,
        region: job.aoi,
        scale: job.scale,
        crs: job.crs,
        maxPixels: 1e13,
        fileFormat: 'GeoTIFF',
        formatOptions: {cloudOptimized: true, noData: noDataFor(def.type, true)}
      });
      created++;
      item.links.add(ui.Label('Task ' + name + ' (' + def.type + ') created. Open the Tasks tab and click RUN.',
          {fontSize: '11px', color: C.ok, margin: '2px 8px'}));
    } catch (e) {
      item.links.add(ui.Label('Drive export only works when this script runs in the Code Editor. Use Download here.',
          {fontSize: '11px', color: C.error, margin: '2px 8px'}));
      break;
    }
  }
  return created;
}

// Direct download: every file of the result gets its own block of tile links.
// Download requests (band names, tile checks, tile links) wait in one queue and go out a few at a time.
// Sent all at once (4 files x 12 links plus the map tiles), Earth Engine answered some of them with
// "An internal error has occurred" or "memory capacity exceeded", while the same requests one by one
// all worked. A request that fails is sent once more before its error is shown; a size refusal is not
// retried (downloadProduct makes smaller tiles instead).
var DOWNLOAD_PARALLEL = 4;
var requestQueue = [];
var requestsRunning = 0;

function queued(send, callback) {
  requestQueue.push({send: send, callback: callback, retried: false});
  pumpRequests();
}

function pumpRequests() {
  while (requestsRunning < DOWNLOAD_PARALLEL && requestQueue.length) {
    runRequest(requestQueue.shift());
  }
}

function runRequest(task) {
  requestsRunning++;
  task.send(function(value, err) {
    requestsRunning--;
    if (err && !task.retried && !/Total request size/.test(String(err))) {
      task.retried = true;
      requestQueue.push(task);
    } else {
      task.callback(value, err);
    }
    pumpRequests();
  });
}

function downloadLinks(job, item) {
  var plan = productPlan(job);
  item.links.clear();
  if (plan.error) {
    item.links.add(ui.Label(plan.error, S.error));
    return;
  }
  plan.defs.forEach(function(def) {
    var box = ui.Panel([], ui.Panel.Layout.flow('vertical'), {margin: '2px 0'});
    item.links.add(box);
    downloadProduct(job, item, def, box);
  });
}

// Splits the AOI into a pixel-aligned grid of tiles under the size limit and lists one link per tile.
// Earth Engine counts more than the data itself (a 3-band uint16 tile was counted at 9 bytes per pixel,
// not 6), so the first estimate adds 1 byte per band. If a tile is still refused, the size Earth Engine
// reports gives the real bytes per pixel and the whole file is split again with smaller tiles (once).
function downloadProduct(job, item, def, box, measuredBpp) {
  var img = productImage(job, item.image, def);
  var base = safeName(fileBase(job, item) + '_' + def.suffix);
  var bytesPerValue = bytesPer(def.type);
  var geographic = job.crs === 'EPSG:4326';
  var px = geographic ? job.scale / 111319.49 : job.scale;
  var attempt = {stale: false};
  var refused = function(err, t) {
    var m = /Total request size \((\d+) bytes\)/.exec(String(err));
    if (!m || measuredBpp || attempt.stale) return false;
    attempt.stale = true;
    box.clear();
    downloadProduct(job, item, def, box, Number(m[1]) / (t.w * t.h));
    return true;
  };
  box.add(ui.Label(base + (measuredBpp ? ': tiles were too large for Earth Engine, making smaller ones...' :
      ': preparing links...'), S.small));

  var info = ee.Dictionary({
    nb: img.bandNames().size(),
    box: job.aoi.bounds(1, ee.Projection(job.crs)).coordinates(),
    names: img.bandNames()
  });
  queued(function(cb) { info.evaluate(cb); }, function(r, err) {
    if (err) {
      box.clear();
      box.add(ui.Label(base + ': could not prepare the download: ' + err, S.error));
      return;
    }
    var ring = r.box[0];
    var xs = ring.map(function(c) { return c[0]; });
    var ys = ring.map(function(c) { return c[1]; });
    var xmin = Math.floor(Math.min.apply(null, xs) / px) * px;
    var ymax = Math.ceil(Math.max.apply(null, ys) / px) * px;
    var width = Math.max(1, Math.ceil((Math.max.apply(null, xs) - xmin) / px));
    var height = Math.max(1, Math.ceil((ymax - Math.min.apply(null, ys)) / px));
    var bpp = measuredBpp || r.nb * (bytesPerValue + 1);
    var side = Math.floor(Math.sqrt(MAX_DOWNLOAD_BYTES / bpp));
    // Multiples of 256 px line the tiles up with the 256 px blocks of the joined file.
    side = side >= 256 ? Math.min(Math.floor(side / 256) * 256, 16384) : Math.max(64, side);
    var nx = Math.ceil(width / side);
    var ny = Math.ceil(height / side);
    if (nx * ny > MAX_TILES) {
      box.clear();
      box.add(ui.Label(base + ': too big for direct download (' + nx * ny + ' tiles, ' + width + ' x ' + height +
          ' px, ' + r.nb + ' bands). Use To Drive, fewer bands, or a larger pixel size.', S.error));
      return;
    }
    var tiles = [];
    for (var j = 0; j < ny; j++) {
      for (var i = 0; i < nx; i++) {
        var w = Math.min(side, width - i * side);
        var h = Math.min(side, height - j * side);
        var x0 = xmin + i * side * px;
        var y0 = ymax - j * side * px;
        tiles.push({x0: x0, y0: y0, w: w, h: h, col: i * side, row: j * side});
      }
    }
    var checks = ee.List(tiles.map(function(t) {
      return ee.Geometry.Rectangle([t.x0, t.y0 - t.h * px, t.x0 + t.w * px, t.y0], job.crs, false)
          .intersects(job.aoi, 1);
    }));
    queued(function(cb) { checks.evaluate(cb); }, function(flags, err2) {
      box.clear();
      if (err2) {
        box.add(ui.Label(base + ': could not prepare the download: ' + err2, S.error));
        return;
      }
      var keep = tiles.filter(function(t, k) { return flags[k]; });
      var mb = width * height * r.nb * bytesPerValue / 1e6;
      box.add(ui.Label(base, {fontSize: '12px', fontWeight: 'bold', margin: '4px 8px 0 8px'}));
      box.add(ui.Label(r.nb + (r.nb > 1 ? ' bands, ' : ' band, ') + def.type + ', ' + width + ' x ' + height +
          ' px, about ' + fmt(mb, 0) + ' MB uncompressed, ' + keep.length +
          (keep.length > 1 ? ' tiles' : ' file') + '. No-data = ' + noDataFor(def.type) + '.', S.small));
      if (keep.length > 1) {
        var joinPanel = ui.Panel([ui.Label('Preparing the one-file link...', S.small)], ui.Panel.Layout.flow('vertical'), {margin: '0'});
        box.add(joinPanel);
        joinLink(job, img, def, base, r.names, {x0: xmin, y0: ymax, px: px, w: width, h: height}, keep, joinPanel,
            attempt, refused);
      }
      var linkPanel = ui.Panel([], ui.Panel.Layout.flow('horizontal', true), {margin: '0 4px'});
      box.add(linkPanel);
      keep.forEach(function(t, k) {
        var name = keep.length > 1 ? base + '_tile' + pad(k + 1, 3) : base;
        var shortLabel = keep.length > 1 ? 'tile' + pad(k + 1, 3) + '.zip' : name + '.zip';
        // Zipped, because only the zip is served with a file name (name.zip holding name.tif).
        var params = {
          name: name,
          format: 'ZIPPED_GEO_TIFF',
          filePerBand: false,
          crs: job.crs,
          crs_transform: [px, 0, t.x0, 0, -px, t.y0],
          dimensions: t.w + 'x' + t.h
        };
        // One place per tile, in tile order, filled in when its link arrives.
        var slot = ui.Label(shortLabel + '...', {fontSize: '11px', margin: '2px 6px', color: C.muted});
        linkPanel.add(slot);
        queued(function(cb) {
          if (attempt.stale) return cb(null, null);
          img.getDownloadURL(params, cb);
        }, function(url, err3) {
          if (attempt.stale) return;
          if (err3 || !url) {
            if (refused(err3, t)) return;
            slot.setValue(shortLabel + ': failed (' + err3 + ')');
            slot.style().set('color', C.error);
            return;
          }
          slot.setValue(shortLabel);
          slot.setUrl(url);
          slot.style().set('color', '#1565C0');
        });
      });
    });
  });
}

// One link that opens the web merger with every tile of this file. The merger fetches the tiles as
// NumPy (.npy) data: download managers such as IDM grab .tif responses and would starve the page.
function joinLink(job, img, def, base, bandNames, grid, keep, panel, attempt, refused) {
  var urls = [];
  var waiting = keep.length;
  var failed = null;
  keep.forEach(function(t, k) {
    var params = {
      name: base + '_tile' + pad(k + 1, 3),
      format: 'NPY',
      crs: job.crs,
      crs_transform: [grid.px, 0, t.x0, 0, -grid.px, t.y0],
      dimensions: t.w + 'x' + t.h
    };
    queued(function(cb) {
      if (attempt.stale) return cb(null, null);
      img.getDownloadURL(params, cb);
    }, function(url, err) {
      if (attempt.stale) return;
      if ((err || !url) && refused(err, t)) return;
      if (err || !url) failed = failed || err || 'no link';
      urls[k] = url;
      if (--waiting > 0) return;
      panel.clear();
      if (failed) {
        panel.add(ui.Label('One-file link not available (' + failed + '). Use the tiles below or To Drive.', S.error));
        return;
      }
      var prefix = urls[0];
      urls.forEach(function(u) {
        while (u.indexOf(prefix) !== 0) prefix = prefix.slice(0, -1);
      });
      var payload = {
        v: 1, name: base, crs: job.crs, bands: bandNames, nodata: noDataFor(def.type), type: def.type,
        rgb: def.kind === 'rgb8', grid: grid, base: prefix,
        tiles: keep.map(function(tile, i) { return [urls[i].slice(prefix.length), tile.col, tile.row]; })
      };
      panel.add(ui.Label({
        value: 'Join all ' + keep.length + ' tiles into one file (opens in a new tab)',
        targetUrl: MERGER_URL + '#job=' + encodeURIComponent(JSON.stringify(payload)),
        style: {fontSize: '12px', fontWeight: 'bold', margin: '2px 8px', color: '#1565C0'}
      }));
      panel.add(ui.Label('Tiles:', S.small));
    });
  });
}

function exportAll() {
  if (!currentJob) return;
  var n = 0;
  results.forEach(function(item) {
    if (item.image) n += exportToDrive(currentJob, item);
  });
  setStatus(n + ' export task(s) created. In the Code Editor open the Tasks tab and click RUN on each.', n === 0);
}

function downloadAll() {
  if (!currentJob) return;
  results.forEach(function(item) {
    if (item.image) downloadLinks(currentJob, item);
  });
  setStatus('Preparing download links for every row below.', false);
}

// ===========================================================================
// 7. HELP AND CREDITS
// ===========================================================================
side.add(ui.Label('How it works', S.section));
side.add(ui.Label('Single dates: scenes from the same day are mosaicked, then the cloud share is measured ' +
    'inside your AOI only, so a scene with 30% cloud overall can still rank first if your AOI is clear. ' +
    'Clouds come from Cloud Score+ (Sentinel-2) or QA_PIXEL (Landsat).', S.small));
side.add(ui.Label('To Drive: each export becomes a task in the Tasks tab of the Code Editor (click RUN). ' +
    'Published apps cannot run Drive exports.', S.small));
side.add(ui.Label('Map layers: tick any number of composites and indices, a custom RGB or a single band. ' +
    'Each one becomes its own map layer; only the top one is switched on. With Mask clouds on, masked clouds ' +
    'are grey on the map (Clouds layer) and no-data in the files.', S.small));
side.add(ui.Label('Download content: the ticked layers (one file each), only the composites, only the indices, ' +
    'all bands, or your own band list (names or numbers, e.g. 11,8,2).', S.small));
side.add(ui.Label('File names say what is inside, in band order, for example S2_2025-04-14_Agriculture_B11-B8-B2.tif, ' +
    'S2_2025-04-14_NBR.tif, S2_2025-04-14_B2-B3-B4-B8.tif or S2_2025-04-14_SWIR_B12-B8A-B4_RGB8bit.tif.', S.small));
side.add(ui.Label('Download: direct links, split into tiles of up to about 40 MB. Each link is a .zip ' +
    'with one GeoTIFF inside, named as above.', S.small));
side.add(ui.Label('No-data: 0 for integer files. Float files (indices, reflectance) use -Infinity in downloads ' +
    'and -9999 in Drive exports. The value is stored in each file, so ArcGIS and QGIS hide those pixels.', S.small));
side.add(ui.Label('Join link: merges the tiles of a download into one GeoTIFF (web page, opens in a new tab).', S.small));
side.add(ui.Label('Shapefile: in the Code Editor go to Assets > NEW > Shape files, upload .shp, .shx, .dbf ' +
    'and .prj, then paste the asset ID above.', S.small));
side.add(ui.Label('Created by M Ihsanur Adib', {fontSize: '12px', fontWeight: 'bold', color: C.text, margin: '12px 8px 8px 8px'}));

// ===========================================================================
// 8. START
// ===========================================================================
ui.root.insert(0, side);
onDatasetChange('s2');

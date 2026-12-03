# GEE Data Downloader

Google Earth Engine app that pulls Sentinel-2, Landsat, Sentinel-1, AlphaEarth embeddings, GEM-15 elevation or any Earth Engine dataset over an area of interest, by single date, month, quarter or year, and downloads the result as GeoTIFF files.

App: https://ee-ihsanuradib1.projects.earthengine.app/view/geedownloader

## Contents

- `aoi/`: Boundary file, a web page that opens a SHP, GeoJSON or KML file from your computer as the area of interest in the app. Live at https://ihsanuradib.github.io/gee_downloader/aoi/
- `merge/`: GEE Tile Merger, a web page that joins the download tiles of one file into a single GeoTIFF. Live at https://ihsanuradib.github.io/gee_downloader/merge/
- `index.html`: forwards https://ihsanuradib.github.io/gee_downloader/ to the app.

## App

- Datasets: Sentinel-2 SR Harmonized, Landsat 8/9 and 4/5/7 SR Collection 2, Sentinel-1 GRD (dB), AlphaEarth Satellite Embedding, GEM-15 elevation (Google, 15 m DSM + DTM, experimental), or any Image / ImageCollection ID.
- Area of interest: rectangle or polygon drawn on the map, a boundary file from your computer (through the Boundary file page), or a table asset.
- Time: single dates ranked by the clear share inside the AOI (Cloud Score+ for Sentinel-2, QA_PIXEL for Landsat), or monthly, quarterly and yearly periods as a cloud-masked median or the clearest day.
- Map layers: composites, NDVI, NDWI, NDMI, NBR, a custom RGB or a single band, each stretched to 2-98% inside the AOI. GEM-15 adds bare-earth terrain, surface, height above ground (DSM - DTM) and a hillshade.
- Output: one file per layer, composites, indices, all bands, custom bands or 8-bit pictures. Downloads are split into tiles of up to 40 MB (Earth Engine allows about 48 MB per request), each a .zip with one GeoTIFF.
- No-data: 0 for integer files, -Infinity for float files, written into the file header.

## Boundary file

- Formats: shapefile (`.shp` + `.dbf` + `.prj`, loose or in a `.zip`), GeoJSON, Esri JSON (ArcGIS Features To JSON), KML and KMZ. Polygons only.
- The file is read in the browser. Nothing is uploaded; the boundary goes to the app inside the link.
- Projections: read from the `.prj` (e.g. UTM, DGN95 / Indonesia TM-3) and converted to WGS 84 with [proj4js](https://github.com/proj4js/proj4js) (MIT). A GeoJSON without a projection asks for its EPSG code.
- Pick features by field and value, e.g. one block out of a concession file.
- Boundaries above 5,000 corners are simplified (Douglas-Peucker) so the link stays short. The page shows how far the outline moved and the area change.

## Tile Merger

- From the app: click "Join all N tiles into one file" under a tiled download, then Save as one file.
- Local files: drop the `.tif` tiles of one download onto the page, then Save as one file.
- Output: GeoTIFF, 256 x 256 blocks, Deflate (predictor 2 for integer types), original pixel values, grid, CRS, band names and no-data value. BigTIFF above 4 GB.
- Chrome / Edge write directly to disk. Other browsers build the file in memory (about 1-2 GB max).
- The app passes the tiles as `.npy` instead of `.tif` because download managers (e.g. IDM) intercept `.tif` responses. Tile positions and the EPSG code are passed in the link.
- Tiles must share the same grid, pixel size, data type and CRS. Earth Engine links expire; if a tile fails, run Download again in the app.
- GeoTIFF reading: [geotiff.js](https://github.com/geotiffjs/geotiff.js) (MIT).

Created by M Ihsanur Adib

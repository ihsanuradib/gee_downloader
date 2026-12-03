# GEE Data Downloader

Google Earth Engine app that pulls Sentinel-2, Landsat, Sentinel-1, AlphaEarth embeddings or any Earth Engine dataset over an area of interest, by single date, month, quarter or year, and exports the result to Google Drive or as GeoTIFF downloads.

Project page: https://ihsanuradib.github.io/gee_downloader/

## Contents

- `app/gee_data_downloader.js`: the Earth Engine app. Paste it into a new script in the [Code Editor](https://code.earthengine.google.com/) and click Run.
- `merge/`: GEE Tile Merger, a web page that joins the download tiles of one file into a single GeoTIFF. Live at https://ihsanuradib.github.io/gee_downloader/merge/
- `index.html`, `img/`: project page.

## App

- Datasets: Sentinel-2 SR Harmonized, Landsat 8/9 and 4/5/7 SR Collection 2, Sentinel-1 GRD (dB), AlphaEarth Satellite Embedding, or any Image / ImageCollection ID.
- Area of interest: rectangle or polygon drawn on the map, or a shapefile uploaded as a table asset.
- Time: single dates ranked by the clear share inside the AOI (Cloud Score+ for Sentinel-2, QA_PIXEL for Landsat), or monthly, quarterly and yearly periods as a cloud-masked median or the clearest day.
- Map layers: composites, NDVI, NDWI, NDMI, NBR, a custom RGB or a single band, each stretched to 2-98% inside the AOI.
- Output: one file per layer, composites, indices, all bands, custom bands or 8-bit pictures. Drive export runs from the Code Editor Tasks tab. Direct downloads are split into tiles of up to 40 MB (Earth Engine allows about 48 MB per request), each a .zip with one GeoTIFF.
- No-data: 0 for integer files, -Infinity for float downloads, -9999 for float Drive exports, written into the file header.

## Tile Merger

- From the app: click "Join all N tiles into one file" under a tiled download, then Save as one file.
- Local files: drop the `.tif` tiles of one download onto the page, then Save as one file.
- Output: GeoTIFF, 256 x 256 blocks, Deflate (predictor 2 for integer types), original pixel values, grid, CRS, band names and no-data value. BigTIFF above 4 GB.
- Chrome / Edge write directly to disk. Other browsers build the file in memory (about 1-2 GB max).
- The app passes the tiles as `.npy` instead of `.tif` because download managers (e.g. IDM) intercept `.tif` responses. Tile positions and the EPSG code are passed in the link.
- Tiles must share the same grid, pixel size, data type and CRS. Earth Engine links expire; if a tile fails, run Download again in the app.
- GeoTIFF reading: [geotiff.js](https://github.com/geotiffjs/geotiff.js) (MIT).

Created by M Ihsanur Adib

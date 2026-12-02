# GEE Tile Merger

Merges the tiles produced by the GEE Data Downloader into a single GeoTIFF.

Page: https://ihsanuradib.github.io/gee_downloader/

## Usage

- From the app: click "Join all N tiles into one file" under a tiled download, then Save as one file.
- Local files: drop the `.tif` tiles of one download onto the page, then Save as one file.

## Output

- GeoTIFF, 256 x 256 blocks, Deflate (predictor 2 for integer types)
- Original pixel values, grid, CRS, band names and no-data value
- BigTIFF above 4 GB
- Chrome / Edge write directly to disk. Other browsers build the file in memory (about 1-2 GB max).

## Notes

- Earth Engine limits a direct download to about 48 MB, hence the tiles.
- The app passes the tiles as `.npy` instead of `.tif` because download managers (e.g. IDM) intercept `.tif` responses. Tile positions and the EPSG code are passed in the link.
- Tiles must share the same grid, pixel size, data type and CRS.
- Earth Engine links expire. If a tile fails, run Download again in the app.
- GeoTIFF reading: [geotiff.js](https://github.com/geotiffjs/geotiff.js) (MIT).

## Files

- `index.html`: page
- `merger.js`: NPY / GeoTIFF reader and GeoTIFF writer (also runs in Node 18+)

Created by M Ihsanur Adib

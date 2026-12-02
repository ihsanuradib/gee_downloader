# GEE Tile Merger

A web page that joins the tiles of a Google Earth Engine download into one GeoTIFF at full resolution, right in the browser. No QGIS, Python or other software needed.

Live page: https://ihsanuradib.github.io/gee_downloader/

## Why

Earth Engine limits each direct download to about 48 MB. The GEE Data Downloader app therefore splits large files into tiles. This page puts them back together:

- Pixels are copied exactly as they are: same grid, same resolution, same values. Nothing is resampled.
- The output is a tiled GeoTIFF (256 x 256 blocks) with Deflate compression, band names, the no-data value and the coordinate system set. Files above 4 GB are written as BigTIFF.
- Everything runs on the user's computer. Tiles come straight from Google to the browser; nothing is uploaded anywhere.

## How to use

1. **From the GEE Data Downloader.** After Download, every file that was split into tiles gets a "Join all tiles into one file" link. It opens this page with the tile list; click Save as one file and choose where to save.
2. **Tiles already on disk.** Open the page, drop all `.tif` tiles of one file onto it, check the name and no-data value, then click Save as one file.

Chrome and Edge write the result straight to disk, tile by tile, so file size is not limited by memory. Other browsers build the file in memory first, which works up to about 1 to 2 GB.

Earth Engine download links expire after a while. If tiles fail to download, click Download in the app again and open the new link.

## Notes

- The app sends the tiles to this page as NumPy (`.npy`) data rather than GeoTIFF. Download managers such as IDM take over `.tif` responses by default, which would leave the page with nothing to join. The tile positions and the EPSG code travel in the link.
- Tiles must share one pixel grid, pixel size, data type and coordinate system. Tiles that do not are reported instead of being resampled.
- GeoTIFF reading uses [geotiff.js](https://github.com/geotiffjs/geotiff.js) (MIT). Compression uses the browser's built-in CompressionStream.

## Files

- `index.html`: the page.
- `merger.js`: reads the tiles (GeoTIFF or NPY) and writes the joined GeoTIFF. It has no page code, so it also runs in Node 18+.

Created by M Ihsanur Adib

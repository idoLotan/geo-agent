"""Loading PDF/JPEG images and writing the georeferenced result (GDAL)."""

import os
import tempfile
import uuid

from osgeo import gdal, osr

gdal.UseExceptions()

RASTER_EXT = (".jpg", ".jpeg", ".tif", ".tiff", ".png", ".bmp", ".gif", ".jp2")
PDF_EXT = (".pdf",)

# Display CRS used only inside the plugin's own canvas: map units == pixels, y = -row.
WORK_EPSG = 3857


def work_dir():
    d = os.path.join(tempfile.gettempdir(), "grid_line_georef")
    os.makedirs(d, exist_ok=True)
    return d


def pdf_page_count(pdf_path):
    try:
        ds = gdal.Open(pdf_path)
        subs = ds.GetSubDatasets() if ds else []
        return max(1, len(subs))
    except Exception:
        pass
    try:
        import fitz  # PyMuPDF

        with fitz.open(pdf_path) as doc:
            return doc.page_count
    except Exception:
        return 1


def _pdf_output_path(pdf_path, page, dpi):
    base = os.path.splitext(os.path.basename(pdf_path))[0]
    name = "%s_p%d_%ddpi.tif" % (base, page, dpi)
    folder = os.path.dirname(os.path.abspath(pdf_path))
    if not os.access(folder, os.W_OK):
        folder = work_dir()
    return os.path.join(folder, name)


def rasterize_pdf(pdf_path, page=1, dpi=300, progress=None):
    """Render one PDF page to a GeoTIFF (no georeference) and return its path."""
    out = _pdf_output_path(pdf_path, page, dpi)
    errors = []

    # 1) GDAL PDF driver (PDFium / Poppler – included in the QGIS installers)
    try:
        gdal.SetConfigOption("GDAL_PDF_DPI", str(dpi))
        src_name = pdf_path
        ds = gdal.Open(pdf_path)
        subs = ds.GetSubDatasets()
        if subs and page <= len(subs):
            src_name = subs[page - 1][0]
        ds = None
        try:
            ds = gdal.OpenEx(src_name, gdal.OF_RASTER, open_options=["DPI=%d" % dpi])
        except Exception:
            ds = gdal.Open(src_name)
        bands = list(range(1, min(ds.RasterCount, 3) + 1)) if ds.RasterCount >= 3 else [1]
        gdal.Translate(
            out, ds, format="GTiff", bandList=bands,
            creationOptions=["COMPRESS=DEFLATE", "PREDICTOR=2", "TILED=YES", "BIGTIFF=IF_SAFER"],
            callback=progress,
        )
        ds = None
        _strip_georef(out)
        return out
    except Exception as e:  # pragma: no cover - depends on GDAL build
        errors.append("GDAL: %s" % e)
    finally:
        gdal.SetConfigOption("GDAL_PDF_DPI", None)

    # 2) PyMuPDF fallback
    try:
        import fitz

        with fitz.open(pdf_path) as doc:
            pix = doc[page - 1].get_pixmap(dpi=dpi, alpha=False)
            png = os.path.splitext(out)[0] + ".png"
            pix.save(png)
        return png
    except Exception as e:  # pragma: no cover
        errors.append("PyMuPDF: %s" % e)

    raise RuntimeError("לא ניתן להמיר את ה-PDF לתמונה.\n" + "\n".join(errors))


def _strip_georef(path):
    """Remove any georeference a geospatial PDF may carry – we set our own."""
    ds = gdal.Open(path, gdal.GA_Update)
    ds.SetGeoTransform((0, 1, 0, 0, 0, 1))
    ds.SetProjection("")
    ds = None
    aux = path + ".aux.xml"
    if os.path.exists(aux):
        os.remove(aux)


def image_size(path):
    ds = gdal.Open(path)
    return ds.RasterXSize, ds.RasterYSize


def make_work_vrt(source_path):
    """VRT over the source image in 'pixel space' (x = column, y = -row) for display."""
    vrt = os.path.join(work_dir(), "work_%s.vrt" % uuid.uuid4().hex[:8])
    src = gdal.Open(source_path)
    gdal.Translate(vrt, src, format="VRT")
    src = None
    ds = gdal.Open(vrt, gdal.GA_Update)
    ds.SetGeoTransform((0.0, 1.0, 0.0, 0.0, 0.0, -1.0))
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(WORK_EPSG)
    ds.SetProjection(srs.ExportToWkt())
    ds = None
    return vrt


def write_georeferenced(source_path, out_path, gt, crs_wkt, north_up=False,
                        world_file=False, overviews=True, progress=None):
    """Write the source image as a GeoTIFF with the given geotransform."""
    src = gdal.Open(source_path)
    mem_vrt = "/vsimem/glg_%s.vrt" % uuid.uuid4().hex[:8]
    vrt = gdal.Translate(mem_vrt, src, format="VRT")
    vrt.SetGeoTransform(tuple(gt))
    vrt.SetProjection(crs_wkt)
    vrt.FlushCache()

    co = ["COMPRESS=DEFLATE", "PREDICTOR=2", "TILED=YES", "BIGTIFF=IF_SAFER"]
    if world_file:
        co.append("TFW=YES")

    try:
        if north_up:
            n = vrt.RasterCount
            has_alpha = n in (2, 4)
            gdal.Warp(out_path, vrt, format="GTiff", dstSRS=crs_wkt, resampleAlg="bilinear",
                      dstAlpha=not has_alpha, creationOptions=co, callback=progress)
        else:
            gdal.Translate(out_path, vrt, format="GTiff", creationOptions=co, callback=progress)
    finally:
        vrt = None
        gdal.Unlink(mem_vrt)

    if overviews:
        ds = gdal.Open(out_path, gdal.GA_ReadOnly)
        gdal.SetConfigOption("COMPRESS_OVERVIEW", "DEFLATE")
        levels, size = [], max(ds.RasterXSize, ds.RasterYSize)
        f = 2
        while size / f > 256:
            levels.append(f)
            f *= 2
        if levels:
            ds.BuildOverviews("AVERAGE", levels)
        ds = None
        gdal.SetConfigOption("COMPRESS_OVERVIEW", None)
    return out_path

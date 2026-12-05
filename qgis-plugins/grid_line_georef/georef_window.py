import csv
import math
import os

import numpy as np

from qgis.core import (
    QgsCoordinateReferenceSystem,
    QgsCoordinateTransform,
    QgsPointXY,
    QgsProject,
    QgsRasterLayer,
    QgsRectangle,
    QgsSettings,
    QgsWkbTypes,
)
from qgis.gui import (
    QgsFileWidget,
    QgsMapCanvas,
    QgsMapToolPan,
    QgsProjectionSelectionWidget,
    QgsRubberBand,
    QgsVertexMarker,
)
from qgis.PyQt.QtCore import Qt, QTimer
from qgis.PyQt.QtGui import QColor, QIcon, QKeySequence
from qgis.PyQt.QtWidgets import (
    QAbstractItemView,
    QAction,
    QActionGroup,
    QApplication,
    QCheckBox,
    QComboBox,
    QDialog,
    QDialogButtonBox,
    QDoubleSpinBox,
    QFileDialog,
    QFormLayout,
    QGroupBox,
    QHBoxLayout,
    QHeaderView,
    QInputDialog,
    QLabel,
    QLineEdit,
    QMainWindow,
    QMessageBox,
    QProgressDialog,
    QPushButton,
    QSpinBox,
    QSplitter,
    QTableWidget,
    QTableWidgetItem,
    QToolBar,
    QVBoxLayout,
    QWidget,
)

from . import image_io
from .canvas_tools import LabelItem, LineClickTool
from .line_detect import detect_line
from .transform import (
    AXIS_X,
    AXIS_Y,
    MODEL_AFFINE,
    MODEL_AUTO,
    MODEL_SIMILARITY,
    Observation,
    TransformError,
    best_correction,
    implausible_reason,
    parse_value,
    solve,
    suggest_value,
)

SETTINGS = "grid_line_georef/"
COLOR_X = QColor(31, 95, 210)
COLOR_Y = QColor(217, 72, 15)
COLOR_FIT = QColor(20, 160, 60)

COL_ON, COL_AXIS, COL_VALUE, COL_PX, COL_PY, COL_RES, COL_RES_PX = range(7)


def seg_length(seg):
    return math.hypot(seg[2] - seg[0], seg[3] - seg[1])


def fmt_num(v):
    if v is None:
        return ""
    if abs(v - round(v)) < 1e-9:
        return "%d" % round(v)
    return ("%.6f" % v).rstrip("0").rstrip(".")


class PdfOptionsDialog(QDialog):
    def __init__(self, parent, pages, dpi):
        super().__init__(parent)
        self.setWindowTitle("המרת PDF לתמונה")
        self.setLayoutDirection(Qt.LayoutDirection.RightToLeft)
        form = QFormLayout(self)
        self.page = QSpinBox()
        self.page.setRange(1, max(1, pages))
        self.dpi = QSpinBox()
        self.dpi.setRange(50, 1200)
        self.dpi.setSingleStep(50)
        self.dpi.setValue(dpi)
        form.addRow("עמוד (מתוך %d):" % pages, self.page)
        form.addRow("רזולוציה (DPI):", self.dpi)
        form.addRow(QLabel("300 DPI מתאים לרוב התוכניות; לתצ\"א מפורטת אפשר 400–600."))
        bb = QDialogButtonBox(QDialogButtonBox.StandardButton.Ok | QDialogButtonBox.StandardButton.Cancel)
        bb.accepted.connect(self.accept)
        bb.rejected.connect(self.reject)
        form.addRow(bb)


class GeorefWindow(QMainWindow):
    def __init__(self, iface):
        super().__init__(iface.mainWindow())
        self.iface = iface
        self.settings = QgsSettings()
        self.setWindowTitle('עיגון תצ"א לפי קווי רשת')
        self.setWindowIcon(QIcon(os.path.join(os.path.dirname(__file__), "icon.svg")))
        self.resize(1300, 850)

        self.source_path = None  # raster that will be georeferenced (JPEG / TIFF rendered from PDF)
        self.original_path = None  # what the user opened (PDF or image)
        self.work_layer = None
        self.img_w = self.img_h = 0
        self.points = []  # dicts: axis, raw, px, py, enabled
        self.solution = None
        self.canvas_items = []
        self.temp_marker = None
        self._updating = False
        self.src_ds = None
        self._owner = []

        self._build_canvas()
        self._build_toolbar()
        self._build_panel()
        self.statusBar().showMessage('פתח תצ"א (PDF / JPEG) כדי להתחיל')

    # ------------------------------------------------------------------ UI
    def _build_canvas(self):
        self.canvas = QgsMapCanvas()
        self.canvas.setCanvasColor(QColor(235, 235, 235))
        self.canvas.setDestinationCrs(QgsCoordinateReferenceSystem("EPSG:%d" % image_io.WORK_EPSG))
        self.canvas.enableAntiAliasing(True)
        self.canvas.xyCoordinates.connect(self._show_cursor_pos)

        self.pan_tool = QgsMapToolPan(self.canvas)
        self.click_tool = LineClickTool(self.canvas)
        self.click_tool.leftClicked.connect(self.on_left_click)
        self.click_tool.dragged.connect(self.on_drag)
        self.click_tool.rightClicked.connect(self.on_right_click)

    def _build_toolbar(self):
        tb = QToolBar("כלים")
        tb.setToolButtonStyle(Qt.ToolButtonStyle.ToolButtonTextBesideIcon)
        self.addToolBar(tb)

        act_open = QAction('📂 פתח תצ"א (PDF/JPEG)', self)
        act_open.setShortcut(QKeySequence.StandardKey.Open)
        act_open.triggered.connect(self.open_image)
        tb.addAction(act_open)
        tb.addSeparator()

        group = QActionGroup(self)
        self.act_x = QAction("קו X – Easting / אורך  [X]", self, checkable=True)
        self.act_x.setShortcut("X")
        self.act_x.setToolTip("לחץ על קו רשת של X (בתוכנית צפונית – אנכי; בתוכנית מסובבת – אלכסוני)\n"
                              "והקלד את הערך שלידו. אפשר גם לגרור לאורך הקו.")
        self.act_y = QAction("קו Y – Northing / רוחב  [Y]", self, checkable=True)
        self.act_y.setShortcut("Y")
        self.act_y.setToolTip("לחץ על קו רשת של Y (בתוכנית צפונית – אופקי; בתוכנית מסובבת – אלכסוני)\n"
                              "והקלד את הערך שלידו. אפשר גם לגרור לאורך הקו.")
        self.act_pan = QAction("✋ הזזה  [P]", self, checkable=True)
        self.act_pan.setShortcut("P")
        for a in (self.act_x, self.act_y, self.act_pan):
            group.addAction(a)
            tb.addAction(a)
            a.toggled.connect(self._tool_changed)
        tb.addSeparator()

        self.act_snap = QAction("🧲 זיהוי קו אוטומטי  [S]", self, checkable=True)
        self.act_snap.setShortcut("S")
        self.act_snap.setToolTip("בלחיצה על קו/שנתה הכלי מזהה את הקו בתמונה (מיקום מדויק + כיוון),\n"
                                 "גם כשהרשת מסובבת. בטל אם הזיהוי תופס קו לא נכון – או גרור לאורך הקו.")
        self.act_snap.setChecked(self.settings.value(SETTINGS + "snap", True, type=bool))
        self.act_snap.toggled.connect(lambda v: self.settings.setValue(SETTINGS + "snap", v))
        tb.addAction(self.act_snap)
        tb.addSeparator()

        act_full = QAction("⤢ כל התמונה", self)
        act_full.triggered.connect(lambda: self.canvas.zoomToFullExtent())
        tb.addAction(act_full)
        act_undo = QAction("↶ בטל נקודה אחרונה", self)
        act_undo.setShortcut(QKeySequence.StandardKey.Undo)
        act_undo.triggered.connect(self.undo_last)
        tb.addAction(act_undo)

        self.act_x.setChecked(True)

    def _build_panel(self):
        panel = QWidget()
        panel.setLayoutDirection(Qt.LayoutDirection.RightToLeft)
        panel.setMinimumWidth(430)
        lay = QVBoxLayout(panel)

        # --- coordinate settings
        g_set = QGroupBox("מערכת קואורדינטות וערכים")
        f = QFormLayout(g_set)
        self.crs_widget = QgsProjectionSelectionWidget()
        crs = QgsCoordinateReferenceSystem(self.settings.value(SETTINGS + "crs", "EPSG:2039"))
        self.crs_widget.setCrs(crs if crs.isValid() else QgsCoordinateReferenceSystem("EPSG:2039"))
        self.crs_widget.setLayoutDirection(Qt.LayoutDirection.LeftToRight)
        f.addRow("מערכת קואורדינטות:", self.crs_widget)

        self.mult = QDoubleSpinBox()
        self.mult.setDecimals(4)
        self.mult.setRange(0.0001, 1000000)
        self.mult.setValue(float(self.settings.value(SETTINGS + "mult", 1.0)))
        self.mult.setToolTip("אם ליד הקו כתוב 180 והכוונה ל-180000 – הכנס 1000")
        f.addRow("מכפיל לערך שמוקלד:", self.mult)
        self.off_x = QDoubleSpinBox()
        self.off_y = QDoubleSpinBox()
        for sb, key in ((self.off_x, "offx"), (self.off_y, "offy")):
            sb.setDecimals(3)
            sb.setRange(-1e9, 1e9)
            sb.setValue(float(self.settings.value(SETTINGS + key, 0.0)))
            sb.setToolTip("מתווסף לערך אחרי ההכפלה (למשל כשרק הספרות האחרונות כתובות ליד הקו)")
        f.addRow("תוספת קבועה ל-X:", self.off_x)
        f.addRow("תוספת קבועה ל-Y:", self.off_y)
        hint = QLabel("ערך = מוקלד × מכפיל + תוספת. אפשר להקליד גם מעלות: 34°45'30\" או 34 45 30")
        hint.setWordWrap(True)
        hint.setStyleSheet("color:#666")
        f.addRow(hint)

        self.model_combo = QComboBox()
        self.model_combo.addItem("אוטומטי (אפיני כשיש מספיק נקודות)", MODEL_AUTO)
        self.model_combo.addItem("דמיון / הלמרט – 4 פרמטרים", MODEL_SIMILARITY)
        self.model_combo.addItem("אפיני – 6 פרמטרים", MODEL_AFFINE)
        f.addRow("מודל טרנספורמציה:", self.model_combo)
        lay.addWidget(g_set)

        for w in (self.mult, self.off_x, self.off_y):
            w.valueChanged.connect(self.recompute)
        self.model_combo.currentIndexChanged.connect(self.recompute)

        # --- points table
        g_pts = QGroupBox("נקודות על קווי הרשת")
        v = QVBoxLayout(g_pts)
        self.table = QTableWidget(0, 7)
        self.table.setHorizontalHeaderLabels(["פעיל", "כיוון", "ערך", "עמודה", "שורה", "שארית", "שארית (px)"])
        self.table.verticalHeader().setVisible(False)
        self.table.setSelectionBehavior(QAbstractItemView.SelectionBehavior.SelectRows)
        self.table.horizontalHeader().setSectionResizeMode(QHeaderView.ResizeMode.Stretch)
        self.table.horizontalHeader().setSectionResizeMode(COL_VALUE, QHeaderView.ResizeMode.ResizeToContents)
        self.table.horizontalHeader().setSectionResizeMode(COL_ON, QHeaderView.ResizeMode.ResizeToContents)
        self.table.itemChanged.connect(self._table_item_changed)
        self.table.cellDoubleClicked.connect(self._zoom_to_row)
        v.addWidget(self.table)
        tip = QLabel("לחיצה שמאלית – הוספת נקודה · לחיצה ימנית על נקודה – מחיקה · "
                     "לחיצה כפולה על 'ערך' – עריכה · גלגלת – זום · כפתור אמצעי – הזזה")
        tip.setWordWrap(True)
        tip.setStyleSheet("color:#666")
        v.addWidget(tip)
        row = QHBoxLayout()
        for text, slot in (("מחק נבחרות", self.delete_selected), ("נקה הכל", self.clear_points),
                           ("שמור נקודות…", self.save_points), ("טען נקודות…", self.load_points_dialog)):
            b = QPushButton(text)
            b.clicked.connect(slot)
            row.addWidget(b)
        v.addLayout(row)
        self.result_label = QLabel("")
        self.result_label.setWordWrap(True)
        self.result_label.setTextInteractionFlags(Qt.TextInteractionFlag.TextSelectableByMouse)
        v.addWidget(self.result_label)
        lay.addWidget(g_pts, 1)

        # --- output
        g_out = QGroupBox("פלט")
        f2 = QFormLayout(g_out)
        self.out_file = QgsFileWidget()
        self.out_file.setStorageMode(QgsFileWidget.SaveFile)
        self.out_file.setFilter("GeoTIFF (*.tif *.tiff)")
        self.out_file.setLayoutDirection(Qt.LayoutDirection.LeftToRight)
        f2.addRow("קובץ GeoTIFF:", self.out_file)
        self.chk_north = QCheckBox("יישור לצפון (Warp) – במקום סיבוב ב-GeoTransform")
        self.chk_world = QCheckBox("כתוב גם קובץ עולם (.tfw)")
        self.chk_add = QCheckBox("הוסף את התוצאה לפרויקט")
        self.chk_add.setChecked(True)
        for c in (self.chk_north, self.chk_world, self.chk_add):
            f2.addRow(c)
        self.btn_run = QPushButton('✔ צור תצ"א מעוגנת')
        self.btn_run.setStyleSheet("font-weight:bold; padding:6px")
        self.btn_run.clicked.connect(self.run_georef)
        f2.addRow(self.btn_run)
        lay.addWidget(g_out)

        splitter = QSplitter(Qt.Orientation.Horizontal)
        splitter.addWidget(self.canvas)
        splitter.addWidget(panel)
        splitter.setStretchFactor(0, 3)
        splitter.setStretchFactor(1, 1)
        self.setCentralWidget(splitter)

    # ------------------------------------------------------------------ tools
    def _tool_changed(self, checked):
        if not checked:
            return
        if self.act_pan.isChecked():
            self.canvas.setMapTool(self.pan_tool)
        else:
            self.canvas.setMapTool(self.click_tool)
        axis = self.current_axis()
        if axis:
            self.statusBar().showMessage(
                "מצב: לחץ על קו %s (או גרור לאורכו) והקלד את המספר שלידו" % axis)

    def current_axis(self):
        if self.act_x.isChecked():
            return AXIS_X
        if self.act_y.isChecked():
            return AXIS_Y
        return None

    def _show_cursor_pos(self, pt):
        if not self.source_path:
            return
        px, py = pt.x(), -pt.y()
        msg = "עמודה %.1f  שורה %.1f" % (px, py)
        if self.solution:
            x, y = self.solution.pixel_to_map(px, py)
            msg += "   →   X=%s  Y=%s" % (fmt_num(round(x, 3)), fmt_num(round(y, 3)))
        self.statusBar().showMessage(msg)

    # ------------------------------------------------------------------ loading
    def open_image(self):
        last = self.settings.value(SETTINGS + "lastdir", "")
        path, _ = QFileDialog.getOpenFileName(
            self, 'בחר תצ"א / תוכנית', last,
            "תמונות ו-PDF (*.pdf *.jpg *.jpeg *.tif *.tiff *.png *.jp2 *.bmp);;PDF (*.pdf);;JPEG (*.jpg *.jpeg);;כל הקבצים (*)")
        if not path:
            return
        self.settings.setValue(SETTINGS + "lastdir", os.path.dirname(path))
        if self.points and QMessageBox.question(
                self, "תמונה חדשה", "לפתוח תמונה חדשה? הנקודות הנוכחיות יימחקו (אפשר לשמור קודם).") \
                != QMessageBox.StandardButton.Yes:
            return
        self.load_image(path)

    def load_image(self, path):
        ext = os.path.splitext(path)[1].lower()
        source = path
        try:
            if ext in image_io.PDF_EXT:
                dlg = PdfOptionsDialog(self, image_io.pdf_page_count(path),
                                       int(self.settings.value(SETTINGS + "dpi", 300)))
                if dlg.exec() != QDialog.DialogCode.Accepted:
                    return
                dpi = dlg.dpi.value()
                self.settings.setValue(SETTINGS + "dpi", dpi)
                source = self._with_progress("ממיר PDF לתמונה…",
                                             lambda cb: image_io.rasterize_pdf(path, dlg.page.value(), dpi, cb))
            QApplication.setOverrideCursor(Qt.CursorShape.WaitCursor)
            try:
                vrt = image_io.make_work_vrt(source)
                w, h = image_io.image_size(source)
            finally:
                QApplication.restoreOverrideCursor()
        except Exception as e:
            QMessageBox.critical(self, "שגיאה בטעינה", str(e))
            return

        layer = QgsRasterLayer(vrt, os.path.basename(path), "gdal")
        if not layer.isValid():
            QMessageBox.critical(self, "שגיאה", "QGIS לא הצליח לפתוח את התמונה:\n%s" % source)
            return

        self.original_path, self.source_path = path, source
        try:
            from osgeo import gdal
            self.src_ds = gdal.Open(source)
        except Exception:
            self.src_ds = None
        self.work_layer = layer
        self.img_w, self.img_h = w, h
        self.canvas.setLayers([layer])
        self.canvas.setExtent(QgsRectangle(0, -h, w, 0))
        self.canvas.refresh()
        self.out_file.setFilePath(os.path.splitext(source if source != path else path)[0] + "_georef.tif")
        self.points = []
        self.solution = None
        self.refresh_all()
        self.setWindowTitle('עיגון תצ"א לפי קווי רשת – %s' % os.path.basename(path))

        pts_file = self._points_file()
        if os.path.exists(pts_file) and QMessageBox.question(
                self, "נקודות קודמות", "נמצא קובץ נקודות שמור לתמונה הזו. לטעון אותו?") \
                == QMessageBox.StandardButton.Yes:
            self.load_points(pts_file)
        if not self.act_pan.isChecked():
            self.canvas.setMapTool(self.click_tool)

    def _with_progress(self, title, func):
        prog = QProgressDialog(title, "ביטול", 0, 100, self)
        prog.setWindowModality(Qt.WindowModality.WindowModal)
        prog.setMinimumDuration(300)

        def cb(pct, _msg, _data):
            prog.setValue(int(pct * 100))
            QApplication.processEvents()
            return 0 if prog.wasCanceled() else 1

        try:
            return func(cb)
        finally:
            prog.close()

    # ------------------------------------------------------------------ clicking
    def on_left_click(self, map_pt):
        if not self.source_path or not self.current_axis():
            return
        px, py = map_pt.x(), -map_pt.y()
        if not (0 <= px <= self.img_w and 0 <= py <= self.img_h):
            self.statusBar().showMessage("הלחיצה מחוץ לתמונה", 3000)
            return
        seg = None
        if self.act_snap.isChecked() and self.canvas.mapUnitsPerPixel() > 6:
            self.statusBar().showMessage("זיהוי הקו האוטומטי פועל רק בזום מקורב – נשמרה נקודה בלבד. "
                                         "התקרב לשנתה כדי לקבל גם את כיוון הקו.", 6000)
        elif self.act_snap.isChecked():
            det = self._detect_line_at(px, py)
            if det:
                px, py = det["foot"]
                seg = (det["x1"], det["y1"], det["x2"], det["y2"])
            else:
                self.statusBar().showMessage("לא זוהה קו ליד הלחיצה – נשמרה נקודה בלבד "
                                             "(אפשר לגרור לאורך הקו כדי לסמן אותו ידנית)", 5000)
        self._add_entry(px, py, seg)

    def on_drag(self, p1, p2):
        if not self.source_path or not self.current_axis():
            return
        x1, y1, x2, y2 = p1.x(), -p1.y(), p2.x(), -p2.y()
        seg = (x1, y1, x2, y2)
        self._add_entry((x1 + x2) / 2.0, (y1 + y2) / 2.0, seg)

    def _axis_from_direction(self, seg):
        """With a solution, tell X-lines from Y-lines by their direction (rotated plans)."""
        if not self.solution or not seg or seg_length(seg) < 4 or not self._solution_trusted():
            return None
        g = self.solution.gt
        ux, uy = seg[2] - seg[0], seg[3] - seg[1]
        n = math.hypot(ux, uy)
        ux, uy = ux / n, uy / n
        # an X-line is perpendicular to grad(X) = (g1, g2)
        cx = abs(ux * g[1] + uy * g[2]) / (math.hypot(g[1], g[2]) or 1)  # 0 => along an X-line
        cy = abs(ux * g[4] + uy * g[5]) / (math.hypot(g[4], g[5]) or 1)
        if abs(cx - cy) < 0.3:
            return None
        return AXIS_X if cx < cy else AXIS_Y

    def _add_entry(self, px, py, seg):
        axis = self.current_axis()
        note = ""
        auto = self._axis_from_direction(seg)
        if auto and auto != axis:
            axis = auto
            note = "\n(לפי כיוון הקו זוהה אוטומטית כקו %s)" % axis

        self._show_temp(px, py, seg, axis)
        raw_vals = [p["raw"] for p in self.points if p["axis"] == axis]
        sugg = suggest_value(axis, px, py, self.solution, raw_vals, lambda v: self.to_raw(axis, v))
        name = "X (Easting / קו אורך)" if axis == AXIS_X else "Y (Northing / קו רוחב)"
        text = fmt_num(sugg) if sugg is not None else ""
        while True:
            text, ok = QInputDialog.getText(self, "ערך הקו",
                                            "הקלד את המספר שמופיע ליד קו ה-%s:%s" % (name, note),
                                            QLineEdit.EchoMode.Normal, text)
            if not ok or not text.strip():
                self._clear_temp_marker()
                return
            try:
                raw = parse_value(text)
            except ValueError:
                QMessageBox.warning(self, "ערך לא תקין", "לא הצלחתי לקרוא מספר מ: %s" % text)
                continue
            raw = self._check_value(axis, raw, px, py)
            if raw is not None:
                break
            text = ""
        self._clear_temp_marker()
        if seg is not None and seg_length(seg) < 3:
            seg = None
        self.points.append({"axis": axis, "raw": raw, "px": px, "py": py, "seg": seg, "enabled": True})
        self.refresh_all()

    # ------------------------------------------------------------------ sanity checks
    def _crs_extent(self):
        """Valid coordinate range of the chosen CRS (area of use + 10%), or None."""
        try:
            crs = self.crs_widget.crs()
            b = crs.bounds()
            if b.isEmpty():
                return None
            tr = QgsCoordinateTransform(QgsCoordinateReferenceSystem("EPSG:4326"), crs, QgsProject.instance())
            r = tr.transformBoundingBox(b)
            mx, my = 0.1 * r.width(), 0.1 * r.height()
            return (r.xMinimum() - mx, r.yMinimum() - my, r.xMaximum() + mx, r.yMaximum() + my)
        except Exception:
            return None

    def _solution_trusted(self):
        """Over-determined (has redundancy) and fits well."""
        s = self.solution
        if s is None:
            return False
        lines = {(p["axis"], round(p["raw"], 9)) for p in self.points if p["enabled"]}
        return len(lines) >= 4 and s.rms_px < 5

    def _prediction_tol(self):
        if not self.solution:
            return None
        psx, psy = self.solution.pixel_size()
        diag = math.hypot(self.img_w, self.img_h) * (psx + psy) / 2.0
        return max(0.15 * diag, 5 * self.solution.rms)

    def _check_value(self, axis, raw, px, py):
        """Warn about a value that cannot be right (outside the CRS / far from the prediction) and offer
        a digit-swap correction (e.g. 700261 -> 261700). Returns the value to use, or None to retype."""
        extent = self._crs_extent()
        sol = self.solution
        tol = self._prediction_tol()
        to_map = lambda r: self.to_map(axis, r)  # noqa: E731
        why = implausible_reason(to_map(raw), axis, extent, sol, px, py, tol)
        if not why:
            return raw
        kind, pred = why
        if kind == "range":
            msg = ("הערך %s כ-%s נמצא מחוץ לתחום של מערכת הקואורדינטות %s."
                   % (fmt_num(raw), axis, self.crs_widget.crs().authid()))
        else:
            msg = ("הערך %s רחוק מאוד ממה שצפוי במקום הזה (≈ %s)."
                   % (fmt_num(raw), fmt_num(round(self.to_raw(axis, pred)))))
        fix = best_correction(raw, to_map, axis, extent, sol, px, py, tol)
        box = QMessageBox(self)
        box.setIcon(QMessageBox.Icon.Warning)
        box.setWindowTitle("ערך חשוד")
        box.setLayoutDirection(Qt.LayoutDirection.RightToLeft)
        b_fix = None
        if fix is not None:
            msg += "\n\nאולי הספרות התהפכו בהקלדה – האם התכוונת ל-%s?" % fmt_num(fix)
            b_fix = box.addButton("השתמש ב-%s" % fmt_num(fix), QMessageBox.ButtonRole.AcceptRole)
        else:
            msg += "\n\nבדוק את הערך ואת סוג הקו (X/Y)."
        box.setText(msg)
        b_keep = box.addButton("השאר %s" % fmt_num(raw), QMessageBox.ButtonRole.DestructiveRole)
        box.addButton("הקלד מחדש", QMessageBox.ButtonRole.RejectRole)
        box.exec()
        if b_fix is not None and box.clickedButton() is b_fix:
            return fix
        if box.clickedButton() is b_keep:
            return raw
        return None

    def _detect_line_at(self, px, py):
        """Read a small window of the image around the click and find the line in it."""
        if self.src_ds is None:
            return None
        from osgeo import gdal
        mupp = max(self.canvas.mapUnitsPerPixel(), 1e-6)  # image pixels per screen pixel
        R = min(max(45 * mupp, 12), 600)
        x0, y0 = int(max(0, math.floor(px - R))), int(max(0, math.floor(py - R)))
        x1, y1 = int(min(self.img_w, math.ceil(px + R))), int(min(self.img_h, math.ceil(py + R)))
        xs, ys = x1 - x0, y1 - y0
        if xs < 6 or ys < 6:
            return None
        k = max(xs, ys) / 361.0
        bx, by = (max(6, int(round(xs / k))), max(6, int(round(ys / k)))) if k > 1 else (xs, ys)
        try:
            arr = self.src_ds.ReadAsArray(x0, y0, xs, ys, buf_xsize=bx, buf_ysize=by,
                                          resample_alg=gdal.GRIORA_Average)
        except Exception:
            return None
        if arr is None:
            return None
        arr = np.asarray(arr, dtype=float)
        gray = arr[:3].mean(axis=0) if arr.ndim == 3 else arr
        sx, sy = xs / float(bx), ys / float(by)
        cx, cy = (px - x0) / sx - 0.5, (py - y0) / sy - 0.5
        tol = max(2.0, 7 * mupp / sx)
        try:
            det = detect_line(gray, cx, cy, offset_tol=tol)
        except Exception:
            return None
        if not det:
            return None

        def back(x, y):
            return x0 + (x + 0.5) * sx, y0 + (y + 0.5) * sy

        det["x1"], det["y1"] = back(det["x1"], det["y1"])
        det["x2"], det["y2"] = back(det["x2"], det["y2"])
        det["foot"] = back(*det["foot"])
        return det

    def on_right_click(self, map_pt):
        idx = self._nearest_point(map_pt, tol_px=14)
        if idx is not None:
            del self.points[idx]
            self.refresh_all()

    def _nearest_point(self, map_pt, tol_px):
        tr = self.canvas.getCoordinateTransform()
        c = tr.transform(map_pt)
        best, best_d = None, tol_px
        for i, p in enumerate(self.points):
            s = tr.transform(QgsPointXY(p["px"], -p["py"]))
            d = ((s.x() - c.x()) ** 2 + (s.y() - c.y()) ** 2) ** 0.5
            if d <= best_d:
                best, best_d = i, d
        return best

    def _show_temp(self, px, py, seg, axis):
        self._clear_temp_marker()
        color = COLOR_X if axis == AXIS_X else COLOR_Y
        m = QgsVertexMarker(self.canvas)
        m.setCenter(QgsPointXY(px, -py))
        m.setIconType(QgsVertexMarker.ICON_CIRCLE)
        m.setIconSize(16)
        m.setPenWidth(3)
        m.setColor(color)
        self.temp_marker = [m]
        if seg:
            rb = QgsRubberBand(self.canvas, QgsWkbTypes.LineGeometry)
            rb.setColor(QColor(255, 0, 255))
            rb.setWidth(4)
            rb.addPoint(QgsPointXY(seg[0], -seg[1]), False)
            rb.addPoint(QgsPointXY(seg[2], -seg[3]), True)
            self.temp_marker.append(rb)

    def _clear_temp_marker(self):
        for it in self.temp_marker or []:
            if isinstance(it, QgsRubberBand):
                it.reset(QgsWkbTypes.LineGeometry)
            self.canvas.scene().removeItem(it)
        self.temp_marker = None

    def undo_last(self):
        if self.points:
            self.points.pop()
            self.refresh_all()

    # ------------------------------------------------------------------ values
    def _offset(self, axis):
        return self.off_x.value() if axis == AXIS_X else self.off_y.value()

    def to_map(self, axis, raw):
        return raw * self.mult.value() + self._offset(axis)

    def to_raw(self, axis, value):
        return (value - self._offset(axis)) / self.mult.value()

    def observations(self):
        """One observation per point, or two (the segment ends) when the line direction is known.
        Returns (observations, owner) where owner[i] is the index of the point of observation i."""
        obs, owner = [], []
        for i, p in enumerate(self.points):
            v = self.to_map(p["axis"], p["raw"])
            seg = p.get("seg")
            if seg:
                for x, y in ((seg[0], seg[1]), (seg[2], seg[3])):
                    obs.append(Observation(p["axis"], v, x, y, p["enabled"]))
                    owner.append(i)
            else:
                obs.append(Observation(p["axis"], v, p["px"], p["py"], p["enabled"]))
                owner.append(i)
        return obs, owner

    def point_residuals(self):
        """Per point (map units, pixels): the larger residual of its observations."""
        n = len(self.points)
        res, res_px = [None] * n, [None] * n
        if not self.solution:
            return res, res_px
        for r, rp, i in zip(self.solution.residuals, self.solution.residuals_px, self._owner):
            if r is None:
                continue
            if res[i] is None or abs(r) > abs(res[i]):
                res[i], res_px[i] = r, rp
        return res, res_px

    # ------------------------------------------------------------------ refresh
    def refresh_all(self):
        self.recompute()

    def recompute(self, *_):
        self.solution = None
        msg = ""
        if self.points:
            try:
                obs, self._owner = self.observations()
                self.solution = solve(obs, self.model_combo.currentData())
            except TransformError as e:
                msg = str(e)
        if self.solution:
            s = self.solution
            psx, psy = s.pixel_size()
            msg = ("<b>%s</b> · RMS = %s יח' מפה (%.2f px)<br>גודל פיקסל ≈ %.4g × %.4g · סיבוב ≈ %.3f°"
                   % ("אפיני" if s.model == MODEL_AFFINE else "דמיון (הלמרט)",
                      fmt_num(round(s.rms, 4)), s.rms_px, psx, psy, s.rotation_deg()))
            if not self._solution_trusted():
                msg += ("<br><span style='color:#b36b00'>אין עדיין עודפות לבדיקה – טעות בערך אחד לא תתגלה. "
                        "הוסף לפחות קו נוסף (4 קווים שונים ומעלה).</span>")
            if self.model_combo.currentData() == MODEL_AUTO and s.model == MODEL_SIMILARITY:
                msg += "<br><span style='color:#666'>לאפיני: לפחות 3 נקודות בכל כיוון, לא על ישר אחד "
                msg += "(למשל לחיצה על אותו קו גם למעלה וגם למטה).</span>"
            worst = max(((abs(r), i) for i, r in enumerate(self.point_residuals()[1]) if r is not None),
                        default=(0, 0))
            if worst[0] > max(3.0, 3 * s.rms_px) and len(self.points) > 4:
                msg += "<br><span style='color:#c00'>⚠ שארית גבוהה בנקודה %d – בדוק את הערך או את הכיוון.</span>" \
                       % (worst[1] + 1)
        self.result_label.setText(msg)
        self.btn_run.setEnabled(self.solution is not None)
        self._fill_table()
        self._draw_items()

    def _fill_table(self):
        self._updating = True
        try:
            self.table.setRowCount(len(self.points))
            all_res, all_res_px = self.point_residuals()
            for i, p in enumerate(self.points):
                color = COLOR_X if p["axis"] == AXIS_X else COLOR_Y
                on = QTableWidgetItem("%d" % (i + 1))
                on.setFlags(Qt.ItemFlag.ItemIsUserCheckable | Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable)
                on.setCheckState(Qt.CheckState.Checked if p["enabled"] else Qt.CheckState.Unchecked)
                self.table.setItem(i, COL_ON, on)
                ax = QTableWidgetItem("%s · %s" % (p["axis"], "קו" if p.get("seg") else "נק'"))
                ax.setForeground(color)
                ax.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable)
                ax.setToolTip("קו = ידוע גם כיוון הקו (זוהה אוטומטית או נגרר) · נק' = נקודה בלבד\n"
                              "לחיצה כפולה מחליפה X↔Y")
                self.table.setItem(i, COL_AXIS, ax)
                val = QTableWidgetItem(fmt_num(p["raw"]))
                val.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable | Qt.ItemFlag.ItemIsEditable)
                self.table.setItem(i, COL_VALUE, val)
                for col, num in ((COL_PX, p["px"]), (COL_PY, p["py"])):
                    it = QTableWidgetItem("%.1f" % num)
                    it.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable)
                    self.table.setItem(i, col, it)
                res, res_px = all_res[i], all_res_px[i]
                r1 = QTableWidgetItem("" if res is None else "%.3f" % res)
                r2 = QTableWidgetItem("" if res_px is None else "%.2f" % res_px)
                for it in (r1, r2):
                    it.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable)
                if res_px is not None and self.solution and abs(res_px) > max(3.0, 3 * self.solution.rms_px):
                    r1.setForeground(QColor(200, 0, 0))
                    r2.setForeground(QColor(200, 0, 0))
                self.table.setItem(i, COL_RES, r1)
                self.table.setItem(i, COL_RES_PX, r2)
        finally:
            self._updating = False

    def _table_item_changed(self, item):
        if self._updating:
            return
        i = item.row()
        if i >= len(self.points):
            return
        if item.column() == COL_ON:
            self.points[i]["enabled"] = item.checkState() == Qt.CheckState.Checked
        elif item.column() == COL_VALUE:
            try:
                p = self.points[i]
                raw = parse_value(item.text())
                if raw != p["raw"]:
                    raw = self._check_value(p["axis"], raw, p["px"], p["py"])
                if raw is not None:
                    p["raw"] = raw
            except ValueError:
                QMessageBox.warning(self, "ערך לא תקין", "לא הצלחתי לקרוא מספר מ: %s" % item.text())
        QTimer.singleShot(0, self.recompute)

    def _zoom_to_row(self, row, col):
        if row >= len(self.points):
            return
        p = self.points[row]
        if col == COL_AXIS:
            p["axis"] = AXIS_Y if p["axis"] == AXIS_X else AXIS_X
            self.recompute()
            return
        if col == COL_VALUE:
            return
        self.canvas.setCenter(QgsPointXY(p["px"], -p["py"]))
        self.canvas.refresh()

    def _draw_items(self):
        scene = self.canvas.scene()
        for it in self.canvas_items:
            if isinstance(it, QgsRubberBand):
                it.reset(QgsWkbTypes.LineGeometry)
            scene.removeItem(it)
        self.canvas_items = []

        # fitted grid lines (green dashed) – shows how well each line fits
        if self.solution:
            seen = set()
            for p in self.points:
                key = (p["axis"], round(p["raw"], 9))
                if key in seen:
                    continue
                seen.add(key)
                seg = self.solution.line_in_image(p["axis"], self.to_map(p["axis"], p["raw"]),
                                                  self.img_w, self.img_h)
                if not seg:
                    continue
                rb = QgsRubberBand(self.canvas, QgsWkbTypes.LineGeometry)
                rb.setColor(COLOR_FIT)
                rb.setWidth(1)
                rb.setLineStyle(Qt.PenStyle.DashLine)
                rb.addPoint(QgsPointXY(seg[0][0], -seg[0][1]), False)
                rb.addPoint(QgsPointXY(seg[1][0], -seg[1][1]), True)
                self.canvas_items.append(rb)

        for i, p in enumerate(self.points):
            color = COLOR_X if p["axis"] == AXIS_X else COLOR_Y
            if not p["enabled"]:
                color = QColor(150, 150, 150)
            pt = QgsPointXY(p["px"], -p["py"])
            seg = p.get("seg")
            if seg:  # the detected / dragged piece of line
                rb = QgsRubberBand(self.canvas, QgsWkbTypes.LineGeometry)
                c = QColor(color)
                c.setAlpha(170)
                rb.setColor(c)
                rb.setWidth(4)
                rb.addPoint(QgsPointXY(seg[0], -seg[1]), False)
                rb.addPoint(QgsPointXY(seg[2], -seg[3]), True)
                self.canvas_items.append(rb)
            m = QgsVertexMarker(self.canvas)
            m.setCenter(pt)
            m.setIconType(QgsVertexMarker.ICON_CROSS)
            m.setIconSize(18)
            m.setPenWidth(2)
            m.setColor(color)
            self.canvas_items.append(m)
            lbl = LabelItem(self.canvas, pt, "%d: %s=%s" % (i + 1, p["axis"], fmt_num(p["raw"])), color)
            self.canvas_items.append(lbl)
        self.canvas.refresh()

    # ------------------------------------------------------------------ table actions
    def delete_selected(self):
        rows = sorted({i.row() for i in self.table.selectedIndexes()}, reverse=True)
        for r in rows:
            if r < len(self.points):
                del self.points[r]
        self.refresh_all()

    def clear_points(self):
        if self.points and QMessageBox.question(self, "ניקוי", "למחוק את כל הנקודות?") \
                == QMessageBox.StandardButton.Yes:
            self.points = []
            self.refresh_all()

    def _points_file(self):
        return (self.original_path or "points") + ".gridpoints.csv"

    def save_points(self):
        if not self.points:
            return
        path, _ = QFileDialog.getSaveFileName(self, "שמירת נקודות", self._points_file(), "CSV (*.csv)")
        if not path:
            return
        self._write_points(path)
        self.statusBar().showMessage("נשמר: %s" % path, 5000)

    def _write_points(self, path):
        with open(path, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["axis", "raw_value", "pixel_x", "pixel_y", "enabled",
                        "multiplier=%s" % self.mult.value(), "offset_x=%s" % self.off_x.value(),
                        "offset_y=%s" % self.off_y.value(), "crs=%s" % self.crs_widget.crs().authid()])
            for p in self.points:
                seg = ["%.4f" % v for v in p["seg"]] if p.get("seg") else ["", "", "", ""]
                w.writerow([p["axis"], repr(p["raw"]), "%.4f" % p["px"], "%.4f" % p["py"], int(p["enabled"])] + seg)

    def load_points_dialog(self):
        if not self.source_path:
            QMessageBox.information(self, "טעינת נקודות", "פתח קודם את התמונה.")
            return
        path, _ = QFileDialog.getOpenFileName(self, "טעינת נקודות", os.path.dirname(self._points_file()),
                                              "CSV (*.csv)")
        if path:
            self.load_points(path)

    def load_points(self, path):
        try:
            with open(path, newline="", encoding="utf-8") as fh:
                rows = list(csv.reader(fh))
            header, data = rows[0], rows[1:]
            for h in header[5:]:
                k, _, v = h.partition("=")
                if k == "multiplier":
                    self.mult.setValue(float(v))
                elif k == "offset_x":
                    self.off_x.setValue(float(v))
                elif k == "offset_y":
                    self.off_y.setValue(float(v))
                elif k == "crs" and v:
                    crs = QgsCoordinateReferenceSystem(v)
                    if crs.isValid():
                        self.crs_widget.setCrs(crs)
            self.points = []
            for r in data:
                if len(r) < 5:
                    continue
                seg = None
                if len(r) >= 9 and all(v.strip() for v in r[5:9]):
                    seg = tuple(float(v) for v in r[5:9])
                self.points.append({"axis": r[0], "raw": float(r[1]), "px": float(r[2]), "py": float(r[3]),
                                    "seg": seg, "enabled": r[4] not in ("0", "false", "False")})
        except Exception as e:
            QMessageBox.critical(self, "שגיאה", "קריאת קובץ הנקודות נכשלה:\n%s" % e)
            return
        self.refresh_all()

    # ------------------------------------------------------------------ output
    def run_georef(self):
        if not self.solution:
            return
        out = self.out_file.filePath().strip()
        if not out:
            QMessageBox.warning(self, "פלט", "בחר קובץ פלט.")
            return
        if not out.lower().endswith((".tif", ".tiff")):
            out += ".tif"
        if os.path.abspath(out) == os.path.abspath(self.source_path):
            QMessageBox.warning(self, "פלט", "קובץ הפלט לא יכול להיות קובץ המקור.")
            return
        crs = self.crs_widget.crs()
        if not crs.isValid():
            QMessageBox.warning(self, "מערכת קואורדינטות", "בחר מערכת קואורדינטות.")
            return
        try:
            wkt = crs.toWkt(QgsCoordinateReferenceSystem.WKT_PREFERRED_GDAL)
        except Exception:
            wkt = crs.toWkt()

        self.settings.setValue(SETTINGS + "crs", crs.authid())
        self.settings.setValue(SETTINGS + "mult", self.mult.value())
        self.settings.setValue(SETTINGS + "offx", self.off_x.value())
        self.settings.setValue(SETTINGS + "offy", self.off_y.value())

        # drop an existing layer pointing to the same file before overwriting it
        for lyr in list(QgsProject.instance().mapLayers().values()):
            if os.path.abspath(lyr.source()) == os.path.abspath(out):
                QgsProject.instance().removeMapLayer(lyr.id())

        try:
            self._with_progress("כותב GeoTIFF…", lambda cb: image_io.write_georeferenced(
                self.source_path, out, self.solution.gt, wkt,
                north_up=self.chk_north.isChecked(), world_file=self.chk_world.isChecked(), progress=cb))
        except Exception as e:
            QMessageBox.critical(self, "שגיאה", "יצירת הקובץ נכשלה:\n%s" % e)
            return

        # keep the points next to the image for later corrections
        try:
            self._write_points(self._points_file())
        except OSError:
            pass

        if self.chk_add.isChecked():
            self.iface.addRasterLayer(out, os.path.splitext(os.path.basename(out))[0])
        self.iface.messageBar().pushSuccess('עיגון תצ"א', "נוצר: %s (RMS %.2f px)" % (out, self.solution.rms_px))
        self.statusBar().showMessage("נוצר: %s" % out, 8000)

    def closeEvent(self, e):
        self._clear_temp_marker()
        super().closeEvent(e)

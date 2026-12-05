import csv
import os

from qgis.core import (
    QgsCoordinateReferenceSystem,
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
from .transform import (
    AXIS_X,
    AXIS_Y,
    MODEL_AFFINE,
    MODEL_AUTO,
    MODEL_SIMILARITY,
    Observation,
    TransformError,
    parse_value,
    solve,
    suggest_value,
)

SETTINGS = "grid_line_georef/"
COLOR_X = QColor(31, 95, 210)
COLOR_Y = QColor(217, 72, 15)
COLOR_FIT = QColor(20, 160, 60)

COL_ON, COL_AXIS, COL_VALUE, COL_PX, COL_PY, COL_RES, COL_RES_PX = range(7)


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
        self.act_x = QAction("┃ קו אנכי – X / אורך  [X]", self, checkable=True)
        self.act_x.setShortcut("X")
        self.act_x.setToolTip("לחץ על קו רשת אנכי והקלד את הערך שלידו (Easting / קו אורך)")
        self.act_y = QAction("━ קו אופקי – Y / רוחב  [Y]", self, checkable=True)
        self.act_y.setShortcut("Y")
        self.act_y.setToolTip("לחץ על קו רשת אופקי והקלד את הערך שלידו (Northing / קו רוחב)")
        self.act_pan = QAction("✋ הזזה  [P]", self, checkable=True)
        self.act_pan.setShortcut("P")
        for a in (self.act_x, self.act_y, self.act_pan):
            group.addAction(a)
            tb.addAction(a)
            a.toggled.connect(self._tool_changed)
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
                "מצב: לחץ על קו %s והקלד את המספר שלידו" % ("אנכי (X)" if axis == AXIS_X else "אופקי (Y)"))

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
        axis = self.current_axis()
        if not self.source_path or not axis:
            return
        px, py = map_pt.x(), -map_pt.y()
        if not (0 <= px <= self.img_w and 0 <= py <= self.img_h):
            self.statusBar().showMessage("הלחיצה מחוץ לתמונה", 3000)
            return

        self._show_temp_marker(map_pt, axis)
        raw_vals = [p["raw"] for p in self.points if p["axis"] == axis]
        sugg = suggest_value(axis, px, py, self.solution, raw_vals, lambda v: self.to_raw(axis, v))
        name = "האנכי (X / קו אורך / Easting)" if axis == AXIS_X else "האופקי (Y / קו רוחב / Northing)"
        text = fmt_num(sugg) if sugg is not None else ""
        while True:
            text, ok = QInputDialog.getText(self, "ערך הקו", "הקלד את המספר שמופיע ליד הקו %s:" % name,
                                            QLineEdit.EchoMode.Normal, text)
            if not ok or not text.strip():
                self._clear_temp_marker()
                return
            try:
                raw = parse_value(text)
                break
            except ValueError:
                QMessageBox.warning(self, "ערך לא תקין", "לא הצלחתי לקרוא מספר מ: %s" % text)
        self._clear_temp_marker()
        self.points.append({"axis": axis, "raw": raw, "px": px, "py": py, "enabled": True})
        self.refresh_all()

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

    def _show_temp_marker(self, map_pt, axis):
        self._clear_temp_marker()
        m = QgsVertexMarker(self.canvas)
        m.setCenter(map_pt)
        m.setIconType(QgsVertexMarker.ICON_CIRCLE)
        m.setIconSize(16)
        m.setPenWidth(3)
        m.setColor(COLOR_X if axis == AXIS_X else COLOR_Y)
        self.temp_marker = m

    def _clear_temp_marker(self):
        if self.temp_marker is not None:
            self.canvas.scene().removeItem(self.temp_marker)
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
        return [Observation(p["axis"], self.to_map(p["axis"], p["raw"]), p["px"], p["py"], p["enabled"])
                for p in self.points]

    # ------------------------------------------------------------------ refresh
    def refresh_all(self):
        self.recompute()

    def recompute(self, *_):
        self.solution = None
        msg = ""
        if self.points:
            try:
                self.solution = solve(self.observations(), self.model_combo.currentData())
            except TransformError as e:
                msg = str(e)
        if self.solution:
            s = self.solution
            psx, psy = s.pixel_size()
            msg = ("<b>%s</b> · RMS = %s יח' מפה (%.2f px)<br>גודל פיקסל ≈ %.4g × %.4g · סיבוב ≈ %.3f°"
                   % ("אפיני" if s.model == MODEL_AFFINE else "דמיון (הלמרט)",
                      fmt_num(round(s.rms, 4)), s.rms_px, psx, psy, s.rotation_deg()))
            if self.model_combo.currentData() == MODEL_AUTO and s.model == MODEL_SIMILARITY:
                msg += "<br><span style='color:#666'>לאפיני: לפחות 3 נקודות בכל כיוון, לא על ישר אחד "
                msg += "(למשל לחיצה על אותו קו גם למעלה וגם למטה).</span>"
            worst = max((abs(r), i) for i, r in enumerate(s.residuals_px) if r is not None)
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
            for i, p in enumerate(self.points):
                color = COLOR_X if p["axis"] == AXIS_X else COLOR_Y
                on = QTableWidgetItem("%d" % (i + 1))
                on.setFlags(Qt.ItemFlag.ItemIsUserCheckable | Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable)
                on.setCheckState(Qt.CheckState.Checked if p["enabled"] else Qt.CheckState.Unchecked)
                self.table.setItem(i, COL_ON, on)
                ax = QTableWidgetItem("X ┃" if p["axis"] == AXIS_X else "Y ━")
                ax.setForeground(color)
                ax.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable)
                ax.setToolTip("לחיצה כפולה מחליפה כיוון")
                self.table.setItem(i, COL_AXIS, ax)
                val = QTableWidgetItem(fmt_num(p["raw"]))
                val.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable | Qt.ItemFlag.ItemIsEditable)
                self.table.setItem(i, COL_VALUE, val)
                for col, num in ((COL_PX, p["px"]), (COL_PY, p["py"])):
                    it = QTableWidgetItem("%.1f" % num)
                    it.setFlags(Qt.ItemFlag.ItemIsEnabled | Qt.ItemFlag.ItemIsSelectable)
                    self.table.setItem(i, col, it)
                res = res_px = None
                if self.solution:
                    res, res_px = self.solution.residuals[i], self.solution.residuals_px[i]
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
                self.points[i]["raw"] = parse_value(item.text())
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
                w.writerow([p["axis"], repr(p["raw"]), "%.4f" % p["px"], "%.4f" % p["py"], int(p["enabled"])])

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
            self.points = [{"axis": r[0], "raw": float(r[1]), "px": float(r[2]), "py": float(r[3]),
                            "enabled": r[4] not in ("0", "false", "False")} for r in data if len(r) >= 5]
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

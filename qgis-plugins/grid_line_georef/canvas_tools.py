from qgis.core import QgsPointXY, QgsWkbTypes
from qgis.gui import QgsMapCanvasItem, QgsMapTool, QgsRubberBand
from qgis.PyQt.QtCore import QPointF, QRectF, Qt, pyqtSignal
from qgis.PyQt.QtGui import QColor, QCursor, QFont, QPainterPath, QPen


class LineClickTool(QgsMapTool):
    """Left click = add a point on a grid line (auto-snapped to the line),
    left drag along a line/tick = add the line itself (two points, gives its direction),
    right click = delete the nearest point."""

    leftClicked = pyqtSignal(QgsPointXY)
    dragged = pyqtSignal(QgsPointXY, QgsPointXY)
    rightClicked = pyqtSignal(QgsPointXY)

    DRAG_PX = 8

    def __init__(self, canvas):
        super().__init__(canvas)
        self.setCursor(QCursor(Qt.CursorShape.CrossCursor))
        self._press = None
        self._press_screen = None
        self._band = None

    def _clear_band(self):
        if self._band is not None:
            self._band.reset(QgsWkbTypes.LineGeometry)
            self.canvas().scene().removeItem(self._band)
            self._band = None

    def canvasPressEvent(self, e):
        if e.button() == Qt.MouseButton.LeftButton:
            self._press = QgsPointXY(e.mapPoint())
            self._press_screen = e.pos()

    def canvasMoveEvent(self, e):
        if self._press is None:
            return
        d = e.pos() - self._press_screen
        if abs(d.x()) + abs(d.y()) < self.DRAG_PX:
            return
        if self._band is None:
            self._band = QgsRubberBand(self.canvas(), QgsWkbTypes.LineGeometry)
            self._band.setColor(QColor(255, 0, 255))
            self._band.setWidth(2)
        self._band.reset(QgsWkbTypes.LineGeometry)
        self._band.addPoint(self._press, False)
        self._band.addPoint(QgsPointXY(e.mapPoint()), True)

    def canvasReleaseEvent(self, e):
        pt = QgsPointXY(e.mapPoint())
        if e.button() == Qt.MouseButton.LeftButton and self._press is not None:
            d = e.pos() - self._press_screen
            start = self._press
            self._press = None
            self._clear_band()
            if abs(d.x()) + abs(d.y()) >= self.DRAG_PX:
                self.dragged.emit(start, pt)
            else:
                self.leftClicked.emit(pt)
        elif e.button() == Qt.MouseButton.RightButton:
            self.rightClicked.emit(pt)

    def deactivate(self):
        self._press = None
        self._clear_band()
        super().deactivate()


class LabelItem(QgsMapCanvasItem):
    """A text label with a white halo, anchored to a map point."""

    def __init__(self, canvas, point, text, color):
        super().__init__(canvas)
        self.point = QgsPointXY(point)
        self.text = text
        self.color = QColor(color)
        self.font = QFont()
        self.font.setPointSize(9)
        self.font.setBold(True)
        self.setZValue(20)
        self.updatePosition()

    def boundingRect(self):
        return QRectF(-4, -24, 12 + 9 * len(self.text), 30)

    def updatePosition(self):
        self.setPos(self.toCanvasCoordinates(self.point))

    def paint(self, painter, option=None, widget=None):
        path = QPainterPath()
        path.addText(QPointF(8, -8), self.font, self.text)
        painter.setRenderHint(painter.RenderHint.Antialiasing, True)
        painter.setPen(QPen(QColor(255, 255, 255, 230), 3.5))
        painter.drawPath(path)
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(self.color)
        painter.drawPath(path)

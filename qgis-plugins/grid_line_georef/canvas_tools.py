from qgis.core import QgsPointXY
from qgis.gui import QgsMapCanvasItem, QgsMapTool
from qgis.PyQt.QtCore import QPointF, QRectF, Qt, pyqtSignal
from qgis.PyQt.QtGui import QColor, QCursor, QFont, QPainterPath, QPen


class LineClickTool(QgsMapTool):
    """Left click = add a point on a grid line, right click = delete the nearest point."""

    leftClicked = pyqtSignal(QgsPointXY)
    rightClicked = pyqtSignal(QgsPointXY)

    def __init__(self, canvas):
        super().__init__(canvas)
        self.setCursor(QCursor(Qt.CursorShape.CrossCursor))

    def canvasReleaseEvent(self, e):
        pt = QgsPointXY(e.mapPoint())
        if e.button() == Qt.MouseButton.LeftButton:
            self.leftClicked.emit(pt)
        elif e.button() == Qt.MouseButton.RightButton:
            self.rightClicked.emit(pt)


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

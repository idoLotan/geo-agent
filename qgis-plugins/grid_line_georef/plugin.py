import os

from qgis.PyQt.QtGui import QIcon
from qgis.PyQt.QtWidgets import QAction


class GridLineGeorefPlugin:
    def __init__(self, iface):
        self.iface = iface
        self.action = None
        self.window = None

    def initGui(self):
        icon = QIcon(os.path.join(os.path.dirname(__file__), "icon.svg"))
        self.action = QAction(icon, 'עיגון תצ"א לפי קווי רשת', self.iface.mainWindow())
        self.action.triggered.connect(self.run)
        self.iface.addToolBarIcon(self.action)
        self.iface.addPluginToRasterMenu('עיגון לפי קווי רשת', self.action)

    def unload(self):
        if self.window is not None:
            self.window.close()
            self.window = None
        self.iface.removePluginRasterMenu('עיגון לפי קווי רשת', self.action)
        self.iface.removeToolBarIcon(self.action)

    def run(self):
        if self.window is None:
            from .georef_window import GeorefWindow
            self.window = GeorefWindow(self.iface)
        self.window.show()
        self.window.raise_()
        self.window.activateWindow()

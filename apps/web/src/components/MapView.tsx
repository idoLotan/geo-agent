import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import maplibregl, { type GeoJSONSource, type LngLatBoundsLike, type Map as MlMap } from 'maplibre-gl';
import type { BBox, GeoJSONFeatureCollection, GeoJSONGeometry, LayerInfo, SelectedFeature } from '@gis/shared';
import { api } from '../api';

export interface AnalysisLayerView {
  id: string;
  title: string;
  kind: 'query' | 'analysis' | 'suitability';
  visible: boolean;
  color: string;
  data: GeoJSONFeatureCollection;
}

export interface MapViewHandle {
  fitBounds(b: BBox): void;
  getView(): { bbox: BBox; zoom: number } | null;
}

interface Props {
  layers: LayerInfo[];
  visible: Record<string, boolean>;
  analysisLayers: AnalysisLayerView[];
  highlight: { layerId: string; featureIds: (string | number)[] } | null;
  drawing: boolean;
  drawnGeometry: GeoJSONGeometry | null;
  onDrawComplete(g: GeoJSONGeometry | null): void;
  /** Features under the last click: the first is the primary selection, the rest are the other layers at that spot. */
  selected: SelectedFeature[];
  onSelect(s: SelectedFeature[]): void;
  basemap: boolean;
}

const EMPTY: GeoJSONFeatureCollection = { type: 'FeatureCollection', features: [] };
const TOP = 'sel-line'; // everything is inserted below the selection / drawing overlays

const BLANK_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '© OpenStreetMap contributors',
      maxzoom: 19,
    },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#eef1f4' } },
    { id: 'osm', type: 'raster', source: 'osm', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.55 } },
  ],
};

function styleLayerIds(prefix: string) {
  return [`${prefix}-fill`, `${prefix}-line`, `${prefix}-circle`];
}

function boundsOf(fc: GeoJSONFeatureCollection): BBox | null {
  let b: BBox | null = null;
  const visit = (c: any) => {
    if (typeof c[0] === 'number') {
      b = b ? [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])] : [c[0], c[1], c[0], c[1]];
    } else c.forEach(visit);
  };
  fc.features.forEach((f) => f.geometry && visit(f.geometry.coordinates));
  return b;
}

type Style = { color: string; opacity?: number; size?: number; outlineColor?: string; categoryField?: string; categoryColors?: Record<string, string> };

function addStyledLayers(map: MlMap, prefix: string, source: string, geometryType: string, style: Style, choropleth?: { field: string; min: number; max: number }) {
  const g = geometryType.toLowerCase();
  if (g.includes('polygon')) {
    const categories = style.categoryField && style.categoryColors ? Object.entries(style.categoryColors).flat() : null;
    const fillColor: any = choropleth
      ? ['interpolate', ['linear'], ['coalesce', ['get', choropleth.field], 0], choropleth.min, '#fff7ed', choropleth.max, style.color]
      : categories
        ? ['match', ['to-string', ['get', style.categoryField!]], ...categories, style.color]
        : style.color;
    map.addLayer({ id: `${prefix}-fill`, type: 'fill', source, paint: { 'fill-color': fillColor, 'fill-opacity': choropleth ? 0.65 : style.opacity ?? 0.3 } }, TOP);
    map.addLayer({ id: `${prefix}-line`, type: 'line', source, paint: { 'line-color': style.outlineColor ?? style.color, 'line-width': prefix.startsWith('reg-neighborhoods') ? 2 : 1 } }, TOP);
  } else if (g.includes('line')) {
    map.addLayer(
      { id: `${prefix}-line`, type: 'line', source, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': style.color, 'line-width': style.size ?? 2 } },
      TOP,
    );
  } else {
    map.addLayer(
      {
        id: `${prefix}-circle`,
        type: 'circle',
        source,
        paint: { 'circle-color': style.color, 'circle-radius': style.size ?? 5, 'circle-stroke-color': style.outlineColor ?? '#fff', 'circle-stroke-width': 1.5 },
      },
      TOP,
    );
  }
}

function propsTable(title: string, props: Record<string, unknown>): HTMLElement {
  const el = document.createElement('div');
  el.className = 'popup';
  const h = document.createElement('div');
  h.className = 'popup-title';
  h.textContent = title;
  el.appendChild(h);
  const t = document.createElement('table');
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('_') || v === null || typeof v === 'object') continue;
    const tr = document.createElement('tr');
    const a = document.createElement('td');
    a.textContent = k;
    const b = document.createElement('td');
    b.textContent = typeof v === 'number' ? (Number.isInteger(v) ? v.toLocaleString() : v.toFixed(1)) : String(v);
    tr.append(a, b);
    t.appendChild(tr);
  }
  el.appendChild(t);
  return el;
}

export const MapView = forwardRef<MapViewHandle, Props>(function MapView(props, ref) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MlMap | null>(null);
  const [ready, setReady] = useState(false);
  const registryData = useRef(new Map<string, GeoJSONFeatureCollection>());
  const [loadedLayers, setLoadedLayers] = useState<Set<string>>(new Set());
  const addedAnalysis = useRef(new Map<string, maplibregl.Marker[]>());
  const drawPts = useRef<[number, number][]>([]);
  const propsRef = useRef(props);
  propsRef.current = props;
  const popup = useRef(new maplibregl.Popup({ closeButton: true, maxWidth: '320px' }));

  useImperativeHandle(ref, () => ({
    fitBounds(b) {
      mapRef.current?.fitBounds(b as LngLatBoundsLike, { padding: 60, maxZoom: 16, duration: 900 });
    },
    getView() {
      const m = mapRef.current;
      if (!m) return null;
      const b = m.getBounds();
      return { bbox: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((v) => Math.round(v * 1e6) / 1e6) as BBox, zoom: m.getZoom() };
    },
  }));

  // ---- init map -------------------------------------------------------------------------------
  useEffect(() => {
    const map = new maplibregl.Map({ container: container.current!, style: BLANK_STYLE, center: [34.89, 31.965], zoom: 12.5, attributionControl: { compact: true } });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), 'top-left');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    map.on('load', () => {
      map.addSource('selection', { type: 'geojson', data: EMPTY });
      map.addSource('highlight', { type: 'geojson', data: EMPTY });
      map.addSource('drawn', { type: 'geojson', data: EMPTY });
      map.addSource('draft', { type: 'geojson', data: EMPTY });
      map.addLayer({ id: 'hl-fill', type: 'fill', source: 'highlight', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': '#facc15', 'fill-opacity': 0.35 } });
      map.addLayer({ id: 'hl-circle', type: 'circle', source: 'highlight', filter: ['==', '$type', 'Point'], paint: { 'circle-color': '#facc15', 'circle-radius': 9, 'circle-opacity': 0.8 } });
      map.addLayer({ id: TOP, type: 'line', source: 'selection', paint: { 'line-color': '#facc15', 'line-width': 3 } });
      map.addLayer({ id: 'sel-circle', type: 'circle', source: 'selection', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 10, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#facc15', 'circle-stroke-width': 3 } });
      map.addLayer({ id: 'drawn-fill', type: 'fill', source: 'drawn', paint: { 'fill-color': '#0ea5e9', 'fill-opacity': 0.12 } });
      map.addLayer({ id: 'drawn-line', type: 'line', source: 'drawn', paint: { 'line-color': '#0284c7', 'line-width': 2.5, 'line-dasharray': [2, 1] } });
      map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', paint: { 'line-color': '#0284c7', 'line-width': 2 } });
      map.addLayer({ id: 'draft-pts', type: 'circle', source: 'draft', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 4, 'circle-color': '#0284c7' } });
      setReady(true);
    });

    map.on('click', (e) => {
      const p = propsRef.current;
      if (p.drawing) {
        drawPts.current.push([e.lngLat.lng, e.lngLat.lat]);
        updateDraft();
        return;
      }
      const interactive = map.getStyle().layers.filter((l) => (l.id.startsWith('reg-') || l.id.startsWith('an-')) && map.getLayoutProperty(l.id, 'visibility') !== 'none').map((l) => l.id);
      // points first, then lines, then polygons - the most specific feature wins
      const hits = map.queryRenderedFeatures(e.point, { layers: interactive });
      hits.sort((a, b) => rank(a.layer.type) - rank(b.layer.type));
      const f = hits[0];
      if (!f) {
        popup.current.remove();
        p.onSelect([]);
        return;
      }
      const layerOf = (h: typeof f) => h.layer.id.replace(/^(reg|an)-/, '').replace(/-(fill|line|circle)$/, '');
      const layerId = layerOf(f);
      const isAnalysis = f.layer.id.startsWith('an-');
      const title = isAnalysis ? p.analysisLayers.find((a) => a.id === layerId)?.title ?? layerId : p.layers.find((l) => l.id === layerId)?.title ?? layerId;
      popup.current.setLngLat(e.lngLat).setDOMContent(propsTable(title, f.properties ?? {})).addTo(map);
      // one feature per layer under the click (e.g. the parcel, its zoning zone and its neighborhood)
      const seen = new Set<string>();
      const selection: SelectedFeature[] = [];
      for (const h of hits) {
        const id = layerOf(h);
        if (seen.has(id)) continue;
        seen.add(id);
        selection.push({ layerId: id, featureId: (h.id ?? h.properties?.id) as string | number, properties: h.properties ?? {} });
      }
      p.onSelect(selection);
    });
    map.on('dblclick', (e) => {
      if (!propsRef.current.drawing) return;
      e.preventDefault();
      finishDraw();
    });
    map.on('mousemove', (e) => {
      if (propsRef.current.drawing) {
        map.getCanvas().style.cursor = 'crosshair';
        return;
      }
      const ids = map.getStyle().layers.filter((l) => l.id.startsWith('reg-') || l.id.startsWith('an-')).map((l) => l.id);
      map.getCanvas().style.cursor = map.queryRenderedFeatures(e.point, { layers: ids }).length ? 'pointer' : '';
    });
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && propsRef.current.drawing) {
        drawPts.current = [];
        updateDraft();
        propsRef.current.onDrawComplete(propsRef.current.drawnGeometry);
      }
      if (ev.key === 'Enter' && propsRef.current.drawing) finishDraw();
    };
    window.addEventListener('keydown', onKey);

    function rank(t: string) {
      return t === 'circle' ? 0 : t === 'line' ? 1 : 2;
    }
    function updateDraft() {
      const pts = drawPts.current;
      const features: any[] = pts.map((c) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: c }, properties: {} }));
      if (pts.length > 1) features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [...pts, pts[0]] }, properties: {} });
      (map.getSource('draft') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features });
    }
    function finishDraw() {
      // a dblclick also fires two clicks: drop the duplicate vertex
      const pts = drawPts.current.filter((c, i, a) => i === 0 || Math.hypot(c[0] - a[i - 1][0], c[1] - a[i - 1][1]) > 1e-7);
      drawPts.current = [];
      updateDraft();
      if (pts.length < 3) return;
      propsRef.current.onDrawComplete({ type: 'Polygon', coordinates: [[...pts, pts[0]]] });
    }

    return () => {
      window.removeEventListener('keydown', onKey);
      map.remove();
    };
  }, []);

  // ---- drawing mode toggles double-click zoom ------------------------------------------------------
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (props.drawing) map.doubleClickZoom.disable();
    else map.doubleClickZoom.enable();
  }, [props.drawing]);

  // ---- registry layers ---------------------------------------------------------------------------
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || props.layers.length === 0) return;
    let cancelled = false;
    (async () => {
      const order = (g: string) => (g.includes('Polygon') ? 0 : g.includes('Line') ? 1 : 2);
      const sorted = [...props.layers].sort((a, b) => order(a.geometryType) - order(b.geometryType));
      const data = await Promise.all(sorted.map((l) => (registryData.current.get(l.id) ? Promise.resolve(registryData.current.get(l.id)!) : api.layerGeoJSON(l.id))));
      if (cancelled) return;
      let all: BBox | null = null;
      sorted.forEach((l, i) => {
        registryData.current.set(l.id, data[i]);
        const src = `reg-${l.id}`;
        if (map.getSource(src)) return;
        map.addSource(src, { type: 'geojson', data: data[i] as any });
        let choropleth;
        if (l.style.choroplethField) {
          const vals = data[i].features.map((f) => Number(f.properties[l.style.choroplethField!] ?? 0));
          choropleth = { field: l.style.choroplethField, min: Math.min(...vals), max: Math.max(...vals) };
        }
        addStyledLayers(map, src, src, l.geometryType, l.style, choropleth);
        const b = boundsOf(data[i]);
        if (b) all = all ? [Math.min(all[0], b[0]), Math.min(all[1], b[1]), Math.max(all[2], b[2]), Math.max(all[3], b[3])] : b;
      });
      if (all) map.fitBounds(all as LngLatBoundsLike, { padding: 30, duration: 0 });
      setLoadedLayers(new Set(sorted.map((l) => l.id)));
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, props.layers]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    for (const l of props.layers) {
      for (const id of styleLayerIds(`reg-${l.id}`)) {
        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', props.visible[l.id] ? 'visible' : 'none');
      }
    }
  }, [props.visible, props.layers, ready, loadedLayers]);

  useEffect(() => {
    const map = mapRef.current;
    if (map && ready) map.setLayoutProperty('osm', 'visibility', props.basemap ? 'visible' : 'none');
  }, [props.basemap, ready]);

  // ---- analysis layers ------------------------------------------------------------------------------
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const wanted = new Set(props.analysisLayers.map((a) => a.id));
    for (const [id, markers] of addedAnalysis.current) {
      if (wanted.has(id)) continue;
      styleLayerIds(`an-${id}`).forEach((l) => map.getLayer(l) && map.removeLayer(l));
      if (map.getSource(`an-${id}`)) map.removeSource(`an-${id}`);
      markers.forEach((m) => m.remove());
      addedAnalysis.current.delete(id);
    }
    for (const a of props.analysisLayers) {
      const src = `an-${a.id}`;
      if (!addedAnalysis.current.has(a.id)) {
        map.addSource(src, { type: 'geojson', data: a.data as any });
        const gtype = a.data.features[0]?.geometry?.type ?? 'Polygon';
        const isChoropleth = a.data.features.some((f) => typeof f.properties.count === 'number' && f.properties.zone_id !== undefined);
        if (isChoropleth) {
          const counts = a.data.features.map((f) => Number(f.properties.count));
          addStyledLayers(map, src, src, gtype, { color: a.color, outlineColor: a.color }, { field: 'count', min: Math.min(...counts), max: Math.max(...counts, 1) });
        } else {
          addStyledLayers(map, src, src, gtype, {
            color: a.color,
            opacity: a.kind === 'suitability' ? 0.75 : 0.45,
            outlineColor: a.kind === 'suitability' ? '#7c2d12' : a.color,
            size: gtype.includes('Line') ? 4 : 7,
          });
        }
        const markers: maplibregl.Marker[] = [];
        for (const f of a.data.features) {
          const label = a.kind === 'suitability' ? f.properties.label : isChoropleth ? f.properties.count : null;
          if (label === undefined || label === null || !f.geometry) continue;
          const b = boundsOf({ type: 'FeatureCollection', features: [f] })!;
          const el = document.createElement('div');
          el.className = a.kind === 'suitability' ? 'candidate-marker' : 'count-marker';
          if (a.kind === 'suitability') {
            const b = document.createElement('b');
            b.textContent = String(label);
            const sc = document.createElement('span');
            sc.textContent = Number(f.properties.score).toFixed(1);
            el.append(b, sc);
          } else el.textContent = String(label);
          markers.push(new maplibregl.Marker({ element: el }).setLngLat([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]).addTo(map));
        }
        addedAnalysis.current.set(a.id, markers);
      }
      const vis = a.visible ? 'visible' : 'none';
      styleLayerIds(src).forEach((l) => map.getLayer(l) && map.setLayoutProperty(l, 'visibility', vis));
      addedAnalysis.current.get(a.id)!.forEach((m) => (m.getElement().style.display = a.visible ? '' : 'none'));
    }
  }, [props.analysisLayers, ready]);

  // ---- selection / highlight / drawn polygon ------------------------------------------------------------
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const sel = props.selected[0];
    let features: any[] = [];
    if (sel) {
      const reg = registryData.current.get(sel.layerId);
      const an = props.analysisLayers.find((a) => a.id === sel.layerId)?.data;
      const src = reg ?? an;
      features = (src?.features ?? []).filter((f) => String(f.id) === String(sel.featureId));
    }
    (map.getSource('selection') as GeoJSONSource).setData({ type: 'FeatureCollection', features });
    if (!sel) popup.current.remove();
  }, [props.selected, ready, props.analysisLayers]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const h = props.highlight;
    const src = h ? registryData.current.get(h.layerId) ?? props.analysisLayers.find((a) => a.id === h.layerId)?.data : undefined;
    const ids = new Set((h?.featureIds ?? []).map(String));
    const features = (src?.features ?? []).filter((f) => ids.has(String(f.id)) || ids.has(String(f.properties._source_id)));
    (map.getSource('highlight') as GeoJSONSource).setData({ type: 'FeatureCollection', features: features as any });
  }, [props.highlight, ready, props.analysisLayers]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const g = props.drawnGeometry;
    (map.getSource('drawn') as GeoJSONSource).setData({ type: 'FeatureCollection', features: g ? [{ type: 'Feature', geometry: g as any, properties: {} }] : [] });
  }, [props.drawnGeometry, ready]);

  return <div ref={container} className="map" />;
});

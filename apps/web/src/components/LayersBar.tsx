import type { LayerInfo } from '@gis/shared';
import type { AnalysisLayerView } from './MapView';

interface Props {
  layers: LayerInfo[];
  visible: Record<string, boolean>;
  onToggle(id: string): void;
  analysisLayers: AnalysisLayerView[];
  onToggleAnalysis(id: string): void;
  onZoomAnalysis(id: string): void;
  onRemoveAnalysis(id: string): void;
  basemap: boolean;
  onBasemap(v: boolean): void;
}

function swatch(l: { geometryType: string; color: string }) {
  const g = l.geometryType.toLowerCase();
  return <i className={`swatch ${g.includes('point') ? 'pt' : g.includes('line') ? 'ln' : 'pg'}`} style={{ background: l.color, borderColor: l.color }} />;
}

export function LayersBar(p: Props) {
  const groups = new Map<string, LayerInfo[]>();
  for (const l of p.layers) groups.set(l.group ?? 'Other', [...(groups.get(l.group ?? 'Other') ?? []), l]);
  return (
    <div className="layersbar">
      <div className="layers-col">
        <h4>Layers</h4>
        <div className="layer-groups">
          {[...groups].map(([g, ls]) => (
            <div key={g} className="layer-group">
              <div className="muted small">{g}</div>
              {ls.map((l) => (
                <label key={l.id} title={l.description}>
                  <input type="checkbox" checked={!!p.visible[l.id]} onChange={() => p.onToggle(l.id)} />
                  {swatch({ geometryType: l.geometryType, color: l.style.color })}
                  {l.title}
                </label>
              ))}
            </div>
          ))}
          <div className="layer-group">
            <div className="muted small">Basemap</div>
            <label title="OpenStreetMap tiles (needs internet; the demo city is fictional)">
              <input type="checkbox" checked={p.basemap} onChange={(e) => p.onBasemap(e.target.checked)} /> OSM
            </label>
          </div>
        </div>
      </div>
      <div className="results-col">
        <h4>Analysis results</h4>
        {p.analysisLayers.length === 0 && <div className="muted small">Layers created by the agent appear here.</div>}
        <div className="result-list">
          {p.analysisLayers.map((a) => (
            <div key={a.id} className="result-item">
              <input type="checkbox" checked={a.visible} onChange={() => p.onToggleAnalysis(a.id)} />
              {swatch({ geometryType: a.data.features[0]?.geometry?.type ?? 'Polygon', color: a.color })}
              <span dir="auto" className="result-title" title={a.id}>
                {a.title}
              </span>
              <span className="muted small">
                {a.kind} · {a.data.features.length}
              </span>
              <button className="icon" title="Zoom" onClick={() => p.onZoomAnalysis(a.id)}>
                ⤢
              </button>
              <button className="icon" title="Remove from map" onClick={() => p.onRemoveAnalysis(a.id)}>
                ✕
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

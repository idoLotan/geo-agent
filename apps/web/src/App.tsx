import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentEvent, Candidate, Constraint, Criterion, GeoJSONGeometry, LayerInfo, MapAction, MapContext, SelectedFeature, SuitabilityResult } from '@gis/shared';
import { api } from './api';
import { CriteriaSection, ResultsSection } from './components/AnalysisPanel';
import { ChatPanel, type ChatMessage } from './components/ChatPanel';
import { LayersBar } from './components/LayersBar';
import { MapView, type AnalysisLayerView, type MapViewHandle } from './components/MapView';

const PALETTE = ['#ea580c', '#0891b2', '#db2777', '#65a30d', '#7c3aed', '#ca8a04'];
const uid = () => Math.random().toString(36).slice(2, 10);

export function App() {
  const mapRef = useRef<MapViewHandle>(null);
  const [health, setHealth] = useState<{ mode: string; model: string | null } | null>(null);
  const [layers, setLayers] = useState<LayerInfo[]>([]);
  const [visible, setVisible] = useState<Record<string, boolean>>({});
  const [analysisLayers, setAnalysisLayers] = useState<AnalysisLayerView[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [criteria, setCriteria] = useState<{ title: string; criteria: Criterion[]; constraints: Constraint[] } | null>(null);
  const [analysis, setAnalysis] = useState<SuitabilityResult | null>(null);
  const [selected, setSelected] = useState<SelectedFeature[]>([]);
  const [drawing, setDrawing] = useState(false);
  const [drawn, setDrawn] = useState<GeoJSONGeometry | null>(null);
  const [highlight, setHighlight] = useState<{ layerId: string; featureIds: (string | number)[] } | null>(null);
  const [basemap, setBasemap] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sessionId = useRef(`web-${uid()}${uid()}`);

  useEffect(() => {
    api.health().then(setHealth).catch((e) => setError(`API not reachable: ${e.message}`));
    api
      .layers()
      .then((ls) => {
        setLayers(ls);
        setVisible(Object.fromEntries(ls.map((l) => [l.id, l.visibleByDefault])));
      })
      .catch((e) => setError(`Could not load layers: ${e.message}`));
  }, []);

  const addAnalysisLayer = useCallback(async (id: string, title: string) => {
    let exists = false;
    setAnalysisLayers((prev) => {
      exists = prev.some((a) => a.id === id);
      return exists ? prev.map((a) => (a.id === id ? { ...a, visible: true } : a)) : prev;
    });
    if (exists) return;
    const [meta, data] = await Promise.all([api.analysis(id), api.analysisGeoJSON(id)]);
    setAnalysisLayers((prev) => {
      if (prev.some((a) => a.id === id)) return prev;
      const color = meta.kind === 'suitability' ? PALETTE[0] : PALETTE[1 + (prev.filter((p) => p.kind !== 'suitability').length % (PALETTE.length - 1))];
      // a new query result replaces the previous one of the same kind on screen (kept in the list, hidden)
      const next = prev.map((p) => (p.kind === meta.kind && meta.kind !== 'analysis' ? { ...p, visible: false } : p));
      return [...next, { id, title: title || meta.title, kind: meta.kind, visible: true, color, data }];
    });
  }, []);

  const applyMapActions = useCallback(
    (actions: MapAction[]) => {
      for (const a of actions) {
        switch (a.type) {
          case 'ADD_LAYER':
            addAnalysisLayer(a.layerId, a.title).catch((e) => setError(e.message));
            break;
          case 'FIT_BOUNDS':
            mapRef.current?.fitBounds(a.bounds);
            break;
          case 'SHOW_LAYER':
          case 'HIDE_LAYER':
            setVisible((v) => ({ ...v, [a.layerId]: a.type === 'SHOW_LAYER' }));
            break;
          case 'HIGHLIGHT_FEATURES':
            setHighlight({ layerId: a.layerId, featureIds: a.featureIds });
            break;
          case 'CLEAR_HIGHLIGHT':
            setHighlight(null);
            break;
        }
      }
    },
    [addAnalysisLayer],
  );

  const mapContext = (): MapContext => {
    const view = mapRef.current?.getView();
    return {
      bbox: view?.bbox,
      zoom: view?.zoom,
      activeLayers: Object.entries(visible)
        .filter(([, v]) => v)
        .map(([k]) => k),
      selectedFeatures: selected,
      selectedGeometry: drawn,
    };
  };

  const send = async (text: string) => {
    const agentId = uid();
    const ctx = mapContext();
    const notes = [ctx.selectedGeometry && 'drawn polygon', ctx.selectedFeatures?.length && `selected ${ctx.selectedFeatures[0].layerId} #${ctx.selectedFeatures[0].featureId}`].filter(Boolean);
    setMessages((m) => [
      ...m,
      { id: uid(), role: 'user', text, steps: [], contextNote: notes.length ? `map context: ${notes.join(', ')}` : undefined },
      { id: agentId, role: 'agent', text: '', steps: [], pending: true },
    ]);
    setBusy(true);
    setHighlight(null);
    const patch = (fn: (m: ChatMessage) => ChatMessage) => setMessages((ms) => ms.map((m) => (m.id === agentId ? fn(m) : m)));
    const onEvent = (e: AgentEvent) => {
      switch (e.type) {
        case 'status':
          patch((m) => ({ ...m, steps: [...m.steps, { id: uid(), kind: 'status', text: e.text }] }));
          break;
        case 'tool_call':
          patch((m) => ({ ...m, steps: [...m.steps, { id: e.id, kind: 'tool', text: e.name, tool: e.name, server: e.server }] }));
          break;
        case 'tool_result':
          patch((m) => ({ ...m, steps: m.steps.map((s) => (s.id === e.id ? { ...s, ok: e.ok, summary: e.summary, durationMs: e.durationMs } : s)) }));
          break;
        case 'text_delta':
          patch((m) => ({ ...m, text: m.text + e.text }));
          break;
        case 'criteria':
          setCriteria({ title: e.title, criteria: e.criteria, constraints: e.constraints });
          break;
        case 'analysis':
          setAnalysis(e.result);
          break;
        case 'map_actions':
          applyMapActions(e.actions);
          break;
        case 'done':
          patch((m) => ({ ...m, pending: false, text: m.text || e.message }));
          break;
        case 'error':
          patch((m) => ({ ...m, pending: false, error: e.message }));
          break;
      }
    };
    try {
      await api.chat({ sessionId: sessionId.current, message: text, mapContext: ctx }, onEvent);
    } catch (err) {
      patch((m) => ({ ...m, error: (err as Error).message }));
    } finally {
      patch((m) => ({ ...m, pending: false }));
      setBusy(false);
    }
  };

  const generateReport = async () => {
    if (!analysis) return;
    setReporting(true);
    try {
      const blob = await api.report(analysis.analysisId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `site-analysis-${analysis.analysisId}.pdf`;
      a.click();
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setReporting(false);
    }
  };

  const zoomCandidate = (c: Candidate) => {
    mapRef.current?.fitBounds(c.bbox);
    if (analysis) setHighlight({ layerId: analysis.analysisId, featureIds: [c.featureId] });
  };

  const primary = selected[0];
  const chips = [
    drawn && 'Drawn polygon',
    primary && `Selected: ${String(primary.properties?.name ?? primary.properties?.parcel_number ?? primary.properties?.label ?? `${primary.layerId} #${primary.featureId}`)}`,
    ...selected.slice(1).filter((s) => s.properties?.name).map((s) => `in ${s.layerId}: ${String(s.properties!.name)}`),
  ].filter(Boolean) as string[];

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">◎</span> GIS AI Agent <span className="muted">· Demo City</span>
        </div>
        <div className="header-actions">
          {health && (
            <span className={`mode ${health.mode}`} title={health.mode === 'llm' ? 'Claude tool-calling agent' : 'No LLM key configured: rule-based planner driving the same MCP tools'}>
              {health.mode === 'llm' ? `LLM · ${health.model}` : 'Offline demo planner'}
            </span>
          )}
          <button className={drawing ? 'active' : ''} onClick={() => setDrawing(!drawing)} title="Click to add vertices, double-click or Enter to finish, Esc to cancel">
            {drawing ? 'Drawing… (double-click to finish)' : '✎ Draw area'}
          </button>
          {(drawn || selected.length > 0) && (
            <button
              onClick={() => {
                setDrawn(null);
                setSelected([]);
              }}
            >
              Clear selection
            </button>
          )}
          <button className="primary" disabled={!analysis || reporting} onClick={generateReport}>
            {reporting ? 'Generating…' : 'Generate report'}
          </button>
        </div>
      </header>
      {error && (
        <div className="error-banner" onClick={() => setError(null)}>
          {error} (click to dismiss)
        </div>
      )}
      <main>
        <div className="map-wrap">
          <MapView
            ref={mapRef}
            layers={layers}
            visible={visible}
            analysisLayers={analysisLayers}
            highlight={highlight}
            drawing={drawing}
            drawnGeometry={drawn}
            onDrawComplete={(g) => {
              setDrawing(false);
              setDrawn(g);
            }}
            selected={selected}
            onSelect={setSelected}
            basemap={basemap}
          />
        </div>
        <aside className="panel">
          <div className="panel-title">AI Assistant</div>
          <ChatPanel messages={messages} busy={busy} onSend={send} contextChips={chips} />
          {(criteria || analysis) && (
            <div className="analysis-area">
              {criteria && <CriteriaSection view={criteria} />}
              {analysis && <ResultsSection result={analysis} onZoom={zoomCandidate} onReport={generateReport} reporting={reporting} />}
            </div>
          )}
        </aside>
      </main>
      <footer>
        <LayersBar
          layers={layers}
          visible={visible}
          onToggle={(id) => setVisible((v) => ({ ...v, [id]: !v[id] }))}
          analysisLayers={analysisLayers}
          onToggleAnalysis={(id) => setAnalysisLayers((ls) => ls.map((a) => (a.id === id ? { ...a, visible: !a.visible } : a)))}
          onZoomAnalysis={(id) => {
            const a = analysisLayers.find((x) => x.id === id);
            if (!a) return;
            api.analysis(id).then((m) => m.bbox && mapRef.current?.fitBounds(m.bbox));
          }}
          onRemoveAnalysis={(id) => setAnalysisLayers((ls) => ls.filter((a) => a.id !== id))}
          basemap={basemap}
          onBasemap={setBasemap}
        />
      </footer>
    </div>
  );
}

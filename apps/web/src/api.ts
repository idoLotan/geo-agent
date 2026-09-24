import type { AgentEvent, AnalysisLayerSummary, GeoJSONFeatureCollection, LayerInfo, MapContext } from '@gis/shared';

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error((await res.json().catch(() => ({ error: res.statusText }))).error ?? res.statusText);
  return res.json() as Promise<T>;
}

export const api = {
  health: () => fetch('/api/health').then((r) => json<{ ok: boolean; mode: 'llm' | 'scripted'; model: string | null }>(r)),
  layers: () => fetch('/api/layers').then((r) => json<LayerInfo[]>(r)),
  layerGeoJSON: (id: string) => fetch(`/api/layers/${encodeURIComponent(id)}/geojson`).then((r) => json<GeoJSONFeatureCollection>(r)),
  analysis: (id: string) => fetch(`/api/analysis/${encodeURIComponent(id)}`).then((r) => json<AnalysisLayerSummary>(r)),
  analysisGeoJSON: (id: string) => fetch(`/api/analysis/${encodeURIComponent(id)}/geojson`).then((r) => json<GeoJSONFeatureCollection>(r)),

  async report(id: string): Promise<Blob> {
    const res = await fetch(`/api/analysis/${encodeURIComponent(id)}/report`, { method: 'POST' });
    if (!res.ok) throw new Error((await res.json().catch(() => ({ error: res.statusText }))).error);
    return res.blob();
  },

  /** POST /api/chat and read the Server-Sent Events stream. */
  async chat(body: { sessionId: string; message: string; mapContext: MapContext }, onEvent: (e: AgentEvent) => void, signal?: AbortSignal) {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`Chat request failed (${res.status})`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = chunk
          .split('\n')
          .filter((l) => l.startsWith('data: '))
          .map((l) => l.slice(6))
          .join('\n');
        if (data) onEvent(JSON.parse(data) as AgentEvent);
      }
    }
  },
};

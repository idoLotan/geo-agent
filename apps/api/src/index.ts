import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { GisAgent, McpGisClient } from '@gis/agent';
import { analysisGeoJSON, createPool, describeLayer, getAnalysis, GisToolError, layerGeoJSON, listAnalyses, Registry } from '@gis/gis';
import type { AgentEvent, ChatRequest, SuitabilityResult } from '@gis/shared';
import { buildReport } from './report.js';

const PORT = Number(process.env.API_PORT ?? 4000);
const MCP_URL = process.env.MCP_URL ?? 'http://localhost:7001/mcp';

// Read access for map display + report generation. Agent-initiated DB work goes through MCP only.
const db = createPool(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/gis');
const registry = Registry.load();
const agent = new GisAgent({ connect: (sessionId) => McpGisClient.connectHttp(MCP_URL, sessionId) });

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

app.get('/api/health', async (_req, res) => {
  await db.query('SELECT 1');
  res.json({ ok: true, mode: agent.mode, model: agent.model ?? null, mcp: MCP_URL });
});

// ---- layers ------------------------------------------------------------------------------
app.get('/api/layers', (_req, res) => {
  res.json(registry.list().map((l) => registry.info(l)));
});

app.get(
  '/api/layers/:id',
  wrap(async (req, res) => {
    const layer = registry.get(String(req.params.id));
    const d = await describeLayer({ db, registry }, { layerId: layer.id });
    res.json({ ...registry.info(layer), featureCount: d.featureCount, bbox: d.bbox });
  }),
);

app.get(
  '/api/layers/:id/geojson',
  wrap(async (req, res) => {
    res.json(await layerGeoJSON(db, registry, String(req.params.id)));
  }),
);

// ---- analysis results ---------------------------------------------------------------------
app.get(
  '/api/analysis',
  wrap(async (req, res) => {
    res.json(await listAnalyses(db, typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined));
  }),
);

app.get(
  '/api/analysis/:id',
  wrap(async (req, res) => {
    res.json(await getAnalysis(db, String(req.params.id)));
  }),
);

app.get(
  '/api/analysis/:id/geojson',
  wrap(async (req, res) => {
    res.json(await analysisGeoJSON(db, String(req.params.id)));
  }),
);

app.post(
  '/api/analysis/:id/report',
  wrap(async (req, res) => {
    const analysis = await getAnalysis(db, String(req.params.id));
    const meta = analysis.metadata as { result?: SuitabilityResult; userRequest?: string; narrative?: string };
    if (analysis.kind !== 'suitability' || !meta.result) {
      throw new GisToolError('Reports are available for suitability analyses only');
    }
    const pdf = await buildReport(db, registry, { result: meta.result, request: meta.userRequest, narrative: meta.narrative, createdAt: analysis.createdAt });
    res
      .status(200)
      .set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="site-analysis-${analysis.analysisId}.pdf"` })
      .send(pdf);
  }),
);

// ---- sessions (transparency) ----------------------------------------------------------------
app.get('/api/sessions/:id', (req, res) => {
  const s = agent.getSession(String(req.params.id));
  if (!s) return void res.status(404).json({ error: 'Unknown session' });
  res.json({
    id: s.id,
    turns: s.turns,
    layersUsed: [...s.layersUsed],
    operations: [...s.operations],
    results: [...s.results.values()],
    lastAnalysisId: s.lastAnalysis?.analysisId ?? null,
  });
});

// ---- chat (Server-Sent Events over POST) ----------------------------------------------------------
app.post(
  '/api/chat',
  wrap(async (req, res) => {
    const body = req.body as ChatRequest;
    if (!body?.message || typeof body.message !== 'string') {
      res.status(400).json({ error: 'message is required' });
      return;
    }
    const sessionId = body.sessionId && /^[\w-]{6,64}$/.test(body.sessionId) ? body.sessionId : randomUUID();
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = (e: AgentEvent) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };
    const heartbeat = setInterval(() => !res.writableEnded && res.write(': ping\n\n'), 15000);

    const before = agent.getSession(sessionId)?.lastAnalysis?.analysisId;
    try {
      const text = await agent.runTurn(sessionId, body.message.slice(0, 4000), body.mapContext, send);
      // Attach the request + the agent's explanation to a new analysis, for the PDF report.
      const after = agent.getSession(sessionId)?.lastAnalysis?.analysisId;
      if (after && after !== before) {
        await db.query(
          `UPDATE agent_results.analysis_layers SET metadata = metadata || jsonb_build_object('userRequest', $2::text, 'narrative', $3::text) WHERE analysis_id = $1`,
          [after, body.message, text],
        );
      }
      send({ type: 'done', message: text });
    } catch (err) {
      console.error('[api] chat turn failed', err);
      send({ type: 'error', message: (err as Error).message });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }),
);

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  const status = err instanceof GisToolError ? 400 : 500;
  if (status === 500) console.error('[api]', err);
  if (!res.headersSent) res.status(status).json({ error: err.message });
});

app.listen(PORT, () => console.log(`[api] listening on :${PORT} (agent mode: ${agent.mode}${agent.model ? `, model ${agent.model}` : ''}, MCP ${MCP_URL})`));

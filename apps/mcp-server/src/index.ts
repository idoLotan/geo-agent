import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createPool, Registry } from '@gis/gis';
import { createServer } from './server.js';

const PORT = Number(process.env.MCP_PORT ?? 7001);
const db = createPool(process.env.MCP_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://gis_agent:gis_agent@localhost:5432/gis');
const registry = Registry.load();

const app = express();
app.use(express.json({ limit: '5mb' }));

app.get('/health', async (_req, res) => {
  try {
    await db.query('SELECT 1');
    res.json({ ok: true, layers: registry.list().length });
  } catch (err) {
    res.status(503).json({ ok: false, error: (err as Error).message });
  }
});

// Stateless Streamable HTTP: a fresh server + transport per request.
app.post('/mcp', async (req, res) => {
  const server = createServer({ db, registry });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp] request failed', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
  }
});
app.get('/mcp', (_req, res) => res.status(405).json({ error: 'Method not allowed (stateless server)' }));
app.delete('/mcp', (_req, res) => res.status(405).json({ error: 'Method not allowed (stateless server)' }));

app.listen(PORT, () => console.log(`[mcp] GIS MCP server listening on :${PORT}/mcp (${registry.list().length} layers)`));

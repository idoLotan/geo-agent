/**
 * End-to-end agent turns in offline (scripted) mode: agent -> MCP client -> MCP server -> PostGIS.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AgentEvent } from '@gis/shared';
import { createPool, Registry, type Pool } from '@gis/gis';
import { createServer } from '../../../apps/mcp-server/src/server.js';
import { GisAgent } from '../src/agent.js';
import { McpGisClient } from '../src/mcpClient.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://gis_agent:gis_agent@localhost:5432/gis';
let db: Pool;
let agent: GisAgent;
let dbAvailable = true;

beforeAll(async () => {
  db = createPool(url);
  try {
    await db.query('SELECT 1 FROM public.parcels LIMIT 1');
  } catch {
    dbAvailable = false;
    return;
  }
  const registry = Registry.load();
  agent = new GisAgent({
    mode: 'scripted',
    connect: async () => {
      const server = createServer({ db, registry });
      const [c, s] = InMemoryTransport.createLinkedPair();
      await server.connect(s);
      return McpGisClient.connect(c);
    },
  });
});

afterAll(async () => {
  await agent?.close();
  await db?.end();
});

async function turn(sessionId: string, message: string, mapContext = {}) {
  const events: AgentEvent[] = [];
  const text = await agent.runTurn(sessionId, message, mapContext, (e) => events.push(e));
  return { text, events, tools: events.filter((e) => e.type === 'tool_call').map((e) => (e as { name: string }).name) };
}

const d = () => (dbAvailable ? describe : describe.skip);

d()('scripted agent', () => {
  it('runs the kindergarten workflow end to end (Hebrew)', async () => {
    const { text, events, tools } = await turn('s1', 'מצא לי שלוש חלופות אפשריות להקמת גן ילדים חדש.');
    expect(tools).toEqual(expect.arrayContaining(['list_layers', 'get_analysis_template', 'describe_layer', 'run_suitability_analysis']));
    expect(events.some((e) => e.type === 'status' && /population/.test(e.text))).toBe(true);
    const criteria = events.find((e) => e.type === 'criteria');
    expect(criteria).toBeTruthy();
    const analysis = events.find((e) => e.type === 'analysis') as Extract<AgentEvent, { type: 'analysis' }>;
    expect(analysis.result.candidates).toHaveLength(3);
    const actions = events.filter((e) => e.type === 'map_actions').flatMap((e) => (e as Extract<AgentEvent, { type: 'map_actions' }>).actions);
    expect(actions.map((a) => a.type)).toEqual(expect.arrayContaining(['ADD_LAYER', 'FIT_BOUNDS']));
    expect(text).toMatch(/חלופה A/);
    expect(text).toMatch(/ציון/);
    expect(agent.getSession('s1')?.lastAnalysis?.analysisId).toBe(analysis.result.analysisId);
  });

  it('honours the requested number of alternatives (English)', async () => {
    const { events } = await turn('s2', 'Find 2 alternatives for a new kindergarten');
    const analysis = events.find((e) => e.type === 'analysis') as Extract<AgentEvent, { type: 'analysis' }>;
    expect(analysis.result.candidates).toHaveLength(2);
  });

  it('"Show me all schools" queries and shows the layer', async () => {
    const { text, tools } = await turn('s3', 'Show me all schools');
    expect(tools).toEqual(['query_features', 'set_layer_visibility', 'show_on_map']);
    expect(text).toMatch(/15/);
  });

  it('"How many schools are in this neighborhood?" uses the selected feature', async () => {
    const { text, events } = await turn('s3', 'How many schools are in this neighborhood?', {
      selectedFeatures: [{ layerId: 'neighborhoods', featureId: 1, properties: { name: 'Old Town' } }],
    });
    const call = events.find((e) => e.type === 'tool_call' && e.name === 'query_features') as Extract<AgentEvent, { type: 'tool_call' }>;
    expect((call.args as any).spatialFilter).toEqual({ type: 'feature', layerId: 'neighborhoods', featureId: 1 });
    expect(text).toMatch(/Old Town/);
  });

  it('"Show parcels within 500m of schools" runs features_within_distance', async () => {
    const { tools, events } = await turn('s3', 'Show parcels within 500m of schools');
    expect(tools[0]).toBe('features_within_distance');
    const call = events.find((e) => e.type === 'tool_call') as Extract<AgentEvent, { type: 'tool_call' }>;
    expect(call.args).toMatchObject({ sourceLayer: 'parcels', targetLayer: 'schools', distanceMeters: 500, invert: false });
  });

  it('"Zoom to the results" emits FIT_BOUNDS for the latest result', async () => {
    const { events } = await turn('s3', 'Zoom to the results');
    const actions = events.filter((e) => e.type === 'map_actions').flatMap((e) => (e as Extract<AgentEvent, { type: 'map_actions' }>).actions);
    expect(actions[0].type).toBe('FIT_BOUNDS');
  });

  it('analyzes only a drawn polygon', async () => {
    const hood = await db.query(`SELECT ST_AsGeoJSON(ST_Transform(geom, 4326))::json AS g FROM public.neighborhoods WHERE id = 5`);
    const poly = { type: 'Polygon', coordinates: hood.rows[0].g.coordinates[0] };
    const { events } = await turn('s4', 'מצא חלופות לגן ילדים רק בשטח שסימנתי', { selectedGeometry: poly });
    const run = events.find((e) => e.type === 'tool_call' && e.name === 'run_suitability_analysis') as Extract<AgentEvent, { type: 'tool_call' }>;
    expect((run.args as any).studyArea).toEqual(poly);
    const analysis = events.find((e) => e.type === 'analysis') as Extract<AgentEvent, { type: 'analysis' }>;
    expect(analysis.result.provenance.candidatesEvaluated).toBeLessThan(1000);
  });
});

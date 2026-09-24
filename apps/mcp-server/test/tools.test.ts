/**
 * Integration tests for every MCP GIS tool, through a real MCP client/server pair
 * (in-memory transport) against the demo PostGIS database.
 *
 *   TEST_DATABASE_URL=postgres://gis_agent:gis_agent@localhost:5432/gis npm test
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPool, Registry, type Pool } from '@gis/gis';
import { createServer } from '../src/server.js';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://gis_agent:gis_agent@localhost:5432/gis';
let db: Pool;
let client: Client;
let dbAvailable = true;

beforeAll(async () => {
  db = createPool(url);
  try {
    await db.query('SELECT 1 FROM public.parcels LIMIT 1');
  } catch {
    dbAvailable = false;
    return;
  }
  const server = createServer({ db, registry: Registry.load() });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterAll(async () => {
  await client?.close();
  await db?.end();
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
  const text = res.content[0]?.text ?? '';
  return { isError: !!res.isError, text, json: res.isError ? null : JSON.parse(text) };
}

const d = () => (dbAvailable ? describe : describe.skip);

d()('MCP GIS tools', () => {
  it('exposes the GIS tools and no raw SQL tool', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'list_layers',
        'describe_layer',
        'query_features',
        'features_within_distance',
        'intersect_layers',
        'buffer_features',
        'summarize_by_zone',
        'calculate_area',
        'get_layer_statistics',
        'create_analysis_layer',
        'get_analysis_template',
        'run_suitability_analysis',
      ]),
    );
    expect(names.some((n) => /sql/i.test(n))).toBe(false);
  });

  it('list_layers returns registry layers', async () => {
    const { json } = await call('list_layers');
    const ids = json.map((l: { id: string }) => l.id);
    expect(ids).toEqual(expect.arrayContaining(['schools', 'kindergartens', 'parcels', 'population', 'public_land', 'major_roads']));
    expect(json[0]).not.toHaveProperty('table'); // table names are not exposed to the agent
  });

  it('describe_layer returns fields, CRS and count', async () => {
    const { json } = await call('describe_layer', { layerId: 'kindergartens' });
    expect(json.crs).toBe(2039);
    expect(json.featureCount).toBe(25);
    expect(json.geometryType).toBe('Point');
    expect(json.fields.map((f: { name: string }) => f.name)).toContain('capacity');
  });

  it('describe_layer rejects unknown layers', async () => {
    const res = await call('describe_layer', { layerId: 'pg_user' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Unknown layer/);
  });

  it('query_features filters by attribute', async () => {
    const all = await call('query_features', { layerId: 'schools' });
    const elem = await call('query_features', { layerId: 'schools', filters: { type: 'elementary' } });
    expect(all.json.featureCount).toBe(15);
    expect(elem.json.featureCount).toBeGreaterThan(0);
    expect(elem.json.featureCount).toBeLessThan(15);
    expect(elem.json.sample.every((s: { type: string }) => s.type === 'elementary')).toBe(true);
    expect(elem.json.analysisId).toMatch(/^q_/);
    expect(elem.json.bbox).toHaveLength(4);
  });

  it('query_features supports operators and a feature spatial filter', async () => {
    const big = await call('query_features', { layerId: 'population', filters: { children_0_6: { op: 'gte', value: 900 } } });
    expect(big.json.sample.every((s: { children_0_6: number }) => s.children_0_6 >= 900)).toBe(true);
    const inHood = await call('query_features', { layerId: 'kindergartens', spatialFilter: { type: 'feature', layerId: 'neighborhoods', featureId: 1 } });
    expect(inHood.json.featureCount).toBe(6);
  });

  it('query_features rejects fields outside the registry and treats values as data (no SQL injection)', async () => {
    const badField = await call('query_features', { layerId: 'schools', filters: { 'name; DROP TABLE schools': 'x' } });
    expect(badField.isError).toBe(true);
    expect(badField.text).toMatch(/not available/);
    const injection = await call('query_features', { layerId: 'schools', filters: { name: "x' OR '1'='1" } });
    expect(injection.isError).toBe(false);
    expect(injection.json.featureCount).toBe(0);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM public.schools');
    expect(rows[0].n).toBe(15);
  });

  it('features_within_distance uses meters in EPSG:2039', async () => {
    const near = await call('features_within_distance', { sourceLayer: 'parcels', targetLayer: 'schools', distanceMeters: 500 });
    const far = await call('features_within_distance', { sourceLayer: 'parcels', targetLayer: 'schools', distanceMeters: 500, invert: true });
    expect(near.json.featureCount + far.json.featureCount).toBe(1000);
    expect(near.json.sample.every((s: { nearest_schools_m: number }) => s.nearest_schools_m <= 500)).toBe(true);
    expect(far.json.sample.every((s: { nearest_schools_m: number }) => s.nearest_schools_m > 500)).toBe(true);
    expect(near.json.provenance.operations).toContain('ST_DWithin');
  });

  it('features_within_distance enforces allowed operations', async () => {
    const res = await call('features_within_distance', { sourceLayer: 'neighborhoods', targetLayer: 'schools', distanceMeters: 100 });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not allowed/);
  });

  it('intersect_layers returns intersecting features and overlays', async () => {
    const f = await call('intersect_layers', { layerA: 'public_land', layerB: 'land_use', filtersB: { land_use: 'residential' } });
    expect(f.json.featureCount).toBeGreaterThan(0);
    expect(f.json.featureCount).toBeLessThanOrEqual(40);
    const o = await call('intersect_layers', { layerA: 'public_land', layerB: 'population', mode: 'overlay' });
    expect(o.json.featureCount).toBeGreaterThanOrEqual(40);
    expect(o.json.sample[0]).toHaveProperty('area_sqm');
  });

  it('buffer_features buffers and dissolves', async () => {
    const res = await call('buffer_features', { layerId: 'major_roads', distanceMeters: 100, dissolve: true });
    expect(res.json.featureCount).toBe(1);
    expect(res.json.totalAreaSqm).toBeGreaterThan(1_000_000);
  });

  it('summarize_by_zone counts points per zone', async () => {
    const { json } = await call('summarize_by_zone', { pointLayer: 'kindergartens', zoneLayer: 'neighborhoods', sumField: 'capacity' });
    expect(json.zones).toHaveLength(6);
    expect(json.zones.reduce((s: number, z: { count: number }) => s + z.count, 0)).toBe(25);
    expect(json.zones[0].count).toBeGreaterThanOrEqual(json.zones[5].count);
    expect(json.zones[0]).toHaveProperty('sum');
  });

  it('calculate_area computes square meters, grouped', async () => {
    const { json } = await call('calculate_area', { layerId: 'land_use', groupBy: 'land_use' });
    expect(json.totalAreaSqm).toBeCloseTo(30_000_000, -3);
    expect(json.byGroup.length).toBeGreaterThan(2);
  });

  it('get_layer_statistics returns numeric and categorical stats', async () => {
    const num = await call('get_layer_statistics', { layerId: 'population', field: 'children_0_6' });
    expect(num.json.count).toBe(30);
    expect(num.json.max).toBeGreaterThanOrEqual(num.json.avg);
    const cat = await call('get_layer_statistics', { layerId: 'schools', field: 'type' });
    expect(cat.json.valueCounts.reduce((s: number, v: { count: number }) => s + v.count, 0)).toBe(15);
    const count = await call('get_layer_statistics', { layerId: 'schools', spatialFilter: { type: 'feature', layerId: 'neighborhoods', featureId: 2 } });
    expect(typeof count.json.count).toBe('number');
  });

  it('create_analysis_layer promotes earlier results into a named layer', async () => {
    const q = await call('query_features', { layerId: 'public_land', filters: { owner: 'Municipality' } });
    const res = await call('create_analysis_layer', { name: 'municipal_land', title: 'Municipal land', fromResultIds: [q.json.analysisId] });
    expect(res.json.featureCount).toBe(q.json.featureCount);
    const bad = await call('create_analysis_layer', { name: 'x', title: 'bad', fromResultIds: ['q_missing'] });
    expect(bad.isError).toBe(true);
  });

  it('get_analysis_template returns explicit criteria and weights', async () => {
    const { json } = await call('get_analysis_template', { useCase: 'kindergarten' });
    const sum = json.criteria.reduce((s: number, c: { weight: number }) => s + c.weight, 0);
    expect(sum).toBeCloseTo(1);
    expect(json.criteria.map((c: { id: string }) => c.id)).toEqual(['children', 'service_gap', 'public_ownership', 'accessibility', 'road_safety']);
  });

  it('run_suitability_analysis ranks separated candidates and stores a polygon layer', async () => {
    const template = (await call('get_analysis_template', { useCase: 'kindergarten' })).json;
    const { json } = await call('run_suitability_analysis', template);
    expect(json.candidates).toHaveLength(3);
    const scores = json.candidates.map((c: { totalScore: number }) => c.totalScore);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(json.candidates.map((c: { label: string }) => c.label)).toEqual(['A', 'B', 'C']);
    expect(json.provenance.layersUsed).toEqual(expect.arrayContaining(['parcels', 'population', 'kindergartens', 'public_land', 'roads', 'major_roads']));
    expect(json.provenance.operations).toEqual(expect.arrayContaining(['ST_DWithin', 'ST_Distance', 'ST_Intersection', 'ST_Area']));
    // hard constraint: every candidate is > 500 m from an existing kindergarten
    for (const c of json.candidates) {
      const gap = c.scores.find((s: { criterionId: string }) => s.criterionId === 'service_gap');
      expect(gap.rawValue).toBeGreaterThan(500);
    }
    const { rows } = await db.query(
      `SELECT count(*)::int AS n, bool_and(ST_GeometryType(geom) LIKE '%Polygon') AS poly FROM agent_results.analysis_features WHERE analysis_id = $1`,
      [json.analysisId],
    );
    expect(rows[0]).toEqual({ n: 3, poly: true });
    // deterministic: same request, same ranking
    const again = (await call('run_suitability_analysis', template)).json;
    expect(again.candidates.map((c: { featureId: string }) => c.featureId)).toEqual(json.candidates.map((c: { featureId: string }) => c.featureId));
  });

  it('run_suitability_analysis respects a study area and reports empty results clearly', async () => {
    const template = (await call('get_analysis_template', { useCase: 'kindergarten' })).json;
    const tiny = { type: 'Polygon', coordinates: [[[0, 0], [0.0001, 0], [0.0001, 0.0001], [0, 0]]] };
    const res = await call('run_suitability_analysis', { ...template, studyArea: tiny });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/No candidates remain/);
  });
});

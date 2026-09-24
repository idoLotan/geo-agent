import type { BBox, LayerDefinition } from '@gis/shared';
import type { Pool } from '../db.js';
import { GisToolError } from '../errors.js';
import { buildFilters, buildSpatialFilter, geojsonParam, Params, where, type Filters, type SpatialFilter } from '../filters.js';
import { col, geomExpr, idCol, propsExpr, quoteIdent, type Registry, tableRef } from '../registry.js';
import { parseBox, persistResult } from '../results.js';

export interface GisContext {
  db: Pool;
  registry: Registry;
  sessionId?: string | null;
}

/** Every tool reports which layers and PostGIS operations it used - shown in the transparency panel. */
export interface Provenance {
  layers: string[];
  operations: string[];
}

export interface ResultSetSummary {
  analysisId: string;
  featureCount: number;
  bbox: BBox | null;
  /** Attribute sample (never geometry - geometry stays in PostGIS and goes to the map by id). */
  sample: Record<string, unknown>[];
  truncated: boolean;
  provenance: Provenance;
}

const SAMPLE_SIZE = 15;
const MAX_FEATURES = 5000;

async function sampleOf(ctx: GisContext, analysisId: string, featureCount: number) {
  const { rows } = await ctx.db.query(
    `SELECT properties FROM agent_results.analysis_features WHERE analysis_id = $1 ORDER BY id LIMIT ${SAMPLE_SIZE}`,
    [analysisId],
  );
  return { sample: rows.map((r) => r.properties), truncated: featureCount > SAMPLE_SIZE };
}

// ---------------------------------------------------------------------------
// list_layers / describe_layer
// ---------------------------------------------------------------------------

export function listLayers(ctx: GisContext) {
  return ctx.registry.list().map((l) => ({
    id: l.id,
    title: l.title,
    description: l.description,
    geometryType: l.geometryType,
    fields: l.fields.map((f) => f.name),
    allowedOperations: l.allowedOperations,
  }));
}

export async function describeLayer(ctx: GisContext, args: { layerId: string }) {
  const layer = ctx.registry.get(args.layerId);
  const { rows } = await ctx.db.query(
    `SELECT count(*) AS n, ST_Extent(ST_Transform(${geomExpr(ctx.registry, layer, 't')}, 4326))::text AS box FROM ${tableRef(layer)} t`,
  );
  return {
    id: layer.id,
    title: layer.title,
    description: layer.description,
    geometryType: layer.geometryType,
    crs: ctx.registry.analysisSrid,
    storageCrs: layer.srid,
    featureCount: Number(rows[0].n),
    bbox: parseBox(rows[0].box),
    fields: layer.fields,
    displayField: layer.displayField,
    allowedOperations: layer.allowedOperations,
  };
}

// ---------------------------------------------------------------------------
// query_features
// ---------------------------------------------------------------------------

export interface QueryFeaturesArgs {
  layerId: string;
  filters?: Filters;
  spatialFilter?: SpatialFilter;
  limit?: number;
  title?: string;
}

export async function queryFeatures(ctx: GisContext, args: QueryFeaturesArgs): Promise<ResultSetSummary> {
  const { registry } = ctx;
  const layer = registry.get(args.layerId, 'query');
  const params = new Params();
  const clauses = [...buildFilters(registry, layer, 't', args.filters, params), ...buildSpatialFilter(registry, layer, 't', args.spatialFilter, params)];
  const limit = Math.min(args.limit ?? MAX_FEATURES, MAX_FEATURES);
  const sql = `SELECT ${idCol(layer, 't')} AS source_id, ${geomExpr(registry, layer, 't')} AS geom, ${propsExpr(layer, 't')} AS properties
               FROM ${tableRef(layer)} t ${where(clauses)} ORDER BY ${idCol(layer, 't')} LIMIT ${limit}`;
  const res = await persistResult(
    ctx.db,
    {
      sessionId: ctx.sessionId,
      kind: 'query',
      layerName: `${layer.id}_query`,
      title: args.title ?? `${layer.title} (query)`,
      sourceLayer: layer.id,
      metadata: { tool: 'query_features', args },
    },
    sql,
    params.values,
  );
  const operations = ['SELECT'];
  if (args.spatialFilter) operations.push('ST_Intersects');
  if (args.spatialFilter?.type !== 'feature' && args.spatialFilter) operations.push('ST_Transform');
  const layers = [layer.id, ...(args.spatialFilter?.type === 'feature' ? [args.spatialFilter.layerId] : [])];
  return { ...res, ...(await sampleOf(ctx, res.analysisId, res.featureCount)), provenance: { layers, operations } };
}

// ---------------------------------------------------------------------------
// features_within_distance  (ST_DWithin in EPSG:2039)
// ---------------------------------------------------------------------------

export interface WithinDistanceArgs {
  sourceLayer: string;
  targetLayer: string;
  distanceMeters: number;
  sourceFilters?: Filters;
  targetFilters?: Filters;
  spatialFilter?: SpatialFilter;
  /** true = return source features that are NOT within the distance (i.e. further away). */
  invert?: boolean;
  title?: string;
}

export async function featuresWithinDistance(ctx: GisContext, args: WithinDistanceArgs): Promise<ResultSetSummary> {
  const { registry } = ctx;
  if (!(args.distanceMeters > 0 && args.distanceMeters <= 20000)) throw new GisToolError('distanceMeters must be between 0 and 20000');
  const src = registry.get(args.sourceLayer, 'distance');
  const tgt = registry.get(args.targetLayer, 'distance');
  const params = new Params();
  const d = params.add(args.distanceMeters);
  const srcClauses = [...buildFilters(registry, src, 's', args.sourceFilters, params), ...buildSpatialFilter(registry, src, 's', args.spatialFilter, params)];
  const tgtClauses = buildFilters(registry, tgt, 't', args.targetFilters, params);
  const sg = geomExpr(registry, src, 's');
  const tg = geomExpr(registry, tgt, 't');
  const exists = `EXISTS (SELECT 1 FROM ${tableRef(tgt)} t WHERE ST_DWithin(${sg}, ${tg}, ${d}::float8) ${tgtClauses.map((c) => `AND ${c}`).join(' ')})`;
  const sql = `
    SELECT ${idCol(src, 's')} AS source_id, ${sg} AS geom,
           ${propsExpr(src, 's')} || jsonb_build_object('nearest_${tgt.id}_m', round(n.dist::numeric, 1)) AS properties
    FROM ${tableRef(src)} s
    CROSS JOIN LATERAL (
      SELECT min(ST_Distance(${sg}, ${tg})) AS dist FROM ${tableRef(tgt)} t ${where(tgtClauses)}
    ) n
    ${where([...srcClauses, args.invert ? `NOT ${exists}` : exists])}
    ORDER BY ${idCol(src, 's')} LIMIT ${MAX_FEATURES}`;
  const res = await persistResult(
    ctx.db,
    {
      sessionId: ctx.sessionId,
      kind: 'query',
      layerName: `${src.id}_${args.invert ? 'beyond' : 'within'}_${args.distanceMeters}m_of_${tgt.id}`,
      title: args.title ?? `${src.title} ${args.invert ? 'further than' : 'within'} ${args.distanceMeters} m of ${tgt.title}`,
      sourceLayer: src.id,
      metadata: { tool: 'features_within_distance', args },
    },
    sql,
    params.values,
  );
  return {
    ...res,
    ...(await sampleOf(ctx, res.analysisId, res.featureCount)),
    provenance: { layers: [src.id, tgt.id], operations: ['ST_DWithin', 'ST_Distance'] },
  };
}

// ---------------------------------------------------------------------------
// intersect_layers  (ST_Intersects / ST_Intersection)
// ---------------------------------------------------------------------------

export interface IntersectArgs {
  layerA: string;
  layerB: string;
  filtersA?: Filters;
  filtersB?: Filters;
  /** features: features of A that intersect B. overlay: the geometric intersection pieces with attributes of both. */
  mode?: 'features' | 'overlay';
  spatialFilter?: SpatialFilter;
  title?: string;
}

export async function intersectLayers(ctx: GisContext, args: IntersectArgs): Promise<ResultSetSummary> {
  const { registry } = ctx;
  const a = registry.get(args.layerA, 'intersect');
  const b = registry.get(args.layerB, 'intersect');
  const params = new Params();
  const aClauses = [...buildFilters(registry, a, 'a', args.filtersA, params), ...buildSpatialFilter(registry, a, 'a', args.spatialFilter, params)];
  const bClauses = buildFilters(registry, b, 'b', args.filtersB, params);
  const ag = geomExpr(registry, a, 'a');
  const bg = geomExpr(registry, b, 'b');
  const mode = args.mode ?? 'features';
  let sql: string;
  if (mode === 'features') {
    sql = `SELECT ${idCol(a, 'a')} AS source_id, ${ag} AS geom, ${propsExpr(a, 'a')} AS properties
           FROM ${tableRef(a)} a
           ${where([...aClauses, `EXISTS (SELECT 1 FROM ${tableRef(b)} b WHERE ST_Intersects(${ag}, ${bg}) ${bClauses.map((c) => `AND ${c}`).join(' ')})`])}
           ORDER BY ${idCol(a, 'a')} LIMIT ${MAX_FEATURES}`;
  } else {
    const prefixed = (layer: LayerDefinition, alias: string) =>
      `jsonb_build_object(${layer.fields.map((f) => `'${layer.id}_${f.name}', ${alias}.${quoteIdent(f.name)}`).join(', ')})`;
    sql = `SELECT ${idCol(a, 'a')}::text || '-' || ${idCol(b, 'b')}::text AS source_id, x.geom,
                  ${prefixed(a, 'a')} || ${prefixed(b, 'b')} || jsonb_build_object('area_sqm', round(ST_Area(x.geom)::numeric, 1)) AS properties
           FROM ${tableRef(a)} a JOIN ${tableRef(b)} b ON ST_Intersects(${ag}, ${bg})
           CROSS JOIN LATERAL (SELECT ST_CollectionExtract(ST_Intersection(${ag}, ${bg}), 3) AS geom) x
           ${where([...aClauses, ...bClauses, 'NOT ST_IsEmpty(x.geom)'])}
           LIMIT ${MAX_FEATURES}`;
  }
  const res = await persistResult(
    ctx.db,
    {
      sessionId: ctx.sessionId,
      kind: 'query',
      layerName: `${a.id}_x_${b.id}`,
      title: args.title ?? `${a.title} intersecting ${b.title}`,
      sourceLayer: a.id,
      metadata: { tool: 'intersect_layers', args },
    },
    sql,
    params.values,
  );
  return {
    ...res,
    ...(await sampleOf(ctx, res.analysisId, res.featureCount)),
    provenance: { layers: [a.id, b.id], operations: mode === 'features' ? ['ST_Intersects'] : ['ST_Intersects', 'ST_Intersection', 'ST_Area'] },
  };
}

// ---------------------------------------------------------------------------
// buffer_features
// ---------------------------------------------------------------------------

export interface BufferArgs {
  layerId: string;
  distanceMeters: number;
  filters?: Filters;
  dissolve?: boolean;
  title?: string;
}

export async function bufferFeatures(ctx: GisContext, args: BufferArgs): Promise<ResultSetSummary> {
  const { registry } = ctx;
  if (!(args.distanceMeters > 0 && args.distanceMeters <= 5000)) throw new GisToolError('distanceMeters must be between 0 and 5000');
  const layer = registry.get(args.layerId, 'buffer');
  const params = new Params();
  const d = params.add(args.distanceMeters);
  const clauses = buildFilters(registry, layer, 't', args.filters, params);
  const g = geomExpr(registry, layer, 't');
  const sql = args.dissolve
    ? `SELECT 'dissolved' AS source_id, ST_Union(ST_Buffer(${g}, ${d}::float8)) AS geom,
              jsonb_build_object('buffer_m', ${d}::float8, 'source_count', count(*)) AS properties
       FROM ${tableRef(layer)} t ${where(clauses)} HAVING count(*) > 0`
    : `SELECT ${idCol(layer, 't')} AS source_id, ST_Buffer(${g}, ${d}::float8) AS geom,
              ${propsExpr(layer, 't')} || jsonb_build_object('buffer_m', ${d}::float8) AS properties
       FROM ${tableRef(layer)} t ${where(clauses)} LIMIT ${MAX_FEATURES}`;
  const res = await persistResult(
    ctx.db,
    {
      sessionId: ctx.sessionId,
      kind: 'query',
      layerName: `${layer.id}_buffer_${args.distanceMeters}m`,
      title: args.title ?? `${layer.title} - ${args.distanceMeters} m buffer`,
      sourceLayer: layer.id,
      metadata: { tool: 'buffer_features', args },
    },
    sql,
    params.values,
  );
  const { rows } = await ctx.db.query(`SELECT round(sum(ST_Area(geom))::numeric) AS a FROM agent_results.analysis_features WHERE analysis_id = $1`, [
    res.analysisId,
  ]);
  return {
    ...res,
    ...(await sampleOf(ctx, res.analysisId, res.featureCount)),
    totalAreaSqm: Number(rows[0].a ?? 0),
    provenance: { layers: [layer.id], operations: args.dissolve ? ['ST_Buffer', 'ST_Union', 'ST_Area'] : ['ST_Buffer', 'ST_Area'] },
  } as ResultSetSummary & { totalAreaSqm: number };
}

// ---------------------------------------------------------------------------
// summarize_by_zone
// ---------------------------------------------------------------------------

export interface SummarizeArgs {
  pointLayer: string;
  zoneLayer: string;
  filters?: Filters;
  zoneFilters?: Filters;
  sumField?: string;
  title?: string;
}

export async function summarizeByZone(ctx: GisContext, args: SummarizeArgs) {
  const { registry } = ctx;
  const pts = registry.get(args.pointLayer);
  const zones = registry.get(args.zoneLayer, 'summarize');
  const params = new Params();
  const pClauses = buildFilters(registry, pts, 'p', args.filters, params);
  const zClauses = buildFilters(registry, zones, 'z', args.zoneFilters, params);
  let sumExpr = 'NULL::numeric';
  if (args.sumField) {
    const f = registry.field(pts, args.sumField);
    if (f.type !== 'integer' && f.type !== 'number') throw new GisToolError(`sumField must be numeric (${args.sumField} is ${f.type})`);
    sumExpr = `sum(${col(registry, pts, 'p', args.sumField)})`;
  }
  const zg = geomExpr(registry, zones, 'z');
  const pg = geomExpr(registry, pts, 'p');
  // Non-point features are assigned to the zone containing their centroid, so nothing is double-counted.
  const assign = pts.geometryType.includes('Point') ? pg : `ST_PointOnSurface(${pg})`;
  const nameExpr = zones.displayField ? col(registry, zones, 'z', zones.displayField) : idCol(zones, 'z');
  const sql = `
    SELECT ${idCol(zones, 'z')} AS source_id, ${zg} AS geom,
           jsonb_build_object('zone_id', ${idCol(zones, 'z')}, 'zone_name', ${nameExpr}, 'count', coalesce(s.n, 0), 'sum', s.total) AS properties
    FROM ${tableRef(zones)} z
    LEFT JOIN LATERAL (
      SELECT count(*) AS n, ${sumExpr} AS total FROM ${tableRef(pts)} p
      WHERE ST_Intersects(${zg}, ${assign}) ${pClauses.map((c) => `AND ${c}`).join(' ')}
    ) s ON true
    ${where(zClauses)}
    ORDER BY ${idCol(zones, 'z')}`;
  const res = await persistResult(
    ctx.db,
    {
      sessionId: ctx.sessionId,
      kind: 'query',
      layerName: `${pts.id}_by_${zones.id}`,
      title: args.title ?? `${pts.title} by ${zones.title}`,
      sourceLayer: zones.id,
      metadata: { tool: 'summarize_by_zone', args, choropleth: 'count' },
    },
    sql,
    params.values,
  );
  const { rows } = await ctx.db.query(
    `SELECT properties FROM agent_results.analysis_features WHERE analysis_id = $1 ORDER BY (properties->>'count')::int DESC, id`,
    [res.analysisId],
  );
  return {
    analysisId: res.analysisId,
    bbox: res.bbox,
    zones: rows.map((r) => ({
      zoneId: r.properties.zone_id,
      zoneName: r.properties.zone_name,
      count: Number(r.properties.count),
      ...(args.sumField ? { sum: r.properties.sum === null ? 0 : Number(r.properties.sum) } : {}),
    })),
    provenance: { layers: [pts.id, zones.id], operations: ['ST_Intersects', ...(assign !== pg ? ['ST_PointOnSurface'] : []), 'COUNT'] },
  };
}

// ---------------------------------------------------------------------------
// calculate_area
// ---------------------------------------------------------------------------

export interface AreaArgs {
  layerId?: string;
  analysisId?: string;
  filters?: Filters;
  groupBy?: string;
  spatialFilter?: SpatialFilter;
}

export async function calculateArea(ctx: GisContext, args: AreaArgs) {
  const { registry } = ctx;
  if (args.analysisId) {
    const { rows } = await ctx.db.query(
      `SELECT count(*) AS n, round(sum(ST_Area(geom))::numeric, 1) AS a FROM agent_results.analysis_features WHERE analysis_id = $1`,
      [args.analysisId],
    );
    return { analysisId: args.analysisId, featureCount: Number(rows[0].n), totalAreaSqm: Number(rows[0].a ?? 0), crs: registry.analysisSrid, provenance: { layers: [], operations: ['ST_Area'] } };
  }
  if (!args.layerId) throw new GisToolError('Provide layerId or analysisId');
  const layer = registry.get(args.layerId, 'area');
  const params = new Params();
  const clauses = [...buildFilters(registry, layer, 't', args.filters, params), ...buildSpatialFilter(registry, layer, 't', args.spatialFilter, params)];
  const g = geomExpr(registry, layer, 't');
  const group = args.groupBy ? col(registry, layer, 't', args.groupBy) : null;
  const { rows } = await ctx.db.query(
    `SELECT ${group ? `${group}::text AS grp,` : ''} count(*) AS n, round(sum(ST_Area(${g}))::numeric, 1) AS a
     FROM ${tableRef(layer)} t ${where(clauses)} ${group ? `GROUP BY ${group} ORDER BY a DESC` : ''}`,
    params.values,
  );
  const total = rows.reduce((s, r) => s + Number(r.a ?? 0), 0);
  return {
    layerId: layer.id,
    crs: registry.analysisSrid,
    featureCount: rows.reduce((s, r) => s + Number(r.n), 0),
    totalAreaSqm: Math.round(total * 10) / 10,
    ...(group ? { byGroup: rows.map((r) => ({ [args.groupBy!]: r.grp, featureCount: Number(r.n), areaSqm: Number(r.a ?? 0) })) } : {}),
    provenance: { layers: [layer.id], operations: ['ST_Area'] },
  };
}

// ---------------------------------------------------------------------------
// get_layer_statistics
// ---------------------------------------------------------------------------

export interface StatisticsArgs {
  layerId: string;
  field?: string;
  filters?: Filters;
  spatialFilter?: SpatialFilter;
}

export async function getLayerStatistics(ctx: GisContext, args: StatisticsArgs) {
  const { registry } = ctx;
  const layer = registry.get(args.layerId, 'statistics');
  const params = new Params();
  const clauses = [...buildFilters(registry, layer, 't', args.filters, params), ...buildSpatialFilter(registry, layer, 't', args.spatialFilter, params)];
  const base = `FROM ${tableRef(layer)} t ${where(clauses)}`;
  const layers = [layer.id, ...(args.spatialFilter?.type === 'feature' ? [args.spatialFilter.layerId] : [])];
  const operations = args.spatialFilter ? ['ST_Intersects', 'COUNT'] : ['COUNT'];
  if (!args.field) {
    const { rows } = await ctx.db.query(`SELECT count(*) AS n ${base}`, params.values);
    return { layerId: layer.id, count: Number(rows[0].n), provenance: { layers, operations } };
  }
  const field = registry.field(layer, args.field);
  const c = col(registry, layer, 't', args.field);
  if (field.type === 'integer' || field.type === 'number') {
    const { rows } = await ctx.db.query(
      `SELECT count(*) AS n, min(${c}) AS min, max(${c}) AS max, round(avg(${c})::numeric, 2) AS avg, sum(${c}) AS sum,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY ${c}) AS median ${base}`,
      params.values,
    );
    const r = rows[0];
    return {
      layerId: layer.id,
      field: args.field,
      count: Number(r.n),
      min: r.min === null ? null : Number(r.min),
      max: r.max === null ? null : Number(r.max),
      avg: r.avg === null ? null : Number(r.avg),
      median: r.median === null ? null : Number(r.median),
      sum: r.sum === null ? null : Number(r.sum),
      provenance: { layers, operations: [...operations, 'MIN', 'MAX', 'AVG', 'SUM'] },
    };
  }
  const { rows } = await ctx.db.query(`SELECT ${c}::text AS value, count(*) AS n ${base} GROUP BY ${c} ORDER BY n DESC LIMIT 50`, params.values);
  return {
    layerId: layer.id,
    field: args.field,
    count: rows.reduce((s, r) => s + Number(r.n), 0),
    valueCounts: rows.map((r) => ({ value: r.value, count: Number(r.n) })),
    provenance: { layers, operations: [...operations, 'GROUP BY'] },
  };
}

// ---------------------------------------------------------------------------
// create_analysis_layer
// ---------------------------------------------------------------------------

export interface CreateAnalysisLayerArgs {
  name: string;
  title: string;
  description?: string;
  /** Combine geometry produced by earlier tool calls (preferred - PostGIS geometry). */
  fromResultIds?: string[];
  /** Or explicit GeoJSON features (EPSG:4326) - for simple, user-described geometry only. */
  features?: { geometry: { type: string; coordinates: unknown }; properties?: Record<string, unknown> }[];
}

export async function createAnalysisLayer(ctx: GisContext, args: CreateAnalysisLayerArgs) {
  if (!/^[a-z][a-z0-9_]{1,62}$/.test(args.name)) throw new GisToolError('name must be snake_case (a-z, 0-9, _), 2-63 chars');
  const hasResults = !!args.fromResultIds?.length;
  const hasFeatures = !!args.features?.length;
  if (hasResults === hasFeatures) throw new GisToolError('Provide exactly one of fromResultIds or features');
  const params = new Params();
  let sql: string;
  if (hasResults) {
    const ids = params.add(args.fromResultIds);
    sql = `SELECT f.source_id, f.geom, f.properties || jsonb_build_object('from_result', f.analysis_id) AS properties
           FROM agent_results.analysis_features f WHERE f.analysis_id = ANY(${ids}::text[]) ORDER BY f.id`;
    const { rows } = await ctx.db.query(`SELECT count(*) AS n FROM agent_results.analysis_layers WHERE analysis_id = ANY($1::text[])`, [args.fromResultIds]);
    if (Number(rows[0].n) !== args.fromResultIds!.length) throw new GisToolError('One or more fromResultIds do not exist');
  } else {
    if (args.features!.length > 500) throw new GisToolError('At most 500 explicit features');
    const fc = params.add(JSON.stringify(args.features));
    sql = `SELECT (ord - 1)::text AS source_id,
                  ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(elem->>'geometry'), 4326), ${ctx.registry.analysisSrid}) AS geom,
                  coalesce(elem->'properties', '{}'::jsonb) AS properties
           FROM jsonb_array_elements(${fc}::jsonb) WITH ORDINALITY AS e(elem, ord)`;
  }
  const res = await persistResult(
    ctx.db,
    {
      sessionId: ctx.sessionId,
      kind: 'analysis',
      layerName: args.name,
      title: args.title,
      metadata: { tool: 'create_analysis_layer', description: args.description, fromResultIds: args.fromResultIds },
    },
    sql,
    params.values,
  );
  return { ...res, layerName: args.name, title: args.title, provenance: { layers: [], operations: hasResults ? ['INSERT … SELECT'] : ['ST_GeomFromGeoJSON', 'ST_Transform'] } };
}

// Re-exported for the suitability engine
export { geojsonParam };

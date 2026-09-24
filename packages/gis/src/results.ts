import { randomBytes } from 'node:crypto';
import type { AnalysisKind, AnalysisLayerSummary, BBox, GeoJSONFeatureCollection } from '@gis/shared';
import type { Queryable } from './db.js';
import { GisToolError } from './errors.js';

export function newAnalysisId(prefix = 'a'): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

export function parseBox(box: string | null): BBox | null {
  // BOX(minx miny,maxx maxy)
  if (!box) return null;
  const m = box.match(/BOX\(([-\d.e]+) ([-\d.e]+),([-\d.e]+) ([-\d.e]+)\)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])].map((v) => Math.round(v * 1e6) / 1e6) as BBox;
}

export interface PersistOptions {
  analysisId?: string;
  sessionId?: string | null;
  layerName: string;
  title: string;
  kind: AnalysisKind;
  metadata?: Record<string, unknown>;
  sourceLayer?: string;
}

/**
 * Persists a result set into agent_results. `selectSql` must return the columns
 * (source_id text, geom geometry in EPSG:2039, properties jsonb).
 * Geometry is produced by PostGIS - never by the LLM.
 */
export async function persistResult(db: Queryable, opts: PersistOptions, selectSql: string, values: unknown[]) {
  const analysisId = opts.analysisId ?? newAnalysisId(opts.kind === 'query' ? 'q' : 'a');
  const n = values.length;
  await db.query(
    `INSERT INTO agent_results.analysis_layers (analysis_id, session_id, layer_name, title, kind, metadata)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [analysisId, opts.sessionId ?? null, opts.layerName, opts.title, opts.kind, JSON.stringify(opts.metadata ?? {})],
  );
  await db.query(
    `INSERT INTO agent_results.analysis_features (session_id, analysis_id, layer_name, source_layer, source_id, geom, properties)
     SELECT $${n + 2}::text, $${n + 1}::text, $${n + 3}::text, $${n + 4}::text, r.source_id::text, r.geom, r.properties
     FROM (${selectSql}) r`,
    [...values, analysisId, opts.sessionId ?? null, opts.layerName, opts.sourceLayer ?? null],
  );
  const { rows } = await db.query(
    `UPDATE agent_results.analysis_layers l SET geometry_type = s.gtype
     FROM (SELECT (array_agg(DISTINCT ST_GeometryType(geom)))[1] AS gtype FROM agent_results.analysis_features WHERE analysis_id = $1) s
     WHERE l.analysis_id = $1
     RETURNING (SELECT count(*) FROM agent_results.analysis_features WHERE analysis_id = $1) AS n,
               (SELECT ST_Extent(ST_Transform(geom, 4326))::text FROM agent_results.analysis_features WHERE analysis_id = $1) AS box`,
    [analysisId],
  );
  return { analysisId, featureCount: Number(rows[0]?.n ?? 0), bbox: parseBox(rows[0]?.box ?? null) };
}

export async function getAnalysis(db: Queryable, analysisId: string): Promise<AnalysisLayerSummary> {
  const { rows } = await db.query(
    `SELECT l.analysis_id, l.session_id, l.layer_name, l.title, l.kind, l.geometry_type, l.metadata, l.created_at,
            (SELECT count(*) FROM agent_results.analysis_features f WHERE f.analysis_id = l.analysis_id) AS n,
            (SELECT ST_Extent(ST_Transform(f.geom, 4326))::text FROM agent_results.analysis_features f WHERE f.analysis_id = l.analysis_id) AS box
     FROM agent_results.analysis_layers l WHERE l.analysis_id = $1`,
    [analysisId],
  );
  const r = rows[0];
  if (!r) throw new GisToolError(`Unknown analysis result "${analysisId}"`);
  return {
    analysisId: r.analysis_id,
    sessionId: r.session_id,
    layerName: r.layer_name,
    title: r.title,
    kind: r.kind,
    geometryType: r.geometry_type,
    featureCount: Number(r.n),
    bbox: parseBox(r.box),
    createdAt: new Date(r.created_at).toISOString(),
    metadata: r.metadata,
  };
}

export async function listAnalyses(db: Queryable, sessionId?: string): Promise<AnalysisLayerSummary[]> {
  const { rows } = await db.query(
    `SELECT analysis_id FROM agent_results.analysis_layers WHERE ($1::text IS NULL OR session_id = $1) ORDER BY created_at DESC LIMIT 100`,
    [sessionId ?? null],
  );
  return Promise.all(rows.map((r) => getAnalysis(db, r.analysis_id)));
}

export async function analysisGeoJSON(db: Queryable, analysisId: string): Promise<GeoJSONFeatureCollection> {
  await getAnalysis(db, analysisId);
  const { rows } = await db.query(
    `SELECT id, source_id, ST_AsGeoJSON(ST_Transform(geom, 4326), 6)::json AS geometry, properties
     FROM agent_results.analysis_features WHERE analysis_id = $1 ORDER BY id`,
    [analysisId],
  );
  return {
    type: 'FeatureCollection',
    features: rows.map((r) => ({
      type: 'Feature',
      id: Number(r.id),
      geometry: r.geometry,
      properties: { ...r.properties, _source_id: r.source_id },
    })),
  };
}

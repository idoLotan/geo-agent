import type { Candidate, Constraint, Criterion, SuitabilityRequest, SuitabilityResult } from '@gis/shared';
import { withTransaction } from '../db.js';
import { GisToolError } from '../errors.js';
import { geojsonParam, Params } from '../filters.js';
import { geomExpr, idCol, propsExpr, quoteIdent, tableRef } from '../registry.js';
import { persistResult, parseBox, newAnalysisId } from '../results.js';
import { CANDIDATE_LABELS, normalizeWeights, scoreCandidates, selectAlternatives, type RawCandidate } from '../scoring.js';
import type { GisContext } from './core.js';

const unitOf = (c: Criterion) =>
  c.spec.kind === 'catchment_sum' ? c.spec.field : c.spec.kind === 'distance_to_nearest' ? 'm' : 'overlap ratio';

/** Validate every layer / field referenced by the request against the registry before any SQL runs. */
function validate(ctx: GisContext, req: SuitabilityRequest) {
  const { registry } = ctx;
  const cand = registry.get(req.candidateLayerId, 'query');
  if (!cand.geometryType.includes('Polygon')) throw new GisToolError('candidateLayerId must be a polygon layer');
  if (!(req.candidateCount >= 1 && req.candidateCount <= 10)) throw new GisToolError('candidateCount must be 1-10');
  const ids = new Set<string>();
  for (const c of req.criteria) {
    if (ids.has(c.id)) throw new GisToolError(`Duplicate criterion id ${c.id}`);
    ids.add(c.id);
    const s = c.spec;
    if (s.kind === 'catchment_sum') {
      const l = registry.get(s.layerId, 'intersect');
      const f = registry.field(l, s.field);
      if (f.type !== 'integer' && f.type !== 'number') throw new GisToolError(`${s.layerId}.${s.field} is not numeric`);
      if (!l.geometryType.includes('Polygon')) throw new GisToolError(`catchment_sum needs a polygon layer (${s.layerId})`);
      if (!(s.radiusMeters > 0 && s.radiusMeters <= 5000)) throw new GisToolError('radiusMeters must be 0-5000');
    } else if (s.kind === 'distance_to_nearest') {
      registry.get(s.layerId, 'distance');
      if (!(s.maxMeters > s.minMeters && s.minMeters >= 0)) throw new GisToolError(`criterion ${c.id}: need 0 <= minMeters < maxMeters`);
    } else if (s.kind === 'overlaps_layer') {
      registry.get(s.layerId, 'intersect');
    } else {
      throw new GisToolError(`Unknown criterion kind in ${c.id}`);
    }
  }
  for (const k of req.constraints) {
    const s = k.spec;
    if (s.kind === 'min_distance' || s.kind === 'max_distance') registry.get(s.layerId, 'distance');
    else if (s.kind === 'attribute_in') registry.field(cand, s.field);
    else if (s.kind !== 'min_area') throw new GisToolError(`Unknown constraint kind in ${k.id}`);
  }
  try {
    normalizeWeights(req.criteria);
  } catch (e) {
    throw new GisToolError((e as Error).message);
  }
  return cand;
}

/**
 * Multi-criteria site suitability analysis.
 *   1. candidate set = candidate layer (+ optional study area)
 *   2. hard constraints remove candidates (each step is recorded for transparency)
 *   3. PostGIS measures a raw value per criterion per candidate (EPSG:2039)
 *   4. the deterministic scoring engine normalizes + weights
 *   5. top-N alternatives with minimal separation are written to agent_results as a new layer
 */
export async function runSuitabilityAnalysis(ctx: GisContext, req: SuitabilityRequest): Promise<SuitabilityResult> {
  const { registry } = ctx;
  const cand = validate(ctx, req);
  const criteria = normalizeWeights(req.criteria);
  const layersUsed = new Set<string>([cand.id]);
  const operations = new Set<string>(['ST_Transform']);
  const steps: SuitabilityResult['provenance']['steps'] = [];

  return withTransaction(ctx.db, async (db) => {
    // -- 1. candidates -------------------------------------------------------
    const p = new Params();
    const clauses: string[] = [];
    if (req.studyArea) {
      clauses.push(`ST_Intersects(${geomExpr(registry, cand, 't')}, ${geojsonParam(registry, req.studyArea, p)})`);
      operations.add('ST_Intersects');
    }
    await db.query(
      `CREATE TEMP TABLE _cand ON COMMIT DROP AS
       SELECT ${idCol(cand, 't')}::text AS id, ${geomExpr(registry, cand, 't')} AS geom, ${propsExpr(cand, 't')} AS props
       FROM ${tableRef(cand)} t ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}`,
      p.values,
    );
    await db.query('CREATE INDEX ON _cand USING gist (geom)');
    const count = async () => Number((await db.query('SELECT count(*) AS n FROM _cand')).rows[0].n);
    const evaluated = await count();
    steps.push({ step: 1, description: `Start with ${evaluated} features of "${cand.title}"${req.studyArea ? ' inside the selected area' : ''}`, remainingCandidates: evaluated });

    // -- 2. constraints --------------------------------------------------------
    for (const k of req.constraints) {
      const s = k.spec;
      const cp = new Params();
      if (s.kind === 'attribute_in') {
        const field = registry.field(cand, s.field);
        const vals = cp.add(s.values.map(String));
        // compare as text, via the registry-validated JSON property
        await db.query(`DELETE FROM _cand WHERE NOT ((props->>'${field.name}') = ANY(${vals}::text[]))`, cp.values);
      } else if (s.kind === 'min_area') {
        await db.query(`DELETE FROM _cand WHERE ST_Area(geom) < ${cp.add(s.squareMeters)}::float8`, cp.values);
        operations.add('ST_Area');
      } else {
        const l = registry.get(s.layerId);
        layersUsed.add(l.id);
        const m = cp.add(s.meters);
        const near = `EXISTS (SELECT 1 FROM ${tableRef(l)} t WHERE ST_DWithin(_cand.geom, ${geomExpr(registry, l, 't')}, ${m}::float8))`;
        await db.query(`DELETE FROM _cand WHERE ${s.kind === 'min_distance' ? near : `NOT ${near}`}`, cp.values);
        operations.add('ST_DWithin');
      }
      steps.push({ step: steps.length + 1, description: `Constraint: ${k.label}`, remainingCandidates: await count() });
    }
    const afterConstraints = await count();
    if (afterConstraints === 0) {
      throw new GisToolError(`No candidates remain after applying the constraints (${steps.map((s) => `${s.description}: ${s.remainingCandidates}`).join('; ')}). Consider relaxing a constraint.`);
    }

    // -- 3. raw criterion values (PostGIS) -----------------------------------
    const raw = new Map<string, RawCandidate>();
    const base = await db.query(`SELECT id, ST_X(ST_Centroid(geom)) AS x, ST_Y(ST_Centroid(geom)) AS y FROM _cand`);
    for (const r of base.rows) raw.set(r.id, { id: r.id, raw: {}, x: Number(r.x), y: Number(r.y) });
    operations.add('ST_Centroid');

    for (const c of criteria) {
      const s = c.spec;
      const l = registry.get(s.layerId);
      layersUsed.add(l.id);
      const lg = geomExpr(registry, l, 't');
      const cp = new Params();
      let sql: string;
      if (s.kind === 'catchment_sum') {
        const r = cp.add(s.radiusMeters);
        const f = `t.${quoteIdent(s.field)}`;
        // area-weighted share of each zone's value inside the catchment (assumes even distribution within a zone)
        sql = `SELECT c.id, coalesce(sum(${f} * ST_Area(ST_Intersection(${lg}, ST_Buffer(ST_Centroid(c.geom), ${r}::float8))) / nullif(ST_Area(${lg}), 0)), 0) AS v
               FROM _cand c LEFT JOIN ${tableRef(l)} t ON ST_DWithin(${lg}, ST_Centroid(c.geom), ${r}::float8)
               GROUP BY c.id`;
        ['ST_Buffer', 'ST_Intersection', 'ST_Area', 'ST_DWithin'].forEach((o) => operations.add(o));
      } else if (s.kind === 'distance_to_nearest') {
        sql = `SELECT c.id, coalesce((SELECT min(ST_Distance(c.geom, ${lg})) FROM ${tableRef(l)} t), 1e9) AS v FROM _cand c`;
        operations.add('ST_Distance');
      } else {
        sql = `SELECT c.id, coalesce((SELECT max(ST_Area(ST_Intersection(c.geom, ${lg})) / nullif(ST_Area(c.geom), 0))
                                      FROM ${tableRef(l)} t WHERE ST_Intersects(c.geom, ${lg})), 0) AS v FROM _cand c`;
        ['ST_Intersects', 'ST_Intersection', 'ST_Area'].forEach((o) => operations.add(o));
      }
      const { rows } = await db.query(sql, cp.values);
      for (const r of rows) raw.get(r.id)!.raw[c.id] = Number(r.v);
    }
    steps.push({ step: steps.length + 1, description: `Measured ${criteria.length} criteria for ${afterConstraints} candidates in PostGIS (EPSG:${registry.analysisSrid})` });

    // -- 4. deterministic scoring -----------------------------------------------
    const scored = scoreCandidates(criteria, [...raw.values()]);
    const picked = selectAlternatives(scored, req.candidateCount, req.minSeparationMeters);
    steps.push({
      step: steps.length + 1,
      description: `Weighted score (0-100) by the scoring engine; selected top ${picked.length} alternatives at least ${req.minSeparationMeters} m apart`,
    });

    // -- 5. persist as a new analysis layer ---------------------------------------
    const analysisId = newAnalysisId('a');
    const layerName = `${req.useCase}_candidates`;
    const features = picked.map((k, i) => ({
      id: k.id,
      properties: {
        rank: i + 1,
        label: CANDIDATE_LABELS[i],
        score: k.total,
        ...Object.fromEntries(criteria.flatMap((c) => [[`${c.id}_score`, k.scores[c.id]], [`${c.id}_raw`, Math.round(k.raw[c.id] * 100) / 100]])),
      },
    }));
    const pp = new Params();
    const payload = pp.add(JSON.stringify(features));
    const persisted = await persistResult(
      db,
      {
        analysisId,
        sessionId: ctx.sessionId,
        kind: 'suitability',
        layerName,
        title: req.title,
        sourceLayer: cand.id,
        metadata: {},
      },
      `SELECT c.id AS source_id, c.geom, c.props || (e.elem->'properties') AS properties
       FROM jsonb_array_elements(${payload}::jsonb) WITH ORDINALITY AS e(elem, ord)
       JOIN _cand c ON c.id = e.elem->>'id' ORDER BY e.ord`,
      pp.values,
    );

    const geo = await db.query(
      `SELECT source_id, ST_Area(geom) AS area, ST_X(ST_Transform(ST_Centroid(geom), 4326)) AS lon, ST_Y(ST_Transform(ST_Centroid(geom), 4326)) AS lat,
              Box2D(ST_Transform(geom, 4326))::text AS box, properties
       FROM agent_results.analysis_features WHERE analysis_id = $1 ORDER BY (properties->>'rank')::int`,
      [analysisId],
    );
    const candidates: Candidate[] = geo.rows.map((r, i) => {
      const k = picked[i];
      const attributes = Object.fromEntries(cand.fields.map((f) => [f.name, r.properties[f.name]]));
      return {
        rank: i + 1,
        label: CANDIDATE_LABELS[i],
        featureId: r.source_id,
        totalScore: k.total,
        areaSqm: Math.round(Number(r.area)),
        centroid: [Math.round(Number(r.lon) * 1e6) / 1e6, Math.round(Number(r.lat) * 1e6) / 1e6],
        bbox: parseBox(r.box)!,
        attributes,
        scores: criteria.map((c) => ({
          criterionId: c.id,
          label: c.label,
          weight: c.weight,
          rawValue: Math.round(k.raw[c.id] * 100) / 100,
          rawUnit: unitOf(c),
          score: k.scores[c.id],
          contribution: Math.round(k.scores[c.id] * c.weight * 10) / 10,
        })),
      };
    });

    const result: SuitabilityResult = {
      analysisId,
      layerName,
      title: req.title,
      useCase: req.useCase,
      criteria,
      constraints: req.constraints as Constraint[],
      candidates,
      bbox: persisted.bbox,
      provenance: {
        layersUsed: [...layersUsed],
        operations: [...operations].sort(),
        steps,
        crs: `EPSG:${registry.analysisSrid} (Israel TM Grid)`,
        candidatesEvaluated: evaluated,
        candidatesAfterConstraints: afterConstraints,
      },
    };
    await db.query(`UPDATE agent_results.analysis_layers SET metadata = $2::jsonb WHERE analysis_id = $1`, [
      analysisId,
      JSON.stringify({ tool: 'run_suitability_analysis', request: { ...req, criteria }, result }),
    ]);
    return result;
  });
}

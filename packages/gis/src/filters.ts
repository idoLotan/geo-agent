import { z } from 'zod';
import type { LayerDefinition } from '@gis/shared';
import { GisToolError } from './errors.js';
import { col, geomExpr, idCol, type Registry, tableRef } from './registry.js';

// ---------------------------------------------------------------------------
// Schemas (shared by the MCP tool definitions and runtime validation)
// ---------------------------------------------------------------------------

const scalar = z.union([z.string(), z.number(), z.boolean()]);

export const filterConditionSchema = z.union([
  scalar,
  z.object({
    op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'like']),
    value: z.union([scalar, z.array(scalar)]),
  }),
]);

export const filtersSchema = z
  .record(z.string(), filterConditionSchema)
  .describe(
    'Attribute filters: {field: value} for equality or {field: {op, value}} with op in eq, neq, gt, gte, lt, lte, in, not_in, like. Only registered fields are allowed.',
  );

export type Filters = z.infer<typeof filtersSchema>;

const geojsonGeometrySchema = z.object({ type: z.string(), coordinates: z.any() });

export const spatialFilterSchema = z
  .discriminatedUnion('type', [
    z.object({
      type: z.literal('bbox'),
      bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).describe('[minLon, minLat, maxLon, maxLat] in EPSG:4326'),
    }),
    z.object({ type: z.literal('geometry'), geometry: geojsonGeometrySchema.describe('GeoJSON geometry in EPSG:4326') }),
    z.object({
      type: z.literal('feature'),
      layerId: z.string(),
      featureId: z.union([z.string(), z.number()]),
    }),
  ])
  .describe('Optional spatial restriction: the current map view (bbox), a drawn polygon (geometry), or a feature of another layer (e.g. a neighborhood).');

export type SpatialFilter = z.infer<typeof spatialFilterSchema>;

// ---------------------------------------------------------------------------
// SQL builders. Values are always bound parameters; identifiers come from the registry.
// ---------------------------------------------------------------------------

export class Params {
  readonly values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

const OPS: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

export function buildFilters(registry: Registry, layer: LayerDefinition, alias: string, filters: Filters | undefined, params: Params): string[] {
  if (!filters) return [];
  const clauses: string[] = [];
  for (const [fieldName, cond] of Object.entries(filters)) {
    const field = registry.field(layer, fieldName);
    const c = col(registry, layer, alias, fieldName);
    const { op, value } = typeof cond === 'object' && cond !== null && !Array.isArray(cond) ? cond : { op: 'eq' as const, value: cond };
    const cast = field.type === 'integer' || field.type === 'number' ? 'numeric' : field.type === 'boolean' ? 'boolean' : 'text';
    if (op === 'in' || op === 'not_in') {
      const arr = Array.isArray(value) ? value : [value];
      const p = params.add(arr.map(String));
      clauses.push(`${op === 'not_in' ? 'NOT ' : ''}(${c}::text = ANY(${p}::text[]))`);
    } else if (op === 'like') {
      if (cast !== 'text') throw new GisToolError(`"like" can only be used on text fields (${fieldName} is ${field.type})`);
      clauses.push(`${c} ILIKE ${params.add(`%${String(value)}%`)}`);
    } else {
      if (Array.isArray(value)) throw new GisToolError(`Operator "${op}" expects a single value for field ${fieldName}`);
      clauses.push(`${c} ${OPS[op]} ${params.add(String(value))}::${cast}`);
    }
  }
  return clauses;
}

/** A GeoJSON (EPSG:4326) parameter converted into the analysis CRS. */
export function geojsonParam(registry: Registry, geometry: unknown, params: Params): string {
  const p = params.add(JSON.stringify(geometry));
  return `ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(${p}), 4326), ${registry.analysisSrid})`;
}

export function buildSpatialFilter(registry: Registry, layer: LayerDefinition, alias: string, filter: SpatialFilter | undefined, params: Params): string[] {
  if (!filter) return [];
  const g = geomExpr(registry, layer, alias);
  switch (filter.type) {
    case 'bbox': {
      const [a, b, c, d] = filter.bbox.map((v) => params.add(v));
      return [`ST_Intersects(${g}, ST_Transform(ST_MakeEnvelope(${a}, ${b}, ${c}, ${d}, 4326), ${registry.analysisSrid}))`];
    }
    case 'geometry':
      return [`ST_Intersects(${g}, ${geojsonParam(registry, filter.geometry, params)})`];
    case 'feature': {
      const zone = registry.get(filter.layerId);
      const p = params.add(String(filter.featureId));
      return [
        `EXISTS (SELECT 1 FROM ${tableRef(zone)} z WHERE ${idCol(zone, 'z')}::text = ${p} AND ST_Intersects(${g}, ${geomExpr(registry, zone, 'z')}))`,
      ];
    }
  }
}

export function where(clauses: string[]): string {
  return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

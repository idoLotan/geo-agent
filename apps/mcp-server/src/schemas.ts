import { z } from 'zod';
import { filtersSchema, spatialFilterSchema } from '@gis/gis';

const layerId = z.string().describe('Layer id from list_layers');
const title = z.string().optional().describe('Human readable title for the resulting layer');

export const criterionSpecSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('catchment_sum'),
    layerId,
    field: z.string().describe('Numeric field to sum, e.g. children_0_6'),
    radiusMeters: z.number().positive().max(5000),
  }),
  z.object({
    kind: z.literal('distance_to_nearest'),
    layerId,
    prefer: z.enum(['far', 'near']),
    minMeters: z.number().min(0),
    maxMeters: z.number().positive(),
  }),
  z.object({ kind: z.literal('overlaps_layer'), layerId, minOverlapRatio: z.number().min(0).max(1).optional() }),
]);

export const criterionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/),
  label: z.string(),
  weight: z.number().min(0).describe('Relative weight; normalized to sum to 1'),
  spec: criterionSpecSchema,
  rationale: z.string().optional(),
});

export const constraintSchema = z.object({
  id: z.string(),
  label: z.string(),
  spec: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('min_distance'), layerId, meters: z.number().positive() }),
    z.object({ kind: z.literal('max_distance'), layerId, meters: z.number().positive() }),
    z.object({ kind: z.literal('attribute_in'), field: z.string(), values: z.array(z.union([z.string(), z.number()])) }),
    z.object({ kind: z.literal('min_area'), squareMeters: z.number().positive() }),
  ]),
});

export const schemas = {
  list_layers: {},
  describe_layer: { layerId },
  query_features: {
    layerId,
    filters: filtersSchema.optional(),
    spatialFilter: spatialFilterSchema.optional(),
    limit: z.number().int().positive().max(5000).optional(),
    title,
  },
  features_within_distance: {
    sourceLayer: layerId.describe('Layer whose features are returned'),
    targetLayer: layerId.describe('Layer to measure distance to'),
    distanceMeters: z.number().positive().max(20000),
    sourceFilters: filtersSchema.optional(),
    targetFilters: filtersSchema.optional(),
    spatialFilter: spatialFilterSchema.optional(),
    invert: z.boolean().optional().describe('true = return source features FURTHER than distanceMeters from every target feature'),
    title,
  },
  intersect_layers: {
    layerA: layerId,
    layerB: layerId,
    filtersA: filtersSchema.optional(),
    filtersB: filtersSchema.optional(),
    mode: z.enum(['features', 'overlay']).optional().describe('features (default): features of A that intersect B. overlay: intersection geometries with attributes of both.'),
    spatialFilter: spatialFilterSchema.optional(),
    title,
  },
  buffer_features: {
    layerId,
    distanceMeters: z.number().positive().max(5000),
    filters: filtersSchema.optional(),
    dissolve: z.boolean().optional().describe('Merge all buffers into one geometry'),
    title,
  },
  summarize_by_zone: {
    pointLayer: layerId.describe('Layer to count (points, or any layer - assigned by point-on-surface)'),
    zoneLayer: layerId.describe('Polygon layer of zones'),
    filters: filtersSchema.optional(),
    zoneFilters: filtersSchema.optional(),
    sumField: z.string().optional().describe('Optional numeric field of pointLayer to sum per zone'),
    title,
  },
  calculate_area: {
    layerId: layerId.optional(),
    analysisId: z.string().optional().describe('Area of a result produced by an earlier tool call'),
    filters: filtersSchema.optional(),
    groupBy: z.string().optional(),
    spatialFilter: spatialFilterSchema.optional(),
  },
  get_layer_statistics: {
    layerId,
    field: z.string().optional().describe('Numeric field -> min/max/avg/median/sum; text field -> value counts. Omit for a count.'),
    filters: filtersSchema.optional(),
    spatialFilter: spatialFilterSchema.optional(),
  },
  create_analysis_layer: {
    name: z.string().describe('snake_case layer name'),
    title: z.string(),
    description: z.string().optional(),
    fromResultIds: z.array(z.string()).optional().describe('analysisIds returned by earlier tools - preferred, geometry stays PostGIS-generated'),
    features: z
      .array(z.object({ geometry: z.object({ type: z.string(), coordinates: z.any() }), properties: z.record(z.string(), z.any()).optional() }))
      .optional()
      .describe('Explicit GeoJSON features in EPSG:4326 - only for simple user-specified geometry'),
  },
  get_analysis_template: { useCase: z.string().describe('e.g. "kindergarten"') },
  run_suitability_analysis: {
    useCase: z.string(),
    title: z.string(),
    candidateLayerId: layerId.describe('Polygon layer whose features are the candidate sites (e.g. parcels)'),
    criteria: z.array(criterionSchema).min(1),
    constraints: z.array(constraintSchema),
    candidateCount: z.number().int().min(1).max(10),
    minSeparationMeters: z.number().min(0).max(10000),
    studyArea: z.object({ type: z.string(), coordinates: z.any() }).nullable().optional().describe('Optional GeoJSON polygon (EPSG:4326) to restrict the analysis'),
  },
};

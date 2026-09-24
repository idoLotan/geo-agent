import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ANALYSIS_TEMPLATES,
  bufferFeatures,
  calculateArea,
  createAnalysisLayer,
  describeLayer,
  featuresWithinDistance,
  getLayerStatistics,
  getTemplate,
  GisToolError,
  intersectLayers,
  listLayers,
  queryFeatures,
  runSuitabilityAnalysis,
  summarizeByZone,
  type GisContext,
} from '@gis/gis';
import type { SuitabilityRequest } from '@gis/shared';
import { schemas } from './schemas.js';

export const SESSION_HEADER = 'x-gis-session-id';

type Deps = Omit<GisContext, 'sessionId'>;
type Handler = (ctx: GisContext, args: any) => unknown;

interface ToolDef {
  description: string;
  schema: Record<string, any>;
  handler: Handler;
  readOnly: boolean;
}

/**
 * The GIS tool surface. The MCP server does not "think": each tool is a fixed,
 * parameterized PostGIS operation over registry layers. There is no run_sql tool.
 */
export const TOOLS: Record<string, ToolDef> = {
  list_layers: {
    description: 'List the GIS layers the agent is allowed to use, with description, geometry type, fields and allowed operations. Call this first to discover available data.',
    schema: schemas.list_layers,
    handler: (ctx) => listLayers(ctx),
    readOnly: true,
  },
  describe_layer: {
    description: 'Describe one layer: fields (with types and allowed values), geometry type, CRS, feature count and extent.',
    schema: schemas.describe_layer,
    handler: (ctx, a) => describeLayer(ctx, a),
    readOnly: true,
  },
  query_features: {
    description:
      'Select features of a layer by attribute filters and/or a spatial filter (map view bbox, drawn polygon, or a feature of another layer such as a neighborhood). The result is stored as a result layer; returns its analysisId, count, bbox and an attribute sample.',
    schema: schemas.query_features,
    handler: (ctx, a) => queryFeatures(ctx, a),
    readOnly: false,
  },
  features_within_distance: {
    description:
      'Features of sourceLayer within distanceMeters of any feature of targetLayer (ST_DWithin in EPSG:2039). Set invert=true for features further than the distance. Each result carries the distance to the nearest target.',
    schema: schemas.features_within_distance,
    handler: (ctx, a) => featuresWithinDistance(ctx, a),
    readOnly: false,
  },
  intersect_layers: {
    description: 'Spatial intersection of two layers (ST_Intersects / ST_Intersection).',
    schema: schemas.intersect_layers,
    handler: (ctx, a) => intersectLayers(ctx, a),
    readOnly: false,
  },
  buffer_features: {
    description: 'Buffer features of a layer by a distance in meters (EPSG:2039). Optionally dissolve into one geometry.',
    schema: schemas.buffer_features,
    handler: (ctx, a) => bufferFeatures(ctx, a),
    readOnly: false,
  },
  summarize_by_zone: {
    description: 'Count (and optionally sum a numeric field of) the features of one layer inside each zone of a polygon layer. E.g. kindergartens per neighborhood. Returns a row per zone and stores a choropleth result layer.',
    schema: schemas.summarize_by_zone,
    handler: (ctx, a) => summarizeByZone(ctx, a),
    readOnly: false,
  },
  calculate_area: {
    description: 'Area in square meters (EPSG:2039) of a layer (optionally filtered / grouped by a field) or of an earlier result (analysisId).',
    schema: schemas.calculate_area,
    handler: (ctx, a) => calculateArea(ctx, a),
    readOnly: true,
  },
  get_layer_statistics: {
    description: 'Count features, or statistics of one field (numeric: min/max/avg/median/sum; categorical: value counts), optionally filtered or restricted spatially.',
    schema: schemas.get_layer_statistics,
    handler: (ctx, a) => getLayerStatistics(ctx, a),
    readOnly: true,
  },
  create_analysis_layer: {
    description:
      'Create a named analysis layer. Prefer fromResultIds (geometry produced by PostGIS in earlier tool calls). Explicit features are for simple user-described geometry only.',
    schema: schemas.create_analysis_layer,
    handler: (ctx, a) => createAnalysisLayer(ctx, a),
    readOnly: false,
  },
  get_analysis_template: {
    description: `Get the default, explicit criteria, weights and constraints for a site-selection use case. Available: ${Object.keys(ANALYSIS_TEMPLATES).join(', ')}. Present these to the user before or while running the analysis.`,
    schema: schemas.get_analysis_template,
    handler: (_ctx, a) => {
      const t = getTemplate(a.useCase);
      if (!t) throw new GisToolError(`No template for "${a.useCase}". Available: ${Object.keys(ANALYSIS_TEMPLATES).join(', ')}`);
      return t;
    },
    readOnly: true,
  },
  run_suitability_analysis: {
    description:
      'Run a multi-criteria site suitability analysis in PostGIS: apply hard constraints, measure each criterion, score deterministically (0-100, weighted), pick the top alternatives at a minimal separation, and store them as a new polygon analysis layer. Use the criteria from get_analysis_template (possibly adjusted at the user\'s request). Returns candidates with per-criterion scores and full provenance.',
    schema: schemas.run_suitability_analysis,
    handler: (ctx, a) => runSuitabilityAnalysis(ctx, a as SuitabilityRequest),
    readOnly: false,
  },
};

export function registerGisTools(server: McpServer, deps: Deps) {
  for (const [name, def] of Object.entries(TOOLS)) {
    server.registerTool(
      name,
      { description: def.description, inputSchema: def.schema, annotations: { readOnlyHint: def.readOnly } },
      async (args: any, extra: any) => {
        const header = extra?.requestInfo?.headers?.[SESSION_HEADER];
        const sessionId = typeof header === 'string' ? header : null;
        try {
          const result = await def.handler({ ...deps, sessionId }, args ?? {});
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (err) {
          const message = err instanceof GisToolError ? err.message : `Internal GIS error: ${(err as Error).message}`;
          if (!(err instanceof GisToolError)) console.error(`[mcp] ${name} failed`, err);
          return { isError: true, content: [{ type: 'text' as const, text: message }] };
        }
      },
    );
  }
}

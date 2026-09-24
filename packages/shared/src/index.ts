// Shared types used by the web app, the API/agent backend and the MCP server.

export type GeometryType = 'Point' | 'LineString' | 'Polygon' | 'MultiPoint' | 'MultiLineString' | 'MultiPolygon';

export type BBox = [number, number, number, number]; // [minLon, minLat, maxLon, maxLat] in EPSG:4326

export interface GeoJSONGeometry {
  type: string;
  coordinates: unknown;
}

export interface GeoJSONFeature<P = Record<string, unknown>> {
  type: 'Feature';
  id?: string | number;
  geometry: GeoJSONGeometry | null;
  properties: P;
}

export interface GeoJSONFeatureCollection<P = Record<string, unknown>> {
  type: 'FeatureCollection';
  features: GeoJSONFeature<P>[];
  bbox?: BBox;
}

// ---------------------------------------------------------------------------
// Layer registry
// ---------------------------------------------------------------------------

export type FieldType = 'integer' | 'number' | 'text' | 'boolean';

export interface LayerField {
  name: string;
  type: FieldType;
  description?: string;
  /** Allowed values, for categorical fields. Shown to the agent. */
  values?: string[];
}

export type LayerOperation =
  | 'query'
  | 'distance'
  | 'intersect'
  | 'buffer'
  | 'summarize'
  | 'area'
  | 'statistics';

export interface LayerStyle {
  color: string;
  opacity?: number;
  /** Radius for point layers, width for line layers. */
  size?: number;
  outlineColor?: string;
  /** Numeric field used to shade polygons (choropleth). */
  choroplethField?: string;
  /** Categorical coloring: field + value -> color. */
  categoryField?: string;
  categoryColors?: Record<string, string>;
}

export interface LayerDefinition {
  id: string;
  /** Fully qualified table or view name, e.g. public.schools */
  table: string;
  title: string;
  description: string;
  geometryType: GeometryType;
  geometryColumn: string;
  idField: string;
  displayField?: string;
  /** SRID of the stored geometry. Analysis always runs in the analysis CRS. */
  srid: number;
  fields: LayerField[];
  allowedOperations: LayerOperation[];
  /** Shown on the map when the app loads. */
  visibleByDefault?: boolean;
  style: LayerStyle;
  group?: string;
}

export interface LayerRegistry {
  analysisSrid: number;
  displaySrid: number;
  layers: LayerDefinition[];
}

/** Public, client-safe layer description (no table names). */
export interface LayerInfo {
  id: string;
  title: string;
  description: string;
  geometryType: GeometryType;
  fields: LayerField[];
  allowedOperations: LayerOperation[];
  visibleByDefault: boolean;
  style: LayerStyle;
  group?: string;
  crs: number;
}

// ---------------------------------------------------------------------------
// Map interaction
// ---------------------------------------------------------------------------

export interface SelectedFeature {
  layerId: string;
  featureId: string | number;
  properties?: Record<string, unknown>;
}

export interface MapContext {
  bbox?: BBox;
  zoom?: number;
  activeLayers?: string[];
  selectedFeatures?: SelectedFeature[];
  /** Polygon drawn by the user, EPSG:4326 */
  selectedGeometry?: GeoJSONGeometry | null;
}

export type MapAction =
  | { type: 'ADD_LAYER'; layerId: string; source: 'analysis'; title: string; style?: Partial<LayerStyle>; geometryType?: string }
  | { type: 'SHOW_LAYER'; layerId: string }
  | { type: 'HIDE_LAYER'; layerId: string }
  | { type: 'FIT_BOUNDS'; bounds: BBox }
  | { type: 'HIGHLIGHT_FEATURES'; layerId: string; featureIds: (string | number)[] }
  | { type: 'CLEAR_HIGHLIGHT' };

// ---------------------------------------------------------------------------
// Suitability analysis (multi-criteria site selection)
// ---------------------------------------------------------------------------

/**
 * A scoring criterion. Every criterion produces a 0..100 sub-score per candidate,
 * computed deterministically in PostGIS / the scoring engine. The LLM only picks
 * criteria and weights; it never computes scores.
 */
export type CriterionSpec =
  | {
      /** Sum of a numeric field from a polygon layer, weighted by overlap with a catchment around the candidate. */
      kind: 'catchment_sum';
      layerId: string;
      field: string;
      radiusMeters: number;
    }
  | {
      /** Distance from candidate to nearest feature of a layer. */
      kind: 'distance_to_nearest';
      layerId: string;
      /** 'far' = further is better, 'near' = closer is better. */
      prefer: 'far' | 'near';
      /** Distance (m) that scores 0 (for 'far') or 100 (for 'near'). */
      minMeters: number;
      /** Distance (m) that scores 100 (for 'far') or 0 (for 'near'). */
      maxMeters: number;
    }
  | {
      /** 100 if the candidate overlaps any feature of the layer, else 0. */
      kind: 'overlaps_layer';
      layerId: string;
      /** Optional minimal overlap ratio of the candidate area (0..1). */
      minOverlapRatio?: number;
    };

export interface Criterion {
  id: string;
  label: string;
  weight: number; // 0..1, all weights sum to 1
  spec: CriterionSpec;
  rationale?: string;
}

export type ConstraintSpec =
  | { kind: 'min_distance'; layerId: string; meters: number }
  | { kind: 'max_distance'; layerId: string; meters: number }
  | { kind: 'attribute_in'; field: string; values: (string | number)[] }
  | { kind: 'min_area'; squareMeters: number };

export interface Constraint {
  id: string;
  label: string;
  spec: ConstraintSpec;
}

export interface SuitabilityRequest {
  useCase: string;
  title: string;
  candidateLayerId: string;
  criteria: Criterion[];
  constraints: Constraint[];
  candidateCount: number;
  /** Minimum separation between returned alternatives, so they are genuinely different options. */
  minSeparationMeters: number;
  /** Optional study area restriction, EPSG:4326 geometry. */
  studyArea?: GeoJSONGeometry | null;
}

export interface CandidateScore {
  criterionId: string;
  label: string;
  weight: number;
  /** Raw metric (meters, people, 0/1...) */
  rawValue: number;
  rawUnit: string;
  /** Normalized 0..100 */
  score: number;
  /** weight * score */
  contribution: number;
}

export interface Candidate {
  rank: number;
  label: string; // A, B, C
  featureId: string | number;
  totalScore: number;
  areaSqm: number;
  scores: CandidateScore[];
  attributes: Record<string, unknown>;
  centroid: [number, number]; // lon, lat
  bbox: BBox;
}

export interface AnalysisProvenance {
  layersUsed: string[];
  operations: string[];
  steps: { step: number; description: string; remainingCandidates?: number }[];
  crs: string;
  candidatesEvaluated: number;
  candidatesAfterConstraints: number;
}

export interface SuitabilityResult {
  analysisId: string;
  layerName: string;
  title: string;
  useCase: string;
  criteria: Criterion[];
  constraints: Constraint[];
  candidates: Candidate[];
  provenance: AnalysisProvenance;
  bbox: BBox | null;
}

// ---------------------------------------------------------------------------
// Analysis layers persisted in agent_results
// ---------------------------------------------------------------------------

export type AnalysisKind = 'query' | 'analysis' | 'suitability';

export interface AnalysisLayerSummary {
  analysisId: string;
  sessionId: string | null;
  layerName: string;
  title: string;
  kind: AnalysisKind;
  geometryType: string | null;
  featureCount: number;
  bbox: BBox | null;
  createdAt: string;
  metadata: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Chat / streaming protocol (Server Sent Events from POST /api/chat)
// ---------------------------------------------------------------------------

export interface ChatRequest {
  sessionId?: string;
  message: string;
  mapContext?: MapContext;
}

export type AgentEvent =
  | { type: 'session'; sessionId: string; mode: 'llm' | 'scripted'; model?: string }
  | { type: 'status'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown; server: 'mcp' | 'ui' }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string; durationMs: number }
  | { type: 'text_delta'; text: string }
  | { type: 'criteria'; useCase: string; title: string; criteria: Criterion[]; constraints: Constraint[] }
  | { type: 'analysis'; result: SuitabilityResult }
  | { type: 'map_actions'; actions: MapAction[] }
  | { type: 'done'; message: string }
  | { type: 'error'; message: string };

export const ANALYSIS_SRID = 2039;
export const DISPLAY_SRID = 4326;

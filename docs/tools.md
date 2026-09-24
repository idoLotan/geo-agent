# Tools

## MCP GIS tools (`apps/mcp-server`)

All tools run in EPSG:2039, validate layers and fields against the layer registry, and use bound parameters. Tools that return features store them in `agent_results` and return `{ analysisId, featureCount, bbox, sample, provenance }`.

| Tool | Input (summary) | PostGIS |
|---|---|---|
| `list_layers` | – | – |
| `describe_layer` | `layerId` | `ST_Extent`, `count` |
| `query_features` | `layerId`, `filters?`, `spatialFilter?`, `limit?` | `ST_Intersects` (spatial filter) |
| `features_within_distance` | `sourceLayer`, `targetLayer`, `distanceMeters`, `sourceFilters?`, `targetFilters?`, `invert?` | `ST_DWithin`, `ST_Distance` |
| `intersect_layers` | `layerA`, `layerB`, `filtersA?`, `filtersB?`, `mode: features\|overlay` | `ST_Intersects`, `ST_Intersection`, `ST_Area` |
| `buffer_features` | `layerId`, `distanceMeters`, `filters?`, `dissolve?` | `ST_Buffer`, `ST_Union` |
| `summarize_by_zone` | `pointLayer`, `zoneLayer`, `filters?`, `sumField?` | `ST_Intersects`, `ST_PointOnSurface` |
| `calculate_area` | `layerId` or `analysisId`, `filters?`, `groupBy?` | `ST_Area` |
| `get_layer_statistics` | `layerId`, `field?`, `filters?`, `spatialFilter?` | count / min / max / avg / median / sum / value counts |
| `create_analysis_layer` | `name`, `title`, `fromResultIds?` or `features?` | `INSERT … SELECT` |
| `get_analysis_template` | `useCase` | – |
| `run_suitability_analysis` | `SuitabilityRequest` (see below) | `ST_DWithin`, `ST_Distance`, `ST_Buffer`, `ST_Intersection`, `ST_Area`, `ST_Centroid` |

### Filters

```json
{ "type": "elementary" }
{ "children_0_6": { "op": "gte", "value": 500 } }
{ "land_use": { "op": "in", "value": ["residential", "open_space"] } }
```

Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `like`.

### Spatial filter (taken from the map context)

```json
{ "type": "bbox", "bbox": [minLon, minLat, maxLon, maxLat] }
{ "type": "geometry", "geometry": { "type": "Polygon", "coordinates": [...] } }
{ "type": "feature", "layerId": "neighborhoods", "featureId": 3 }
```

### Suitability analysis

```jsonc
{
  "useCase": "kindergarten",
  "title": "Kindergarten site alternatives",
  "candidateLayerId": "parcels",
  "candidateCount": 3,
  "minSeparationMeters": 700,          // alternatives must be genuinely different places
  "studyArea": null,                   // optional drawn polygon (EPSG:4326)
  "constraints": [                     // hard filters, applied in order, each step recorded
    { "id": "land_use", "label": "...", "spec": { "kind": "attribute_in", "field": "land_use", "values": ["residential", "public_institutions", "open_space"] } },
    { "id": "kg_distance", "label": "...", "spec": { "kind": "min_distance", "layerId": "kindergartens", "meters": 500 } }
  ],
  "criteria": [                        // weights are normalised to 1
    { "id": "children", "weight": 0.35, "spec": { "kind": "catchment_sum", "layerId": "population", "field": "children_0_6", "radiusMeters": 500 } },
    { "id": "service_gap", "weight": 0.25, "spec": { "kind": "distance_to_nearest", "layerId": "kindergartens", "prefer": "far", "minMeters": 500, "maxMeters": 1200 } },
    { "id": "public_ownership", "weight": 0.20, "spec": { "kind": "overlaps_layer", "layerId": "public_land", "minOverlapRatio": 0.5 } }
  ]
}
```

Scoring (deterministic, `packages/gis/src/scoring.ts`):

- `catchment_sum` – area-weighted sum inside a buffer around the candidate's centroid; min-max scaled across candidates to 0–100
- `distance_to_nearest` – linear from `minMeters` to `maxMeters` (inverted when `prefer: near`), clamped to 0–100
- `overlaps_layer` – 100 if the overlap ratio ≥ `minOverlapRatio`, else 0
- `score = Σ weight × sub-score`; ties are broken by id; greedy top-N with `minSeparationMeters`

## UI tools (backend, `packages/agent/src/uiTools.ts`)

These are not GIS operations and not MCP tools. They let the agent change the map without controlling MapLibre directly.

| Tool | Map action |
|---|---|
| `show_on_map({ analysisId, title?, zoom? })` | `ADD_LAYER` (+ `FIT_BOUNDS`) |
| `zoom_to({ analysisId? \| layerId? \| bbox? })` | `FIT_BOUNDS` |
| `set_layer_visibility({ layerId, visible })` | `SHOW_LAYER` / `HIDE_LAYER` |
| `highlight_features({ layerId, featureIds })` | `HIGHLIGHT_FEATURES` |

A successful `run_suitability_analysis` always emits `ADD_LAYER` + `FIT_BOUNDS`, whether or not the model remembers to call `show_on_map`.

## REST API (`apps/api`)

| Endpoint | |
|---|---|
| `POST /api/chat` | `{ sessionId?, message, mapContext? }` → `text/event-stream` of `AgentEvent`s |
| `GET /api/health` | mode (`llm` / `scripted`), model |
| `GET /api/layers` | registry layers (client-safe, no table names) |
| `GET /api/layers/:id` | layer info + feature count + bbox |
| `GET /api/layers/:id/geojson` | layer as GeoJSON (EPSG:4326) |
| `GET /api/analysis?sessionId=` | analysis results |
| `GET /api/analysis/:id` | analysis metadata (criteria, result, provenance) |
| `GET /api/analysis/:id/geojson` | result features (EPSG:4326) |
| `POST /api/analysis/:id/report` | PDF report (suitability analyses) |
| `GET /api/sessions/:id` | turns, layers used, operations, results (transparency) |

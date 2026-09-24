# Architecture

```
┌───────────────────────────────┐
│ React (apps/web)              │  Map + Chat + Criteria + Results + Layers
│ MapLibre GL JS                │  executes mapActions, sends map context
└───────────────┬───────────────┘
                │ REST + SSE (POST /api/chat streams events)
                ▼
┌───────────────────────────────┐
│ Node.js API (apps/api)        │  sessions, agent orchestration (packages/agent)
│  - GisAgent                   │  Claude tool-calling loop  | offline planner
│  - TurnExecutor               │  runs tools, emits events, builds mapActions
│  - UI tools                   │  show_on_map, zoom_to, set_layer_visibility…
│  - PDF report (pdfkit)        │
└──────────────┬────────────────┘
               │ MCP (Streamable HTTP, header x-gis-session-id)
               ▼
┌───────────────────────────────┐
│ MCP server (apps/mcp-server)  │  GIS tools only - no reasoning
│  packages/gis                 │  registry-validated, parameterised PostGIS SQL
└──────────────┬────────────────┘
               │ role gis_agent (read public.*, write agent_results.*)
               ▼
┌───────────────────────────────┐
│ PostgreSQL + PostGIS          │  public.*  municipal layers (EPSG:2039)
│                               │  agent_results.analysis_layers / analysis_features
└───────────────────────────────┘
```

## Request flow for one chat turn

1. React sends `POST /api/chat` with `{ sessionId, message, mapContext }`. The map context holds `bbox`, `zoom`, `activeLayers`, `selectedFeatures` and `selectedGeometry` (a drawn polygon).
2. The API gets or creates the session and its MCP client, then starts an SSE response.
3. **LLM mode** (`packages/agent/src/llmAgent.ts`):
   - The context sent to Claude is: short system instructions + the layer catalog (`list_layers`) + tools (MCP tools listed at runtime, plus UI tools) + the conversation + a `<map_context>` block on the user message.
   - For each `tool_use`, the backend runs the tool through `TurnExecutor.call`. All tool results from one assistant turn are returned in a single user message.
   - The loop stops on `end_turn`, handles `refusal`, and allows at most 16 steps.
4. **Offline mode** (`scriptedAgent.ts`): rule-based intent detection calls the same `TurnExecutor.call`.
5. `TurnExecutor` streams events:
   - `status` – human progress lines ("Examining population layer…")
   - `tool_call` / `tool_result` – activity log (shown collapsed in the chat)
   - `criteria` – criteria and weights for the analysis panel
   - `analysis` – the full `SuitabilityResult` (candidates, per-criterion scores, provenance)
   - `map_actions` – `ADD_LAYER`, `FIT_BOUNDS`, `SHOW_LAYER`, `HIDE_LAYER`, `HIGHLIGHT_FEATURES`
   - `text_delta` / `done` / `error`
6. After the turn, the API attaches the user request and the agent's explanation to the new analysis (`agent_results.analysis_layers.metadata`). The PDF report uses them.

## Separation of concerns

| Concern | Where |
|---|---|
| Understanding the request, choosing tools, explaining | LLM (or offline planner) in the API |
| Session state, results index, provenance | `AgentSession` (API memory) |
| Map control | UI tools → `mapActions` → React |
| Spatial computation, geometry | PostGIS via MCP tools |
| Scoring | `packages/gis/src/scoring.ts` (deterministic) |
| What layers exist, which fields and operations are allowed | `config/layer-registry.json` |
| Criteria for a use case | `packages/gis/src/templates.ts` |

## Guardrails

- **No SQL from the LLM.** There is no `run_sql` tool. Tool inputs are validated by zod schemas (MCP) and then against the registry:
  - unknown layer → error listing the available layers
  - field not in the registry → error listing the allowed fields
  - operation not in `allowedOperations` → error
  - identifiers come only from the registry and are validated as `[A-Za-z_][A-Za-z0-9_]*` when the registry loads
  - values are always bound parameters (`$1…`); there is a test with a SQL-injection-style value
- **Least privilege.** The MCP server connects as `gis_agent` (`database/migrations/003_roles.sql`). It can SELECT municipal data and write only to `agent_results`.
- **Bounded work.** Distances are capped, result sets are capped (5,000 features), and there is a statement timeout of 30 s.
- **Geometry by PostGIS.** Result layers are created with `INSERT … SELECT` inside the database. Explicit GeoJSON features in `create_analysis_layer` are allowed only for simple user-described geometry.
- **No silent criteria.** Criteria come from a template and are streamed to the UI before the analysis runs. The model is told never to add hidden criteria.

## Coordinate systems

- Storage and analysis: **EPSG:2039** (Israel TM Grid). `registry.analysisSrid`.
- If a registered layer is stored in another SRID, `geomExpr()` wraps it in `ST_Transform(…, 2039)`, so real layers in 4326 work unchanged.
- Map output: `ST_Transform(…, 4326)`.

## Results storage

```
agent_results.analysis_layers    analysis_id, session_id, layer_name, title, kind (query|analysis|suitability),
                                 geometry_type, metadata jsonb, created_at
agent_results.analysis_features  id, session_id, analysis_id, layer_name, source_layer, source_id,
                                 geom geometry(Geometry, 2039), properties jsonb, created_at
```

Every query tool stores its result set (kind `query`) and returns an `analysisId`, a count, a bbox and an attribute sample, never full geometry. The map loads geometry by id from `GET /api/analysis/:id/geojson`.

## Replacing the demo data

1. Load real tables into PostGIS, in any SRID.
2. Edit `config/layer-registry.json`: set `table`, `geometryColumn`, `idField`, `srid`, the allowed `fields`, `allowedOperations`, and `style`. Or point `LAYER_REGISTRY_PATH` at another file.
3. If the use case needs different layer ids or fields, adjust the template in `packages/gis/src/templates.ts`.

No application code refers to the demo tables.

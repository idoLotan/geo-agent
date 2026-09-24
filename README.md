# GIS AI Agent – Proof of Concept

A working demo of a **GIS agent**. A user asks in natural language. The agent finds the available layers, runs spatial analysis in PostGIS through MCP tools, creates a new analysis layer, shows it on the map, explains the result, and produces a PDF report.

```
Natural language → Agent reasoning → MCP GIS tools → PostGIS analysis → map result
                 → explanation → generated analysis layer → PDF report
```

The complete use case is **kindergarten site selection**:

> מצא לי שלוש חלופות אפשריות להקמת גן ילדים חדש.

The system:

1. checks which layers are available (`list_layers`, `describe_layer`)
2. loads explicit criteria and weights (`get_analysis_template`) and shows them in the UI
3. runs a multi-criteria analysis in PostGIS (`run_suitability_analysis`: `ST_DWithin`, `ST_Distance`, `ST_Intersection`, `ST_Area`, `ST_Buffer`…)
4. ranks alternatives with a **deterministic** scoring engine (the LLM never computes scores)
5. stores the result as a new polygon layer in `agent_results`
6. adds it to the map, 7. zooms to it
8. explains every alternative's score from the measured values
9. shows the criteria and weights, plus a "How was this result calculated?" panel
10. generates a PDF report

## Quick start

```bash
cp .env.example .env          # optional: add ANTHROPIC_API_KEY
docker compose up --build
```

Open **http://localhost:8080**.

| Service      | Port | What it does |
|--------------|------|--------------|
| `web`        | 8080 | React + MapLibre app (nginx, proxies `/api`) |
| `api`        | 4000 | Express: agent orchestration, sessions, REST + SSE, PDF |
| `mcp-server` | 7001 | GIS tools over MCP (Streamable HTTP, `/mcp`) |
| `db`         | 5432 | PostgreSQL 16 + PostGIS 3.4, seeded with the demo city |

### Agent modes

- **LLM mode:** used when `ANTHROPIC_API_KEY` is set. Claude calls the tools itself (`claude-opus-5` by default; change it with `ANTHROPIC_MODEL`). The agent loop runs in the backend. Server-side refusal fallbacks are on by default; set `ANTHROPIC_FALLBACKS=off` to turn them off.
- **Offline demo planner:** used when no key is set. A small rule-based planner recognises the demo requests (Hebrew and English) and drives **the same MCP tools through the same executor**. The architecture, streaming, map actions and PDF all work without network access. The header shows which mode is active.

### Running without Docker

Requires Node 22, plus PostgreSQL with PostGIS.

```bash
npm install
createdb gis && DATABASE_URL=postgres://postgres:postgres@localhost:5432/gis npm run db:init
npm run dev -w @gis/mcp-server     # :7001
npm run dev -w @gis/api            # :4000  (reads DATABASE_URL, MCP_URL, ANTHROPIC_API_KEY)
npm run dev -w @gis/web            # :5173
```

### Tests

```bash
npm test          # vitest: MCP tools against PostGIS, scoring engine, guardrails, agent turns
npm run typecheck
```

The MCP tool tests and agent tests need the seeded database (`TEST_DATABASE_URL`, default `postgres://gis_agent:gis_agent@localhost:5432/gis`). If it is unreachable, they are skipped.

## Try it

| Request | What happens |
|---|---|
| `מצא לי שלוש חלופות אפשריות להקמת גן ילדים חדש.` | full site-selection workflow → 3 ranked polygons, criteria, explanation, report |
| `Show me all schools` | `query_features` → result layer → zoom |
| click a neighborhood, then `How many schools are in this neighborhood?` | `query_features` with a `feature` spatial filter from the map context |
| `Show parcels within 500m of schools` | `features_within_distance` (ST_DWithin in EPSG:2039) |
| `Zoom to the results` | UI tool → `FIT_BOUNDS` map action |
| **Draw area**, then `מצא חלופות לגן ילדים רק בשטח שסימנתי` | suitability analysis restricted to the drawn polygon |
| `מה יש באזור שאני מסתכל עליו?` | counts/statistics restricted to the current map view |

## Repository layout

```
apps/
  web/          React + TypeScript + MapLibre (Vite)
  api/          Express: /api/chat (SSE), layers, analysis, PDF report
  mcp-server/   MCP server exposing GIS tools only (+ tests for every tool)
packages/
  shared/       TypeScript types (map actions, events, criteria, results)
  gis/          PostGIS layer: registry, safe SQL builders, tools, scoring engine, templates
  agent/        prompts, UI tool definitions, orchestration (Claude loop + offline planner)
config/
  layer-registry.json   the allow-list of layers the agent may use
database/
  migrations/   schema (municipal layers, agent_results), least-privilege role
  seed/         generated demo data (scripts/generate-demo-data.ts)
docs/
  architecture.md  tools.md  demo.md
```

## Key design decisions

- **React never touches PostgreSQL.** It talks only to the API, over REST and SSE.
- **The agent and the MCP server are separate.** The API owns the conversation, the LLM, sessions, map actions and reports. The MCP server only exposes fixed GIS operations and makes no decisions of its own.
- **No arbitrary SQL.** There is no `run_sql` tool. Every tool is a parameterised PostGIS query. Table and column names come only from the **layer registry**, and values are always bound parameters. The MCP server connects as `gis_agent`, a role that can read municipal layers and write only to `agent_results`.
- **PostGIS produces the geometry; the LLM decides what to analyse.** Result layers are built with `INSERT … SELECT` from PostGIS. The LLM receives only summaries and ids.
- **Criteria are explicit, and scoring is deterministic.** Weights and thresholds come from a visible template. The scoring engine (`packages/gis/src/scoring.ts`) computes scores, and the LLM explains them.
- **Measurements use EPSG:2039.** Distances, areas and buffers are computed in Israel TM Grid. The map receives EPSG:4326.
- **The map is driven by declarative `mapActions`.** The backend emits `ADD_LAYER`, `FIT_BOUNDS`, `SHOW_LAYER` and similar actions, and React executes them.
- **The infrastructure is generic; one use case is complete.** Adding a new use case (EV charging, a public garden, a service-gap analysis…) means adding a template in `packages/gis/src/templates.ts`. Adding real data means pointing `config/layer-registry.json` at real tables.

See [docs/architecture.md](docs/architecture.md), [docs/tools.md](docs/tools.md) and [docs/demo.md](docs/demo.md).

## Limitations of the POC

- The demo city is fictional, and its parcels are large (about 2.6 ha).
- Sessions are held in memory in the API process.
- Distances are straight-line distances, not network distances.
- Right-to-left text in the PDF uses a simple word-order approach (pdfkit has no bidi support). Text that mixes Hebrew and numbers can render imperfectly.

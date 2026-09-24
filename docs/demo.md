# Demo script (about 5 minutes)

Start: `docker compose up --build`, then open http://localhost:8080.

## 1. The map is a GIS client, not a picture (30 s)

- Toggle layers in the bottom bar: population (shaded by children aged 0–6), land use, public land, kindergartens, major roads.
- Click a feature to see its attributes in a popup. The selection becomes part of the agent's context (a chip above the input).

## 2. Simple questions become tool calls (1 min)

- `Show me all schools` → `query_features` → a new result layer plus zoom.
- Click a neighborhood → `How many schools are in this neighborhood?` The agent uses the selected feature as a spatial filter.
- `Show parcels within 500m of schools` → `features_within_distance` (ST_DWithin in EPSG:2039).
- Expand "N tool calls" under a reply. Every step is visible: MCP tool, map tool, result, duration.

## 3. The main case: site selection (2 min)

Type:

> מצא לי שלוש חלופות אפשריות להקמת גן ילדים חדש.

Point out:

- **Streaming progress:** "Examining population layer…", "Counting existing kindergartens per neighborhood…", "Running suitability analysis…"
- **Explicit criteria** in the panel: Children population 35% · Distance from existing kindergarten 25% · Public ownership 20% · Road accessibility 10% · Distance from major roads 10%, plus 5 hard constraints.
- **A new polygon layer** (A, B, C with scores) appears, and the map zooms to it.
- **The explanation** cites measured values: children within 500 m, distance to the nearest kindergarten, public land, distance from a major road.
- **"How was this result calculated?"** shows the layers used, the PostGIS operations (ST_DWithin, ST_Distance, ST_Intersection, ST_Area…) and the funnel (1000 parcels → 700 → 186 → 69 → 55 → 3).

## 4. Report (30 s)

Click **Generate report**. The PDF has these sections: request, executive summary, data sources, criteria, methodology, map, candidates, comparison table, limitations.

## 5. Restrict the analysis to an area (30 s)

Click **Draw area**, add points on the map, then double-click to finish. Type:

> מצא חלופות לגן ילדים רק בשטח שסימנתי

The same engine runs, restricted to the drawn polygon.

## Talking points for the CTO

- The LLM never writes SQL and never computes a score. It picks tools and criteria and explains the result. PostGIS and a deterministic engine do the computation.
- Every layer the agent can see is declared in a registry, so pointing it at real municipal data is a configuration change.
- New use cases (EV charging, public gardens, fault clusters, service gaps, call-center tickets per zone) reuse the same tools and engine: add a template, not new code paths.
- Without an API key the demo still runs end to end (offline planner, same tools). With a key, Claude drives the same tools.

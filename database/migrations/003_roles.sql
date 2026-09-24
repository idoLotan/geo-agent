-- Least-privilege role used by the MCP server (the only component that runs
-- agent-initiated database operations). It can read municipal layers and write
-- only into the agent_results schema - never modify source data.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gis_agent') THEN
    CREATE ROLE gis_agent LOGIN PASSWORD 'gis_agent';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO gis_agent;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO gis_agent;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO gis_agent;

GRANT USAGE ON SCHEMA agent_results TO gis_agent;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA agent_results TO gis_agent;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA agent_results TO gis_agent;

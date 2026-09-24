#!/usr/bin/env bash
# Initialise a local (non-docker) PostGIS database with schema + demo data.
# Usage: DATABASE_URL=postgres://postgres:postgres@localhost:5432/gis scripts/db-init.sh
set -euo pipefail
cd "$(dirname "$0")/.."
URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:5432/gis}"
for f in database/migrations/001_schema.sql database/seed/002_demo_data.sql database/migrations/003_roles.sql; do
  echo "-> $f"
  psql "$URL" -q -v ON_ERROR_STOP=1 -f "$f"
done

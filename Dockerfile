# Multi-target image for the monorepo: mcp-server, api, web.
# Node services run TypeScript directly with tsx (POC - no separate build step).

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/gis/package.json packages/gis/
COPY packages/agent/package.json packages/agent/
COPY apps/api/package.json apps/api/
COPY apps/mcp-server/package.json apps/mcp-server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund

FROM deps AS source
COPY tsconfig.base.json ./
COPY config ./config
COPY packages ./packages
COPY apps ./apps

# ---- MCP server: GIS tools over Streamable HTTP ----------------------------------
FROM source AS mcp-server
ENV NODE_ENV=production MCP_PORT=7001
EXPOSE 7001
CMD ["npx", "tsx", "apps/mcp-server/src/index.ts"]

# ---- API: agent orchestration, REST + SSE, PDF reports -------------------------------
FROM source AS api
# DejaVu fonts render Hebrew in PDF reports
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production API_PORT=4000
EXPOSE 4000
CMD ["npx", "tsx", "apps/api/src/index.ts"]

# ---- Web: static React build served by nginx (proxies /api to the API) -------------------
FROM source AS web-build
RUN npm run build -w @gis/web

FROM nginx:1.27-alpine AS web
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=web-build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80

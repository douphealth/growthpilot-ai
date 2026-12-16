# GrowthPilot AI: one container serves the API, the dashboard and the background worker.
# Mount a persistent volume at /data: it holds the SQLite database (and master.key if GP_MASTER_KEY is unset).
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
# Listening on 0.0.0.0, so first-time setup needs GP_SETUP_TOKEN (pass it with -e at run time).
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 GP_DATA_DIR=/data GP_TRUST_PROXY=1 GP_REQUIRE_SETUP_TOKEN=1
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/web/dist ./web/dist
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]

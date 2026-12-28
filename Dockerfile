# Document assistant: API, web page and command-line tools in one image.
# Build: docker build -t docassist .     Run: see deploy/compose.yaml and deploy/install.sh.
# No secrets, documents or indexes go into the image: they come from deploy/client.env and mounted folders.

ARG NODE_IMAGE=node:22-bookworm-slim

# ---- build: compile TypeScript to dist/ -------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY server ./server
COPY cli ./cli
COPY evals/*.ts ./evals/
COPY scripts/build.ts ./scripts/
RUN npm run build

# ---- runtime deps only -------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts && npm cache clean --force

# ---- runtime -----------------------------------------------------------------
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    NODE_OPTIONS=--enable-source-maps \
    API_HOST=0.0.0.0 \
    API_PORT=8080 \
    DOCS_DIR=/data/docs \
    INDEX_PATH=/data/index/index.json \
    TRACE_LOG_PATH=/data/logs/traces.jsonl \
    INGEST_REPORT_DIR=/data/logs/ingest \
    AUDIT_LOG_DIR=/data/logs/audit \
    REPORT_DIR=/data/logs/reports \
    EVALS_DIR=/data/evals \
    EVAL_INDEX_DIR=/data/index
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json ./
COPY db/migrations ./db/migrations
COPY deploy/kb /usr/local/bin/kb
RUN chmod 0755 /usr/local/bin/kb && mkdir -p /data/docs /data/index /data/logs /data/evals && chown -R node:node /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["kb", "serve"]

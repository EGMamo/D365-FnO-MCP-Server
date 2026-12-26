# syntax=docker/dockerfile:1
#
# Hosted (read-only) D365 FnO MCP server.
#
# The image carries no index. Either mount a complete immutable artifact store at
# D365_ARTIFACT_STORE_PATH, or set D365_ARTIFACT_SOURCE=azure-blob (plus
# D365_ARTIFACT_ACCOUNT_URL, D365_ARTIFACT_CONTAINER and a writable local
# D365_ARTIFACT_STORE_PATH such as /data/artifacts) to pull the active bundle at
# startup. `serve` listens unready (/health 503), validates and stages the
# database on container-local disk, opens it read-only and only then reports
# ready. Missing or invalid artifacts fail startup closed.

# Builds behind a private registry or a TLS-inspecting proxy can pass an .npmrc
# (registry, auth token, cafile) as a BuildKit secret without baking it in:
#   docker build --secret id=npmrc,src=$HOME/.npmrc .
# The mount is empty and harmless when no secret is given.

FROM node:26.15-slim AS build
# The base image's npm would otherwise print an upgrade notice on every install.
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
# Optional dependencies stay in this stage: the TypeScript 7 compiler ships its binary as one
# (@typescript/typescript-<platform>). The runtime stage below still leaves them out.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc \
    --mount=type=secret,id=cafile,target=/etc/npm-cafile.crt \
    npm ci
COPY src ./src
RUN npm run build
# Embedding model for the knowledge filter (hash-pinned download), plus its topic vector cache.
COPY d365-fno-assistant-knowledge ./d365-fno-assistant-knowledge
RUN node dist/src/index.js fetch-model && node dist/src/index.js knowledge-check

FROM node:26.15-slim AS runtime
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    MCP_TRANSPORT=http \
    MCP_PORT=8080 \
    D365_INDEX_DB_PATH=/data/d365_index.db \
    D365_ARTIFACT_STORE_PATH=/artifacts \
    D365_ENABLE_WRITE_TOOLS=0
WORKDIR /app
COPY package.json package-lock.json ./
# npm and corepack are not used at runtime; dropping them removes their bundled
# dependencies (and those dependencies' advisories) from the shipped image.
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc \
    --mount=type=secret,id=cafile,target=/etc/npm-cafile.crt \
    npm ci --omit=dev --omit=optional && rm -rf /root/.npm \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=build /app/dist ./dist
# findKnowledgeDir() walks up from dist/src/tools, so the knowledge base must sit next to dist/.
COPY d365-fno-assistant-knowledge ./d365-fno-assistant-knowledge
# Read-only at runtime: the filter loads the model and cached topic vectors from here.
COPY --from=build /app/models ./models
# The server serves agents/skills over MCP; findAssetsDir() walks up from dist/src/cli to find agents/.
COPY agents ./agents
COPY README.md LICENSE ./
# Security updates the base image does not carry yet (for example zlib1g), without growing the layer.
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /data && chown -R node:node /data
USER node
EXPOSE 8080
# /health is readiness; allow download, validation and local staging of a large bundle.
HEALTHCHECK --interval=30s --timeout=5s --start-period=300s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.MCP_PORT + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["node", "dist/src/index.js"]
CMD ["serve"]

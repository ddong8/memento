# The TypeScript server (docs/ts-server-migration.md). Built from the repo root (npm workspace):
#   docker build -f packages/server/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY packages/server/package.json packages/server/
RUN npm ci --workspace @memento/core --workspace @memento/mcp --workspace @memento/server --include-workspace-root --ignore-scripts --no-audit --no-fund
COPY packages/core packages/core
COPY packages/mcp packages/mcp
COPY packages/server packages/server
RUN NODE_ENV=production npm run build -w @memento/core && NODE_ENV=production npm run build -w @memento/mcp && NODE_ENV=production npm run build -w @memento/server && rm -f packages/server/dist/*.map

# One bundled file + native @node-rs/jieba binding (~6 MB)
FROM node:22-alpine
WORKDIR /app
COPY --from=build /repo/packages/server/dist ./dist
COPY --from=build /repo/node_modules/@node-rs ./node_modules/@node-rs
COPY deploy/bootstrap ./bootstrap
COPY data/updates ./data/updates
COPY scripts/project_blueprint.mjs ./scripts/project_blueprint.mjs
COPY scripts/legacy ./scripts/legacy
ENV NODE_ENV=production
# Last, so a new commit doesn't invalidate the layers above; /health and the x-memento-server header report it
ARG GIT_SHA=dev
ENV MEMENTO_BUILD_SHA=${GIT_SHA}
USER node
EXPOSE 8000
CMD ["node", "dist/main.mjs"]

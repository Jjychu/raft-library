# One image for every node. Build: docker compose build
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci
COPY tsconfig.base.json ./
COPY packages ./packages
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    STATIC_DIR=/app/packages/web/dist
COPY --from=build /app /app
VOLUME /data
CMD ["node", "--disable-warning=ExperimentalWarning", "--import", "tsx", "packages/server/src/main.ts"]

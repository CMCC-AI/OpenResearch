# syntax=docker/dockerfile:1.7

ARG NODE_IMAGE=docker.io/library/node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
  npm ci --ignore-scripts --no-audit --no-fund

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3005

RUN groupadd --system --gid 1001 deepxiv \
  && useradd --system --uid 1001 --gid deepxiv deepxiv \
  && mkdir -p /data/papers \
  && chown -R deepxiv:deepxiv /data/papers

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY --from=build --chown=deepxiv:deepxiv /app/dist ./dist
COPY --chown=deepxiv:deepxiv db/migrations ./db/migrations

USER deepxiv
EXPOSE 3005

CMD ["node", "dist/server.mjs"]

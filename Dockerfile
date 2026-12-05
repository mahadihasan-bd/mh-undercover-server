# syntax=docker/dockerfile:1

# MH UNDERCOVER authoritative game server
# Build from the repository's server/ directory.

FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY data ./data

# Runtime state (db.json, secret.key) lives on a mounted volume.
ENV DATA_DIR=/data \
    PORT=8080 \
    HOST=0.0.0.0

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/health >/dev/null 2>&1 || exit 1

CMD ["node", "src/index.js"]

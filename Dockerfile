# syntax=docker/dockerfile:1

# ---- build -------------------------------------------------------------
# Node 22, not the 26 this was developed on: the runtime the service is
# deployed to is the one it must be compiled and tested against.
FROM node:22-alpine AS build

WORKDIR /app

# Dependencies first, so a source-only change does not re-run npm ci.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src

# tsc rewrites the .ts import specifiers to .js, so dist/ runs under plain
# node with no loader and no type stripping.
RUN npm run build


# ---- runtime -----------------------------------------------------------
FROM node:22-alpine AS runtime

ENV NODE_ENV=production
WORKDIR /app

# Production dependencies only — no typescript, no vitest, no eslint.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

# The node image ships an unprivileged `node` user; app files stay
# root-owned and read-only to it.
USER node

EXPOSE 8080

# No shell form: node is PID 1 and receives SIGTERM directly, so the
# graceful shutdown in server.ts actually runs.
CMD ["node", "dist/server.js"]

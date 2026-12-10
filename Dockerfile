# syntax=docker/dockerfile:1

# Production image for the Hono + Socket.IO gateway. The two Python services
# already had Dockerfiles; this one was the missing piece for running the whole
# stack on a single host (see deploy/aws/).

# ──────────────────────────── build stage ────────────────────────────
# Same major as local dev (Node 22). Debian-slim, not alpine: argon2 ships
# glibc prebuilt binaries, so no compiler toolchain is needed.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# tsup bundles our own code to dist/server.js; npm dependencies stay external
# (tsup's default), so the runtime stage still needs node_modules.
RUN npm run build

# ─────────────────────────── runtime stage ───────────────────────────
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# multer writes uploads to ./public/temp (middleware/multer.ts) before they are
# forwarded to Cloudinary. Must exist and be writable by the non-root user.
RUN mkdir -p public/temp && chown -R node:node public

USER node

# Reached only through the reverse proxy (Caddy) on the compose network.
EXPOSE 8000

# /healthz returns 503 when Mongo or Redis is unreachable, so a degraded
# dependency shows up as an unhealthy container rather than a silent "ok".
# Node 22 has global fetch, so no curl is needed in the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]

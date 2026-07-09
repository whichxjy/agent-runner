# Agent Runner — single-process control plane.
# Runs the same tsx entrypoint used by `pnpm dev`/`pnpm start`.
FROM node:22-slim

# git is needed by the executor to clone source repos into runtimes.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV PNPM_HOME=/usr/local/bin
RUN corepack enable

WORKDIR /app

# Install dependencies first for better layer caching.
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data

EXPOSE 3000

# Persisted state (SQLite + artifact bytes) lives under /data, mounted as a volume.
VOLUME ["/data"]

CMD ["pnpm", "start"]

ARG VERSION=dev
ARG REVISION=unknown
ARG CREATED=unknown

# Build stages run on the runner's own platform: the output is plain JavaScript
FROM --platform=$BUILDPLATFORM oven/bun:1.5-alpine AS nzip-base

WORKDIR /workspace

# Runtime dependencies only; this layer changes with package.json and bun.lock
FROM nzip-base AS nzip-prod-deps

COPY package.json bun.lock ./

RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --production

# Build tooling and dev dependencies, reused until package.json or bun.lock changes
FROM nzip-base AS nzip-builder

COPY package.json bun.lock ./

RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile

COPY . /workspace

RUN bun run build && mkdir -p /stage/Cache

FROM oven/bun:1.5-alpine

ARG VERSION
ARG REVISION
ARG CREATED

LABEL org.opencontainers.image.url="https://ghcr.io/nzip-team/nzip"
LABEL org.opencontainers.image.source="https://github.com/nZip-Team/nZip"
LABEL org.opencontainers.image.title="nZip"
LABEL org.opencontainers.image.description="Download doujinshis from nhentai.net as a zip archive."
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.revision="${REVISION}"
LABEL org.opencontainers.image.created="${CREATED}"

WORKDIR /workspace

COPY --from=nzip-prod-deps /workspace/node_modules /workspace/node_modules

COPY --from=nzip-builder /workspace/dist /workspace

# Mount a volume on Cache to keep sessions, the archive index and running downloads.
# A new volume takes this owner; start.sh fixes older root-owned ones, then runs as bun.
# A plain COPY, so the arm64 image needs no emulated RUN step.
COPY --from=nzip-builder --chown=bun:bun /stage /workspace

EXPOSE 3000

HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=3   CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1

CMD ["sh", "start.sh"]

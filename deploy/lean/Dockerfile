# Lean keeper + Pyth pusher image (one image, role chosen by `entry.sh keeper|pusher`). Same image for devnet and mainnet: only env and secret files differ.
# Base: node 25.6.1-slim (same Node as the Mac launchd services) pinned by the multi-arch index digest (linux/amd64 + linux/arm64). Bump tag and digest together.
# Built for both architectures by .github/workflows/lean-image.yml (one native runner each, then one manifest list under the SHA tag).
# Runs with a read-only root filesystem: the only writable paths are the volumes /data (state, logs) and /tmp. Secrets are read-only files under /run/secrets.
FROM node:25.6.1-slim@sha256:34d76bac75fba8eea764d3b79b05be7a77fa0651d7b956b011b4a55837fdbc02

# bash + coreutils + findutils (lean-service.sh: find -mmin, wc, paste, awk), python3 (scripts/lean-health.sh), procps (ps -p, lock check), tini (PID 1),
# git + ca-certificates (the SDK dependency is a github: tarball). lean-service.sh calls `shasum` (a perl tool, not in slim): the shim maps it to sha1sum
# (shasum's default algorithm is SHA-1 and the output form "<hex>  -" is the same), so the script runs unchanged.
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates git python3 procps tini \
 && rm -rf /var/lib/apt/lists/* \
 && printf '#!/bin/sh\nexec sha1sum "$@"\n' > /usr/local/bin/shasum && chmod 0755 /usr/local/bin/shasum \
 && npm install -g pnpm@10.33.0

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
COPY vendor/ vendor/
RUN pnpm install --frozen-lockfile --prod

COPY tsconfig.json ./
COPY src/ src/
COPY scripts/ scripts/
COPY deploy/lean/ deploy/lean/

# non-root; /data is the state volume (SVC_DIR); secrets are mounted as files under /run/secrets, never baked in
RUN useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin lean \
 && mkdir -p /data /config && chown lean:lean /data \
 && chmod 0755 deploy/lean/entry.sh scripts/lean-service.sh scripts/lean-health.sh
USER lean

# GIT_SHA: the commit the image is built from; it names the Sentry release (OBS_RELEASE_SHA). Passed last so it does not bust the layers above.
LABEL org.opencontainers.image.source="https://github.com/dcccrypto/percolator-oracle-keeper" org.opencontainers.image.description="Percolator Lean keeper + Pyth pusher (role chosen by the first argument)"
ARG GIT_SHA=unknown
ENV NODE_ENV=production \
    PYTHONDONTWRITEBYTECODE=1 \
    OBS_RELEASE_SHA=$GIT_SHA \
    TSX_DISABLE_CACHE=1 \
    SVC_DIR=/data \
    HEALTH_PORT=8080 \
    LEAN_STACK_MANIFEST=/config/stack-manifest.public.json
VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.HEALTH_PORT||8080)+'/health').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"]

# tini is PID 1 (reaps, forwards SIGTERM to entry.sh, which forwards it to the role and the health server)
ENTRYPOINT ["/usr/bin/tini", "--", "/app/deploy/lean/entry.sh"]
CMD ["keeper"]

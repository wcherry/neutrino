# =============================================================================
# neutrino — unified service Dockerfile
# =============================================================================

# ── Web Build Stage ───────────────────────────────────────────────────────────
FROM node:23-alpine AS web-builder

WORKDIR /app

RUN corepack enable

# Copy workspace manifests first (for layer caching).
# The workspace root is the repo root, so `web/` and `e2e/` keep their real
# paths here — the pnpm lockfile keys its importers on them.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY patches/ patches/
COPY web/package.json web/package.json
COPY web/apps/web/package.json web/apps/web/package.json
COPY web/apps/photos-lg/package.json web/apps/photos-lg/package.json
COPY e2e/package.json e2e/package.json
COPY web/packages/api-admin/package.json web/packages/api-admin/package.json
COPY web/packages/api-calendar/package.json web/packages/api-calendar/package.json
COPY web/packages/api-core/package.json web/packages/api-core/package.json
COPY web/packages/api-diagrams/package.json web/packages/api-diagrams/package.json
COPY web/packages/api-docs/package.json web/packages/api-docs/package.json
COPY web/packages/api-drawing/package.json web/packages/api-drawing/package.json
COPY web/packages/api-drive/package.json web/packages/api-drive/package.json
COPY web/packages/api-links/package.json web/packages/api-links/package.json
COPY web/packages/api-lists/package.json web/packages/api-lists/package.json
COPY web/packages/api-photos/package.json web/packages/api-photos/package.json
COPY web/packages/api-search/package.json web/packages/api-search/package.json
COPY web/packages/api-sheets/package.json web/packages/api-sheets/package.json
COPY web/packages/api-slides/package.json web/packages/api-slides/package.json
COPY web/packages/api-themes/package.json web/packages/api-themes/package.json
COPY web/packages/auth/package.json web/packages/auth/package.json
COPY web/packages/atlas/package.json web/packages/atlas/package.json
COPY web/packages/collab-core/package.json web/packages/collab-core/package.json
COPY web/packages/commands/package.json web/packages/commands/package.json
COPY web/packages/e2e-crypto/package.json web/packages/e2e-crypto/package.json
COPY web/packages/hooks/package.json web/packages/hooks/package.json
COPY web/packages/layout/package.json web/packages/layout/package.json
COPY web/packages/markdown/package.json web/packages/markdown/package.json
COPY web/packages/offline/package.json web/packages/offline/package.json
COPY web/packages/preferences/package.json web/packages/preferences/package.json
COPY web/packages/search/package.json web/packages/search/package.json
COPY web/packages/sheet-embed/package.json web/packages/sheet-embed/package.json
COPY web/packages/tokens/package.json web/packages/tokens/package.json
COPY web/packages/ui/package.json web/packages/ui/package.json
COPY web/packages/utils/package.json web/packages/utils/package.json
RUN pnpm install --prod=false

# Copy the rest of the web source and build
COPY web/ web/

# Stamp the image's identity into web/version.txt, which the Next build reads
# and inlines into the bundle (next.config.ts → src/lib/version.ts) for the
# sidebar footer and Settings → About. The file is generated here rather than
# committed: outside an image build there is no version to report, and a stale
# checked-in one would have every developer's browser claiming to be a release.
# Both args are optional — an unstamped build reports no version rather than
# failing, and this stage has no `.git` to fall back to.
ARG APP_VERSION=""
ARG BUILD_COMMIT=""
RUN node web/apps/web/scripts/write-version.mjs

# `1` only for the image the perf suite measures (e2e/scripts/run-perf.sh), so
# its slow frames can be traced to source. Off by default: served maps would
# publish the app's source from a real deployment (see next.config.ts).
ARG NEUTRINO_BROWSER_SOURCEMAPS=""

WORKDIR /app/web/apps/web
RUN pnpm build

# ── Rust Build Stage ──────────────────────────────────────────────────────────
FROM rust:1.93 AS rust-builder

WORKDIR /app

COPY Cargo.toml ./
COPY Cargo.lock* ./

# Every workspace member needs a manifest and a stub entry point here, even the
# ones this image never builds: cargo reads the whole workspace before it will
# fetch or build any part of it, so a missing member fails `cargo fetch` outright.
RUN mkdir src && echo "fn main(){}" > src/main.rs && \
    mkdir -p xtask/src && echo "fn main(){}" > xtask/src/main.rs && \
    mkdir -p worker/src && echo "fn main(){}" > worker/src/main.rs && \
    mkdir -p decrypt/src && echo "fn main(){}" > decrypt/src/main.rs
COPY xtask/Cargo.toml xtask/Cargo.toml
COPY worker/Cargo.toml worker/Cargo.toml
COPY decrypt/Cargo.toml decrypt/Cargo.toml

RUN mkdir -p -m 0700 ~/.ssh && ssh-keyscan github.com >> ~/.ssh/known_hosts
ARG GITHUB_TOKEN

RUN mkdir -p /root/.cargo && \
    echo '[net]\ngit-fetch-with-cli = true' > /root/.cargo/config.toml

RUN echo "machine github.com login x-access-token password ${GITHUB_TOKEN}" > /root/.netrc && \
    chmod 600 /root/.netrc

RUN git config --global credential.helper store

RUN cargo fetch
RUN cargo build --release -p neutrino -p worker
RUN rm -rf src

COPY src src
COPY xtask/src xtask/src
COPY worker/src worker/src
COPY migrations migrations
COPY static static
RUN touch src/main.rs xtask/src/main.rs worker/src/main.rs && cargo build --release -p neutrino -p worker

# ── Runtime Stage ─────────────────────────────────────────────────────────────
FROM debian:bookworm-slim

RUN useradd -m appuser

WORKDIR /app

RUN mkdir -p /usr/local/data /usr/local/logs \
    && chown -R appuser:appuser /usr/local/data /usr/local/logs

RUN apt-get update \
    && apt-get install -y openssl libssl3 curl gosu \
    && rm -rf /var/lib/apt/lists/*

COPY --from=rust-builder /app/target/release/neutrino /usr/local/bin/service
COPY --from=rust-builder /app/target/release/worker /usr/local/bin/worker
COPY --from=web-builder /app/web/apps/web/out /app/web
COPY entrypoint.sh /entrypoint.sh
COPY start-all.sh /usr/local/bin/start-all
COPY neutrino.sh /usr/local/bin/neutrino
RUN chmod +x /entrypoint.sh /usr/local/bin/start-all /usr/local/bin/neutrino

# Facial-recognition model for the background worker.
ARG FACE_MODEL_URL=https://github.com/atomashpolskiy/rustface/raw/master/model/seeta_fd_frontal_v1.0.bin
RUN mkdir -p /usr/local/models \
    && curl -fsSL -o /usr/local/models/seeta_fd_frontal_v1.0.bin "$FACE_MODEL_URL" \
    && chown -R appuser:appuser /usr/local/models
ENV FACE_MODEL_PATH=/usr/local/models/seeta_fd_frontal_v1.0.bin

ENV WEB_DIR=/app/web

EXPOSE 8080

VOLUME ["/usr/local/data", "/usr/local/logs"]

ENTRYPOINT ["/entrypoint.sh"]
# Server *and* background worker. Override the command to run one alone, e.g.
# `docker run … neutrino /usr/local/bin/worker` for a separate worker container.
CMD ["/usr/local/bin/start-all"]

FROM node:22-bookworm-slim AS web-builder

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/client ./packages/client
COPY apps/web ./apps/web

RUN npm ci --workspace=@wireyn/web --include-workspace-root \
    && npm run build -w @wireyn/web

FROM rust:1-bookworm AS rust-builder

WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates

RUN cargo build --release --locked -p wireyn-server

FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin wireyn \
    && mkdir -p /data /srv/wireyn-web \
    && chown -R wireyn:wireyn /data /srv/wireyn-web \
    && test -x /usr/bin/curl

COPY --from=rust-builder /app/target/release/wireyn-server /usr/local/bin/wireyn-server
COPY --from=web-builder --chown=wireyn:wireyn /app/apps/web/dist /srv/wireyn-web

ENV WIREYN_BIND=0.0.0.0
ENV WIREYN_PORT=8787
ENV WIREYN_SERVER_DB=/data/server.sqlite
ENV WIREYN_WEB_DIR=/srv/wireyn-web

VOLUME ["/data"]
EXPOSE 8787
USER wireyn
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${WIREYN_PORT:-8787}/healthz" || exit 1

ENTRYPOINT ["/usr/local/bin/wireyn-server"]

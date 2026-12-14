FROM node:26.13.1-trixie-slim AS source
ARG ZX_VERSION=0.1.14-fork.33
ARG ZX_REVISION=9f8883a14aa63e5dfe90a058e16d42ea0e7f2f63
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q \
    && git remote add origin https://github.com/pudding240611/zxcz-code.git \
    && git sparse-checkout set --no-cone '/*' '!/.repos/' \
    && git fetch --no-tags --no-recurse-submodules --depth=1 origin "$ZX_REVISION" \
    && git -c submodule.recurse=false checkout -q --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$ZX_REVISION"

FROM rust:1-trixie AS monitor
COPY --from=source /src/native/resource-monitor /src
RUN cargo build --locked --release --manifest-path /src/Cargo.toml --target-dir /target

FROM source AS package
ENV DO_NOT_TRACK=1 \
    ZXCZ_TELEMETRY_ENABLED=false \
    PATH="/src/node_modules/.bin:${PATH}"
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential libatomic1 patchelf python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@12.14.0 \
    && pnpm install --frozen-lockfile
COPY --from=monitor /target/release/t3-resource-monitor /monitor/t3-resource-monitor
RUN set -eux; \
    case "$(node -p 'process.arch')" in x64|arm64) arch="$(node -p 'process.arch')" ;; *) exit 1 ;; esac; \
    node scripts/update-release-package-versions.ts "$ZX_VERSION"; \
    (cd apps/web && vp build); \
    node apps/server/scripts/cli.ts build-exe --verbose; \
    node scripts/build-cli-archive.ts --platform linux --arch "$arch" --version "$ZX_VERSION" \
        --resource-monitor-dir /monitor --output-dir /release; \
    archive="/release/t3-$ZX_VERSION-linux-$arch.tar.gz"; \
    node scripts/smoke-cli-archive.ts --archive "$archive" --expect-version "$ZX_VERSION"; \
    mkdir /opt/zxcz; \
    tar -xzf "$archive" --strip-components=1 -C /opt/zxcz; \
    if [ -e /opt/zxcz/t3 ] && [ ! -e /opt/zxcz/zxcz ]; then mv /opt/zxcz/t3 /opt/zxcz/zxcz; fi; \
    if [ -e /opt/zxcz/resource-monitor/t3-resource-monitor ] && [ ! -e /opt/zxcz/resource-monitor/zxcz-resource-monitor ]; then mv /opt/zxcz/resource-monitor/t3-resource-monitor /opt/zxcz/resource-monitor/zxcz-resource-monitor; fi

FROM debian:trixie-slim AS egress
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates squid \
    && rm -rf /var/lib/apt/lists/*
USER proxy
CMD ["squid", "-N", "-f", "/etc/squid/isolated.conf"]

FROM debian:trixie-slim AS ingress
RUN apt-get update \
    && apt-get install -y --no-install-recommends socat \
    && rm -rf /var/lib/apt/lists/*
USER 65534:65534
# A fixed local port forward, not a general-purpose proxy.
CMD ["socat", "TCP4-LISTEN:3773,reuseaddr,fork", "TCP4:server:3773"]

FROM node:26.13.1-trixie-slim AS server
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential ca-certificates curl git libatomic1 openssh-client pkg-config python3 ripgrep tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && usermod --login dev --home /state node \
    && groupmod --new-name dev node \
    && install -d -o dev -g dev -m 0700 /state \
    && install -o dev -g dev -m 0600 /dev/null /state/.volume-initialized \
    && install -d -o dev -g dev /workspace/project \
    && install -d -o root -g root -m 0755 /etc/zxcz
COPY --from=package /opt/zxcz /opt/zxcz
COPY --chown=root:root --chmod=0644 policy.json /etc/zxcz/policy.json
ENV HOME=/state \
    ZXCZ_HOME=/state \
    TZ=UTC \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DO_NOT_TRACK=1 \
    ZXCZ_TELEMETRY_ENABLED=false \
    NPM_CONFIG_PREFIX=/state/.local \
    PATH="/opt/zxcz:/state/.local/bin:${PATH}"
USER dev
WORKDIR /workspace
EXPOSE 3773
CMD ["zxcz", "serve", "--host", "0.0.0.0", "--port", "3773"]

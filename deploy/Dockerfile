# ── Runtime image — pulls pre-built binary from GitHub releases ──
FROM alpine:3.21

ARG TARGETARCH

RUN apk add --no-cache ca-certificates curl tzdata && \
    adduser -D -h /var/lib/libravdbd libravdb

# Download daemon binary from public releases
ARG LIBRAVDBD_VERSION=1.9.37-beta.6
RUN if [ "$LIBRAVDBD_VERSION" = "latest" ]; then \
        RELEASE=$(curl -fsSL https://api.github.com/repos/xDarkicex/homebrew-openclaw-libravdb-memory/releases/latest) && \
        VERSION=$(printf '%s\n' "$RELEASE" | grep tag_name | cut -d'"' -f4) && \
        test -n "$VERSION"; \
    else \
        VERSION="v${LIBRAVDBD_VERSION#v}"; \
    fi && \
    case "${TARGETARCH}" in \
        amd64) ARCH="amd64";; \
        arm64) ARCH="arm64";; \
        *) echo "Unsupported target architecture: ${TARGETARCH}" >&2; exit 1;; \
    esac && \
    curl -fsSL "https://github.com/xDarkicex/homebrew-openclaw-libravdb-memory/releases/download/${VERSION}/libravdbd-linux-${ARCH}" \
        -o /usr/local/bin/libravdbd && \
    chmod +x /usr/local/bin/libravdbd

RUN mkdir -p /var/lib/libravdbd/data /var/lib/libravdbd/models /var/lib/libravdbd/run && \
    chown -R libravdb:libravdb /var/lib/libravdbd

ENV LIBRAVDB_DB_PATH=/var/lib/libravdbd/data/data.libravdb \
    LIBRAVDB_GRPC_ENDPOINT=tcp:0.0.0.0:50051 \
    LIBRAVDB_EMBEDDING_BACKEND=gguf

EXPOSE 50051

USER libravdb
WORKDIR /var/lib/libravdbd

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD libravdbd health

ENTRYPOINT ["libravdbd", "serve"]

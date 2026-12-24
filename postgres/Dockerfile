# Thin PostgreSQL 17 + WAL-G image for opt-in PITR (WAL archiving to S3/R2/MinIO).
# Build via: docker compose -f docker-compose.yml -f docker-compose.pitr.yml build postgres
FROM postgres:17-alpine

ARG WALG_VERSION=v3.0.7
ARG TARGETARCH

RUN set -eux; \
  apk add --no-cache curl ca-certificates tar; \
  case "${TARGETARCH:-amd64}" in \
    amd64|x86_64) WALG_ARCH="amd64" ;; \
    arm64|aarch64) WALG_ARCH="aarch64" ;; \
    *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  curl -fsSL "https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-ubuntu-20.04-${WALG_ARCH}.tar.gz" \
    -o /tmp/wal-g.tar.gz; \
  tar -xzf /tmp/wal-g.tar.gz -C /tmp; \
  mv /tmp/wal-g-pg-* /usr/local/bin/wal-g; \
  chmod 0755 /usr/local/bin/wal-g; \
  rm -f /tmp/wal-g.tar.gz; \
  apk del curl

#!/usr/bin/env bash
set -euo pipefail

# Point-in-Time Recovery (PITR) Cold Restore Script for Tusk
# Restores a PostgreSQL cluster basebackup + WAL segments from S3/R2/MinIO via WAL-G
# up to a specific UTC timestamp.
#
# Usage:
#   WALG_S3_PREFIX=s3://bucket/tusk-pitr \
#   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... AWS_REGION=us-east-1 \
#   ./scripts/cold-pitr.sh --target-time "2026-12-24T01:30:00Z" --target-dir /var/lib/postgresql/pitr-restore

TARGET_TIME=""
TARGET_DIR=""
BACKUP_NAME="LATEST"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-time)
      TARGET_TIME="${2:-}"
      shift 2
      ;;
    --target-dir)
      TARGET_DIR="${2:-}"
      shift 2
      ;;
    --backup-name)
      BACKUP_NAME="${2:-LATEST}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 --target-time <ISO-8601-UTC> --target-dir <empty_data_dir> [--backup-name LATEST]"
      exit 0
      ;;
    *)
      echo "Error: Unknown argument '$1'" >&2
      exit 1
      ;;
  esac
done

if [[ -z "$TARGET_TIME" || -z "$TARGET_DIR" ]]; then
  echo "Error: --target-time and --target-dir are required." >&2
  echo "Example: $0 --target-time \"2026-12-24T01:30:00Z\" --target-dir /var/lib/postgresql/pitr-restore" >&2
  exit 1
fi

if [[ ! "$TARGET_TIME" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$ ]]; then
  echo "Error: --target-time must be ISO-8601 UTC (e.g. 2026-12-24T01:30:00Z)." >&2
  exit 1
fi

: "${WALG_S3_PREFIX:?WALG_S3_PREFIX environment variable must be set}"
: "${AWS_ACCESS_KEY_ID:?AWS_ACCESS_KEY_ID environment variable must be set}"
: "${AWS_SECRET_ACCESS_KEY:?AWS_SECRET_ACCESS_KEY environment variable must be set}"

if ! command -v wal-g >/dev/null 2>&1; then
  echo "Error: wal-g binary not found in PATH." >&2
  exit 1
fi

if [[ -d "$TARGET_DIR" && -n "$(ls -A "$TARGET_DIR" 2>/dev/null || true)" ]]; then
  echo "Error: --target-dir '$TARGET_DIR' exists and is not empty. Refusing to overwrite." >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"
chmod 700 "$TARGET_DIR"

echo "[Cold-PITR] Fetching basebackup ($BACKUP_NAME) into $TARGET_DIR..."
wal-g backup-fetch "$TARGET_DIR" "$BACKUP_NAME"

# Configure PostgreSQL recovery up to the requested UTC timestamp
touch "$TARGET_DIR/recovery.signal"
cat >> "$TARGET_DIR/postgresql.auto.conf" <<EOF
restore_command = 'wal-g wal-fetch %f %p'
recovery_target_time = '${TARGET_TIME}'
recovery_target_inclusive = 'true'
recovery_target_action = 'promote'
EOF

echo "[Cold-PITR] Recovery configuration written for target_time=${TARGET_TIME}."
echo "[Cold-PITR] Start a fresh ghcr.io/rasyiqism/tusk-postgres:latest container pointing PGDATA to $TARGET_DIR"
echo "[Cold-PITR] (with WALG_S3_PREFIX, AWS_ENDPOINT, AWS_REGION, AWS_ACCESS_KEY_ID, and AWS_SECRET_ACCESS_KEY set) to replay WAL and promote."

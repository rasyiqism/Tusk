# Point-in-Time Recovery (PITR) with WAL-G

Tusk ships with **WAL-G** built directly into its default PostgreSQL 17 image (`ghcr.io/rasyiqism/tusk-postgres:latest`, built from `postgres/Dockerfile`). All 3 containers (`postgres`, `pgbouncer`, `pg-panel`) run together in a single `docker-compose.yml` — no extra Compose override or container required.

## How It Works

- **Safe by default:** `archive_mode=on` runs out of the box with a guarded `archive_command`. If `WALG_S3_PREFIX` and S3 credentials are not set, `archive_command` exits `0` immediately (zero errors, zero WAL buildup).
- **Once configured:** **WAL segments** are archived continuously to S3/R2/MinIO (every 16 MB segment or every `PITR_ARCHIVE_TIMEOUT` seconds, default `60`).
- **Basebackups** are recommended **daily** (e.g. via host cron running `wal-g backup-push`).
- **Retention** (`PITR_RETENTION_DAYS`, default `7`) controls how many days of basebackups and WAL history are kept so you can restore to any second within that window.

> **Cluster-level scope:** PostgreSQL WAL archiving covers the entire cluster, not individual databases. To recover a single table/DB, restore to a fresh Postgres instance and extract that DB/table.

## Enabling WAL Archiving

Set these variables in `.env` / Dokploy Environment and redeploy:

```env
WALG_S3_PREFIX=s3://your-bucket/tusk-pitr
S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
WALG_S3_FORCE_PATH_STYLE=true
WALG_COMPRESSION_METHOD=lz4
# Optional libsodium encryption key (32-byte hex):
# WALG_LIBSODIUM_KEY=
PITR_ARCHIVE_TIMEOUT=60
PITR_RETENTION_DAYS=7
```

Verify archiving status in **Backups** (PITR strip shows `Active`) or via `GET /api/pitr/status`.

## Daily Basebackup & Retention Pruning

Run on your VPS cron (adjust compose path/service name if needed):

```cron
0 3 * * * docker compose -f /opt/tusk/docker-compose.yml exec -T postgres wal-g backup-push /var/lib/postgresql/data
30 3 * * * docker compose -f /opt/tusk/docker-compose.yml exec -T postgres wal-g delete retain FIND_FULL 7 --confirm
```

## Restoring to a Specific Timestamp

You can generate a safe restore command from **Backups** (`Restore to Timestamp`), or run directly:

```bash
WALG_S3_PREFIX=s3://your-bucket/tusk-pitr \
AWS_ACCESS_KEY_ID=... \
AWS_SECRET_ACCESS_KEY=... \
AWS_REGION=us-east-1 \
./scripts/cold-pitr.sh \
  --target-time "2026-12-24T01:30:00Z" \
  --target-dir /var/lib/postgresql/pitr-restore
```

Start a fresh `postgres:17` container pointing its data directory to `/var/lib/postgresql/pitr-restore` to replay WAL segments up to `target_time` and promote.

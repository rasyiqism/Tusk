# Point-in-Time Recovery (PITR) with WAL-G

Tusk supports optional cluster-level **Point-in-Time Recovery (PITR)** using [WAL-G](https://github.com/wal-g/wal-g) inside a thin custom `postgres:17-alpine` image (`postgres/Dockerfile`). No extra containers are added.

## How It Works

- **WAL segments** are archived continuously to S3/R2/MinIO (every 16 MB segment or every `PITR_ARCHIVE_TIMEOUT` seconds, default `60`).
- **Basebackups** are recommended **daily** (e.g. via host cron running `wal-g backup-push`).
- **Retention** (`PITR_RETENTION_DAYS`, default `7`) controls how many days of basebackups and WAL history are kept so you can restore to any second within that window.
- **Default is OFF:** Users running `docker compose up -d` without `docker-compose.pitr.yml` continue using `pg_dump` with zero changes.

> **Cluster-level scope:** PostgreSQL WAL archiving covers the entire cluster, not individual databases. To recover a single table/DB, restore to a fresh Postgres instance and extract that DB/table.

## Enabling PITR

1. Add these variables to `.env`:

```env
WALG_S3_PREFIX=s3://your-bucket/tusk-pitr
WALG_S3_FORCE_PATH_STYLE=true
WALG_COMPRESSION_METHOD=lz4
# Optional libsodium encryption key (32-byte hex):
# WALG_LIBSODIUM_KEY=
PITR_ARCHIVE_TIMEOUT=60
PITR_RETENTION_DAYS=7
```

2. Build and start PostgreSQL with the PITR override (restarts Postgres once to enable `archive_mode=on`):

```bash
docker compose -f docker-compose.yml -f docker-compose.pitr.yml up -d --build postgres
```

3. Verify archiving status in the **Backups** page (PITR strip shows `Active`) or via `GET /api/pitr/status`.

## Daily Basebackup & Retention Pruning

Run on your VPS cron (adjust service/project name if needed):

```cron
0 3 * * * docker compose -f /opt/tusk/docker-compose.yml -f /opt/tusk/docker-compose.pitr.yml exec -T postgres wal-g backup-push /var/lib/postgresql/data
30 3 * * * docker compose -f /opt/tusk/docker-compose.yml -f /opt/tusk/docker-compose.pitr.yml exec -T postgres wal-g delete retain FIND_FULL 7 --confirm
```

## Restoring to a Specific Timestamp

You can generate a safe restore command from the **Backups** page (`Restore to Timestamp`), or run directly:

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

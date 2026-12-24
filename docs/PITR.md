# Point-in-Time Recovery (PITR) with WAL-G

Tusk ships with **WAL-G** built directly into its default PostgreSQL 17 image (`ghcr.io/rasyiqism/tusk-postgres:latest`, built from `postgres/Dockerfile` on `postgres:17-bookworm`). All 3 containers (`postgres`, `pgbouncer`, `pg-panel`) run together in a single `docker-compose.yml` — no extra Compose override, container, or `docker.sock` required.

## How It Works

- **Safe by default:** `archive_mode=on` runs out of the box with a guarded `archive_command` that reads `/etc/tusk-runtime/walg.env` (synced by `pg-panel` with mode `0640 root:999` on the shared `runtime_config` volume).
- When `WAL-G S3 Prefix` and S3 credentials are empty in **Panel → Settings**, `archive_command` exits `0` immediately (zero errors, zero WAL buildup).
- If `walg.env` exists but is unreadable, `archive_command` exits non-zero so silent archiving failures never go unnoticed.
- **Once configured:** **WAL segments** are archived continuously to S3/R2/MinIO (every 16 MB segment or every `60s`).
- **Basebackups** are recommended **daily** (via host cron running `wal-g backup-push`).
- **Retention** (`PITR Retention (days)`, default `7`) controls how many days of basebackups and WAL history are kept so you can restore to any second within that window.

> **Cluster-level scope:** PostgreSQL WAL archiving covers the entire cluster, not individual databases. To recover a single table/DB, restore to a fresh Postgres instance and extract that DB/table.

## Enabling WAL Archiving

1. Open **Panel → Settings → S3 Backup Storage**.
2. Fill in **Endpoint**, **Bucket**, **Region**, **Access Key ID**, and **Secret Access Key**.
3. Fill in **PITR WAL-G S3 Prefix** (e.g. `s3://your-bucket/tusk-pitr`), **WAL Compression** (`lz4` / `zstd` / `gzip`), and **PITR Retention (days)** (`7`).
4. Click **Save** (and optionally **Test S3**). No `.env` edit or container restart is needed.
5. Verify archiving status in **Backups** (PITR strip shows `Active`) or via `GET /api/pitr/status`.

## Daily Basebackup & Retention Pruning

Run on your VPS cron (adjust compose path/service name if needed):

```cron
0 3 * * * docker compose -f /opt/tusk/docker-compose.yml exec -T postgres sh -c 'set -a; . /etc/tusk-runtime/walg.env; set +a; exec wal-g backup-push /var/lib/postgresql/data'
30 3 * * * docker compose -f /opt/tusk/docker-compose.yml exec -T postgres sh -c 'set -a; . /etc/tusk-runtime/walg.env; set +a; exec wal-g delete retain FIND_FULL 7 --confirm'
```

## Restoring to a Specific Timestamp

You can generate a safe restore command from **Backups** (`Restore to Timestamp`), or run directly:

```bash
WALG_S3_PREFIX=s3://your-bucket/tusk-pitr \
AWS_ENDPOINT=https://<account>.r2.cloudflarestorage.com \
AWS_ACCESS_KEY_ID=... \
AWS_SECRET_ACCESS_KEY=... \
AWS_REGION=us-east-1 \
./scripts/cold-pitr.sh \
  --target-time "2026-12-24T01:30:00Z" \
  --target-dir /var/lib/postgresql/pitr-restore
```

Start a fresh **`ghcr.io/rasyiqism/tusk-postgres:latest`** container (with the same `WALG_S3_PREFIX` and `AWS_*` env vars) pointing its `PGDATA` directory to `/var/lib/postgresql/pitr-restore` to replay WAL segments up to `target_time` and promote.

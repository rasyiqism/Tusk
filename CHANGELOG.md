# Changelog

All notable changes to **Tusk** are documented in this file.

## [Unreleased]

---

## [v2.7.1] - 2026-12-27

### Changed
* **PostgreSQL 18 Client Tools:** Upgraded `panel/Dockerfile` from `postgresql17-client` to `postgresql18-client` so `pg_dump` / `pg_restore` support syncing and backing up PostgreSQL 18 primaries (e.g. Neon PG 18.7) into local PostgreSQL 17.
* **README:** Added Product Hunt badge to `README.md`.

### Fixed
* **Layer 2 Sync Provider Extensions Filter:** Added `filterPgRestoreToc()` in `panel/apps/api/src/services/migration.ts` to skip provider-only extensions (`pg_session_jwt`, `neon`, `neon_utils`, `neon_rmgr`) and their comments via `pg_restore --list` + `--use-list`, preventing restore failures on standard PostgreSQL 17 (with unit test coverage in `layer2.test.ts`).
* **Layer 2 Target URL UX:** Updated `Layer2Sheet.vue` to display a masked `Saved:` host preview after saving/refreshing, switch the input placeholder to `Saved (paste new URL to replace)`, disable browser autofill via `autocomplete="new-password"`, and add a show/hide eye toggle button (`eye` / `eye-off`).

---

## [v2.7.0] - 2026-12-24

### Added
* **Shared `runtime_config` Volume (Zero `docker.sock`):** Added `services/runtimeConfig.ts` syncing `/etc/tusk-runtime/walg.env` (`0640 root:999`) for `postgres` and `/etc/tusk-runtime/pgbouncer-tuning.ini` (`%include` under `[pgbouncer]` + live `RELOAD`) for `pgbouncer`, plus `GET`/`PUT /api/settings/pg-tuning` and `/api/settings/pgb-tuning`. Slimmed `.env` & `.env.example` to 15 pure bootstrap/infra lines.
* **Panel-Managed S3, SMTP & Internal URL Settings:** Moved S3 backup storage, SMTP email alert settings, and the `allow_internal_urls` toggle into `Settings.vue` and `/api/settings` (secrets encrypted at rest with `AES-256-GCM` via `MASTER_KEY`, never returned in plaintext, with automatic fallback to `.env`), plus `POST /api/settings/test-s3`. Slimmed `scripts/init-secrets.sh` and `.env.example` to a minimal 6-line core `.env` (`PG_SUPERUSER_PASSWORD`, `PGBOUNCER_AUTH_PASSWORD`, `PANEL_ADMIN_PASSWORD_HASH_B64`, `MASTER_KEY`, `BACKUP_ENCRYPTION_KEY`, `PUBLIC_DB_HOST`).
* **Built-in Point-in-Time Recovery (PITR via WAL-G):** Added `postgres/Dockerfile` (`postgres:17-bookworm` + pinned `wal-g v3.0.7`) published automatically as `ghcr.io/rasyiqism/tusk-postgres:latest` via `release-docker.yml`, integrated directly into the default `docker-compose.yml` (safe no-op `archive_command` when `WALG_S3_PREFIX` is unset), `scripts/cold-pitr.sh`, SQLite migration `v6` (`pitr_v2_7` / `pitr_basebackups`), `/api/pitr/*` endpoints (`status`, `basebackups`, `restore-command`), a PITR status strip & restore command generator in `Backups.vue`, and [docs/PITR.md](docs/PITR.md).

### Fixed
* **SSRF Bypass on IPv4-Mapped IPv6:** Normalized hex IPv4-mapped IPv6 addresses (`::ffff:XXYY:ZZWW`) to dotted-quad IPv4 in `safeOutboundUrl.ts` before private/loopback/metadata checks, with unit test coverage.
* **Subprocess Pipe Deadlock Risk:** Drained `stderr` (and `stdout` in `restore-test.ts`) concurrently with `proc.exited` across `backup.ts`, `migration.ts`, `postgres.ts`, and `restore-test.ts`.
* **External-Primary Route Guards:** Added `isExternalPrimary()` checks to `reset-password`, `pause`, `resume`, and `clone` routes in `instances.ts`.
* **Web UI Error Handling & Race Conditions:** Added `try/catch/finally` with connection-retry UI in `App.vue`, fixed unconditional success toast in `Monitor.vue`, and added stale-response sequence guards in `Tables.vue` and `Dashboard.vue`.
* **Operational Scripts Safety:** Added overwrite confirmation (`--force`) and non-empty password check in `scripts/init-secrets.sh`; redacted database credentials from stdout logs in `scripts/cold-dr.sh`.

---

## [v2.6.0] - 2026-12-01

### Added
* **Client Data API (Web & Tauri, External JWT + Postgres RLS):** Added SQLite migration `v5` (`client_data_api_v2_6`), zero-dependency `HS256`/`RS256`/`ES256` JWKS verifier (`lib/jwt.ts`), parameterized REST & RPC endpoints (`GET`/`POST`/`PATCH`/`DELETE /api/data/:db/:table` and `POST /api/data/:db/rpc/:fn`), per-database CORS & admin CSRF isolation, restricted `<db>_anon`/`<db>_auth` (`NOBYPASSRLS`) roles, 1-click enable + `Auto-Grant public Schema` (`DataApiSheet.vue`), and `rotate-key`/`rotate-jwt` endpoints.
* **Prebuilt Multi-Arch GHCR Deployment:** Extended `.github/workflows/release-docker.yml` to build and push both `ghcr.io/rasyiqism/tusk:latest` and `ghcr.io/rasyiqism/tusk-pgbouncer:latest`, switched `docker-compose.yml` to pull prebuilt GHCR images by default (zero VPS build overhead), and added `docker-compose.dev.yml` for local source builds.
* **Panel UX & Navigation Polish:** Added smooth hover/focus-expanding text labels to all 11 database row action buttons in `Instances.vue`, added **Documentation** (`https://tuskpg.crediblemark.com/`) and **GitHub Repo** links to the sidebar in `App.vue` (updated badge to `v2.6`), and blocked browser password autofill on the Data API JWT secret input.
* **Connecting Your Apps Guide:** Added [docs/CONNECTING.md](docs/CONNECTING.md) (wired into VitePress nav, sidebar, hero, and `README.md`) covering PgBouncer/ORMs, Cloudflare Hyperdrive & `/api/sql`, Web/Tauri Client Data API + RLS, all 11 database action buttons, and `Network & Alerts` settings.
* **HTTP SQL Gateway (`HTTPS :443` for Serverless / Cloudflare Workers):** Added SQLite migration `v4` (`http_sql_gateway_v2_5`), `services/sqlGateway.ts`, `POST /api/sql`, atomic `POST /api/sql/batch`, per-instance `POST`/`DELETE /api/instances/:id/sql-token` (`SHA-256` lookup + `AES-256-GCM` vault), and an **HTTPS (:443)** tab in `ConnectionSheet.vue`.
* **Hyperdrive Keepalive & CA-Trusted PgBouncer TLS:** Added `TCP_KEEPALIVE`, `CLIENT_IDLE_TIMEOUT=0`, `PUBLIC_DB_HOST` SAN injection, and `./pgbouncer/certs` mount (`PGB_TLS_CERTS_DIR`) for Let's Encrypt `sslmode=verify-full`.
* **Swiss Light UI & Modular Sheets:** Refactored UI to Swiss Hairline Light Mode (`neutral-50`/`white`, `neutral-200` dividers, sticky sidebar & Settings form, `TableSkeleton`, extracted `TuningSheet`/`MigrateSheet`/`Layer2Sheet`) with complete English localization.
* **Vertical Scale-Up Presets & Per-Role Guardrails:** Parameterized `PG_MAX_CONNECTIONS`, `PG_SHARED_BUFFERS`, `PG_EFFECTIVE_CACHE_SIZE`, `PG_WORK_MEM`, `PG_MAINTENANCE_WORK_MEM`, `PGB_MAX_CLIENT_CONN`, `PGB_DEFAULT_POOL_SIZE` (default `15`), and `PGB_RESERVE_POOL_SIZE` in `docker-compose.yml` & `.env.example`. Added per-instance `connection_limit` (`CONNECTION LIMIT`) and `statement_timeout_sec` enforcement (`PATCH /api/instances/:id/limits`).
* **Lightweight Time-Series Metrics & Capacity Advisories:** Added SQLite migration `v2` (`scale_up_v2_3`) with `metrics_samples` sampled every 5 minutes (14-day retention), `GET /api/monitor/history`, inline SVG sparklines (`24h`/`7d`) on Dashboard, and automatic pool/cache/disk/RAM saturation advisories on `/api/monitor/overview`.
* **Scale-Out Migration Wizard & Remote Management:** Added `POST /api/instances/:id/migrate/preflight`, streaming `pg_dump | pg_restore` migration (`POST /api/instances/:id/migrate` over SSE `jobStream.ts`), and **Promote to Remote** (`remote_admin_url_enc`) so Tusk can keep managing migrated external PostgreSQL nodes.
* **Per-Instance `backup_cron` & Auto Zstd Compression:** Replaced hardcoded `0 2 * * *` backup dispatch with per-instance 5-field cron evaluation (`PATCH /api/instances/:id/schedule`), and automatic `pg_dump --compress=zstd:3` capability detection (fallback `--compress=6`).
* **Bidirectional Primary & Layer 2 Standby:** Added SQLite migration `v3` (`bidirectional_layer2_v2_4`), `layer2.ts` service, `POST /api/instances/external` (companion local standby pre-provisioning), `PUT`/`DELETE /api/instances/:id/layer2`, `after_backup` automatic mirroring, and 1-click bidirectional `POST /api/instances/:id/layer2/switch` (Promote External ↔ Failback Tusk Local).
* **Comprehensive Documentation:** Added [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/API.md](docs/API.md), and expanded [README.md](README.md) & [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

### Reliability & Redeploy Safety
* **Graceful Shutdown & Container Stop Buffers:** Added `stop_grace_period` (`60s` postgres, `30s` pg-panel, `15s` pgbouncer), `pg-panel` Docker healthcheck, `SIGTERM`/`SIGINT` active-job draining (`beginShutdownAndDrain`), and clean SQLite WAL checkpoint/close (`checkpointAndCloseSqlite`).
* **Zero-Data-Loss SQLite Migrations & Startup Reconciliation:** Added `schema_migrations`, `PRAGMA synchronous = FULL`, automatic transactional `VACUUM INTO *.pre-vN.bak` snapshots prior to schema migrations, and `reconcileInterruptedJobsOnStartup()` (marks interrupted `'running'` backups failed, prunes `*.tmp`, preserves valid backups, and unlocks `active_restore:*` locks left by mid-restore crashes).
* **Key Mismatch & Retention Guards:** Enforced minimum `retention_days` (`MAX(1, retention_days)` and route validation `1..3650`) and graceful handling of `MASTER_KEY` decryption mismatches in `/api/instances/:id/connections`.

---

## [v2.2.0] - 2026-11-27

### Added
* **Dokploy & Zero-Config Container Initialization:** Dynamic `scripts/init-auth-query.sh` entrypoint script and automatic PgBouncer `userlist.txt` + self-signed TLS certificate generation on `pgbouncer_tls` volume.
* **Base64 Admin Hash Support:** Added `PANEL_ADMIN_PASSWORD_HASH_B64` to prevent `$` variable interpolation issues in Docker Compose / Dokploy UIs.
* **Trash Undelete & Immediate Purge:** Added `POST /api/instances/:id/undelete`, `DELETE /api/instances/:id?purge=1`, and a **Sampah (Trash)** tab in the Databases UI.
* **CI/CD & Open Source Release Pipeline:** Added Husky (`pre-commit`, `pre-push`) hooks, GitHub Actions CI, multi-arch (`linux/amd64`, `linux/arm64`) GHCR Docker builds, and automated GitHub Releases.

### Security & Reliability
* **Removed `/var/run/docker.sock` Mount:** Panel now runs completely unprivileged using native PostgreSQL SQL isolation.
* **Fail-Closed Auth & Master Key:** Enforced strict `MASTER_KEY` and `PANEL_ADMIN_PASSWORD_HASH` validation in production, added login rate limiting (`429`), server-side session revocation on logout (`revoked_tokens`), and `Origin`/`Sec-Fetch-Site` CSRF validation.
* **Streaming Backup & Download Anti-OOM:** Streamed `pg_dump`, S3 transfers, and OpenSSL decryption directly without buffering entire archives in RAM; fixed SSE `ReadableStream` cleanup (`cancel()`).
* **Safe Database Pause & Restore:** Preserved superuser access during pause/restore (`REVOKE CONNECT` + `NOLOGIN` instead of `ALLOW_CONNECTIONS = false`) and added `--role` ownership preservation during `pg_restore`.
* **Table Inspector Compatibility:** Added `assertPgObjectName` to inspect `_prisma_migrations`, `__drizzle_migrations`, and CamelCase tables safely.

### Removed
* Pruned premature enterprise/bloat components: `docker/postgres-walg`, dedicated container Docker orchestration, speculative PostgreSQL 18 option, duplicate `pgbouncer-session` daemon, and in-stack WireGuard container.

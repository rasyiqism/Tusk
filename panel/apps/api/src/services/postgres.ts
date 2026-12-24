import postgres from "postgres";
import type { InstanceRow } from "../db/schema";
import { assertPgIdentifier, decryptSecret } from "../lib/crypto";
import { getPanelSettings } from "./alert";

export const PG_ADMIN_URL =
  process.env.PG_ADMIN_URL || "postgres://postgres:postgres@localhost:5432/postgres";

export const pgAdmin = postgres(PG_ADMIN_URL, {
  max: 5,
  idle_timeout: 20,
  connect_timeout: 5,
});

export interface ConnectionStrings {
  internal: string;
  transaction: string;
  session: string;
  direct: string;
}

export function buildConnectionStrings(
  dbName: string,
  username: string,
  password: string,
  txPort = 6432,
  sessPort = 5432,
  directPort = 5432,
  internalHost = "pgbouncer"
): ConnectionStrings {
  const settings = getPanelSettings();
  const host = settings.public_db_host || "localhost";
  const sslMode = settings.ssl_mode || "require";
  const encUser = encodeURIComponent(username);
  const encPass = encodeURIComponent(password);
  return {
    internal: `postgres://${encUser}:${encPass}@${internalHost}:6432/${dbName}?sslmode=disable`,
    transaction: `postgres://${encUser}:${encPass}@${host}:${txPort}/${dbName}?sslmode=${sslMode}`,
    session: `postgres://${encUser}:${encPass}@${host}:${sessPort}/${dbName}?sslmode=${sslMode}`,
    direct: `postgres://${encUser}:${encPass}@${host}:${directPort}/${dbName}?sslmode=${sslMode}`,
  };
}

export interface RoleLimits {
  connectionLimit?: number;
  statementTimeoutSec?: number;
}

function normalizeRoleLimits(limits?: RoleLimits) {
  const connectionLimit = Math.min(500, Math.max(1, Math.round(limits?.connectionLimit ?? 25)));
  const statementTimeoutSec = Math.min(3600, Math.max(1, Math.round(limits?.statementTimeoutSec ?? 30)));
  return { connectionLimit, statementTimeoutSec };
}

export async function createSharedDatabase(
  dbNameRaw: string,
  usernameRaw: string,
  password: string,
  limits?: RoleLimits
) {
  const dbName = assertPgIdentifier(dbNameRaw, "db_name");
  const username = assertPgIdentifier(usernameRaw, "db_username");
  const { connectionLimit, statementTimeoutSec } = normalizeRoleLimits(limits);

  // Create dedicated non-superuser role with anti-hang & noisy-neighbor guardrails
  await pgAdmin.unsafe(
    `CREATE ROLE "${username}" WITH LOGIN PASSWORD '${password.replace(/'/g, "''")}' CONNECTION LIMIT ${connectionLimit} NOSUPERUSER NOCREATEDB NOCREATEROLE`
  );

  try {
    await pgAdmin.unsafe(`ALTER ROLE "${username}" SET statement_timeout = '${statementTimeoutSec}s'`);
    await pgAdmin.unsafe(`ALTER ROLE "${username}" SET idle_in_transaction_session_timeout = '15s'`);
    await pgAdmin.unsafe(`ALTER ROLE "${username}" SET temp_file_limit = '500MB'`);

    // Create isolated database owned by the role and revoke public access
    await pgAdmin.unsafe(`CREATE DATABASE "${dbName}" OWNER "${username}"`);
    await pgAdmin.unsafe(`REVOKE ALL ON DATABASE "${dbName}" FROM PUBLIC`);
    await pgAdmin.unsafe(`GRANT ALL ON DATABASE "${dbName}" TO "${username}"`);
  } catch (err) {
    // Rollback orphaned role if database creation or grant failed
    await pgAdmin.unsafe(`DROP ROLE IF EXISTS "${username}"`).catch(() => {});
    throw err;
  }
}

export async function updateRoleLimits(usernameRaw: string, limits: RoleLimits) {
  const username = assertPgIdentifier(usernameRaw, "db_username");
  const { connectionLimit, statementTimeoutSec } = normalizeRoleLimits(limits);
  await pgAdmin.unsafe(`ALTER ROLE "${username}" CONNECTION LIMIT ${connectionLimit}`);
  await pgAdmin.unsafe(`ALTER ROLE "${username}" SET statement_timeout = '${statementTimeoutSec}s'`);
}

export function getDataApiRoleNames(dbNameRaw: string): {
  anonRole: string;
  authRole: string;
} {
  const dbName = assertPgIdentifier(dbNameRaw, "db_name");
  const prefix = dbName.slice(0, 58);
  return {
    anonRole: `${prefix}_anon`,
    authRole: `${prefix}_auth`,
  };
}

export async function ensureDataApiRoles(dbNameRaw: string, usernameRaw: string) {
  const dbName = assertPgIdentifier(dbNameRaw, "db_name");
  const username = assertPgIdentifier(usernameRaw, "db_username");
  const { anonRole, authRole } = getDataApiRoleNames(dbName);

  for (const role of [anonRole, authRole]) {
    const escaped = role.replace(/'/g, "''");
    await pgAdmin.unsafe(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${escaped}') THEN
           CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
         END IF;
       END $$;`
    );
    await pgAdmin.unsafe(`GRANT "${role}" TO "${username}"`);
  }
}

export async function grantPublicSchemaForDataApi(instance: InstanceRow) {
  const dbName = assertPgIdentifier(instance.db_name, "db_name");
  const username = assertPgIdentifier(instance.db_username, "db_username");
  await ensureDataApiRoles(dbName, username);
  const { anonRole, authRole } = getDataApiRoleNames(dbName);

  const client = postgres(getLocalAdminUrl(instance), {
    max: 1,
    connect_timeout: 5,
  });
  try {
    await client.unsafe(`GRANT USAGE ON SCHEMA public TO "${anonRole}", "${authRole}"`);
    await client.unsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${authRole}"`
    );
    await client.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${anonRole}"`);
    await client.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${authRole}"`);
    await client.unsafe(
      `ALTER DEFAULT PRIVILEGES FOR ROLE "${username}" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${authRole}"`
    );
    await client.unsafe(
      `ALTER DEFAULT PRIVILEGES FOR ROLE "${username}" IN SCHEMA public GRANT SELECT ON TABLES TO "${anonRole}"`
    );
    await client.unsafe(
      `ALTER DEFAULT PRIVILEGES FOR ROLE "${username}" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${authRole}"`
    );
  } finally {
    await client.end({ timeout: 2 }).catch(() => {});
  }
}

export async function dropSharedDatabaseAndRole(dbNameRaw: string, usernameRaw: string) {
  const dbName = assertPgIdentifier(dbNameRaw, "db_name");
  const username = assertPgIdentifier(usernameRaw, "db_username");
  const { anonRole, authRole } = getDataApiRoleNames(dbName);

  await pgAdmin`
    SELECT pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = ${dbName}
      AND pid <> pg_backend_pid()
  `;
  await pgAdmin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
  await pgAdmin.unsafe(`DROP ROLE IF EXISTS "${username}"`);
  await pgAdmin.unsafe(`DROP ROLE IF EXISTS "${anonRole}"`);
  await pgAdmin.unsafe(`DROP ROLE IF EXISTS "${authRole}"`);
}

export function getLocalAdminUrl(instance: InstanceRow): string {
  const dbName = assertPgIdentifier(instance.db_name, "db_name");
  const url = new URL(PG_ADMIN_URL);
  url.pathname = `/${dbName}`;
  return url.toString();
}

export function getExternalAdminUrl(instance: InstanceRow): string | null {
  const enc = instance.external_url_enc || instance.remote_admin_url_enc;
  if (!enc) return null;
  const raw = decryptSecret(enc);
  const url = new URL(raw);
  if (!url.pathname || url.pathname === "/") {
    const dbName = assertPgIdentifier(instance.db_name, "db_name");
    url.pathname = `/${dbName}`;
  }
  return url.toString();
}

export function isExternalPrimary(instance: InstanceRow): boolean {
  return (
    instance.primary_tier === "external" ||
    Boolean(instance.remote_admin_url_enc && instance.primary_tier !== "local")
  );
}

export function getInstanceAdminUrl(instance: InstanceRow): string {
  if (isExternalPrimary(instance)) {
    const ext = getExternalAdminUrl(instance);
    if (ext) return ext;
  }
  return getLocalAdminUrl(instance);
}

export function getMaskedExternalTarget(instance: InstanceRow): string | null {
  try {
    const ext = getExternalAdminUrl(instance);
    if (!ext) return null;
    const url = new URL(ext);
    return `${url.hostname}:${url.port || "5432"}${url.pathname}`;
  } catch {
    return null;
  }
}

export function buildInstanceConnectionStrings(
  instance: InstanceRow,
  password: string
): ConnectionStrings {
  if (isExternalPrimary(instance)) {
    const ext = getExternalAdminUrl(instance);
    if (ext) {
      const remoteUrl = new URL(ext);
      const sslMode = remoteUrl.searchParams.get("sslmode") || "require";
      remoteUrl.searchParams.set("sslmode", sslMode);
      const direct = remoteUrl.toString();
      return {
        internal: direct,
        transaction: direct,
        session: direct,
        direct,
      };
    }
  }
  return buildConnectionStrings(instance.db_name, instance.db_username, password);
}

export async function resetRolePassword(usernameRaw: string, newPassword: string) {
  const username = assertPgIdentifier(usernameRaw, "db_username");
  await pgAdmin.unsafe(
    `ALTER ROLE "${username}" WITH PASSWORD '${newPassword.replace(/'/g, "''")}'`
  );
}

export async function pauseSharedDatabase(dbNameRaw: string, usernameRaw: string) {
  const dbName = assertPgIdentifier(dbNameRaw, "db_name");
  const username = assertPgIdentifier(usernameRaw, "db_username");

  // Disable role login & public connect without setting ALLOW_CONNECTIONS = false,
  // keeping superuser access open for pg_dump, pg_restore, and table inspection.
  await pgAdmin.unsafe(`REVOKE CONNECT ON DATABASE "${dbName}" FROM PUBLIC`);
  await pgAdmin.unsafe(`ALTER ROLE "${username}" NOLOGIN`);
  await pgAdmin`
    SELECT pg_terminate_backend(pid)
    FROM pg_stat_activity
    WHERE datname = ${dbName}
      AND pid <> pg_backend_pid()
      AND usename <> current_user
  `;
}

export async function resumeSharedDatabase(dbNameRaw: string, usernameRaw: string) {
  const dbName = assertPgIdentifier(dbNameRaw, "db_name");
  const username = assertPgIdentifier(usernameRaw, "db_username");

  await pgAdmin.unsafe(`GRANT CONNECT ON DATABASE "${dbName}" TO "${username}"`);
  await pgAdmin.unsafe(`ALTER ROLE "${username}" LOGIN`);
}

/**
 * Clones a shared database without blocking active connections on the source DB
 * by streaming pg_dump into pg_restore.
 */
export async function cloneSharedDatabase(
  sourceDbRaw: string,
  targetDbRaw: string,
  targetUserRaw: string,
  targetPassword: string
) {
  const sourceDb = assertPgIdentifier(sourceDbRaw, "source_db");
  const targetDb = assertPgIdentifier(targetDbRaw, "target_db");
  const targetUser = assertPgIdentifier(targetUserRaw, "target_user");

  await createSharedDatabase(targetDb, targetUser, targetPassword);

  const srcUrl = new URL(PG_ADMIN_URL);
  srcUrl.pathname = `/${sourceDb}`;

  const dstUrl = new URL(PG_ADMIN_URL);
  dstUrl.pathname = `/${targetDb}`;

  try {
    const dumpProc = Bun.spawn(
      ["pg_dump", "--format=custom", "--no-owner", "--no-acl", srcUrl.toString()],
      { stdout: "pipe", stderr: "pipe" }
    );

    const restoreProc = Bun.spawn(
      ["pg_restore", "--no-owner", "--no-acl", `--role=${targetUser}`, "-d", dstUrl.toString()],
      { stdin: dumpProc.stdout, stdout: "pipe", stderr: "pipe" }
    );

    const [dumpExit, restoreExit, dumpErr, restoreErr] = await Promise.all([
      dumpProc.exited,
      restoreProc.exited,
      new Response(dumpProc.stderr).text(),
      new Response(restoreProc.stderr).text(),
    ]);
    if (dumpExit !== 0) {
      throw new Error(`pg_dump failed during clone: ${dumpErr}`);
    }
    if (restoreExit !== 0) {
      throw new Error(`pg_restore failed during clone: ${restoreErr}`);
    }
  } catch (err) {
    // Cleanup target DB and role if clone failed mid-stream
    await dropSharedDatabaseAndRole(targetDb, targetUser).catch(() => {});
    throw err;
  }
}

export interface PgLiveTuning {
  work_mem: string;
  effective_cache_size: string;
  maintenance_work_mem: string;
  max_connections: number;
  shared_buffers: string;
  pending_restart?: boolean;
}

const PG_MEM_SIZE_REGEX = /^(\d+)(kB|MB|GB)$/;

export function isValidPgMemorySize(val: string): boolean {
  return PG_MEM_SIZE_REGEX.test(val.trim());
}

function pgMemToKb(val: string): number {
  const m = PG_MEM_SIZE_REGEX.exec(val.trim());
  if (!m) return -1;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return -1;
  if (m[2] === "kB") return n;
  if (m[2] === "MB") return n * 1024;
  return n * 1024 * 1024;
}

function assertPgMemBounds(name: string, val: string, minKb: number, maxKb: number) {
  if (!isValidPgMemorySize(val)) {
    throw new Error(`${name} must match format like 4MB, 256MB, or 1GB`);
  }
  const kb = pgMemToKb(val);
  if (kb < minKb || kb > maxKb) {
    throw new Error(`${name} must be between ${minKb}kB and ${Math.round(maxKb / 1024)}MB`);
  }
}

export async function getPgLiveTuning(): Promise<PgLiveTuning> {
  const rows = await pgAdmin.unsafe(
    `SELECT name, setting, unit, pending_restart
     FROM pg_settings
     WHERE name IN ('work_mem', 'effective_cache_size', 'maintenance_work_mem', 'max_connections', 'shared_buffers')`
  );

  const getRow = (name: string) =>
    rows.find((r) => (r as { name?: string }).name === name) as
      | { setting?: string; unit?: string; pending_restart?: boolean }
      | undefined;

  const formatSetting = (name: string, fallback: string): string => {
    const row = getRow(name);
    if (!row?.setting) return fallback;
    const num = Number(row.setting);
    if (!Number.isFinite(num)) return fallback;
    if (row.unit === "8kB") {
      const mb = Math.round((num * 8) / 1024);
      return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024}GB` : `${Math.max(1, mb)}MB`;
    }
    if (row.unit === "kB") {
      if (num >= 1024 * 1024 && num % (1024 * 1024) === 0) return `${num / (1024 * 1024)}GB`;
      if (num >= 1024 && num % 1024 === 0) return `${num / 1024}MB`;
      return `${num}kB`;
    }
    return `${row.setting}${row.unit || ""}`;
  };

  const maxConnRaw = Number(getRow("max_connections")?.setting ?? 200);
  const pendingRestart = rows.some((r) => Boolean((r as { pending_restart?: boolean }).pending_restart));

  return {
    work_mem: formatSetting("work_mem", "4MB"),
    effective_cache_size: formatSetting("effective_cache_size", "768MB"),
    maintenance_work_mem: formatSetting("maintenance_work_mem", "64MB"),
    max_connections: Number.isFinite(maxConnRaw) ? maxConnRaw : 200,
    shared_buffers: formatSetting("shared_buffers", "256MB"),
    pending_restart: pendingRestart,
  };
}

export async function updatePgLiveTuning(
  input: Omit<PgLiveTuning, "pending_restart">
): Promise<{ tuning: PgLiveTuning; restartRequired: boolean }> {
  const workMem = input.work_mem.trim();
  const effectiveCache = input.effective_cache_size.trim();
  const maintenanceMem = input.maintenance_work_mem.trim();
  const sharedBuffers = input.shared_buffers.trim();
  const maxConnections = Math.trunc(input.max_connections);

  // Safe PostgreSQL memory bounds (kB)
  assertPgMemBounds("work_mem", workMem, 64, 4 * 1024 * 1024);
  assertPgMemBounds("effective_cache_size", effectiveCache, 64 * 1024, 512 * 1024 * 1024);
  assertPgMemBounds("maintenance_work_mem", maintenanceMem, 1024, 64 * 1024 * 1024);
  assertPgMemBounds("shared_buffers", sharedBuffers, 16 * 1024, 256 * 1024 * 1024);
  if (!Number.isInteger(maxConnections) || maxConnections < 20 || maxConnections > 5000) {
    throw new Error("max_connections must be an integer between 20 and 5000");
  }

  // Values are strictly validated before ALTER SYSTEM interpolation
  await pgAdmin.unsafe(`ALTER SYSTEM SET work_mem = '${workMem}'`);
  await pgAdmin.unsafe(`ALTER SYSTEM SET effective_cache_size = '${effectiveCache}'`);
  await pgAdmin.unsafe(`ALTER SYSTEM SET maintenance_work_mem = '${maintenanceMem}'`);
  await pgAdmin.unsafe(`ALTER SYSTEM SET max_connections = ${maxConnections}`);
  await pgAdmin.unsafe(`ALTER SYSTEM SET shared_buffers = '${sharedBuffers}'`);
  await pgAdmin.unsafe("SELECT pg_reload_conf()");

  const tuning = await getPgLiveTuning();
  return { tuning, restartRequired: Boolean(tuning.pending_restart) };
}

import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { getPanelSettings, getRuntimeSecretsConfig } from "./alert";

export const RUNTIME_CONFIG_DIR = process.env.RUNTIME_CONFIG_DIR || "/etc/tusk-runtime";
// Official postgres:17-bookworm image runs postgres as UID/GID 999
const POSTGRES_GID = Number(process.env.POSTGRES_GID || 999);

const WALG_ENV_FILE = join(RUNTIME_CONFIG_DIR, "walg.env");
const PGB_TUNING_FILE = join(RUNTIME_CONFIG_DIR, "pgbouncer-tuning.ini");

export interface PgBouncerTuning {
  max_client_conn: number;
  default_pool_size: number;
  reserve_pool_size: number;
  server_idle_timeout: number;
  client_idle_timeout: number;
}

const DEFAULT_PGB_TUNING: PgBouncerTuning = {
  max_client_conn: 2000,
  default_pool_size: 15,
  reserve_pool_size: 5,
  server_idle_timeout: 300,
  client_idle_timeout: 0,
};

function canWriteRuntimeDir(): boolean {
  try {
    if (!existsSync(RUNTIME_CONFIG_DIR)) {
      mkdirSync(RUNTIME_CONFIG_DIR, { recursive: true });
    }
    return true;
  } catch {
    return false;
  }
}

function writeAtomic(filePath: string, content: string, mode = 0o644, gid?: number) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  if (gid !== undefined && typeof process.getuid === "function" && process.getuid() === 0) {
    try {
      chownSync(tmp, 0, gid);
    } catch {
      // Non-fatal if chown is unavailable in unprivileged environments
    }
  }
  renameSync(tmp, filePath);
}

function shellQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function hasControlChars(val: string): boolean {
  return /[\r\n\0]/.test(val);
}

/**
 * Syncs S3 + WAL-G configuration from Panel Settings to the shared volume
 * so Postgres (UID/GID 999) archive_command can read walg.env without docker.sock.
 */
export function syncWalgEnvFile(): { written: boolean; active: boolean } {
  if (!canWriteRuntimeDir()) return { written: false, active: false };

  const settings = getPanelSettings();
  const secrets = getRuntimeSecretsConfig();

  const prefix = settings.walg_s3_prefix.trim();
  const accessKey = settings.s3_access_key_id.trim();
  const secretKey = secrets.s3_secret_access_key.trim();
  const endpoint = settings.s3_endpoint.trim();
  const region = settings.s3_region.trim() || "us-east-1";

  const active = Boolean(prefix && accessKey && secretKey);
  if (!active) {
    writeAtomic(
      WALG_ENV_FILE,
      "# PITR archiving inactive (configure WAL-G prefix & S3 in Panel -> Settings)\n",
      0o640,
      POSTGRES_GID
    );
    return { written: true, active: false };
  }

  if (
    hasControlChars(prefix) ||
    hasControlChars(endpoint) ||
    hasControlChars(region) ||
    hasControlChars(accessKey) ||
    hasControlChars(secretKey)
  ) {
    throw new Error("WAL-G / S3 settings must not contain newline or null characters");
  }
  if (!prefix.startsWith("s3://")) {
    throw new Error("walg_s3_prefix must start with s3://");
  }

  const lines = [
    "# Managed by Tusk Panel -> Settings (do not edit manually)",
    `WALG_S3_PREFIX=${shellQuote(prefix)}`,
    `AWS_ENDPOINT=${shellQuote(endpoint)}`,
    `AWS_REGION=${shellQuote(region)}`,
    `AWS_ACCESS_KEY_ID=${shellQuote(accessKey)}`,
    `AWS_SECRET_ACCESS_KEY=${shellQuote(secretKey)}`,
    `WALG_S3_FORCE_PATH_STYLE=${shellQuote(settings.walg_s3_force_path_style ? "true" : "false")}`,
    `WALG_COMPRESSION_METHOD=${shellQuote(settings.walg_compression_method || "lz4")}`,
    `PITR_RETENTION_DAYS=${shellQuote(String(settings.pitr_retention_days))}`,
  ];
  // 0640 root:999 allows postgres (UID/GID 999) to read without exposing secrets to other UIDs
  writeAtomic(WALG_ENV_FILE, lines.join("\n") + "\n", 0o640, POSTGRES_GID);
  return { written: true, active: true };
}

export function getPgBouncerTuning(): PgBouncerTuning {
  if (!existsSync(PGB_TUNING_FILE)) {
    return { ...DEFAULT_PGB_TUNING };
  }
  const result = { ...DEFAULT_PGB_TUNING };
  try {
    const raw = readFileSync(PGB_TUNING_FILE, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = /^([a-z_]+)\s*=\s*(\d+)\s*$/.exec(line.trim());
      if (!m) continue;
      const key = m[1] as keyof PgBouncerTuning;
      if (key in result) {
        result[key] = Number(m[2]);
      }
    }
  } catch {
    // fallback to defaults
  }
  return result;
}

export async function applyPgBouncerTuning(
  input: PgBouncerTuning
): Promise<{ tuning: PgBouncerTuning; reloaded: boolean; written: boolean }> {
  const tuning: PgBouncerTuning = {
    max_client_conn: Math.trunc(input.max_client_conn),
    default_pool_size: Math.trunc(input.default_pool_size),
    reserve_pool_size: Math.trunc(input.reserve_pool_size),
    server_idle_timeout: Math.trunc(input.server_idle_timeout),
    client_idle_timeout: Math.trunc(input.client_idle_timeout),
  };

  if (!canWriteRuntimeDir()) {
    return { tuning, reloaded: false, written: false };
  }

  const ini = [
    "; Managed by Tusk Panel -> Settings (auto-included by PgBouncer)",
    `max_client_conn = ${tuning.max_client_conn}`,
    `default_pool_size = ${tuning.default_pool_size}`,
    `reserve_pool_size = ${tuning.reserve_pool_size}`,
    `server_idle_timeout = ${tuning.server_idle_timeout}`,
    `client_idle_timeout = ${tuning.client_idle_timeout}`,
    "",
  ].join("\n");

  writeAtomic(PGB_TUNING_FILE, ini, 0o644);

  let reloaded = false;
  const pgbAdminUrl = process.env.PGB_ADMIN_URL;
  if (pgbAdminUrl) {
    const sql = postgres(pgbAdminUrl, { max: 1, connect_timeout: 5, idle_timeout: 5 });
    try {
      await sql.unsafe("RELOAD");
      reloaded = true;
    } catch (err) {
      console.error("PgBouncer RELOAD failed:", err);
    } finally {
      await sql.end({ timeout: 2 }).catch(() => {});
    }
  }

  return { tuning, reloaded, written: true };
}

export function ensureRuntimeConfigFiles() {
  if (!canWriteRuntimeDir()) {
    console.warn(`[runtimeConfig] Directory '${RUNTIME_CONFIG_DIR}' is not writable; skipping sync.`);
    return;
  }
  if (!existsSync(PGB_TUNING_FILE)) {
    writeAtomic(
      PGB_TUNING_FILE,
      [
        "; Managed by Tusk Panel -> Settings",
        `max_client_conn = ${DEFAULT_PGB_TUNING.max_client_conn}`,
        `default_pool_size = ${DEFAULT_PGB_TUNING.default_pool_size}`,
        `reserve_pool_size = ${DEFAULT_PGB_TUNING.reserve_pool_size}`,
        `server_idle_timeout = ${DEFAULT_PGB_TUNING.server_idle_timeout}`,
        `client_idle_timeout = ${DEFAULT_PGB_TUNING.client_idle_timeout}`,
        "",
      ].join("\n"),
      0o644
    );
  }
  try {
    syncWalgEnvFile();
  } catch (err) {
    console.error("[runtimeConfig] Failed to sync walg.env on startup:", err);
  }
}

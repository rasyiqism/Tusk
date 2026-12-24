import { sqlite } from "../db/schema";
import { getPanelSettings } from "./alert";
import { pgAdmin } from "./postgres";

export interface PitrBasebackupRow {
  id: string;
  name: string;
  wal_start: string | null;
  wal_end: string | null;
  size_bytes: number;
  started_at: string;
  finished_at: string | null;
  status: "running" | "success" | "failed";
  error_message: string | null;
}

export interface PitrStatus {
  enabled: boolean;
  archiveMode: string;
  archiveCommandConfigured: boolean;
  currentWalLsn: string | null;
  archivedCount: number;
  failedCount: number;
  lastArchivedWal: string | null;
  lastArchivedTime: string | null;
  lastFailedWal: string | null;
  lastFailedTime: string | null;
  retentionDays: number;
  s3PrefixConfigured: boolean;
}

const ISO_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function isValidIsoUtcTimestamp(value: string): boolean {
  if (!ISO_UTC_REGEX.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

export function buildPitrRestoreCommand(
  targetTime: string,
  targetDir = "/var/lib/postgresql/pitr-restore",
  backupName = "LATEST"
): string {
  const cleanTime = targetTime.trim();
  if (!isValidIsoUtcTimestamp(cleanTime)) {
    throw new Error("targetTime must be a valid ISO-8601 UTC timestamp (e.g. 2026-12-24T01:30:00Z)");
  }

  const cleanDir = targetDir.trim();
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(cleanDir) || cleanDir.includes("..")) {
    throw new Error("targetDir must be an absolute path without '..' or shell metacharacters");
  }

  const cleanBackup = backupName.trim() || "LATEST";
  if (!/^[A-Za-z0-9._-]+$/.test(cleanBackup)) {
    throw new Error("backupName contains invalid characters");
  }

  return `./scripts/cold-pitr.sh --target-time "${cleanTime}" --target-dir ${cleanDir} --backup-name ${cleanBackup}`;
}

export function listPitrBasebackups(limit = 30): PitrBasebackupRow[] {
  return sqlite
    .prepare(
      `SELECT id, name, wal_start, wal_end, size_bytes, started_at, finished_at, status, error_message
       FROM pitr_basebackups
       ORDER BY started_at DESC
       LIMIT ?`
    )
    .all(limit) as PitrBasebackupRow[];
}

export async function getPitrStatus(): Promise<PitrStatus> {
  const settings = getPanelSettings();
  const retentionDays = settings.pitr_retention_days;
  const s3PrefixConfigured = Boolean(settings.walg_s3_prefix.trim());

  const [modeRows, cmdRows, lsnRows, archRows] = await Promise.all([
    pgAdmin.unsafe("SHOW archive_mode"),
    pgAdmin.unsafe("SHOW archive_command"),
    pgAdmin.unsafe("SELECT pg_current_wal_lsn()::text AS lsn").catch(() => []),
    pgAdmin.unsafe(
      `SELECT
         archived_count::int AS archived_count,
         failed_count::int AS failed_count,
         last_archived_wal,
         last_archived_time::text AS last_archived_time,
         last_failed_wal,
         last_failed_time::text AS last_failed_time
       FROM pg_stat_archiver`
    ).catch(() => []),
  ]);

  const archiveMode = String((modeRows[0] as { archive_mode?: string } | undefined)?.archive_mode || "off");
  const archiveCommand = String(
    (cmdRows[0] as { archive_command?: string } | undefined)?.archive_command || ""
  );
  const arch = archRows[0] as
    | {
        archived_count?: number;
        failed_count?: number;
        last_archived_wal?: string | null;
        last_archived_time?: string | null;
        last_failed_wal?: string | null;
        last_failed_time?: string | null;
      }
    | undefined;

  const archiveCommandConfigured =
    Boolean(archiveCommand) && archiveCommand !== "(disabled)" && archiveCommand !== "/bin/true";

  return {
    enabled: archiveMode === "on" || archiveMode === "always",
    archiveMode,
    archiveCommandConfigured,
    currentWalLsn: String((lsnRows[0] as { lsn?: string } | undefined)?.lsn || "") || null,
    archivedCount: Number(arch?.archived_count ?? 0),
    failedCount: Number(arch?.failed_count ?? 0),
    lastArchivedWal: arch?.last_archived_wal ?? null,
    lastArchivedTime: arch?.last_archived_time ?? null,
    lastFailedWal: arch?.last_failed_wal ?? null,
    lastFailedTime: arch?.last_failed_time ?? null,
    retentionDays,
    s3PrefixConfigured,
  };
}

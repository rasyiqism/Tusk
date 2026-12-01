import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import postgres from "postgres";
import { sqlite, type InstanceRow } from "../db/schema";
import { assertPgIdentifier, decryptSecret } from "../lib/crypto";
import {
  PG_ADMIN_URL,
  getExternalAdminUrl,
  isExternalPrimary,
} from "./postgres";

export type SqlResultMode = "objects" | "rows";

export interface SqlFieldMeta {
  name: string;
  dataTypeID: number;
}

export interface SqlQueryResult {
  rows: unknown[];
  fields: SqlFieldMeta[];
  rowCount: number;
}

const poolCache = new Map<string, { url: string; sql: ReturnType<typeof postgres> }>();

export function generateSqlToken(): string {
  return `tsk_${randomBytes(24).toString("base64url")}`;
}

export function hashSqlToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/**
 * Resolves an active instance from a Bearer token (`tsk_...`) using SHA-256 + timingSafeEqual.
 */
export function authenticateSqlBearer(
  authHeader: string | null,
  db = sqlite
): InstanceRow | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token.startsWith("tsk_") || token.length < 20) return null;

  const digest = hashSqlToken(token);
  const row = db
    .prepare("SELECT * FROM instances WHERE sql_token_hash = ? AND status = 'active'")
    .get(digest) as InstanceRow | undefined;

  if (!row || !row.sql_token_hash) return null;
  if (!safeEqualHex(digest, row.sql_token_hash)) return null;
  return row;
}

export function getSqlTargetUrl(instance: InstanceRow): string {
  if (isExternalPrimary(instance)) {
    const ext = getExternalAdminUrl(instance);
    if (ext) return ext;
  }
  if (!instance.encrypted_password) {
    throw new Error("Instance credentials not available");
  }
  const dbName = assertPgIdentifier(instance.db_name, "db_name");
  const username = assertPgIdentifier(instance.db_username, "db_username");
  const password = decryptSecret(instance.encrypted_password);
  const url = new URL(PG_ADMIN_URL);
  url.username = username;
  url.password = password;
  url.pathname = `/${dbName}`;
  return url.toString();
}

export function getPooledClient(instance: InstanceRow): ReturnType<typeof postgres> {
  const targetUrl = getSqlTargetUrl(instance);
  const existing = poolCache.get(instance.id);
  if (existing && existing.url === targetUrl) {
    return existing.sql;
  }
  if (existing) {
    void existing.sql.end({ timeout: 2 }).catch(() => {});
  }
  const client = postgres(targetUrl, {
    max: 5,
    idle_timeout: 30,
    connect_timeout: 5,
  });
  poolCache.set(instance.id, { url: targetUrl, sql: client });
  return client;
}

export async function evictSqlPool(instanceId: string): Promise<void> {
  const existing = poolCache.get(instanceId);
  if (!existing) return;
  poolCache.delete(instanceId);
  await existing.sql.end({ timeout: 2 }).catch(() => {});
}

export async function closeAllSqlPools(): Promise<void> {
  const entries = Array.from(poolCache.values());
  poolCache.clear();
  await Promise.all(entries.map((entry) => entry.sql.end({ timeout: 2 }).catch(() => {})));
}

interface RawSqlResult extends Iterable<unknown> {
  columns?: Array<{ name: string; type: number }>;
  count?: number | null;
  length: number;
}

function formatResult(res: RawSqlResult): SqlQueryResult {
  const columns = Array.isArray(res.columns) ? res.columns : [];
  const fields: SqlFieldMeta[] = columns.map((c) => ({
    name: String(c.name),
    dataTypeID: Number(c.type),
  }));
  return {
    rows: Array.from(res),
    fields,
    rowCount: typeof res.count === "number" ? res.count : res.length,
  };
}

export async function executeSqlQuery(
  instance: InstanceRow,
  query: string,
  params: unknown[] = [],
  mode: SqlResultMode = "objects"
): Promise<SqlQueryResult> {
  const client = getPooledClient(instance);
  const stmt = client.unsafe(query, params as postgres.ParameterOrJSON<never>[]);
  const res = mode === "rows" ? await stmt.values() : await stmt;
  return formatResult(res as unknown as RawSqlResult);
}

export async function executeSqlBatch(
  instance: InstanceRow,
  queries: Array<{ query: string; params?: unknown[] }>,
  mode: SqlResultMode = "objects"
): Promise<SqlQueryResult[]> {
  const client = getPooledClient(instance);
  return client.begin(async (tx) => {
    const results: SqlQueryResult[] = [];
    for (const item of queries) {
      const stmt = tx.unsafe(item.query, (item.params || []) as postgres.ParameterOrJSON<never>[]);
      const res = mode === "rows" ? await stmt.values() : await stmt;
      results.push(formatResult(res as unknown as RawSqlResult));
    }
    return results;
  });
}

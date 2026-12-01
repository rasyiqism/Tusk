import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type postgres from "postgres";
import { sqlite, type InstanceRow } from "../db/schema";
import { assertPgObjectName, decryptSecret } from "../lib/crypto";
import { verifyJwt, type VerifiedJwt } from "../lib/jwt";
import { getDataApiRoleNames } from "./postgres";
import { getPooledClient } from "./sqlGateway";

const RESERVED_QUERY_PARAMS = new Set(["select", "order", "limit", "offset", "schema"]);
const MAX_LIMIT = 1000;
const DEFAULT_LIMIT = 100;
const MAX_INSERT_ROWS = 500;

export interface BuiltQuery {
  sql: string;
  params: unknown[];
}

export interface DataApiAuthContext {
  authenticated: boolean;
  sub: string | null;
  claims: Record<string, unknown>;
}

export function generateDataApiKey(): string {
  return `tsk_pub_${randomBytes(24).toString("base64url")}`;
}

export function hashDataApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export function getDataApiInstanceByDb(dbName: string, db = sqlite): InstanceRow | null {
  let safeDb: string;
  try {
    safeDb = assertPgObjectName(dbName, "db_name");
  } catch {
    return null;
  }
  const row = db
    .prepare(
      "SELECT * FROM instances WHERE db_name = ? AND data_api_enabled = 1 AND status = 'active'"
    )
    .get(safeDb) as InstanceRow | undefined;
  return row ?? null;
}

export function authenticateDataApiKey(
  dbName: string,
  apiKey: string | null,
  db = sqlite
): InstanceRow | null {
  if (!apiKey) return null;
  const trimmed = apiKey.trim();
  if (!trimmed.startsWith("tsk_pub_") || trimmed.length < 24) return null;

  const row = getDataApiInstanceByDb(dbName, db);
  if (!row || !row.data_api_anon_key_hash) return null;

  const digest = hashDataApiKey(trimmed);
  if (!safeEqualHex(digest, row.data_api_anon_key_hash)) return null;
  return row;
}

export function parseJsonStringArray(
  raw: string | null | undefined,
  fallback: string[]
): string[] {
  if (!raw) return [...fallback];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...fallback];
    const cleaned = parsed
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : [...fallback];
  } catch {
    return [...fallback];
  }
}

export function resolveAllowedOrigin(
  origin: string | null,
  allowedOrigins: string[]
): string | null {
  if (!origin) return null;
  if (allowedOrigins.includes("*")) return "*";
  return allowedOrigins.includes(origin) ? origin : null;
}

export function decryptDataApiKeyOrNull(row: InstanceRow): string | null {
  if (!row.data_api_anon_key_enc) return null;
  try {
    return decryptSecret(row.data_api_anon_key_enc);
  } catch {
    return null;
  }
}

export async function verifyDataApiJwt(
  instance: InstanceRow,
  token: string,
  jwksKeysOverride?: JsonWebKey[]
): Promise<VerifiedJwt> {
  let hs256Secret: string | null = null;
  if (instance.data_api_jwt_secret_enc) {
    hs256Secret = decryptSecret(instance.data_api_jwt_secret_enc);
  }
  const jwksUrl = instance.data_api_jwks_url || null;
  if (!hs256Secret && !jwksUrl && !jwksKeysOverride) {
    throw new Error("JWT verification is not configured for this database");
  }
  return verifyJwt(token, {
    hs256Secret,
    jwksUrl,
    issuer: instance.data_api_jwt_issuer || null,
    audience: instance.data_api_jwt_audience || null,
    jwksKeysOverride,
  });
}

function quoteIdent(name: string, label: string): string {
  return `"${assertPgObjectName(name, label)}"`;
}

function parseFilterExpression(
  colRaw: string,
  expr: string,
  nextParam: (val: unknown) => string
): string {
  const col = quoteIdent(colRaw, "column");
  const dotIdx = expr.indexOf(".");
  if (dotIdx <= 0) {
    throw new Error(`Invalid filter for "${colRaw}": expected operator.value`);
  }
  const op = expr.slice(0, dotIdx).toLowerCase();
  const val = expr.slice(dotIdx + 1);

  switch (op) {
    case "eq":
      return `${col} = ${nextParam(val)}`;
    case "neq":
      return `${col} <> ${nextParam(val)}`;
    case "gt":
      return `${col} > ${nextParam(val)}`;
    case "gte":
      return `${col} >= ${nextParam(val)}`;
    case "lt":
      return `${col} < ${nextParam(val)}`;
    case "lte":
      return `${col} <= ${nextParam(val)}`;
    case "like":
      return `${col}::text LIKE ${nextParam(val)}`;
    case "ilike":
      return `${col}::text ILIKE ${nextParam(val)}`;
    case "in": {
      if (!val.startsWith("(") || !val.endsWith(")")) {
        throw new Error(`Invalid "in" filter for "${colRaw}": expected in.(a,b,c)`);
      }
      const inner = val.slice(1, -1).trim();
      if (!inner) {
        throw new Error(`Invalid "in" filter for "${colRaw}": list cannot be empty`);
      }
      const items = inner
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (items.length === 0) {
        throw new Error(`Invalid "in" filter for "${colRaw}": list cannot be empty`);
      }
      const placeholders = items.map((item) => nextParam(item)).join(", ");
      return `${col} IN (${placeholders})`;
    }
    case "is": {
      const normalized = val.toLowerCase();
      if (normalized === "null") return `${col} IS NULL`;
      if (normalized === "not_null") return `${col} IS NOT NULL`;
      if (normalized === "true") return `${col} IS TRUE`;
      if (normalized === "false") return `${col} IS FALSE`;
      throw new Error(`Invalid "is" filter value "${val}" for "${colRaw}"`);
    }
    default:
      throw new Error(`Unsupported filter operator "${op}"`);
  }
}

export function parseFilterParams(
  searchParams: URLSearchParams,
  startParamIndex = 1
): { clauses: string[]; params: unknown[]; nextIndex: number } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  let idx = startParamIndex;

  const nextParam = (val: unknown) => {
    params.push(val);
    return `$${idx++}`;
  };

  for (const [key, value] of searchParams.entries()) {
    if (RESERVED_QUERY_PARAMS.has(key)) continue;
    clauses.push(parseFilterExpression(key, value, nextParam));
  }

  return { clauses, params, nextIndex: idx };
}

function buildSelectClause(selectRaw: string | null): string {
  if (!selectRaw || selectRaw.trim() === "" || selectRaw.trim() === "*") {
    return "*";
  }
  const cols = selectRaw
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  if (cols.length === 0) return "*";
  return cols.map((c) => quoteIdent(c, "select column")).join(", ");
}

function buildOrderClause(orderRaw: string | null): string {
  if (!orderRaw || !orderRaw.trim()) return "";
  const parts = orderRaw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  const items = parts.map((item) => {
    const [col, dirRaw] = item.split(".");
    if (!col) throw new Error("Invalid order clause");
    const safeCol = quoteIdent(col.trim(), "order column");
    const dir = (dirRaw || "asc").toLowerCase();
    if (dir !== "asc" && dir !== "desc") {
      throw new Error(`Invalid order direction "${dir}"`);
    }
    return `${safeCol} ${dir.toUpperCase()}`;
  });
  return ` ORDER BY ${items.join(", ")}`;
}

export function buildSelectQuery(input: {
  schema: string;
  table: string;
  searchParams: URLSearchParams;
}): BuiltQuery {
  const schema = quoteIdent(input.schema, "schema");
  const table = quoteIdent(input.table, "table");
  const selectSql = buildSelectClause(input.searchParams.get("select"));
  const { clauses, params, nextIndex } = parseFilterParams(input.searchParams, 1);

  const rawLimit = input.searchParams.get("limit");
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit !== "") {
    const parsed = Number(rawLimit);
    if (!Number.isFinite(parsed) || parsed < 1) {
      throw new Error("Invalid limit parameter");
    }
    limit = Math.min(MAX_LIMIT, Math.floor(parsed));
  }

  const rawOffset = input.searchParams.get("offset");
  let offset = 0;
  if (rawOffset !== null && rawOffset !== "") {
    const parsed = Number(rawOffset);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error("Invalid offset parameter");
    }
    offset = Math.floor(parsed);
  }

  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const orderSql = buildOrderClause(input.searchParams.get("order"));
  const limitParam = `$${nextIndex}`;
  const offsetParam = `$${nextIndex + 1}`;
  params.push(limit, offset);

  return {
    sql: `SELECT ${selectSql} FROM ${schema}.${table}${whereSql}${orderSql} LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params,
  };
}

function normalizeRowObjects(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    if (body.length === 0) throw new Error("Insert array cannot be empty");
    if (body.length > MAX_INSERT_ROWS) {
      throw new Error(`Insert batch exceeds limit of ${MAX_INSERT_ROWS} rows`);
    }
    for (const item of body) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Each insert row must be a JSON object");
      }
    }
    return body as Record<string, unknown>[];
  }
  if (!body || typeof body !== "object") {
    throw new Error("Request body must be a JSON object or array of objects");
  }
  return [body as Record<string, unknown>];
}

export function buildInsertQuery(input: {
  schema: string;
  table: string;
  body: unknown;
}): BuiltQuery {
  const schema = quoteIdent(input.schema, "schema");
  const table = quoteIdent(input.table, "table");
  const rows = normalizeRowObjects(input.body);

  const columnSet = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      columnSet.add(assertPgObjectName(key, "column"));
    }
  }
  const columns = Array.from(columnSet);
  if (columns.length === 0) {
    throw new Error("Insert payload must contain at least one column");
  }

  const params: unknown[] = [];
  let idx = 1;
  const valuesSql = rows
    .map((row) => {
      const placeholders = columns.map((col) => {
        const val = Object.prototype.hasOwnProperty.call(row, col) ? row[col] : null;
        params.push(val === undefined ? null : val);
        return `$${idx++}`;
      });
      return `(${placeholders.join(", ")})`;
    })
    .join(", ");

  const quotedCols = columns.map((c) => `"${c}"`).join(", ");
  return {
    sql: `INSERT INTO ${schema}.${table} (${quotedCols}) VALUES ${valuesSql} RETURNING *`,
    params,
  };
}

export function buildUpdateQuery(input: {
  schema: string;
  table: string;
  searchParams: URLSearchParams;
  body: unknown;
}): BuiltQuery {
  const schema = quoteIdent(input.schema, "schema");
  const table = quoteIdent(input.table, "table");
  if (!input.body || typeof input.body !== "object" || Array.isArray(input.body)) {
    throw new Error("Update body must be a JSON object");
  }
  const entries = Object.entries(input.body as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error("Update payload must contain at least one column");
  }

  const params: unknown[] = [];
  let idx = 1;
  const setSql = entries
    .map(([key, val]) => {
      const col = quoteIdent(key, "column");
      params.push(val === undefined ? null : val);
      return `${col} = $${idx++}`;
    })
    .join(", ");

  const where = parseFilterParams(input.searchParams, idx);
  if (where.clauses.length === 0) {
    throw new Error("PATCH requires at least one filter query parameter");
  }
  params.push(...where.params);

  return {
    sql: `UPDATE ${schema}.${table} SET ${setSql} WHERE ${where.clauses.join(" AND ")} RETURNING *`,
    params,
  };
}

export function buildDeleteQuery(input: {
  schema: string;
  table: string;
  searchParams: URLSearchParams;
}): BuiltQuery {
  const schema = quoteIdent(input.schema, "schema");
  const table = quoteIdent(input.table, "table");
  const where = parseFilterParams(input.searchParams, 1);
  if (where.clauses.length === 0) {
    throw new Error("DELETE requires at least one filter query parameter");
  }

  return {
    sql: `DELETE FROM ${schema}.${table} WHERE ${where.clauses.join(" AND ")} RETURNING *`,
    params: where.params,
  };
}

export function buildRpcQuery(input: {
  schema: string;
  fn: string;
  args: unknown;
}): BuiltQuery {
  const schema = quoteIdent(input.schema, "schema");
  const fn = quoteIdent(input.fn, "function");

  if (input.args === undefined || input.args === null || input.args === "") {
    return {
      sql: `SELECT * FROM ${schema}.${fn}()`,
      params: [],
    };
  }
  if (typeof input.args !== "object" || Array.isArray(input.args)) {
    throw new Error("RPC arguments must be a JSON object");
  }

  const entries = Object.entries(input.args as Record<string, unknown>);
  if (entries.length === 0) {
    return {
      sql: `SELECT * FROM ${schema}.${fn}()`,
      params: [],
    };
  }

  const params: unknown[] = [];
  const namedArgs = entries
    .map(([key, val], i) => {
      const safeArg = quoteIdent(key, "rpc argument");
      params.push(val === undefined ? null : val);
      return `${safeArg} => $${i + 1}`;
    })
    .join(", ");

  return {
    sql: `SELECT * FROM ${schema}.${fn}(${namedArgs})`,
    params,
  };
}

export async function executeDataApiQuery(
  instance: InstanceRow,
  authCtx: DataApiAuthContext,
  built: BuiltQuery
): Promise<unknown[]> {
  const { anonRole, authRole } = getDataApiRoleNames(instance.db_name);
  const targetRole = authCtx.authenticated ? authRole : anonRole;
  const client = getPooledClient(instance);

  return client.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE "${targetRole}"`);
    await tx.unsafe("SELECT set_config('request.jwt.claim.sub', $1, true)", [
      authCtx.sub ?? "",
    ]);
    await tx.unsafe("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify(authCtx.claims ?? {}),
    ]);
    const res = await tx.unsafe(
      built.sql,
      built.params as postgres.ParameterOrJSON<never>[]
    );
    return Array.from(res);
  });
}

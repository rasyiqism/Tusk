import { Elysia } from "elysia";
import type { InstanceRow } from "../db/schema";
import {
  authenticateDataApiKey,
  buildDeleteQuery,
  buildInsertQuery,
  buildRpcQuery,
  buildSelectQuery,
  buildUpdateQuery,
  executeDataApiQuery,
  getDataApiInstanceByDb,
  parseJsonStringArray,
  resolveAllowedOrigin,
  verifyDataApiJwt,
  type BuiltQuery,
  type DataApiAuthContext,
} from "../services/dataApi";

function applyDataCorsHeaders(
  set: { headers: Record<string, string | number> },
  request: Request,
  instance: InstanceRow | null
) {
  if (!instance) return;
  const origin = request.headers.get("origin");
  const allowed = parseJsonStringArray(instance.data_api_cors_origins, []);
  const matched = resolveAllowedOrigin(origin, allowed);
  if (!matched) return;

  set.headers["access-control-allow-origin"] = matched;
  set.headers["access-control-allow-methods"] = "GET, POST, PATCH, DELETE, OPTIONS";
  set.headers["access-control-allow-headers"] =
    "Content-Type, Authorization, x-tusk-key, apikey, Accept-Profile, Content-Profile";
  set.headers["access-control-max-age"] = "600";
  set.headers["vary"] = "Origin";
}

function getRequestedSchema(request: Request, url: URL): string {
  const querySchema = url.searchParams.get("schema")?.trim();
  if (querySchema) return querySchema;
  const headerSchema =
    request.headers.get("content-profile")?.trim() ||
    request.headers.get("accept-profile")?.trim();
  return headerSchema || "public";
}

async function authorizeAndExecute(
  dbName: string,
  request: Request,
  set: { status?: number | string; headers: Record<string, string | number> },
  build: (schema: string, url: URL) => BuiltQuery
) {
  const existing = getDataApiInstanceByDb(dbName);
  applyDataCorsHeaders(set, request, existing);

  const apiKey = request.headers.get("x-tusk-key") || request.headers.get("apikey");
  const instance = authenticateDataApiKey(dbName, apiKey);
  if (!instance) {
    set.status = 401;
    return { error: "Unauthorized: invalid or missing x-tusk-key for this database" };
  }

  const url = new URL(request.url);
  const schema = getRequestedSchema(request, url);
  const exposedSchemas = parseJsonStringArray(instance.data_api_exposed_schemas, ["public"]);
  if (!exposedSchemas.includes(schema)) {
    set.status = 403;
    return { error: `Forbidden: schema "${schema}" is not exposed for Data API` };
  }

  let authCtx: DataApiAuthContext = {
    authenticated: false,
    sub: null,
    claims: {},
  };

  const authHeader = request.headers.get("authorization");
  if (authHeader !== null) {
    if (!authHeader.startsWith("Bearer ")) {
      set.status = 401;
      return { error: "Unauthorized: Authorization header must use Bearer scheme" };
    }
    const token = authHeader.slice(7).trim();
    if (!token) {
      set.status = 401;
      return { error: "Unauthorized: empty Bearer token" };
    }
    try {
      const verified = await verifyDataApiJwt(instance, token);
      authCtx = {
        authenticated: true,
        sub: verified.sub,
        claims: verified.claims,
      };
    } catch (err) {
      set.status = 401;
      return {
        error: err instanceof Error ? `Unauthorized: ${err.message}` : "Unauthorized: invalid JWT",
      };
    }
  }

  let built: BuiltQuery;
  try {
    built = build(schema, url);
  } catch (err) {
    set.status = 400;
    return {
      error: err instanceof Error ? err.message : "Invalid Data API request",
    };
  }

  try {
    const rows = await executeDataApiQuery(instance, authCtx, built);
    return { data: rows, count: rows.length };
  } catch (err) {
    const pgErr = err as { message?: string; code?: string };
    set.status = 400;
    return {
      error: pgErr?.message || "Query execution failed",
      code: pgErr?.code || undefined,
    };
  }
}

export const dataRoutes = new Elysia({ prefix: "/data" })
  .options("/:db/*", ({ params, request, set }) => {
    const instance = getDataApiInstanceByDb(params.db);
    applyDataCorsHeaders(set, request, instance);
    set.status = 204;
    return "";
  })
  .post("/:db/rpc/:fn", async ({ params, body, request, set }) => {
    return authorizeAndExecute(params.db, request, set, (schema) =>
      buildRpcQuery({ schema, fn: params.fn, args: body })
    );
  })
  .get("/:db/:table", async ({ params, request, set }) => {
    return authorizeAndExecute(params.db, request, set, (schema, url) =>
      buildSelectQuery({ schema, table: params.table, searchParams: url.searchParams })
    );
  })
  .post("/:db/:table", async ({ params, body, request, set }) => {
    return authorizeAndExecute(params.db, request, set, (schema) =>
      buildInsertQuery({ schema, table: params.table, body })
    );
  })
  .patch("/:db/:table", async ({ params, body, request, set }) => {
    return authorizeAndExecute(params.db, request, set, (schema, url) =>
      buildUpdateQuery({
        schema,
        table: params.table,
        searchParams: url.searchParams,
        body,
      })
    );
  })
  .delete("/:db/:table", async ({ params, request, set }) => {
    return authorizeAndExecute(params.db, request, set, (schema, url) =>
      buildDeleteQuery({
        schema,
        table: params.table,
        searchParams: url.searchParams,
      })
    );
  });

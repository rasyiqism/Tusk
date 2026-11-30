import { Elysia, t } from "elysia";
import {
  authenticateSqlBearer,
  executeSqlBatch,
  executeSqlQuery,
} from "../services/sqlGateway";

const sqlParamSchema = t.Optional(t.Array(t.Any()));
const sqlModeSchema = t.Optional(t.Union([t.Literal("objects"), t.Literal("rows")]));

export const sqlRoutes = new Elysia({ prefix: "/sql" })
  .post(
    "/",
    async ({ body, request, set }) => {
      const instance = authenticateSqlBearer(request.headers.get("authorization"));
      if (!instance) {
        set.status = 401;
        return { error: "Unauthorized: invalid or missing Bearer SQL token" };
      }

      try {
        return await executeSqlQuery(
          instance,
          body.query,
          body.params || [],
          body.mode || "objects"
        );
      } catch (err) {
        const pgErr = err as { message?: string; code?: string };
        set.status = 400;
        return {
          error: pgErr?.message || "SQL execution failed",
          code: pgErr?.code || undefined,
        };
      }
    },
    {
      body: t.Object({
        query: t.String({ minLength: 1 }),
        params: sqlParamSchema,
        mode: sqlModeSchema,
      }),
    }
  )
  .post(
    "/batch",
    async ({ body, request, set }) => {
      const instance = authenticateSqlBearer(request.headers.get("authorization"));
      if (!instance) {
        set.status = 401;
        return { error: "Unauthorized: invalid or missing Bearer SQL token" };
      }

      try {
        const results = await executeSqlBatch(
          instance,
          body.queries,
          body.mode || "objects"
        );
        return { results };
      } catch (err) {
        const pgErr = err as { message?: string; code?: string };
        set.status = 400;
        return {
          error: pgErr?.message || "SQL batch failed",
          code: pgErr?.code || undefined,
        };
      }
    },
    {
      body: t.Object({
        queries: t.Array(
          t.Object({
            query: t.String({ minLength: 1 }),
            params: sqlParamSchema,
          }),
          { minItems: 1, maxItems: 50 }
        ),
        mode: sqlModeSchema,
      }),
    }
  );

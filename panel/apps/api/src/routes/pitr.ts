import { Elysia, t } from "elysia";
import { buildPitrRestoreCommand, getPitrStatus, listPitrBasebackups } from "../services/pitr";
import { authPlugin } from "./auth";

export const pitrRoutes = new Elysia({ prefix: "/pitr" })
  .use(authPlugin)
  .onBeforeHandle(({ isAuthenticated, set }) => {
    if (!isAuthenticated) {
      set.status = 401;
      return { error: "Unauthorized" };
    }
  })
  .get("/status", async ({ set }) => {
    try {
      return await getPitrStatus();
    } catch (err) {
      set.status = 500;
      return { error: err instanceof Error ? err.message : "Failed to inspect PITR status" };
    }
  })
  .get("/basebackups", () => {
    return { basebackups: listPitrBasebackups() };
  })
  .post(
    "/restore-command",
    ({ body, set }) => {
      try {
        const command = buildPitrRestoreCommand(
          body.targetTime,
          body.targetDir,
          body.backupName
        );
        return {
          command,
          targetTime: body.targetTime,
        };
      } catch (err) {
        set.status = 400;
        return { error: err instanceof Error ? err.message : "Invalid restore request" };
      }
    },
    {
      body: t.Object({
        targetTime: t.String({ minLength: 20, maxLength: 40 }),
        targetDir: t.Optional(t.String({ minLength: 2, maxLength: 200 })),
        backupName: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
      }),
    }
  );

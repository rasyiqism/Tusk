import { Elysia } from "elysia";
import { cron } from "@elysiajs/cron";
import { staticPlugin } from "@elysiajs/static";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkpointAndCloseSqlite, sqlite, type InstanceRow } from "./db/schema";
import { authRoutes } from "./routes/auth";
import { dataRoutes } from "./routes/data";
import { instanceRoutes } from "./routes/instances";
import { monitorRoutes } from "./routes/monitor";
import { backupRoutes } from "./routes/backups";
import { pitrRoutes } from "./routes/pitr";
import { settingsRoutes } from "./routes/settings";
import { sqlRoutes } from "./routes/sql";
import { closeAllSqlPools } from "./services/sqlGateway";
import {
  beginShutdownAndDrain,
  cleanupExpiredBackups,
  cronMatchesNow,
  deleteBackupFilesByInstance,
  reconcileInterruptedJobsOnStartup,
  runBackupForInstance,
} from "./services/backup";
import { getPanelSettings, getVpsHealth, sendAlert } from "./services/alert";
import { sampleAndStoreMetrics } from "./services/metrics";
import { runAutomatedRestoreTest } from "./services/restore-test";
import { dropSharedDatabaseAndRole, isExternalPrimary, pgAdmin } from "./services/postgres";
import { ensureRuntimeConfigFiles } from "./services/runtimeConfig";

const publicDir = join(import.meta.dir, "..", "public");

const allowedCorsOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : [];

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const api = new Elysia({ prefix: "/api" })
  .onBeforeHandle(({ request, set }) => {
    if (!MUTATING_METHODS.has(request.method)) return;

    // HTTP SQL Gateway & Client Data API do not rely on ambient panel session cookies
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/api/data/")) {
      return;
    }
    if (
      (pathname === "/api/sql" || pathname === "/api/sql/batch") &&
      request.headers.get("authorization")?.startsWith("Bearer ")
    ) {
      return;
    }

    const secFetchSite = request.headers.get("sec-fetch-site");
    const origin = request.headers.get("origin");

    if (secFetchSite === "cross-site" && (!origin || !allowedCorsOrigins.includes(origin))) {
      set.status = 403;
      return { error: "CSRF validation failed: cross-site request blocked" };
    }

    if (origin) {
      const host = request.headers.get("x-forwarded-host") || request.headers.get("host");
      const sameOrigin =
        host !== null && (origin === `http://${host}` || origin === `https://${host}`);
      if (!sameOrigin && !allowedCorsOrigins.includes(origin)) {
        set.status = 403;
        return { error: "CSRF validation failed: Origin mismatch" };
      }
    }
  })
  .get("/health", () => ({ ok: true, time: new Date().toISOString() }))
  .use(authRoutes)
  .use(instanceRoutes)
  .use(monitorRoutes)
  .use(backupRoutes)
  .use(pitrRoutes)
  .use(settingsRoutes)
  .use(sqlRoutes)
  .use(dataRoutes);

const lastScheduledRunMinute = new Map<string, string>();

function applyAdminCorsHeaders(
  set: { headers: Record<string, string | number> },
  request: Request
) {
  set.headers["access-control-allow-credentials"] = "true";
  const origin = request.headers.get("origin");
  if (origin && allowedCorsOrigins.includes(origin)) {
    set.headers["access-control-allow-origin"] = origin;
    set.headers["vary"] = "Origin";
  }
}

export const app = new Elysia()
  .onRequest(({ request, set }) => {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/api/data/")) {
      return;
    }
    applyAdminCorsHeaders(set, request);
    if (request.method === "OPTIONS") {
      const reqHeaders = request.headers.get("access-control-request-headers");
      const reqMethod = request.headers.get("access-control-request-method");
      if (reqMethod) set.headers["access-control-allow-methods"] = reqMethod;
      if (reqHeaders) set.headers["access-control-allow-headers"] = reqHeaders;
      set.headers["access-control-max-age"] = "5";
      return new Response(null, { status: 204 });
    }
  })
  .use(
    cron({
      name: "per-instance-backup-scheduler",
      pattern: "* * * * *",
      async run() {
        const now = new Date();
        const minuteKey = now.toISOString().slice(0, 16);
        const instances = sqlite
          .prepare("SELECT * FROM instances WHERE status = 'active'")
          .all() as InstanceRow[];
        for (const inst of instances) {
          if (!cronMatchesNow(inst.backup_cron || "0 2 * * *", now)) continue;
          if (lastScheduledRunMinute.get(inst.id) === minuteKey) continue;
          lastScheduledRunMinute.set(inst.id, minuteKey);
          await runBackupForInstance(inst, "scheduled");
        }
      },
    })
  )
  .use(
    cron({
      name: "metrics-sampler",
      pattern: "*/5 * * * *",
      async run() {
        await sampleAndStoreMetrics().catch((err) => {
          console.error("Failed to sample metrics:", err);
        });
      },
    })
  )
  .use(
    cron({
      name: "vps-health-watch",
      pattern: "*/15 * * * *",
      async run() {
        const [health, settings] = await Promise.all([getVpsHealth(), getPanelSettings()]);
        if (health.diskPct >= settings.disk_alert_pct) {
          await sendAlert(
            "VPS Disk Warning",
            `Disk usage at ${health.diskPct}% (${health.diskUsedGb}/${health.diskTotalGb} GB)`,
            "high"
          );
        }
        if (health.ramPct >= settings.ram_alert_pct) {
          await sendAlert(
            "VPS RAM Critical",
            `RAM usage at ${health.ramPct}% (${health.ramUsedMb}/${health.ramTotalMb} MB)`,
            "high"
          );
        }
      },
    })
  )
  .use(
    cron({
      name: "weekly-restore-test",
      pattern: "0 3 * * 0",
      async run() {
        await runAutomatedRestoreTest();
      },
    })
  )
  .use(
    cron({
      name: "backup-retention-and-purge",
      pattern: "0 4 * * *",
      async run() {
        await cleanupExpiredBackups();
        const expiredInstances = sqlite
          .prepare(
            `SELECT * FROM instances
             WHERE status = 'deleted'
               AND deleted_at IS NOT NULL
               AND datetime(deleted_at) < datetime('now', '-14 days')`
          )
          .all() as InstanceRow[];

        for (const inst of expiredInstances) {
          try {
            await deleteBackupFilesByInstance(inst.id);
            if (!isExternalPrimary(inst)) {
              await dropSharedDatabaseAndRole(inst.db_name, inst.db_username);
            } else {
              await dropSharedDatabaseAndRole(inst.db_name, inst.db_username).catch(() => {});
            }

            const purgeTx = sqlite.transaction((instanceId: string) => {
              sqlite.prepare("DELETE FROM backups WHERE instance_id = ?").run(instanceId);
              sqlite
                .prepare("UPDATE audit_events SET instance_id = NULL WHERE instance_id = ?")
                .run(instanceId);
              sqlite.prepare("DELETE FROM instances WHERE id = ?").run(instanceId);
            });
            purgeTx(inst.id);
          } catch (err) {
            console.error(`Failed to purge soft-deleted instance ${inst.id}:`, err);
          }
        }
      },
    })
  )
  .use(api);

if (existsSync(publicDir)) {
  app.use(
    staticPlugin({
      assets: publicDir,
      prefix: "/",
    })
  );
  // SPA fallback for Vue Router history mode
  app.get("*", ({ path }) => {
    if (path.startsWith("/api")) return new Response("Not Found", { status: 404 });
    return Bun.file(join(publicDir, "index.html"));
  });
}

export type App = typeof app;

if (import.meta.main) {
  try {
    ensureRuntimeConfigFiles();
  } catch (err) {
    console.error("Runtime config sync warning:", err);
  }
  await reconcileInterruptedJobsOnStartup().catch((err) => {
    console.error("Startup job reconciliation warning:", err);
  });
  void sampleAndStoreMetrics().catch(() => {});

  const port = Number(process.env.PORT || 3000);
  app.listen(port);
  console.log(`PG Control Panel API listening on http://localhost:${port}`);

  let shutdownStarted = false;
  const gracefulShutdown = async (signal: string) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.log(`Received ${signal}; draining active jobs before exit...`);
    await beginShutdownAndDrain(20_000).catch(() => {});
    await app.stop().catch(() => {});
    await closeAllSqlPools().catch(() => {});
    await pgAdmin.end({ timeout: 3 }).catch(() => {});
    checkpointAndCloseSqlite();
    process.exit(0);
  };

  process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
}

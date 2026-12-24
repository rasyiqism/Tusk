import { Elysia, t } from "elysia";
import { sqlite, type AuditEventRow, logAudit } from "../db/schema";
import { encryptSecret } from "../lib/crypto";
import { isSafeOutboundHost, isSafeOutboundUrl } from "../lib/safeOutboundUrl";
import { getPanelSettings, sendAlert } from "../services/alert";
import { testS3Connection } from "../services/backup";
import { getPgLiveTuning, updatePgLiveTuning } from "../services/postgres";
import {
  applyPgBouncerTuning,
  getPgBouncerTuning,
  syncWalgEnvFile,
} from "../services/runtimeConfig";
import { authPlugin } from "./auth";

export const settingsRoutes = new Elysia({ prefix: "/settings" })
  .use(authPlugin)
  .onBeforeHandle(({ isAuthenticated, set }) => {
    if (!isAuthenticated) {
      set.status = 401;
      return { error: "Unauthorized" };
    }
  })
  .get("/", () => {
    return { settings: getPanelSettings() };
  })
  .put(
    "/",
    async ({ body, set }) => {
      const current = getPanelSettings();
      const allowInternal =
        body.allow_internal_urls !== undefined
          ? body.allow_internal_urls
          : current.allow_internal_urls;

      if (!allowInternal) {
        if (body.ntfy_url && !(await isSafeOutboundUrl(body.ntfy_url))) {
          set.status = 400;
          return { error: "ntfy_url blocked by SSRF policy" };
        }
        if (body.alert_webhook_url && !(await isSafeOutboundUrl(body.alert_webhook_url))) {
          set.status = 400;
          return { error: "alert_webhook_url blocked by SSRF policy" };
        }
        if (body.s3_endpoint && !(await isSafeOutboundUrl(body.s3_endpoint))) {
          set.status = 400;
          return { error: "s3_endpoint blocked by SSRF policy" };
        }
        if (body.smtp_host && !(await isSafeOutboundHost(body.smtp_host))) {
          set.status = 400;
          return { error: "smtp_host blocked by SSRF policy" };
        }
      }

      const upsert = sqlite.prepare(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')
      `);
      const removeSetting = sqlite.prepare("DELETE FROM settings WHERE key = ?");

      const entries: Array<[string, unknown]> = [
        ["ntfy_url", body.ntfy_url],
        ["alert_webhook_url", body.alert_webhook_url],
        ["disk_alert_pct", body.disk_alert_pct],
        ["ram_alert_pct", body.ram_alert_pct],
        ["public_db_host", body.public_db_host],
        ["ssl_mode", body.ssl_mode],
      ];

      if (body.allow_internal_urls !== undefined) {
        entries.push(["allow_internal_urls", body.allow_internal_urls]);
      }
      if (body.s3_endpoint !== undefined) entries.push(["s3_endpoint", body.s3_endpoint]);
      if (body.s3_bucket !== undefined) entries.push(["s3_bucket", body.s3_bucket]);
      if (body.s3_region !== undefined) entries.push(["s3_region", body.s3_region]);
      if (body.s3_access_key_id !== undefined) entries.push(["s3_access_key_id", body.s3_access_key_id]);
      if (body.walg_s3_prefix !== undefined) entries.push(["walg_s3_prefix", body.walg_s3_prefix]);
      if (body.walg_s3_force_path_style !== undefined) {
        entries.push(["walg_s3_force_path_style", body.walg_s3_force_path_style]);
      }
      if (body.walg_compression_method !== undefined) {
        entries.push(["walg_compression_method", body.walg_compression_method]);
      }
      if (body.pitr_retention_days !== undefined) {
        entries.push(["pitr_retention_days", body.pitr_retention_days]);
      }

      if (body.smtp_host !== undefined) entries.push(["smtp_host", body.smtp_host]);
      if (body.smtp_port !== undefined) entries.push(["smtp_port", body.smtp_port]);
      if (body.smtp_user !== undefined) entries.push(["smtp_user", body.smtp_user]);
      if (body.smtp_from !== undefined) entries.push(["smtp_from", body.smtp_from]);
      if (body.smtp_to !== undefined) entries.push(["smtp_to", body.smtp_to]);

      if (body.walg_s3_prefix && body.walg_s3_prefix.trim() && !body.walg_s3_prefix.trim().startsWith("s3://")) {
        set.status = 400;
        return { error: "walg_s3_prefix must start with s3://" };
      }

      const auditedKeys = entries.map(([k]) => k);

      const applyTx = sqlite.transaction(() => {
        for (const [k, v] of entries) {
          upsert.run(k, JSON.stringify(v));
        }

        if (body.clear_s3_secret) {
          removeSetting.run("s3_secret_access_key_enc");
          auditedKeys.push("s3_secret_access_key_cleared");
        } else if (body.s3_secret_access_key && body.s3_secret_access_key.trim() !== "") {
          upsert.run("s3_secret_access_key_enc", JSON.stringify(encryptSecret(body.s3_secret_access_key.trim())));
          auditedKeys.push("s3_secret_access_key_updated");
        }

        if (body.clear_smtp_pass) {
          removeSetting.run("smtp_pass_enc");
          auditedKeys.push("smtp_pass_cleared");
        } else if (body.smtp_pass && body.smtp_pass.trim() !== "") {
          upsert.run("smtp_pass_enc", JSON.stringify(encryptSecret(body.smtp_pass.trim())));
          auditedKeys.push("smtp_pass_updated");
        }
      });
      applyTx();

      let walgEnvSynced = false;
      try {
        walgEnvSynced = syncWalgEnvFile().written;
      } catch (err) {
        console.error("Failed to sync walg.env:", err);
      }

      logAudit("update_settings", { keys: auditedKeys, walgEnvSynced });
      return { ok: true, walgEnvSynced, settings: getPanelSettings() };
    },
    {
      body: t.Object({
        ntfy_url: t.String(),
        alert_webhook_url: t.String(),
        disk_alert_pct: t.Number({ minimum: 10, maximum: 99 }),
        ram_alert_pct: t.Number({ minimum: 10, maximum: 99 }),
        public_db_host: t.String(),
        ssl_mode: t.Union([t.Literal("require"), t.Literal("prefer"), t.Literal("disable")]),
        allow_internal_urls: t.Optional(t.Boolean()),
        s3_endpoint: t.Optional(t.String()),
        s3_bucket: t.Optional(t.String()),
        s3_region: t.Optional(t.String()),
        s3_access_key_id: t.Optional(t.String()),
        s3_secret_access_key: t.Optional(t.String()),
        clear_s3_secret: t.Optional(t.Boolean()),
        walg_s3_prefix: t.Optional(t.String()),
        walg_s3_force_path_style: t.Optional(t.Boolean()),
        walg_compression_method: t.Optional(
          t.Union([t.Literal("lz4"), t.Literal("zstd"), t.Literal("gzip")])
        ),
        pitr_retention_days: t.Optional(t.Integer({ minimum: 1, maximum: 365 })),
        smtp_host: t.Optional(t.String()),
        smtp_port: t.Optional(t.Integer({ minimum: 1, maximum: 65535 })),
        smtp_user: t.Optional(t.String()),
        smtp_pass: t.Optional(t.String()),
        smtp_from: t.Optional(t.String()),
        smtp_to: t.Optional(t.String()),
        clear_smtp_pass: t.Optional(t.Boolean()),
      }),
    }
  )
  .post("/test-s3", async ({ set }) => {
    try {
      return await testS3Connection();
    } catch (err) {
      set.status = 400;
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to connect to S3 storage",
      };
    }
  })
  .get("/pg-tuning", async ({ set }) => {
    try {
      return { tuning: await getPgLiveTuning() };
    } catch (err) {
      set.status = 500;
      return {
        error: err instanceof Error ? err.message : "Failed to read PostgreSQL tuning",
      };
    }
  })
  .put(
    "/pg-tuning",
    async ({ body, set }) => {
      try {
        const result = await updatePgLiveTuning(body);
        logAudit("update_pg_tuning", { ...result.tuning, restartRequired: result.restartRequired });
        return { ok: true, ...result };
      } catch (err) {
        set.status = 400;
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to apply PostgreSQL tuning",
        };
      }
    },
    {
      body: t.Object({
        work_mem: t.String({ minLength: 2, maxLength: 16 }),
        effective_cache_size: t.String({ minLength: 2, maxLength: 16 }),
        maintenance_work_mem: t.String({ minLength: 2, maxLength: 16 }),
        max_connections: t.Integer({ minimum: 20, maximum: 5000 }),
        shared_buffers: t.String({ minLength: 2, maxLength: 16 }),
      }),
    }
  )
  .get("/pgb-tuning", () => {
    return { tuning: getPgBouncerTuning() };
  })
  .put(
    "/pgb-tuning",
    async ({ body, set }) => {
      try {
        const result = await applyPgBouncerTuning(body);
        logAudit("update_pgb_tuning", { ...result.tuning, reloaded: result.reloaded });
        return { ok: true, ...result };
      } catch (err) {
        set.status = 400;
        return {
          ok: false,
          error: err instanceof Error ? err.message : "Failed to apply PgBouncer tuning",
        };
      }
    },
    {
      body: t.Object({
        max_client_conn: t.Integer({ minimum: 50, maximum: 20000 }),
        default_pool_size: t.Integer({ minimum: 1, maximum: 500 }),
        reserve_pool_size: t.Integer({ minimum: 0, maximum: 200 }),
        server_idle_timeout: t.Integer({ minimum: 0, maximum: 86400 }),
        client_idle_timeout: t.Integer({ minimum: 0, maximum: 86400 }),
      }),
    }
  )
  .post("/test-alert", async ({ set }) => {
    const result = await sendAlert(
      "PG Control Panel Test Alert",
      "Self-hosted alert channel is configured and working.",
      "default"
    );
    if (result.sent === 0 && result.errors.length === 0) {
      set.status = 400;
      return {
        ok: false,
        error: "Belum ada channel alert aktif (isi URL ntfy, Webhook, atau SMTP_HOST).",
      };
    }
    if (result.sent === 0 && result.errors.length > 0) {
      set.status = 400;
      return {
        ok: false,
        error: result.errors.join("; "),
      };
    }
    return { ok: true, channels: result.channels };
  })
  .get("/audit", () => {
    const events = sqlite
      .prepare(
        `SELECT a.*, i.name AS instance_name
         FROM audit_events a
         LEFT JOIN instances i ON i.id = a.instance_id
         ORDER BY a.id DESC
         LIMIT 100`
      )
      .all() as (AuditEventRow & { instance_name: string | null })[];
    return { events };
  });

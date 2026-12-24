import { Elysia, t } from "elysia";
import { sqlite, type AuditEventRow, logAudit } from "../db/schema";
import { encryptSecret } from "../lib/crypto";
import { isSafeOutboundHost, isSafeOutboundUrl } from "../lib/safeOutboundUrl";
import { getPanelSettings, sendAlert } from "../services/alert";
import { testS3Connection } from "../services/backup";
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

      if (body.smtp_host !== undefined) entries.push(["smtp_host", body.smtp_host]);
      if (body.smtp_port !== undefined) entries.push(["smtp_port", body.smtp_port]);
      if (body.smtp_user !== undefined) entries.push(["smtp_user", body.smtp_user]);
      if (body.smtp_from !== undefined) entries.push(["smtp_from", body.smtp_from]);
      if (body.smtp_to !== undefined) entries.push(["smtp_to", body.smtp_to]);

      const auditedKeys = entries.map(([k]) => k);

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

      logAudit("update_settings", { keys: auditedKeys });
      return { ok: true, settings: getPanelSettings() };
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

import { afterEach, describe, expect, test } from "bun:test";
import { sqlite } from "../db/schema";
import { app } from "../index";
import { getPanelSettings, getRuntimeSecretsConfig } from "../services/alert";

describe("Panel Settings (S3, SMTP, allow_internal_urls)", () => {
  const keys = [
    "allow_internal_urls",
    "s3_endpoint",
    "s3_bucket",
    "s3_region",
    "s3_access_key_id",
    "s3_secret_access_key_enc",
    "smtp_host",
    "smtp_port",
    "smtp_user",
    "smtp_from",
    "smtp_to",
    "smtp_pass_enc",
  ];

  const origAllowInternal = process.env.ALLOW_INTERNAL_URLS;
  const origS3Secret = process.env.S3_SECRET_ACCESS_KEY;

  afterEach(() => {
    const del = sqlite.prepare("DELETE FROM settings WHERE key = ?");
    for (const k of keys) del.run(k);
    if (origAllowInternal !== undefined) process.env.ALLOW_INTERNAL_URLS = origAllowInternal;
    else delete process.env.ALLOW_INTERNAL_URLS;
    if (origS3Secret !== undefined) process.env.S3_SECRET_ACCESS_KEY = origS3Secret;
    else delete process.env.S3_SECRET_ACCESS_KEY;
  });

  test("encrypts S3/SMTP secrets in SQLite and never leaks plaintext in GET /api/settings", async () => {
    delete process.env.ALLOW_INTERNAL_URLS;
    const putRes = await app.handle(
      new Request("http://localhost/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ntfy_url: "",
          alert_webhook_url: "",
          disk_alert_pct: 75,
          ram_alert_pct: 90,
          public_db_host: "localhost",
          ssl_mode: "require",
          allow_internal_urls: true,
          s3_endpoint: "http://minio:9000",
          s3_bucket: "tusk-backups",
          s3_region: "auto",
          s3_access_key_id: "AKIA_TEST",
          s3_secret_access_key: "super-secret-s3-value",
          smtp_host: "mail.internal",
          smtp_port: 587,
          smtp_user: "noreply",
          smtp_pass: "super-secret-smtp-pass",
          smtp_from: "tusk@example.com",
          smtp_to: "ops@example.com",
        }),
      })
    );
    expect(putRes.status).toBe(200);
    const putData = await putRes.json();
    expect(putData.ok).toBe(true);
    expect(putData.settings.s3_secret_configured).toBe(true);
    expect(putData.settings.smtp_pass_configured).toBe(true);
    expect(JSON.stringify(putData)).not.toContain("super-secret-s3-value");
    expect(JSON.stringify(putData)).not.toContain("super-secret-smtp-pass");

    // Verify stored encrypted and decrypted via helper
    const secrets = getRuntimeSecretsConfig();
    expect(secrets.s3_secret_access_key).toBe("super-secret-s3-value");
    expect(secrets.smtp_pass).toBe("super-secret-smtp-pass");

    // Empty secret keeps existing value
    await app.handle(
      new Request("http://localhost/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ntfy_url: "",
          alert_webhook_url: "",
          disk_alert_pct: 75,
          ram_alert_pct: 90,
          public_db_host: "localhost",
          ssl_mode: "require",
          allow_internal_urls: true,
          s3_secret_access_key: "",
          smtp_pass: "",
        }),
      })
    );
    expect(getRuntimeSecretsConfig().s3_secret_access_key).toBe("super-secret-s3-value");
    expect(getRuntimeSecretsConfig().smtp_pass).toBe("super-secret-smtp-pass");

    // Explicit clear removes secret
    await app.handle(
      new Request("http://localhost/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ntfy_url: "",
          alert_webhook_url: "",
          disk_alert_pct: 75,
          ram_alert_pct: 90,
          public_db_host: "localhost",
          ssl_mode: "require",
          allow_internal_urls: true,
          clear_s3_secret: true,
          clear_smtp_pass: true,
        }),
      })
    );
    expect(getPanelSettings().s3_secret_configured).toBe(false);
    expect(getPanelSettings().smtp_pass_configured).toBe(false);
  });

  test("falls back to process.env when DB settings are unset", () => {
    process.env.S3_SECRET_ACCESS_KEY = "env-s3-secret";
    expect(getRuntimeSecretsConfig().s3_secret_access_key).toBe("env-s3-secret");
    expect(getPanelSettings().s3_secret_configured).toBe(true);
  });
});

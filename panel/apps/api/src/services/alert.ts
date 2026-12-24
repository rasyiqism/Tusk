import { readFileSync } from "node:fs";
import { sqlite } from "../db/schema";
import { decryptSecret } from "../lib/crypto";
import { isSafeOutboundHost, safeOutboundFetch } from "../lib/safeOutboundUrl";

export interface PanelSettings {
  ntfy_url: string;
  alert_webhook_url: string;
  disk_alert_pct: number;
  ram_alert_pct: number;
  public_db_host: string;
  ssl_mode: "require" | "prefer" | "disable";
  allow_internal_urls: boolean;
  s3_endpoint: string;
  s3_bucket: string;
  s3_region: string;
  s3_access_key_id: string;
  s3_secret_configured: boolean;
  walg_s3_prefix: string;
  walg_s3_force_path_style: boolean;
  walg_compression_method: "lz4" | "zstd" | "gzip";
  pitr_retention_days: number;
  smtp_host: string;
  smtp_port: number;
  smtp_user: string;
  smtp_from: string;
  smtp_to: string;
  smtp_pass_configured: boolean;
}

export interface RuntimeSecretsConfig {
  s3_secret_access_key: string;
  smtp_pass: string;
}

function readSettingsMap(): Map<string, unknown> {
  const rows = sqlite.prepare("SELECT key, value_json FROM settings").all() as Array<{
    key: string;
    value_json: string;
  }>;
  const map = new Map<string, unknown>();
  for (const r of rows) {
    try {
      map.set(r.key, JSON.parse(r.value_json));
    } catch {
      // ignore malformed
    }
  }
  return map;
}

function safeDecryptSetting(raw: unknown): string {
  if (typeof raw !== "string" || !raw) return "";
  try {
    return decryptSecret(raw);
  } catch {
    return "";
  }
}

export function getRuntimeSecretsConfig(): RuntimeSecretsConfig {
  const map = readSettingsMap();
  const dbS3Secret = safeDecryptSetting(map.get("s3_secret_access_key_enc"));
  const dbSmtpPass = safeDecryptSetting(map.get("smtp_pass_enc"));

  return {
    s3_secret_access_key: dbS3Secret || process.env.S3_SECRET_ACCESS_KEY || "",
    smtp_pass: dbSmtpPass || process.env.SMTP_PASS || "",
  };
}

export function getPanelSettings(): PanelSettings {
  const map = readSettingsMap();
  const secrets = getRuntimeSecretsConfig();

  const rawSsl = String(map.get("ssl_mode") ?? "require");
  const sslMode =
    rawSsl === "disable" || rawSsl === "prefer" || rawSsl === "require" ? rawSsl : "require";

  const envAllowInternal =
    process.env.ALLOW_INTERNAL_URLS === "true" || process.env.ALLOW_INTERNAL_WEBHOOKS === "true";
  const allowInternalUrls = map.has("allow_internal_urls")
    ? Boolean(map.get("allow_internal_urls"))
    : envAllowInternal;

  const rawSmtpPort = Number(map.get("smtp_port") ?? process.env.SMTP_PORT ?? 587);
  const smtpPort = Number.isInteger(rawSmtpPort) && rawSmtpPort > 0 && rawSmtpPort <= 65535
    ? rawSmtpPort
    : 587;

  const rawComp = String(map.get("walg_compression_method") ?? process.env.WALG_COMPRESSION_METHOD ?? "lz4");
  const walgCompression =
    rawComp === "zstd" || rawComp === "gzip" || rawComp === "lz4" ? rawComp : "lz4";

  const rawRetention = Number(map.get("pitr_retention_days") ?? process.env.PITR_RETENTION_DAYS ?? 7);
  const pitrRetentionDays = Number.isInteger(rawRetention) && rawRetention >= 1 && rawRetention <= 365
    ? rawRetention
    : 7;

  return {
    ntfy_url: String(map.get("ntfy_url") ?? process.env.NTFY_URL ?? ""),
    alert_webhook_url: String(
      map.get("alert_webhook_url") ?? process.env.ALERT_WEBHOOK_URL ?? ""
    ),
    disk_alert_pct: Number(map.get("disk_alert_pct") ?? 75),
    ram_alert_pct: Number(map.get("ram_alert_pct") ?? 90),
    public_db_host: String(map.get("public_db_host") ?? process.env.PUBLIC_DB_HOST ?? "localhost"),
    ssl_mode: sslMode,
    allow_internal_urls: allowInternalUrls,
    s3_endpoint: String(map.get("s3_endpoint") ?? process.env.S3_ENDPOINT ?? ""),
    s3_bucket: String(map.get("s3_bucket") ?? process.env.S3_BUCKET ?? ""),
    s3_region: String(map.get("s3_region") ?? process.env.S3_REGION ?? "us-east-1"),
    s3_access_key_id: String(map.get("s3_access_key_id") ?? process.env.S3_ACCESS_KEY_ID ?? ""),
    s3_secret_configured: Boolean(secrets.s3_secret_access_key),
    walg_s3_prefix: String(map.get("walg_s3_prefix") ?? process.env.WALG_S3_PREFIX ?? ""),
    walg_s3_force_path_style: map.has("walg_s3_force_path_style")
      ? Boolean(map.get("walg_s3_force_path_style"))
      : process.env.WALG_S3_FORCE_PATH_STYLE !== "false",
    walg_compression_method: walgCompression,
    pitr_retention_days: pitrRetentionDays,
    smtp_host: String(map.get("smtp_host") ?? process.env.SMTP_HOST ?? ""),
    smtp_port: smtpPort,
    smtp_user: String(map.get("smtp_user") ?? process.env.SMTP_USER ?? ""),
    smtp_from: String(map.get("smtp_from") ?? process.env.SMTP_FROM ?? ""),
    smtp_to: String(map.get("smtp_to") ?? process.env.SMTP_TO ?? ""),
    smtp_pass_configured: Boolean(secrets.smtp_pass),
  };
}

export interface AlertResult {
  sent: number;
  channels: string[];
  errors: string[];
}

export async function sendAlert(
  title: string,
  message: string,
  priority: "default" | "high" = "default"
): Promise<AlertResult> {
  const settings = getPanelSettings();
  const ntfyUrl = settings.ntfy_url;
  const webhookUrl = settings.alert_webhook_url;
  const channels: string[] = [];
  const errors: string[] = [];
  let sent = 0;

  const tasks: Promise<void>[] = [];
  const allowInternal = settings.allow_internal_urls;

  if (ntfyUrl) {
    const fetcher = allowInternal ? fetch : safeOutboundFetch;
    tasks.push(
      fetcher(ntfyUrl, {
        method: "POST",
        headers: {
          Title: title,
          Priority: priority,
        },
        body: message,
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          sent++;
          channels.push("ntfy");
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`ntfy: ${msg}`);
          console.error("ntfy alert error:", err);
        })
    );
  }

  if (webhookUrl) {
    const fetcher = allowInternal ? fetch : safeOutboundFetch;
    tasks.push(
      fetcher(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, message, priority, timestamp: new Date().toISOString() }),
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          sent++;
          channels.push("webhook");
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`webhook: ${msg}`);
          console.error("webhook alert error:", err);
        })
    );
  }

  if (settings.smtp_host && settings.smtp_to) {
    const hostOk = allowInternal || (await isSafeOutboundHost(settings.smtp_host));
    if (!hostOk) {
      errors.push("smtp: SMTP_HOST blocked by SSRF policy");
    } else {
      tasks.push(
        sendSmtpAlert(title, message)
          .then(() => {
            sent++;
            channels.push("smtp");
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`smtp: ${msg}`);
            console.error("smtp alert error:", err);
          })
      );
    }
  }

  await Promise.all(tasks);
  return { sent, channels, errors };
}

function sanitizeHeader(val: string): string {
  return val.replace(/[\r\n]+/g, " ").trim();
}

async function sendSmtpAlert(subject: string, body: string) {
  const settings = getPanelSettings();
  const secrets = getRuntimeSecretsConfig();
  const host = settings.smtp_host;
  const port = settings.smtp_port;
  const from = sanitizeHeader(settings.smtp_from || settings.smtp_user || "pg-panel@localhost");
  const to = sanitizeHeader(settings.smtp_to);
  const user = settings.smtp_user;
  const pass = secrets.smtp_pass;

  let recvBuffer = "";
  let pendingResolve: ((resp: string) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;

  const tryFlushSmtpResponse = () => {
    if (!pendingResolve) return;
    const lines = recvBuffer.split(/\r?\n/);
    // Keep trailing incomplete fragment
    const completeLines = lines.slice(0, -1);
    for (let i = 0; i < completeLines.length; i++) {
      const line = completeLines[i];
      // Final line of SMTP reply has space after 3-digit code (e.g. "250 OK"), not "-"
      if (/^\d{3}(?: |$)/.test(line)) {
        const consumed = completeLines.slice(0, i + 1).join("\n") + "\n";
        recvBuffer = recvBuffer.slice(consumed.length);
        const resolve = pendingResolve;
        pendingResolve = null;
        pendingReject = null;
        resolve(line);
        return;
      }
    }
  };

  const socketHandlers = {
    data(_sock: unknown, data: Buffer | Uint8Array) {
      recvBuffer += Buffer.from(data).toString("utf8");
      tryFlushSmtpResponse();
    },
    error(_sock: unknown, err: Error) {
      if (pendingReject) {
        const reject = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        reject(err);
      }
    },
    close() {
      if (pendingReject) {
        const reject = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        reject(new Error("SMTP socket closed unexpectedly"));
      }
    },
  };

  const waitForCode = (expectedPrefixes: string[]): Promise<string> => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingResolve = null;
        pendingReject = null;
        reject(new Error("SMTP server response timeout"));
      }, 10_000);

      pendingResolve = (line: string) => {
        clearTimeout(timer);
        if (!expectedPrefixes.some((p) => line.startsWith(p))) {
          reject(new Error(`Unexpected SMTP reply: ${line}`));
          return;
        }
        resolve(line);
      };
      pendingReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      tryFlushSmtpResponse();
    });
  };

  let activeSocket: any = await Bun.connect({
    hostname: host,
    port,
    tls: port === 465,
    socket: socketHandlers,
  });

  const sendCmd = async (cmd: string, expectedPrefixes: string[]) => {
    activeSocket.write(`${cmd}\r\n`);
    return waitForCode(expectedPrefixes);
  };

  try {
    await waitForCode(["220"]);
    await sendCmd("EHLO pg-panel.local", ["250"]);

    if (port === 587) {
      await sendCmd("STARTTLS", ["220"]);
      const [, upgraded] = activeSocket.upgradeTLS({
        socket: socketHandlers,
      });
      activeSocket = upgraded;
      recvBuffer = "";
      await sendCmd("EHLO pg-panel.local", ["250"]);
    }

    if (user && pass) {
      await sendCmd("AUTH LOGIN", ["334"]);
      await sendCmd(Buffer.from(user).toString("base64"), ["334"]);
      await sendCmd(Buffer.from(pass).toString("base64"), ["235"]);
    }

    await sendCmd(`MAIL FROM:<${from}>`, ["250"]);
    await sendCmd(`RCPT TO:<${to}>`, ["250", "251"]);
    await sendCmd("DATA", ["354"]);

    const safeBody = body.replace(/\r?\n\./g, "\r\n..");
    const payload = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: [PG Panel] ${sanitizeHeader(subject)}`,
      "",
      safeBody,
      ".",
    ].join("\r\n");

    await sendCmd(payload, ["250"]);
    await sendCmd("QUIT", ["221"]).catch(() => {});
  } finally {
    try {
      activeSocket.end();
    } catch {
      // ignore close errors
    }
  }
}

export interface VpsHealth {
  ramTotalMb: number;
  ramUsedMb: number;
  ramPct: number;
  diskTotalGb: number;
  diskUsedGb: number;
  diskPct: number;
  loadAvg1m: number;
}

export async function getVpsHealth(): Promise<VpsHealth> {
  let ramTotalMb = 0;
  let ramUsedMb = 0;
  let ramPct = 0;
  let loadAvg1m = 0;

  try {
    const meminfo = readFileSync("/proc/meminfo", "utf8");
    const totalMatch = meminfo.match(/MemTotal:\s+(\d+)\s+kB/);
    const availMatch = meminfo.match(/MemAvailable:\s+(\d+)\s+kB/);
    if (totalMatch && availMatch) {
      const totalKb = Number(totalMatch[1]);
      const availKb = Number(availMatch[1]);
      ramTotalMb = Math.round(totalKb / 1024);
      ramUsedMb = Math.round((totalKb - availKb) / 1024);
      ramPct = Math.round(((totalKb - availKb) / totalKb) * 100);
    }

    const loadavg = readFileSync("/proc/loadavg", "utf8");
    loadAvg1m = Number(loadavg.split(" ")[0] ?? 0);
  } catch {
    // Non-Linux fallback
  }

  let diskTotalGb = 0;
  let diskUsedGb = 0;
  let diskPct = 0;
  try {
    const dfOut = await Bun.$`df -k /`.text();
    const lines = dfOut.trim().split("\n");
    const parts = lines[1]?.trim().split(/\s+/) ?? [];
    if (parts.length >= 5) {
      const totalKb = Number(parts[1]);
      const usedKb = Number(parts[2]);
      diskTotalGb = Number((totalKb / (1024 * 1024)).toFixed(1));
      diskUsedGb = Number((usedKb / (1024 * 1024)).toFixed(1));
      diskPct = Number(parts[4].replace("%", ""));
    }
  } catch {
    // Ignore
  }

  return { ramTotalMb, ramUsedMb, ramPct, diskTotalGb, diskUsedGb, diskPct, loadAvg1m };
}

<script setup lang="ts">
import { onMounted, ref } from "vue";
import { api } from "../lib/api";
import { useToast } from "../components/useToast";
import AppIcon from "../components/AppIcon.vue";
import TableSkeleton from "../components/TableSkeleton.vue";

interface AuditEvent {
  id: number;
  instance_name: string | null;
  actor: string;
  ip_address: string | null;
  action: string;
  detail_json: string;
  created_at: string;
}

const toast = useToast();
const ntfyUrl = ref("");
const webhookUrl = ref("");
const diskPct = ref(75);
const ramPct = ref(90);
const publicHost = ref("localhost");
const sslMode = ref<"require" | "prefer" | "disable">("require");
const allowInternalUrls = ref(false);

const s3Endpoint = ref("");
const s3Bucket = ref("");
const s3Region = ref("us-east-1");
const s3AccessKeyId = ref("");
const s3SecretKey = ref("");
const s3SecretConfigured = ref(false);
const clearS3Secret = ref(false);

const smtpHost = ref("");
const smtpPort = ref(587);
const smtpUser = ref("");
const smtpPass = ref("");
const smtpFrom = ref("");
const smtpTo = ref("");
const smtpPassConfigured = ref(false);
const clearSmtpPass = ref(false);

const hasLoaded = ref(false);
const loading = ref(true);
const loadError = ref(false);
const saving = ref(false);
const testingAlert = ref(false);
const testingS3 = ref(false);
const auditEvents = ref<AuditEvent[]>([]);

async function load() {
  loading.value = !hasLoaded.value;
  loadError.value = false;
  try {
    const [sRes, aRes] = await Promise.all([
      api.api.settings.get(),
      api.api.settings.audit.get(),
    ]);
    if (sRes.error && aRes.error) {
      loadError.value = true;
      return;
    }
    if (sRes.data && "settings" in sRes.data && sRes.data.settings) {
      const s = sRes.data.settings;
      ntfyUrl.value = s.ntfy_url;
      webhookUrl.value = s.alert_webhook_url;
      diskPct.value = s.disk_alert_pct;
      ramPct.value = s.ram_alert_pct;
      publicHost.value = s.public_db_host;
      sslMode.value = s.ssl_mode;
      allowInternalUrls.value = Boolean(s.allow_internal_urls);

      s3Endpoint.value = s.s3_endpoint;
      s3Bucket.value = s.s3_bucket;
      s3Region.value = s.s3_region;
      s3AccessKeyId.value = s.s3_access_key_id;
      s3SecretConfigured.value = Boolean(s.s3_secret_configured);
      s3SecretKey.value = "";
      clearS3Secret.value = false;

      smtpHost.value = s.smtp_host;
      smtpPort.value = s.smtp_port;
      smtpUser.value = s.smtp_user;
      smtpFrom.value = s.smtp_from;
      smtpTo.value = s.smtp_to;
      smtpPassConfigured.value = Boolean(s.smtp_pass_configured);
      smtpPass.value = "";
      clearSmtpPass.value = false;
    }
    if (aRes.data && "events" in aRes.data) {
      auditEvents.value = aRes.data.events as AuditEvent[];
    }
    hasLoaded.value = true;
  } catch {
    loadError.value = true;
  } finally {
    loading.value = false;
  }
}

async function saveSettings() {
  if (saving.value) return;
  saving.value = true;
  try {
    const res = await api.api.settings.put({
      ntfy_url: ntfyUrl.value.trim(),
      alert_webhook_url: webhookUrl.value.trim(),
      disk_alert_pct: diskPct.value,
      ram_alert_pct: ramPct.value,
      public_db_host: publicHost.value.trim() || "localhost",
      ssl_mode: sslMode.value,
      allow_internal_urls: allowInternalUrls.value,
      s3_endpoint: s3Endpoint.value.trim(),
      s3_bucket: s3Bucket.value.trim(),
      s3_region: s3Region.value.trim() || "us-east-1",
      s3_access_key_id: s3AccessKeyId.value.trim(),
      s3_secret_access_key: s3SecretKey.value.trim(),
      clear_s3_secret: clearS3Secret.value,
      smtp_host: smtpHost.value.trim(),
      smtp_port: smtpPort.value || 587,
      smtp_user: smtpUser.value.trim(),
      smtp_pass: smtpPass.value.trim(),
      smtp_from: smtpFrom.value.trim(),
      smtp_to: smtpTo.value.trim(),
      clear_smtp_pass: clearSmtpPass.value,
    });
    if (res.data && "ok" in res.data && res.data.ok) {
      toast.success("Settings saved");
      await load();
    } else {
      const err = res.data && "error" in res.data ? String(res.data.error) : "Failed to save";
      toast.error(err);
    }
  } catch {
    toast.error("Failed to save settings");
  } finally {
    saving.value = false;
  }
}

async function testAlert() {
  if (testingAlert.value) return;
  testingAlert.value = true;
  try {
    const res = await api.api.settings["test-alert"].post();
    if (res.data && "ok" in res.data && res.data.ok) {
      const channels = "channels" in res.data && Array.isArray(res.data.channels) ? res.data.channels.join(", ") : "";
      toast.success(channels ? `Sent via ${channels}` : "Test alert sent");
    } else {
      const err =
        (res.data && "error" in res.data && String(res.data.error)) ||
        (res.error?.value && typeof res.error.value === "object" && "error" in res.error.value
          ? String((res.error.value as { error: unknown }).error)
          : "Failed to send test alert");
      toast.error(err);
    }
  } catch {
    toast.error("Failed to send test alert");
  } finally {
    testingAlert.value = false;
  }
}

async function testS3() {
  if (testingS3.value) return;
  testingS3.value = true;
  try {
    const res = await api.api.settings["test-s3"].post();
    if (res.data && "ok" in res.data && res.data.ok) {
      toast.success("S3 connection verified");
    } else {
      const err =
        (res.data && "error" in res.data && String(res.data.error)) ||
        (res.error?.value && typeof res.error.value === "object" && "error" in res.error.value
          ? String((res.error.value as { error: unknown }).error)
          : "Failed to connect to S3");
      toast.error(err);
    }
  } catch {
    toast.error("Failed to connect to S3");
  } finally {
    testingS3.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="w-full divide-y divide-neutral-200">
    <!-- Error Retry Banner -->
    <div v-if="loadError" class="flex items-center justify-between gap-3 bg-rose-50 px-4 py-3 text-xs text-rose-700 sm:px-6">
      <span>Failed to load settings from server.</span>
      <button
        @click="load"
        class="rounded-lg border border-rose-200 bg-white px-2.5 py-1 font-medium text-rose-700 transition hover:bg-rose-100 active:scale-[0.98]"
      >
        Retry
      </button>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-neutral-200">
      <!-- Left Column: Settings Form -->
      <section class="lg:col-span-5">
        <div class="p-4 sm:p-6 space-y-6 lg:sticky lg:top-14 lg:max-h-[calc(100vh-3.5rem)] lg:overflow-y-auto">
          <!-- Section 1: Network & Alerts -->
          <div class="space-y-4">
            <h2 class="text-xs font-semibold uppercase tracking-wider text-neutral-600">Network &amp; Alerts</h2>

            <div class="grid grid-cols-2 gap-3">
              <div class="space-y-1.5">
                <label for="set-public-host" class="block text-xs font-semibold text-neutral-700">Public DB Host</label>
                <input
                  id="set-public-host"
                  v-model="publicHost"
                  placeholder="10.8.0.1 / db.domain.com"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div class="space-y-1.5">
                <label for="set-ssl-mode" class="block text-xs font-semibold text-neutral-700">SSL Mode</label>
                <select
                  id="set-ssl-mode"
                  v-model="sslMode"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm font-mono text-neutral-900 focus:border-emerald-600 focus:outline-none"
                >
                  <option value="require">require (TLS)</option>
                  <option value="prefer">prefer</option>
                  <option value="disable">disable (VPN)</option>
                </select>
              </div>
            </div>

            <div class="space-y-1.5">
              <label for="set-ntfy-url" class="block text-xs font-semibold text-neutral-700">ntfy URL</label>
              <input
                id="set-ntfy-url"
                v-model="ntfyUrl"
                placeholder="https://ntfy.example.com/pg-alerts"
                class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div class="space-y-1.5">
              <label for="set-webhook-url" class="block text-xs font-semibold text-neutral-700">Webhook URL</label>
              <input
                id="set-webhook-url"
                v-model="webhookUrl"
                placeholder="https://hooks.example.com/alert"
                class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div class="space-y-1.5">
                <label for="set-disk-pct" class="block text-xs font-semibold text-neutral-700">Disk Threshold (%)</label>
                <input
                  id="set-disk-pct"
                  v-model.number="diskPct"
                  type="number"
                  min="10"
                  max="99"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 font-mono text-sm text-neutral-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div class="space-y-1.5">
                <label for="set-ram-pct" class="block text-xs font-semibold text-neutral-700">RAM Threshold (%)</label>
                <input
                  id="set-ram-pct"
                  v-model.number="ramPct"
                  type="number"
                  min="10"
                  max="99"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 font-mono text-sm text-neutral-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>

            <label for="set-allow-internal" class="flex items-center gap-2.5 text-xs text-neutral-700">
              <input
                id="set-allow-internal"
                v-model="allowInternalUrls"
                type="checkbox"
                class="h-4 w-4 rounded border-neutral-300 text-emerald-600 focus:ring-emerald-600"
              />
              <span>Allow internal Docker/LAN URLs (e.g. <code class="font-mono">http://minio:9000</code>, <code class="font-mono">http://ntfy</code>)</span>
            </label>
          </div>

          <!-- Section 2: S3 Backup Storage -->
          <div class="space-y-4 border-t border-neutral-200 pt-5">
            <div class="flex items-center justify-between">
              <h2 class="text-xs font-semibold uppercase tracking-wider text-neutral-600">S3 Backup Storage</h2>
              <button
                type="button"
                @click="testS3"
                :disabled="testingS3"
                class="rounded-lg border border-neutral-200 bg-white px-2.5 py-1 text-[11px] font-medium text-neutral-700 transition hover:bg-neutral-100 disabled:opacity-50"
              >
                {{ testingS3 ? "Testing..." : "Test S3" }}
              </button>
            </div>

            <div class="space-y-1.5">
              <label for="set-s3-endpoint" class="block text-xs font-semibold text-neutral-700">Endpoint</label>
              <input
                id="set-s3-endpoint"
                v-model="s3Endpoint"
                placeholder="https://<account>.r2.cloudflarestorage.com"
                class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div class="space-y-1.5">
                <label for="set-s3-bucket" class="block text-xs font-semibold text-neutral-700">Bucket</label>
                <input
                  id="set-s3-bucket"
                  v-model="s3Bucket"
                  placeholder="pg-backups"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div class="space-y-1.5">
                <label for="set-s3-region" class="block text-xs font-semibold text-neutral-700">Region</label>
                <input
                  id="set-s3-region"
                  v-model="s3Region"
                  placeholder="us-east-1"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>

            <div class="space-y-1.5">
              <label for="set-s3-key-id" class="block text-xs font-semibold text-neutral-700">Access Key ID</label>
              <input
                id="set-s3-key-id"
                v-model="s3AccessKeyId"
                autocomplete="off"
                class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div class="space-y-1.5">
              <div class="flex items-center justify-between">
                <label for="set-s3-secret" class="block text-xs font-semibold text-neutral-700">Secret Access Key</label>
                <button
                  v-if="s3SecretConfigured && !clearS3Secret"
                  type="button"
                  @click="clearS3Secret = true"
                  class="text-[11px] font-medium text-rose-600 hover:text-rose-700"
                >
                  Clear saved
                </button>
                <span v-else-if="clearS3Secret" class="text-[11px] text-amber-700">Will clear on save</span>
              </div>
              <input
                id="set-s3-secret"
                v-model="s3SecretKey"
                type="password"
                autocomplete="new-password"
                :placeholder="s3SecretConfigured ? 'Saved (leave blank to keep)' : 'Enter S3 secret key'"
                class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
              />
            </div>
          </div>

          <!-- Section 3: SMTP Email Alerts -->
          <div class="space-y-4 border-t border-neutral-200 pt-5">
            <h2 class="text-xs font-semibold uppercase tracking-wider text-neutral-600">SMTP Email Alerts</h2>

            <div class="grid grid-cols-3 gap-3">
              <div class="col-span-2 space-y-1.5">
                <label for="set-smtp-host" class="block text-xs font-semibold text-neutral-700">Host</label>
                <input
                  id="set-smtp-host"
                  v-model="smtpHost"
                  placeholder="smtp.example.com"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div class="space-y-1.5">
                <label for="set-smtp-port" class="block text-xs font-semibold text-neutral-700">Port</label>
                <input
                  id="set-smtp-port"
                  v-model.number="smtpPort"
                  type="number"
                  min="1"
                  max="65535"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div class="space-y-1.5">
                <label for="set-smtp-user" class="block text-xs font-semibold text-neutral-700">Username</label>
                <input
                  id="set-smtp-user"
                  v-model="smtpUser"
                  autocomplete="off"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div class="space-y-1.5">
                <div class="flex items-center justify-between">
                  <label for="set-smtp-pass" class="block text-xs font-semibold text-neutral-700">Password</label>
                  <button
                    v-if="smtpPassConfigured && !clearSmtpPass"
                    type="button"
                    @click="clearSmtpPass = true"
                    class="text-[11px] font-medium text-rose-600 hover:text-rose-700"
                  >
                    Clear
                  </button>
                  <span v-else-if="clearSmtpPass" class="text-[11px] text-amber-700">Will clear</span>
                </div>
                <input
                  id="set-smtp-pass"
                  v-model="smtpPass"
                  type="password"
                  autocomplete="new-password"
                  :placeholder="smtpPassConfigured ? 'Saved (blank keeps)' : 'SMTP password'"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div class="space-y-1.5">
                <label for="set-smtp-from" class="block text-xs font-semibold text-neutral-700">From</label>
                <input
                  id="set-smtp-from"
                  v-model="smtpFrom"
                  placeholder="tusk@example.com"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div class="space-y-1.5">
                <label for="set-smtp-to" class="block text-xs font-semibold text-neutral-700">To</label>
                <input
                  id="set-smtp-to"
                  v-model="smtpTo"
                  placeholder="ops@example.com"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2 text-sm font-mono text-neutral-900 placeholder:text-neutral-500 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>
          </div>

          <div class="flex items-center gap-2 border-t border-neutral-200 pt-4">
            <button
              @click="saveSettings"
              :disabled="saving"
              class="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-neutral-800 active:scale-[0.98] disabled:opacity-50"
            >
              <AppIcon name="save" size="xs" />
              <span>{{ saving ? "Saving..." : "Save" }}</span>
            </button>
            <button
              @click="testAlert"
              :disabled="testingAlert"
              class="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 bg-white px-4 py-2 text-xs font-medium text-neutral-700 transition hover:bg-neutral-100 active:scale-[0.98] disabled:opacity-50"
            >
              <AppIcon name="bell" size="xs" />
              <span>{{ testingAlert ? "Sending..." : "Test Alert" }}</span>
            </button>
          </div>
        </div>
      </section>

      <!-- Right Column: Audit Trail -->
      <section class="lg:col-span-7">
        <div class="border-b border-neutral-200 px-4 py-3 sm:px-6">
          <h2 class="text-xs font-semibold uppercase tracking-wider text-neutral-600">Audit Events</h2>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead class="border-b border-neutral-200 text-neutral-600">
              <tr>
                <th class="px-4 py-2.5 sm:px-6">Action</th>
                <th class="px-4 py-2.5">Instance</th>
                <th class="px-4 py-2.5 sm:px-6">Detail</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-neutral-200/80">
              <TableSkeleton v-if="loading" :rows="5" :cols="3" />
              <tr v-for="ev in auditEvents" :key="ev.id" class="align-middle hover:bg-neutral-50">
                <td class="px-4 py-2.5 sm:px-6">
                  <div class="font-mono font-semibold text-emerald-700">{{ ev.action }}</div>
                  <div class="text-[11px] text-neutral-600">{{ ev.created_at }}</div>
                </td>
                <td class="px-4 py-2.5 font-mono text-neutral-800">{{ ev.instance_name || "-" }}</td>
                <td class="max-w-xs truncate px-4 py-2.5 font-mono text-neutral-600 sm:px-6" :title="ev.detail_json">
                  {{ ev.detail_json }}
                </td>
              </tr>
              <tr v-if="!loading && auditEvents.length === 0">
                <td colspan="3" class="px-4 py-8 text-center text-neutral-600">No audit events recorded yet.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../lib/api";
import { useToast } from "./useToast";
import AppIcon from "./AppIcon.vue";
import BottomSheet from "./BottomSheet.vue";

export interface DataApiTarget {
  id: string;
  db_name: string;
}

const props = defineProps<{
  modelValue: boolean;
  instance: DataApiTarget | null;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "saved"): void;
}>();

const toast = useToast();

const loading = ref(false);
const saving = ref(false);
const rotating = ref(false);
const rotatingJwt = ref(false);
const granting = ref(false);
const errorMsg = ref("");
const warningMsg = ref("");

const enabled = ref(false);
const publicKey = ref<string | null>(null);
const jwtSecret = ref<string | null>(null);
const showSecrets = ref(false);

const hasJwtSecret = ref(false);
const jwtSecretInput = ref("");
const clearJwtSecret = ref(false);
const jwksUrl = ref("");
const jwtIssuer = ref("");
const jwtAudience = ref("");
const corsOrigins = ref<string[]>([]);
const newOriginInput = ref("");
const schemasText = ref("public");
const roles = ref<{ anonRole: string; authRole: string }>({
  anonRole: "",
  authRole: "",
});

const advancedOpen = ref(false);
const snippetTab = ref<"rls" | "client">("rls");

const endpointUrl = computed(() => {
  const db = props.instance?.db_name || "<db>";
  const path = `/api/data/${db}`;
  return typeof window !== "undefined" ? `${window.location.origin}${path}` : path;
});

const rlsSnippet = computed(() => {
  const auth = roles.value.authRole || "<db>_auth";
  return `-- 1) Click "Auto-Grant public Schema" above once
-- 2) Protect your table with Row Level Security:
ALTER TABLE notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "user_own_notes" ON notes
  FOR ALL TO "${auth}"
  USING (user_id = current_setting('request.jwt.claim.sub', true))
  WITH CHECK (user_id = current_setting('request.jwt.claim.sub', true));`;
});

const clientSnippet = computed(() => {
  const key = publicKey.value || "<PUBLIC_ANON_KEY>";
  return `// Zero-dependency helper for Web SPA & Tauri Desktop
const TUSK_URL = "${endpointUrl.value}";
const TUSK_KEY = "${key}";

export async function tuskQuery<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; jwt?: string } = {}
): Promise<{ data: T[]; count: number }> {
  const headers: Record<string, string> = { "x-tusk-key": TUSK_KEY };
  if (opts.jwt) headers.Authorization = \`Bearer \${opts.jwt}\`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(\`\${TUSK_URL}\${path}\`, {
    method: opts.method || "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "Tusk Data API error");
  return json;
}`;
});

async function fetchConfig() {
  if (!props.instance) return;
  loading.value = true;
  errorMsg.value = "";
  warningMsg.value = "";
  try {
    const res = await api.api.instances({ id: props.instance.id })["data-api"].get();
    if (res.data && !("error" in res.data)) {
      enabled.value = Boolean(res.data.enabled);
      publicKey.value = res.data.publicKey ?? null;
      jwtSecret.value = res.data.jwtSecret ?? null;
      hasJwtSecret.value = Boolean(res.data.hasJwtSecret);
      jwtSecretInput.value = "";
      clearJwtSecret.value = false;
      jwksUrl.value = res.data.jwksUrl || "";
      jwtIssuer.value = res.data.jwtIssuer || "";
      jwtAudience.value = res.data.jwtAudience || "";
      corsOrigins.value = [...(res.data.corsOrigins || [])];
      schemasText.value = (res.data.exposedSchemas || ["public"]).join(", ");
      roles.value = res.data.roles ?? { anonRole: "", authRole: "" };
    } else {
      errorMsg.value = "Failed to load Data API config";
    }
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.modelValue, props.instance] as const,
  ([open, inst]) => {
    if (open && inst) {
      showSecrets.value = false;
      advancedOpen.value = false;
      newOriginInput.value = "";
      void fetchConfig();
    }
  }
);

async function copyText(val: string, label: string) {
  await navigator.clipboard.writeText(val);
  toast.success(`${label} copied`);
}

async function copyClientEnv() {
  const lines = [
    `TUSK_DATA_URL="${endpointUrl.value}"`,
    `TUSK_DATA_KEY="${publicKey.value || "<ENABLE_FIRST>"}"`,
  ];
  await copyText(lines.join("\n"), ".env");
}

function addOrigin() {
  const val = newOriginInput.value.trim();
  if (!val) return;
  if (!corsOrigins.value.includes(val)) {
    corsOrigins.value = [...corsOrigins.value, val];
  }
  newOriginInput.value = "";
}

function removeOrigin(origin: string) {
  corsOrigins.value = corsOrigins.value.filter((o) => o !== origin);
}

async function toggleEnabled() {
  if (saving.value || loading.value) return;
  enabled.value = !enabled.value;
  await saveConfig();
}

async function rotateKey() {
  if (!props.instance || rotating.value) return;
  rotating.value = true;
  try {
    const res = await api.api.instances({ id: props.instance.id })["data-api"]["rotate-key"].post();
    if (res.data && "publicKey" in res.data && typeof res.data.publicKey === "string") {
      publicKey.value = res.data.publicKey;
      toast.success("Public key rotated");
      emit("saved");
    } else {
      toast.error("Failed to rotate key");
    }
  } finally {
    rotating.value = false;
  }
}

async function rotateJwtSecret() {
  if (!props.instance || rotatingJwt.value) return;
  rotatingJwt.value = true;
  try {
    const res = await api.api.instances({ id: props.instance.id })["data-api"]["rotate-jwt"].post();
    if (res.data && "jwtSecret" in res.data && typeof res.data.jwtSecret === "string") {
      jwtSecret.value = res.data.jwtSecret;
      hasJwtSecret.value = true;
      toast.success("JWT secret rotated");
      emit("saved");
    } else {
      toast.error("Failed to rotate JWT secret");
    }
  } finally {
    rotatingJwt.value = false;
  }
}

async function grantPublicSchema() {
  if (!props.instance || granting.value) return;
  granting.value = true;
  errorMsg.value = "";
  try {
    const res = await api.api.instances({ id: props.instance.id })["data-api"]["grant-public"].post();
    if (res.error || !res.data || "error" in res.data) {
      errorMsg.value =
        res.data && "error" in res.data ? String(res.data.error) : "Failed to grant public schema";
      return;
    }
    toast.success(`Granted public schema to ${res.data.roles.anonRole} & ${res.data.roles.authRole}`);
  } finally {
    granting.value = false;
  }
}

async function saveConfig() {
  if (!props.instance || saving.value) return;
  saving.value = true;
  errorMsg.value = "";
  warningMsg.value = "";

  // Include any typed origin that hasn't been added via Enter/Add yet
  const pendingOrigin = newOriginInput.value.trim();
  if (pendingOrigin && !corsOrigins.value.includes(pendingOrigin)) {
    corsOrigins.value = [...corsOrigins.value, pendingOrigin];
    newOriginInput.value = "";
  }

  const exposedSchemas = schemasText.value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    const res = await api.api.instances({ id: props.instance.id })["data-api"].put({
      enabled: enabled.value,
      corsOrigins: corsOrigins.value,
      exposedSchemas: exposedSchemas.length > 0 ? exposedSchemas : ["public"],
      jwtSecret: jwtSecretInput.value.trim() || undefined,
      clearJwtSecret: clearJwtSecret.value || undefined,
      jwksUrl: jwksUrl.value.trim() || null,
      jwtIssuer: jwtIssuer.value.trim() || null,
      jwtAudience: jwtAudience.value.trim() || null,
    });

    if (res.error || !res.data || "error" in res.data) {
      errorMsg.value =
        res.data && "error" in res.data ? String(res.data.error) : "Failed to save Data API config";
      return;
    }

    enabled.value = Boolean(res.data.enabled);
    publicKey.value = res.data.publicKey ?? null;
    jwtSecret.value = res.data.jwtSecret ?? null;
    hasJwtSecret.value = Boolean(res.data.hasJwtSecret);
    corsOrigins.value = [...(res.data.corsOrigins || [])];
    jwtSecretInput.value = "";
    clearJwtSecret.value = false;
    if (res.data.warning) {
      warningMsg.value = res.data.warning;
    }
    toast.success(
      enabled.value
        ? `Client Data API ready for ${props.instance.db_name}`
        : `Client Data API disabled for ${props.instance.db_name}`
    );
    emit("saved");
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="`Client Data API · ${instance?.db_name || ''}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="loading" class="py-8 text-center text-xs text-neutral-500">
      Loading Data API settings...
    </div>

    <div v-else class="space-y-4">
      <!-- 1-Click Enable Toggle -->
      <div class="flex items-center justify-between gap-3 rounded-lg border border-neutral-200 bg-neutral-50 p-3">
        <div>
          <div class="text-xs font-semibold text-neutral-900">Enable Web &amp; Tauri Client Data API</div>
          <div class="text-[11px] text-neutral-600">
            1-click auto-setup: public key, HS256 secret, Tauri CORS &amp; Postgres RLS roles.
          </div>
        </div>
        <button
          type="button"
          @click="toggleEnabled"
          :disabled="saving"
          :class="enabled ? 'bg-emerald-600' : 'bg-neutral-300'"
          class="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition disabled:opacity-60"
          :aria-pressed="enabled"
        >
          <span
            :class="enabled ? 'translate-x-5' : 'translate-x-1'"
            class="inline-block h-4 w-4 transform rounded-full bg-white transition"
          />
        </button>
      </div>

      <!-- Quick Connect Card -->
      <div v-if="enabled" class="space-y-2.5 rounded-lg border border-neutral-200 p-3 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-semibold text-neutral-900">Quick Connect</span>
          <div class="flex items-center gap-1.5">
            <button
              type="button"
              @click="showSecrets = !showSecrets"
              class="rounded px-2 py-1 text-[11px] font-medium text-neutral-700 hover:bg-neutral-100"
            >
              {{ showSecrets ? "Hide" : "Show" }}
            </button>
            <button
              type="button"
              @click="rotateKey"
              :disabled="rotating"
              class="rounded border border-neutral-200 bg-white px-2 py-1 text-[11px] font-medium text-neutral-700 hover:bg-neutral-100 disabled:opacity-50"
            >
              {{ rotating ? "..." : "Rotate Key" }}
            </button>
            <button
              type="button"
              @click="copyClientEnv"
              class="inline-flex items-center gap-1 rounded bg-neutral-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-neutral-800"
            >
              <AppIcon name="copy" size="xs" />
              <span>Copy .env</span>
            </button>
          </div>
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2 rounded bg-neutral-50 px-2.5 py-1.5 font-mono text-[11px]">
            <span class="shrink-0 text-neutral-500">URL</span>
            <span class="truncate text-emerald-700">{{ endpointUrl }}</span>
            <button type="button" @click="copyText(endpointUrl, 'Endpoint')" class="shrink-0 text-neutral-600 hover:text-neutral-900">
              <AppIcon name="copy" size="xs" />
            </button>
          </div>

          <div class="flex items-center justify-between gap-2 rounded bg-neutral-50 px-2.5 py-1.5 font-mono text-[11px]">
            <span class="shrink-0 text-neutral-500">Key</span>
            <span class="truncate text-neutral-800">{{ publicKey ? (showSecrets ? publicKey : "tsk_pub_••••••••••••••••••••") : "-" }}</span>
            <button
              v-if="publicKey"
              type="button"
              @click="copyText(publicKey, 'Public key')"
              class="shrink-0 text-neutral-600 hover:text-neutral-900"
            >
              <AppIcon name="copy" size="xs" />
            </button>
          </div>

          <div v-if="jwtSecret" class="flex items-center justify-between gap-2 rounded bg-neutral-50 px-2.5 py-1.5 font-mono text-[11px]">
            <span class="shrink-0 text-neutral-500">JWT</span>
            <span class="truncate text-neutral-800">{{ showSecrets ? jwtSecret : "••••••••••••••••••••••••" }}</span>
            <div class="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                @click="rotateJwtSecret"
                :disabled="rotatingJwt"
                class="rounded border border-neutral-200 bg-white px-1.5 py-0.5 font-sans text-[10px] font-medium text-neutral-700 hover:bg-neutral-100 disabled:opacity-50"
              >
                {{ rotatingJwt ? "..." : "Rotate" }}
              </button>
              <button
                type="button"
                @click="copyText(jwtSecret, 'JWT secret')"
                class="text-neutral-600 hover:text-neutral-900"
              >
                <AppIcon name="copy" size="xs" />
              </button>
            </div>
          </div>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 border-t border-neutral-100 pt-2">
          <span class="text-[11px] text-neutral-600">
            Grant <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[10px]">public</code> tables to RLS roles automatically:
          </span>
          <button
            type="button"
            @click="grantPublicSchema"
            :disabled="granting"
            class="shrink-0 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 transition hover:bg-emerald-100 disabled:opacity-50"
          >
            {{ granting ? "Granting..." : "Auto-Grant public Schema" }}
          </button>
        </div>
      </div>

      <!-- Allowed Origins (Chips + Quick Add) -->
      <div v-if="enabled" class="space-y-2">
        <label class="block text-xs font-semibold text-neutral-700">Allowed Origins (CORS)</label>
        <div v-if="corsOrigins.length > 0" class="flex flex-wrap gap-1.5">
          <span
            v-for="origin in corsOrigins"
            :key="origin"
            class="inline-flex items-center gap-1 rounded-md border border-neutral-200 bg-neutral-50 px-2 py-0.5 font-mono text-[11px] text-neutral-800"
          >
            <span>{{ origin }}</span>
            <button
              type="button"
              @click="removeOrigin(origin)"
              class="text-neutral-400 hover:text-rose-600"
              aria-label="Remove origin"
            >
              &times;
            </button>
          </span>
        </div>
        <div class="flex gap-2">
          <input
            v-model="newOriginInput"
            @keydown.enter.prevent="addOrigin"
            placeholder="https://app.example.com"
            class="min-w-0 flex-1 rounded-lg border border-neutral-300 bg-white px-3 py-1.5 font-mono text-xs text-neutral-900 focus:border-emerald-600 focus:outline-none"
          />
          <button
            type="button"
            @click="addOrigin"
            class="shrink-0 rounded-lg border border-neutral-200 bg-white px-3 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100"
          >
            Add
          </button>
        </div>
      </div>

      <!-- Collapsible Advanced Settings -->
      <div class="rounded-lg border border-neutral-200">
        <button
          type="button"
          @click="advancedOpen = !advancedOpen"
          class="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-semibold text-neutral-700 hover:bg-neutral-50"
        >
          <span>Advanced Settings (JWKS, Custom JWT, Schemas &amp; Snippets)</span>
          <span class="font-mono text-[11px] text-neutral-500">{{ advancedOpen ? "▾" : "▸" }}</span>
        </button>

        <div v-if="advancedOpen" class="space-y-3 border-t border-neutral-200 p-3">
          <div class="space-y-2.5">
            <div class="flex items-center justify-between">
              <span class="text-xs font-semibold text-neutral-800">External JWT Verification</span>
              <span
                v-if="hasJwtSecret && !clearJwtSecret"
                class="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700"
              >
                HS256 Secret Set
              </span>
            </div>

            <div class="space-y-1">
              <div class="flex items-center justify-between">
                <label class="text-[11px] font-medium text-neutral-700">Override HS256 JWT Secret</label>
                <label v-if="hasJwtSecret" class="inline-flex items-center gap-1 text-[11px] text-rose-600">
                  <input v-model="clearJwtSecret" type="checkbox" />
                  <span>Clear secret</span>
                </label>
              </div>
              <input
                v-model="jwtSecretInput"
                type="password"
                name="tusk-jwt-secret-override"
                autocomplete="new-password"
                data-1p-ignore
                data-lpignore="true"
                :disabled="clearJwtSecret"
                placeholder="Leave blank to keep auto/existing secret"
                class="w-full rounded-lg border border-neutral-300 bg-white px-3 py-1.5 font-mono text-xs text-neutral-900 focus:border-emerald-600 focus:outline-none disabled:bg-neutral-100"
              />
            </div>

            <div class="space-y-1">
              <label class="text-[11px] font-medium text-neutral-700">JWKS URL for RS256 / ES256 (optional)</label>
              <input
                v-model="jwksUrl"
                placeholder="https://auth.example.com/.well-known/jwks.json"
                class="w-full rounded-lg border border-neutral-300 bg-white px-3 py-1.5 font-mono text-xs text-neutral-900 focus:border-emerald-600 focus:outline-none"
              />
            </div>

            <div class="grid grid-cols-2 gap-2">
              <div class="space-y-1">
                <label class="text-[11px] font-medium text-neutral-700">
                  Expected <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[10px]">iss</code> (optional)
                </label>
                <input
                  v-model="jwtIssuer"
                  placeholder="https://auth.example.com"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-2.5 py-1.5 font-mono text-xs text-neutral-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-medium text-neutral-700">
                  Expected <code class="rounded bg-neutral-100 px-1 py-0.5 font-mono text-[10px]">aud</code> (optional)
                </label>
                <input
                  v-model="jwtAudience"
                  placeholder="my-app"
                  class="w-full rounded-lg border border-neutral-300 bg-white px-2.5 py-1.5 font-mono text-xs text-neutral-900 focus:border-emerald-600 focus:outline-none"
                />
              </div>
            </div>
          </div>

          <div class="space-y-1">
            <label class="block text-[11px] font-semibold text-neutral-700">Exposed Schemas (comma-separated)</label>
            <input
              v-model="schemasText"
              placeholder="public"
              class="w-full rounded-lg border border-neutral-300 bg-white px-3 py-1.5 font-mono text-xs text-neutral-900 focus:border-emerald-600 focus:outline-none"
            />
          </div>

          <div class="space-y-2 border-t border-neutral-100 pt-2.5">
            <div class="flex items-center justify-between gap-2">
              <div class="flex gap-1 text-xs">
                <button
                  type="button"
                  @click="snippetTab = 'rls'"
                  :class="snippetTab === 'rls' ? 'bg-neutral-900 text-white font-semibold' : 'bg-neutral-100 text-neutral-700'"
                  class="rounded-md px-2.5 py-1"
                >
                  SQL RLS Policy
                </button>
                <button
                  type="button"
                  @click="snippetTab = 'client'"
                  :class="snippetTab === 'client' ? 'bg-neutral-900 text-white font-semibold' : 'bg-neutral-100 text-neutral-700'"
                  class="rounded-md px-2.5 py-1"
                >
                  Web / Tauri Client
                </button>
              </div>
              <button
                type="button"
                @click="copyText(snippetTab === 'rls' ? rlsSnippet : clientSnippet, 'Snippet')"
                class="inline-flex items-center gap-1 rounded border border-neutral-200 bg-white px-2.5 py-1 text-[11px] font-medium text-neutral-700 hover:bg-neutral-100"
              >
                <AppIcon name="copy" size="xs" />
                <span>Copy</span>
              </button>
            </div>
            <pre class="max-h-40 overflow-auto rounded-lg border border-neutral-200 bg-neutral-50 p-3 font-mono text-[11px] text-neutral-800">{{ snippetTab === 'rls' ? rlsSnippet : clientSnippet }}</pre>
          </div>
        </div>
      </div>

      <div v-if="warningMsg" class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
        {{ warningMsg }}
      </div>
      <div v-if="errorMsg" class="text-xs text-rose-600">{{ errorMsg }}</div>
    </div>

    <template #footer>
      <div class="flex justify-end gap-2">
        <button
          type="button"
          @click="emit('update:modelValue', false)"
          class="rounded-lg border border-neutral-200 bg-white px-4 py-2 text-xs font-medium text-neutral-700 transition active:scale-[0.98] hover:bg-neutral-100"
        >
          Close
        </button>
        <button
          type="button"
          @click="saveConfig"
          :disabled="saving || loading"
          class="rounded-lg bg-neutral-900 px-4 py-2 text-xs font-semibold text-white transition active:scale-[0.98] hover:bg-neutral-800 disabled:opacity-50"
        >
          {{ saving ? "Saving..." : "Save" }}
        </button>
      </div>
    </template>
  </BottomSheet>
</template>

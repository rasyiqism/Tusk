<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api } from "../lib/api";
import { useToast } from "./useToast";
import AppIcon from "./AppIcon.vue";
import BottomSheet from "./BottomSheet.vue";

const props = defineProps<{
  modelValue: boolean;
  creds: {
    instanceId?: string;
    dbName: string;
    password: string;
    primaryTier?: "local" | "external";
    standby?: {
      configured: boolean;
      tier: "local" | "external";
      target: string | null;
      label: string | null;
      lastSyncAt: string | null;
      lastSyncStatus: string | null;
    } | null;
    httpSql?: {
      endpoint: string;
      configured: boolean;
      token: string | null;
    } | null;
    connectionStrings: { internal: string; transaction: string; session: string; direct: string };
  } | null;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
}>();

const toast = useToast();
const activeTab = ref<"transaction" | "direct" | "internal" | "https">("transaction");
const copied = ref(false);
const showPass = ref(false);
const rotatingToken = ref(false);
const localToken = ref<string | null>(null);

const effectiveHttpToken = computed(() => localToken.value ?? props.creds?.httpSql?.token ?? null);
const httpEndpoint = computed(() => {
  const path = props.creds?.httpSql?.endpoint || "/api/sql";
  return typeof window !== "undefined" ? `${window.location.origin}${path}` : path;
});

watch(
  () => props.modelValue,
  (open) => {
    if (!open) {
      showPass.value = false;
      localToken.value = null;
    }
  }
);

async function copyEnv() {
  if (!props.creds) return;
  const text =
    activeTab.value === "https"
      ? `TUSK_SQL_URL="${httpEndpoint.value}"\nTUSK_SQL_TOKEN="${effectiveHttpToken.value || "<GENERATE_TOKEN>"}"`
      : `DATABASE_URL="${props.creds.connectionStrings[activeTab.value]}"`;
  await navigator.clipboard.writeText(text);
  copied.value = true;
  toast.success("Copied to clipboard");
  setTimeout(() => {
    copied.value = false;
  }, 2000);
}

async function generateOrRotateToken() {
  if (!props.creds?.instanceId || rotatingToken.value) return;
  rotatingToken.value = true;
  try {
    const res = await api.api.instances({ id: props.creds.instanceId })["sql-token"].post();
    if (res.data && "token" in res.data && typeof res.data.token === "string") {
      localToken.value = res.data.token;
      toast.success("HTTPS SQL token generated");
    } else {
      toast.error("Failed to generate token");
    }
  } finally {
    rotatingToken.value = false;
  }
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="`Connection · ${creds?.dbName || ''}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="creds" class="space-y-4">
      <div
        v-if="creds.primaryTier"
        :class="
          creds.primaryTier === 'external'
            ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
            : 'border-emerald-200 bg-emerald-50 text-emerald-800'
        "
        class="rounded-lg border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
      >
        <span class="font-semibold">
          {{ creds.primaryTier === "external" ? "Active Primary: External Node" : "Active Primary: Tusk Local" }}
        </span>
        <span v-if="creds.standby?.configured" class="font-mono text-[11px] text-neutral-700">
          Layer 2 ({{ creds.standby.tier === "local" ? "Tusk Local" : creds.standby.label || creds.standby.target }})
          &middot; {{ creds.standby.lastSyncStatus || "ready" }}
        </span>
      </div>

      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-1 overflow-x-auto snap-x text-xs">
          <button
            v-for="tab in (['transaction', 'direct', 'internal', 'https'] as const)"
            :key="tab"
            @click="activeTab = tab"
            :class="
              activeTab === tab
                ? 'bg-neutral-900 text-white font-semibold'
                : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200'
            "
            class="shrink-0 snap-start whitespace-nowrap rounded-lg px-2.5 py-1.5 transition active:scale-[0.98]"
          >
            {{
              tab === "transaction"
                ? "Pool (:6432)"
                : tab === "direct"
                  ? "Direct (:5432)"
                  : tab === "internal"
                    ? "Docker"
                    : "HTTPS (:443)"
            }}
          </button>
        </div>
        <button
          @click="copyEnv"
          class="inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 rounded-lg border border-neutral-200 bg-white px-3 py-1.5 text-xs font-medium text-neutral-700 transition hover:bg-neutral-100 active:scale-[0.98]"
        >
          <AppIcon :name="copied ? 'check' : 'copy'" size="xs" />
          <span>{{ copied ? "Copied" : "Copy" }}</span>
        </button>
      </div>

      <div v-if="activeTab === 'https'" class="space-y-2.5">
        <div class="flex items-center justify-between gap-2 text-[11px] text-neutral-600">
          <span>Serverless HTTP SQL Gateway for Cloudflare Workers &amp; Edge (no STARTTLS or Hyperdrive needed).</span>
          <button
            v-if="creds.instanceId"
            @click="generateOrRotateToken"
            :disabled="rotatingToken"
            class="shrink-0 rounded-md border border-neutral-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-neutral-800 transition hover:bg-neutral-100 active:scale-95 disabled:opacity-50"
          >
            {{ rotatingToken ? "Working..." : effectiveHttpToken ? "Rotate" : "Generate" }}
          </button>
        </div>
        <pre class="overflow-x-auto rounded-lg border border-neutral-200 bg-neutral-50 p-3.5 font-mono text-xs text-emerald-700 break-all select-all">POST {{ httpEndpoint }}
Authorization: Bearer {{ effectiveHttpToken ? (showPass ? effectiveHttpToken : "tsk_••••••••••••••••••••") : "<click Generate>" }}</pre>
      </div>

      <div v-else class="space-y-1.5">
        <div class="text-[11px] text-neutral-600">
          <span v-if="activeTab === 'transaction'">Recommended for web apps &amp; serverless functions via PgBouncer.</span>
          <span v-else-if="activeTab === 'direct'">Use for schema migrations (Drizzle, Prisma), DDL, and direct PostgreSQL sessions.</span>
          <span v-else>Internal Docker network connection between containers on this host.</span>
        </div>
        <pre class="overflow-x-auto rounded-lg border border-neutral-200 bg-neutral-50 p-3.5 font-mono text-xs text-emerald-700 break-all select-all">{{ creds.connectionStrings[activeTab] }}</pre>
      </div>

      <div class="divide-y divide-neutral-200 border-t border-neutral-200 pt-2 text-xs text-neutral-600">
        <div class="py-1.5"><strong class="text-neutral-900">Database:</strong> <span class="font-mono text-neutral-800">{{ creds.dbName }}</span></div>
        <div v-if="creds.password" class="flex items-center justify-between gap-2 py-1.5">
          <div>
            <strong class="text-neutral-900">Password:</strong>
            <span class="ml-1 font-mono text-neutral-800">{{ showPass ? creds.password : "••••••••••••••••••••" }}</span>
          </div>
          <button
            @click="showPass = !showPass"
            class="rounded-md px-2 py-1 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-50 active:scale-95"
          >
            {{ showPass ? "Hide" : "Show" }}
          </button>
        </div>
      </div>
    </div>
  </BottomSheet>
</template>

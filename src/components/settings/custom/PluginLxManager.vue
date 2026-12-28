<script setup lang="ts">
import { pluginVersion } from "@/utils/pluginVersion";
import type { LxImportPreview, LxSourceReport, PluginInfo } from "@shared/types/plugin";
import { PLATFORM_SHORT_NAME } from "@shared/types/platform";
import { usePluginsStore } from "@/stores/plugins";
import { toast } from "@/composables/useToast";

const props = defineProps<{ managerId: string }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const store = usePluginsStore();
const { list } = storeToRefs(store);
const sources = computed(() => list.value.filter((item) => item.manifest.protocol === "lx"));
const reports = shallowRef(new Map<string, LxSourceReport>());
const preview = shallowRef<LxImportPreview | null>(null);
const addingUrl = ref(false);
const url = ref("");
const busy = ref(false);
const downloading = ref("");
const presets = computed(() => {
  const status = list.value.find((item) => item.manifest.id === props.managerId)?.status;
  return status?.state === "ready" ? (status.lxPresets ?? []) : [];
});
const presetRows = computed(() =>
  presets.value.map((preset) => {
    const item = sources.value.find((info) => info.manifest.lxPreset?.key === preset.key);
    return {
      preset,
      item,
      update: Boolean(item && preset.sha256 !== item.manifest.lxPreset?.sha256),
      report: item ? reports.value.get(item.manifest.id) : undefined,
      labels: preset.platforms.map((key) => PLATFORM_SHORT_NAME[key]).join(" · "),
    };
  }),
);
const failed = ref(false);
const removing = ref("");
let closed = false;
let requestId = 0;

/** 状态变化后再分析，忽略已经过时的检查结果 */
const inspect = async (): Promise<void> => {
  const id = ++requestId;
  failed.value = false;
  if (!sources.value.length) {
    reports.value = new Map();
    return;
  }
  try {
    const result = await window.api.plugins.inspectLxSources!(props.managerId);
    if (id === requestId && !closed)
      reports.value = new Map(result.map(({ id, report }) => [id, report]));
  } catch {
    if (id !== requestId || closed) return;
    reports.value = new Map();
    failed.value = true;
  }
};
watch(sources, () => void inspect(), { immediate: true });

/** 撤销后由宿主释放仅存于内存的待导入脚本 */
const discard = (item: LxImportPreview | null = preview.value): void => {
  if (item) void window.api.plugins.finishLxImport!(props.managerId, item.token, false);
  preview.value = null;
};
onBeforeUnmount(() => {
  closed = true;
  discard();
});

/** 只传入用户选择的链接，文件由原生选择器读取 */
const prepare = async (online: boolean, preset?: string): Promise<void> => {
  if (busy.value || preview.value) return;
  if (online && !/^https:\/\//i.test(url.value.trim())) {
    toast.error(t("settings.plugins.lx.https"));
    return;
  }
  busy.value = true;
  removing.value = "";
  downloading.value = preset ?? "";
  try {
    const item = await window.api.plugins.previewLxImport!(
      props.managerId,
      preset ? { preset } : online ? url.value.trim() : undefined,
    );
    if (closed) return discard(item);
    if (item) {
      url.value = "";
      addingUrl.value = false;
      preview.value = item;
    }
  } catch (error) {
    if (!closed)
      toast.error(error instanceof Error ? error.message : t("settings.plugins.importFailed"));
  } finally {
    downloading.value = "";
    busy.value = false;
  }
};

/** 仅确认当前预览的内容，导入后实时显示初始化结果 */
const confirm = async (): Promise<void> => {
  if (!preview.value || busy.value) return;
  busy.value = true;
  try {
    const result = await window.api.plugins.finishLxImport!(
      props.managerId,
      preview.value.token,
      true,
    );
    preview.value = null;
    if (!result.ok) {
      toast.error(result.error || t("settings.plugins.importFailed"));
      return;
    }
    await store.load();
    toast.success(t("settings.plugins.importSuccess"));
  } catch {
    toast.error(t("settings.plugins.importFailed"));
  } finally {
    busy.value = false;
  }
};

/** 所有启停、授权和删除都由用户点击触发，检查结果不能改变音源状态 */
const changeSource = async (
  item: PluginInfo,
  action: "toggle" | "remove" | "network",
): Promise<void> => {
  const id = item.manifest.id;
  if (busy.value || !sources.value.includes(item)) return;
  busy.value = true;
  try {
    if (action === "remove") {
      if (removing.value !== id) return;
      const result = await store.uninstall(id);
      if (!result.ok) throw new Error(result.error);
      toast.success(t("settings.plugins.uninstallSuccess"));
    } else if (action === "network") {
      await store.setPermission(id, "network", true);
    } else {
      await store.setEnabled(id, !item.enabled);
    }
    removing.value = "";
  } catch {
    toast.error(t("settings.plugins.lx.operationFailed"));
  } finally {
    busy.value = false;
  }
};

const rows = computed(() =>
  sources.value
    .filter((item) => !presets.value.some((preset) => preset.key === item.manifest.lxPreset?.key))
    .map((item) => {
      const report = reports.value.get(item.manifest.id);
      const status = report?.status ?? "loading";
      return { item, id: item.manifest.id, status, details: report?.details };
    }),
);
</script>

<template>
  <SDialog
    :open="true"
    :title="t('settings.plugins.lx.title')"
    :description="t('settings.plugins.lx.hint')"
    width="min(520px, 94vw)"
    @update:open="!$event && emit('close')"
  >
    <div v-if="preview" class="flex flex-col gap-3">
      <div
        class="rounded-xl border border-solid border-outline-variant/20 bg-surface-panel p-3 break-all"
      >
        <div class="text-sm font-medium">
          {{ preview.name }} · {{ pluginVersion(preview.version) }}
        </div>
        <div class="mt-1 text-xs text-on-surface-variant">
          {{ preview.id }}
          <span v-if="preview.author">· {{ preview.author }}</span>
        </div>
      </div>
      <p v-if="preview.preset" class="text-xs leading-relaxed text-on-surface-variant">
        {{ t("settings.plugins.lx.sourceVerified", { name: preview.preset }) }}
      </p>
      <p v-if="preview.previousVersion" class="text-sm text-orange-500">
        {{
          t("settings.plugins.lx.replacing", { version: pluginVersion(preview.previousVersion) })
        }}
      </p>
      <SAlert type="warning" :title="t('settings.plugins.securityWarningTitle')">
        {{ t("settings.plugins.lx.trust") }}
      </SAlert>
    </div>
    <div v-else class="flex flex-col gap-3">
      <section v-if="presetRows.length" class="flex flex-col gap-2">
        <h3 class="m-0 text-sm font-semibold">{{ t("settings.plugins.lx.presets") }}</h3>
        <p class="m-0 text-xs leading-relaxed text-on-surface-variant">
          {{ t("settings.plugins.lx.presetsHint") }}
        </p>
        <div class="rounded-xl border border-solid border-outline-variant/20 bg-surface-panel px-3">
          <div
            v-for="{ preset, item, report, labels, update } in presetRows"
            :key="preset.key"
            class="flex flex-col gap-1 py-3 border-0 border-b border-solid border-outline-variant/15 last:border-b-0"
          >
            <div class="flex items-center gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-sm font-medium">{{ preset.name }}</span>
                  <span class="text-xs text-on-surface-variant/70">
                    {{ item?.manifest.version ?? preset.version }}
                  </span>
                  <STag
                    v-if="item?.enabled && report"
                    round
                    size="small"
                    variant="soft"
                    :type="
                      report.status === 'compatible'
                        ? 'success'
                        : report.status === 'error'
                          ? 'error'
                          : 'warning'
                    "
                  >
                    {{ t("settings.plugins.lx.status." + report.status) }}
                  </STag>
                </div>
                <div
                  class="mt-1 text-xs leading-relaxed text-on-surface-variant whitespace-pre-line"
                >
                  {{ item?.enabled && report?.details ? report.details : labels }}
                </div>
              </div>
              <SLoading v-if="downloading === preset.key" class="text-xl text-primary" />
              <SSwitch
                v-else
                :aria-label="preset.name"
                :disabled="busy"
                :model-value="item?.enabled ?? false"
                @update:model-value="
                  item ? changeSource(item, 'toggle') : prepare(false, preset.key)
                "
              />
            </div>
            <p
              v-if="item?.status.state === 'error'"
              class="line-clamp-3 break-all text-xs text-red-500"
            >
              {{ item.status.error.message }}
            </p>
            <div
              v-if="item && (update || item.permissions?.network === false)"
              class="flex flex-wrap items-center gap-2"
            >
              <SButton
                v-if="update"
                size="small"
                variant="text"
                type="primary"
                :disabled="busy"
                @click="prepare(false, preset.key)"
              >
                {{ t("settings.plugins.update") }} {{ preset.version }}
              </SButton>
              <SButton
                v-if="item.permissions?.network === false"
                size="small"
                variant="text"
                type="primary"
                :disabled="busy"
                @click="changeSource(item, 'network')"
              >
                {{ t("settings.plugins.lx.allowNetwork") }}
              </SButton>
            </div>
          </div>
        </div>
        <h3 class="mt-1 mb-0 text-sm font-semibold">{{ t("settings.plugins.lx.custom") }}</h3>
      </section>
      <div v-if="addingUrl" class="flex flex-col gap-2">
        <SInput
          v-model="url"
          type="url"
          :placeholder="t('settings.plugins.importUrlPlaceholder')"
          :disabled="busy"
          clearable
          @keydown.enter="prepare(true)"
        />
        <div class="flex justify-end gap-2">
          <SButton
            size="small"
            variant="secondary"
            :disabled="busy"
            @click="
              addingUrl = false;
              url = '';
            "
          >
            {{ t("common.cancel") }}
          </SButton>
          <SButton
            size="small"
            type="primary"
            :loading="busy"
            :disabled="!url.trim()"
            @click="prepare(true)"
          >
            {{ t("settings.plugins.lx.preview") }}
          </SButton>
        </div>
      </div>
      <div v-else class="flex flex-wrap gap-2">
        <SButton
          class="flex-1"
          variant="secondary"
          type="primary"
          :disabled="busy"
          @click="prepare(false)"
        >
          <template #icon><IconLucideFolderOpen /></template>
          {{ t("settings.plugins.importLocal") }}
        </SButton>
        <SButton
          class="flex-1"
          variant="secondary"
          type="primary"
          :disabled="busy"
          @click="
            addingUrl = true;
            removing = '';
          "
        >
          <template #icon><IconLucideLink /></template>
          {{ t("settings.plugins.importFromUrl") }}
        </SButton>
      </div>
      <div
        v-if="!rows.length && !presetRows.length"
        class="flex flex-col items-center gap-2 px-2 py-6 text-center text-on-surface-variant"
      >
        <IconLucideAudioLines class="size-8 text-primary/70" />
        <span class="text-sm font-medium">{{ t("settings.plugins.lx.empty") }}</span>
        <span class="text-xs leading-relaxed">{{ t("settings.plugins.lx.formats") }}</span>
      </div>
      <div v-if="failed" class="flex items-center justify-between text-sm">
        {{ t("settings.plugins.lx.inspectFailed") }}
        <SButton variant="text" size="small" type="primary" @click="inspect">
          {{ t("common.retry") }}
        </SButton>
      </div>
      <div
        v-for="{ id, item, status, details } in rows"
        :key="id"
        class="flex flex-col gap-2 rounded-xl border border-solid border-outline-variant/20 bg-surface-panel p-3"
      >
        <div class="flex flex-wrap items-center justify-between gap-1.5">
          <span class="text-sm font-medium break-all">
            {{ item.manifest.name }}
            <span class="text-xs font-normal text-on-surface-variant/70">
              {{ pluginVersion(item.manifest.version) }}
            </span>
          </span>
          <STag
            v-if="!failed"
            round
            size="small"
            variant="soft"
            :type="
              status === 'compatible'
                ? 'success'
                : status === 'error'
                  ? 'error'
                  : status === 'disabled' || status === 'loading'
                    ? 'default'
                    : 'warning'
            "
          >
            {{ t(`settings.plugins.lx.status.${status}`) }}
          </STag>
        </div>
        <div
          v-if="details"
          class="whitespace-pre-line break-words text-xs leading-relaxed text-on-surface-variant"
        >
          {{ details }}
        </div>
        <p v-if="item.status.state === 'error'" class="line-clamp-3 break-all text-xs text-red-500">
          {{ item.status.error.message }}
        </p>
        <p v-if="removing === id" class="text-sm break-words">
          {{ t("settings.plugins.uninstallConfirm", { name: item.manifest.name }) }}
        </p>
        <div class="flex flex-wrap items-center justify-end gap-1.5">
          <template v-if="removing === id">
            <SButton variant="secondary" size="small" :disabled="busy" @click="removing = ''">
              {{ t("common.cancel") }}
            </SButton>
            <SButton
              variant="secondary"
              size="small"
              type="error"
              :disabled="busy"
              @click="changeSource(item, 'remove')"
            >
              {{ t("common.confirm") }}
            </SButton>
          </template>
          <template v-else>
            <SButton
              variant="text"
              size="small"
              type="error"
              class="mr-auto"
              :disabled="busy"
              @click="removing = id"
            >
              {{ t("settings.plugins.uninstall") }}
            </SButton>
            <SButton
              v-if="item.permissions?.network === false"
              variant="secondary"
              type="primary"
              size="small"
              :disabled="busy"
              @click="changeSource(item, 'network')"
            >
              {{ t("settings.plugins.lx.allowNetwork") }}
            </SButton>
            <SButton
              variant="secondary"
              size="small"
              :type="item.enabled ? 'default' : 'primary'"
              :disabled="busy"
              @click="changeSource(item, 'toggle')"
            >
              {{ item.enabled ? t("settings.plugins.lx.disable") : t("common.enable") }}
            </SButton>
          </template>
        </div>
      </div>
    </div>
    <template #footer>
      <template v-if="preview">
        <SButton variant="secondary" :disabled="busy" @click="discard()">
          {{ t("common.cancel") }}
        </SButton>
        <SButton type="primary" :loading="busy" @click="confirm">
          {{
            t(
              preview.previousVersion
                ? "settings.plugins.lx.replace"
                : preview.preset
                  ? "settings.plugins.lx.confirmEnable"
                  : "settings.plugins.importUrlSubmit",
            )
          }}
        </SButton>
      </template>
      <SButton v-else variant="secondary" @click="emit('close')">{{ t("common.close") }}</SButton>
    </template>
  </SDialog>
</template>

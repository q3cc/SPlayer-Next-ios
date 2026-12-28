<script setup lang="ts">
import { pluginVersion } from "@/utils/pluginVersion";
import type { MarketPlugin, PluginMarketSource } from "@shared/types/plugin";
import { usePluginsStore } from "@/stores/plugins";
import { isMobile } from "@/utils/config";
import { toast } from "@/composables/useToast";

const { t } = useI18n();
const pluginsStore = usePluginsStore();
const { markets, list, lxManagers } = storeToRefs(pluginsStore);
const emit = defineEmits<{ manage: [id: string] }>();
const sources: PluginMarketSource[] = isMobile ? ["q3cc", "official"] : ["official"];
const marketPlugins = computed(() =>
  sources.flatMap((market) =>
    (markets.value[market]?.plugins ?? []).map((plugin) => ({ ...plugin, market })),
  ),
);
const loading = computed(() => sources.some((market) => markets.value[market]?.loading));
const notices = computed(() =>
  sources.filter((market) => {
    const state = markets.value[market];
    return (
      state?.failed ||
      state?.bundled ||
      (state?.loading && marketPlugins.value.length && !state.plugins.length)
    );
  }),
);

/** 将来源显示在卡片和独立错误提示中 */
const sourceLabel = (market: PluginMarketSource): string =>
  t(market === "q3cc" ? "settings.plugins.personal" : "settings.plugins.official");

/** 成功和失败分别反馈，不影响其他市场的卡片操作 */
const marketNotice = (market: PluginMarketSource): string => {
  const state = markets.value[market];
  if (state?.loading) return t("common.loading");
  if (state?.bundled) return t("settings.plugins.offlineMarket");
  return t(
    state?.plugins.length ? "settings.plugins.cachedMarket" : "settings.plugins.marketError",
  );
};
const installingId = ref<string | null>(null);

/** 逐段数字比较 remote 是否比 local 新 */
const isNewer = (remote: string, local: string): boolean => {
  const remoteParts = remote.split(".").map((part) => Number(part) || 0);
  const localParts = local.split(".").map((part) => Number(part) || 0);
  for (let i = 0; i < Math.max(remoteParts.length, localParts.length); i++) {
    const a = remoteParts[i] ?? 0;
    const b = localParts[i] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
};

/** 各市场插件按钮状态：未装 install / 有新版 update / 已最新 installed（一次算好，模板里 O(1) 查） */
const cardStates = computed(() => {
  const installed = new Map(list.value.map((info) => [info.manifest.id, info.manifest.version]));
  const states = new Map<string, "install" | "update" | "installed">();
  for (const plugin of marketPlugins.value) {
    const local = installed.get(plugin.id.toLowerCase());
    states.set(
      plugin.id,
      local === undefined ? "install" : isNewer(plugin.version, local) ? "update" : "installed",
    );
  }
  return states;
});

/** 同时拉取移动端两个来源，各自返回后立即展示 */
const refresh = async (force = false): Promise<void> => {
  await Promise.all(sources.map((market) => pluginsStore.fetchMarket(market, force)));
};

onMounted(() => void refresh());
defineExpose({ refresh });

/** 从市场安装 / 更新 */
const handleInstall = async (
  plugin: MarketPlugin & { market: PluginMarketSource },
): Promise<void> => {
  installingId.value = plugin.id;
  try {
    const res = await pluginsStore.installFromMarket(plugin, plugin.market);
    if (res.ok) toast.success(t("settings.plugins.importSuccess"));
    else toast.error(res.error ?? t("settings.plugins.importFailed"));
  } finally {
    installingId.value = null;
  }
};
</script>

<template>
  <div class="flex flex-col gap-3">
    <div
      v-for="market in notices"
      :key="market"
      class="flex items-center justify-between gap-2 rounded-xl bg-surface-panel px-3 py-2 text-xs text-on-surface-variant"
    >
      <span>{{ sourceLabel(market) }} · {{ marketNotice(market) }}</span>
      <SLoading v-if="markets[market]?.loading" class="text-primary" />
      <SButton
        v-else
        size="tiny"
        variant="text"
        type="primary"
        @click="pluginsStore.fetchMarket(market, true)"
      >
        {{ t("common.retry") }}
      </SButton>
    </div>
    <!-- 加载 -->
    <div
      v-if="loading && marketPlugins.length === 0"
      class="flex flex-col items-center gap-3 py-12"
    >
      <SLoading class="text-4xl text-primary/70" />
      <span class="text-sm text-on-surface-variant">{{ t("common.loading") }}</span>
    </div>
    <!-- 空 -->
    <div
      v-else-if="marketPlugins.length === 0 && !notices.length"
      class="flex flex-col items-center gap-3 py-12"
    >
      <IconLucidePuzzle class="size-8 text-on-surface-variant/40" />
      <span class="text-sm text-on-surface-variant">{{ t("settings.plugins.marketEmpty") }}</span>
    </div>
    <!-- 列表 -->
    <div
      v-else-if="marketPlugins.length"
      class="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(220px,1fr))]"
    >
      <PluginCardBase
        v-for="plugin in marketPlugins"
        :key="plugin.market + plugin.id"
        :name="plugin.name"
        :description="plugin.description"
        :author="plugin.author"
      >
        <template #title-end>
          <STag size="small" round type="default" variant="soft">
            {{ pluginVersion(plugin.version) }}
          </STag>
        </template>
        <template v-if="isMobile" #tags>
          <STag
            size="small"
            round
            variant="soft"
            :type="plugin.market === 'q3cc' ? 'primary' : 'default'"
          >
            {{ sourceLabel(plugin.market) }}
          </STag>
        </template>
        <template #actions>
          <SButton
            v-if="cardStates.get(plugin.id) === 'installed' && lxManagers.has(plugin.id)"
            variant="secondary"
            type="primary"
            size="small"
            block
            @click="emit('manage', plugin.id)"
          >
            <template #icon><IconLucideAudioLines class="size-4" /></template>
            {{ t("settings.plugins.lx.manage") }}
          </SButton>
          <SButton
            v-else-if="cardStates.get(plugin.id) === 'installed'"
            variant="secondary"
            size="small"
            type="success"
            block
            disabled
          >
            <template #icon><IconLucideCircleCheck class="size-4" /></template>
            {{ t("settings.plugins.installed") }}
          </SButton>
          <SButton
            v-else
            variant="secondary"
            size="small"
            :type="cardStates.get(plugin.id) === 'update' ? 'warning' : 'primary'"
            block
            :loading="installingId === plugin.id"
            :disabled="installingId !== null"
            @click="handleInstall(plugin)"
          >
            <template #icon>
              <IconLucideArrowUpCircle
                v-if="cardStates.get(plugin.id) === 'update'"
                class="size-4"
              />
              <IconLucideDownload v-else class="size-4" />
            </template>
            {{
              cardStates.get(plugin.id) === "update"
                ? t("settings.plugins.update")
                : t("settings.plugins.install")
            }}
          </SButton>
        </template>
      </PluginCardBase>
    </div>
  </div>
</template>

<script setup lang="ts">
import AirPlayControl from "@/components/player/AirPlayControl.vue";
import { isIOS } from "@/utils/config";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { refreshDevices, switchDevice } from "@/core/player";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const status = useStatusStore();
const settings = useSettingsStore();

// 系统默认
const SYSTEM_DEFAULT = "system-default";

const current = computed(() => settings.player.outputDevice ?? SYSTEM_DEFAULT);

const options = computed(() => {
  const defaultName = status.outputDevices.find((device) => device.isDefault)?.name;
  const defaultLabel = defaultName
    ? `${t("settings.outputDevice.default")}（${defaultName}）`
    : t("settings.outputDevice.default");
  return [
    { value: SYSTEM_DEFAULT, label: defaultLabel },
    ...status.outputDevices.map((device) => ({ value: device.id, label: device.name })),
  ];
});

const onChange = (value: string | number | boolean) => {
  switchDevice(value === SYSTEM_DEFAULT ? null : String(value));
};

onMounted(() => {
  if (isIOS || status.outputDevices.length === 0) void refreshDevices();
});
</script>

<template>
  <div v-if="isIOS" class="flex min-w-0 items-center gap-1">
    <span class="max-w-36 truncate text-sm text-on-surface-variant">
      {{
        status.outputDevices.map((port) => port.name).join(" · ") ||
        t("settings.outputDevice.default")
      }}
    </span>
    <AirPlayControl />
  </div>
  <SSelect
    v-else
    :model-value="current"
    :options="options"
    :placeholder="t('settings.outputDevice.default')"
    @update:model-value="onChange"
  />
</template>

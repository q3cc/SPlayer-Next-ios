<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import DEFAULT_COVER from "@/assets/images/song.jpg";
import type { TitaniumRendererOptions } from "@applemusic-like-lyrics/core";
import { neteaseCdnUrl } from "@shared/utils/neteaseCdnUrl";
import BackgroundRender from "./MobileBackgroundRender.vue";

const props = withDefaults(defineProps<{ active?: boolean; reducedMotion?: boolean }>(), {
  active: true,
  reducedMotion: false,
});

const media = useMediaStore();
const settings = useSettingsStore();
const status = useStatusStore();
const visibility = useDocumentVisibility();

const bgType = computed(() => settings.player.playerBgType as string);

/** Titanium 渲染器选项，由设置面板驱动 */
const titaniumOptions = computed<Partial<TitaniumRendererOptions>>(() => ({
  paletteAlgorithm: settings.player.playerBgTitaniumPaletteAlgorithm,
  grain: settings.player.playerBgTitaniumGrain,
  sparkle: settings.player.playerBgTitaniumSparkle,
  sheen: settings.player.playerBgTitaniumSheen,
  metalness: settings.player.playerBgTitaniumMetalness,
  crestShiftMs: settings.player.playerBgTitaniumCrestShiftMs,
  dithering: settings.player.playerBgTitaniumDithering,
}));

/**
 * 背景是否就绪
 * 展开后延迟 500ms 再挂载，收起后延迟 500ms 卸载以释放 WebGL 上下文 / 模糊位图
 */
const bgReady = ref(false);
let bgReadyTimer: ReturnType<typeof setTimeout> | undefined;

watch(
  () => status.isPlayerExpanded,
  (expanded) => {
    clearTimeout(bgReadyTimer);
    if (expanded) {
      // 已就绪（快速收起后又展开）则保留，避免无谓地卸载重建
      if (!bgReady.value) {
        bgReadyTimer = setTimeout(() => {
          bgReady.value = true;
        }, 500);
      }
    } else {
      // 等收起动画结束后再卸载
      bgReadyTimer = setTimeout(() => {
        bgReady.value = false;
      }, 500);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => clearTimeout(bgReadyTimer));

// 流体背景播放态
const bgPlaying = computed(() => {
  if (props.reducedMotion || settings.reducedMotion) return false;
  if (!status.isPlayerExpanded) return false;
  if (!status.isPlaying && settings.player.playerBgFreezeOnPause) return false;
  return true;
});

// 模糊模式：双缓冲层，切歌时交叉淡入淡出
const initialCover = neteaseCdnUrl(media.track?.cover || DEFAULT_COVER);
const blurLayers = reactive([
  { src: initialCover, active: true },
  { src: "", active: false },
]);
let currentLayerIndex = 0;
let preloadImg: HTMLImageElement | null = null;
let switchToken = 0;
let switchFrame = 0;

watch(
  [() => media.track?.cover, () => status.isPlayerExpanded, bgType, () => props.active, visibility],
  ([newCover, expanded, type, active, pageVisibility]) => {
    const token = ++switchToken;
    cancelAnimationFrame(switchFrame);
    switchFrame = 0;

    if (preloadImg) {
      preloadImg.src = "";
      preloadImg = null;
    }
    if (type !== "blur") {
      blurLayers[0].src = "";
      blurLayers[1].src = "";
      return;
    }
    if (!expanded || !active || pageVisibility !== "visible") return;
    const targetCover = neteaseCdnUrl(newCover || DEFAULT_COVER);
    // 相同不切换
    if (blurLayers[currentLayerIndex].src === targetCover) return;
    const nextIndex = currentLayerIndex === 0 ? 1 : 0;
    const switchLayer = (src: string) => {
      if (token !== switchToken) return;
      preloadImg = null;
      blurLayers[nextIndex].src = src;
      nextTick(() => {
        if (token !== switchToken) return;
        switchFrame = requestAnimationFrame(() => {
          switchFrame = 0;
          if (token !== switchToken) return;
          blurLayers[nextIndex].active = true;
          blurLayers[currentLayerIndex].active = false;
          currentLayerIndex = nextIndex;
        });
      });
    };
    const img = new Image();
    preloadImg = img;
    img.src = targetCover;
    img
      .decode()
      .then(() => switchLayer(targetCover))
      .catch(() => switchLayer(DEFAULT_COVER));
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  clearTimeout(bgReadyTimer);
  switchToken++;
  cancelAnimationFrame(switchFrame);
  if (preloadImg) {
    preloadImg.src = "";
    preloadImg = null;
  }
  blurLayers[0].src = "";
  blurLayers[1].src = "";
});
</script>

<template>
  <!-- 纯色背景 -->
  <div class="absolute inset-0 overflow-hidden -z-1 bg-solid-wrap">
    <div class="color bg-cover-base" />
  </div>
  <!-- 模糊背景 -->
  <Transition v-if="bgType === 'blur'" name="bg-fade">
    <div v-if="bgReady" class="absolute inset-0 overflow-hidden -z-1 bg-blur-wrap">
      <template v-for="(layer, index) in blurLayers" :key="index">
        <img
          v-if="layer.src"
          :src="layer.src"
          :class="['bg-img', { active: layer.active }]"
          decoding="async"
          alt=""
        />
      </template>
    </div>
  </Transition>
  <!-- 流体背景 -->
  <Transition v-else-if="bgType === 'animation'" name="bg-fade">
    <div v-if="bgReady" class="absolute inset-0 overflow-hidden -z-1">
      <BackgroundRender
        :key="settings.player.playerBgRenderer"
        :active="props.active && status.isPlayerExpanded"
        :album="neteaseCdnUrl(media.track?.cover || DEFAULT_COVER)"
        :render-engine="settings.player.playerBgRenderer"
        :titanium-options="titaniumOptions"
        :playing="bgPlaying"
        :fps="settings.player.playerBgFps"
        :flow-speed="settings.player.playerBgFlowSpeed"
        :render-scale="settings.player.playerBgRenderScale"
        :has-lyric="media.parsedLyric.length > 0"
        :enable-beat="
          settings.player.playerBgBeat && (settings.player.playerBgRenderer ?? 'mesh') === 'mesh'
        "
      />
    </div>
  </Transition>
</template>

<style scoped>
/* 纯色模式 */
.bg-solid-wrap {
  background-color: rgb(20, 20, 28);
}

.bg-solid-wrap .color {
  width: 100%;
  height: 100%;
  transition: background-color 0.5s ease;
}

.bg-solid-wrap::after {
  content: "";
  position: absolute;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.5);
}

/* 模糊模式 */
.bg-blur-wrap {
  display: flex;
  align-items: center;
  justify-content: center;
}

.bg-blur-wrap::after {
  content: "";
  position: absolute;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.5);
  z-index: 1;
}

.bg-blur-wrap .bg-img {
  position: absolute;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transform: scale(1.5);
  filter: blur(45px) saturate(1.2);
  opacity: 0;
  transition: opacity 0.5s ease-in-out;
}

.bg-blur-wrap .bg-img.active {
  opacity: 1;
}

/* 流体背景渐入 */
.bg-fade-enter-active {
  transition: opacity 0.8s ease-in-out;
}

.bg-fade-leave-active {
  transition: opacity 0.3s ease-in;
}

.bg-fade-enter-from,
.bg-fade-leave-to {
  opacity: 0;
}
</style>

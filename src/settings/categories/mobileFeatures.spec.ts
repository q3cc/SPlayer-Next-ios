import { expect, it, vi } from "vitest";
vi.mock("@/utils/config", () => ({ isMobile: true, isIOS: true }));
vi.mock("@/core/player", () => ({ getActiveDeviceId: vi.fn() }));
vi.mock("@/stores/status", () => ({ useStatusStore: vi.fn() }));
vi.mock("@/components/settings/custom/AutoMixComponents.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/VocalSeparationModel.vue", () => ({ default: {} }));
vi.mock("@/stores/settings", () => ({ useSettingsStore: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ toast: {} }));
vi.mock("@/i18n", () => ({ default: {} }));
vi.mock("@/components/settings/custom/DeviceSelector.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/ExternalApiStatusCard.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/LastfmPanel.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/MobileControlAccess.vue", () => ({ default: {} }));
vi.mock("@/stores/library", () => ({ useLibraryStore: vi.fn() }));
vi.mock("@/components/library/FolderManagerDialog.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/FolderVisibilityConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/ArtistSeparatorsConfig.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/FileCacheManager.vue", () => ({ default: {} }));
vi.mock("@/components/settings/custom/DbCacheManager.vue", () => ({ default: {} }));
import localCache from "./localCache";
import player from "./player";
import services from "./services";

it("移动端显示淡入淡出、标准化及独立频谱设置区", () => {
  const controls = player.sections!.find((section) => section.id === "playControl")!;
  expect(controls.items.map((item) => item.key)).toEqual(
    expect.arrayContaining(["fadeEnabled", "loudnessNormalization"]),
  );
  expect(controls.items.every((item) => Boolean(item.key) && !("id" in item))).toBe(true);
  expect(player.sections!.find((section) => section.id === "musicSpectrum")?.items[0].key).toBe(
    "enableSpectrum",
  );
  expect(
    player.sections!.find((section) => section.id === "device")?.items.map((item) => item.key),
  ).toEqual(["outputDevice", "pauseOnDeviceSwitch"]);
});
it("iOS 显示 Last.fm、外部控制和 WebSocket，保留桌面 Discord 限制", () => {
  const ids = services.sections!.map((section) => section.id);
  expect(ids).toContain("lastfm");
  expect(ids).not.toContain("discord");
  expect(ids).toContain("externalApi");
  expect(
    services
      .sections!.find((section) => section.id === "externalApi")!
      .items.map((item) => item.key),
  ).toContain("externalApiWs");
});

it("iOS 支持无缝接续、交叉过渡、AutoMix 和人声分离，保留预载偏好", () => {
  const items = player.sections!.flatMap((section) => section.items);
  expect(items.find((item) => item.key === "gapless")?.binding).toEqual({
    store: "settings",
    path: "player.preloadNextTrack",
  });
  expect(items.some((item) => item.key === "vocalSeparationEnabled")).toBe(true);
  expect(player.sections!.some((section) => section.id === "playbackTransition")).toBe(true);
});

it("iOS 关闭在线歌曲缓存时保留离线预读与混音，歌手头像可以单独关闭", async () => {
  const items = localCache.sections!.flatMap((section) => section.items);
  const cache = items.find((item) => item.key === "enableSongCache")!;
  expect(cache.confirm?.when?.(false)).toBe(false);
  await cache.action?.(false);
  expect(items.find((item) => item.key === "localArtistAvatars")?.visible?.()).toBe(true);
});

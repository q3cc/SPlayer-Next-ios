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
  expect(player.sections!.some((section) => section.id === "device")).toBe(false);
});
it("移动端显示 Last.fm 和外部控制，但不开放 Discord 和 WebSocket", () => {
  const ids = services.sections!.map((section) => section.id);
  expect(ids).toContain("lastfm");
  expect(ids).not.toContain("discord");
  expect(ids).toContain("externalApi");
  expect(
    services
      .sections!.find((section) => section.id === "externalApi")!
      .items.map((item) => item.key),
  ).not.toContain("externalApiWs");
});

it("iOS 仅开放无缝接续与本地人声分离，保留原有预载偏好", () => {
  const items = player.sections!.flatMap((section) => section.items);
  expect(items.find((item) => item.key === "gapless")?.binding).toEqual({
    store: "settings",
    path: "player.preloadNextTrack",
  });
  expect(items.some((item) => item.key === "vocalSeparationEnabled")).toBe(true);
  expect(player.sections!.some((section) => section.id === "playbackTransition")).toBe(false);
});

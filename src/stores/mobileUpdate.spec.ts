import { createPinia } from "pinia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/composables/useToast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n", () => ({ default: { global: { t: (key: string) => key } } }));

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("api", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["ios", "android"])("%s 分包先于桥接加载时，顶栏仍能初始化移动更新服务", async (target) => {
  vi.stubEnv("MODE", "mobile");
  vi.stubEnv("VITE_MOBILE_TARGET", target);
  const config = await import("@/utils/config");
  const { useUpdateStore } = await import("./update");

  // 移动桥接在挂载顶栏前安装，没有桌面更新服务的 getState 方法
  const check = vi.fn().mockResolvedValue(undefined);
  const unsubscribe = vi.fn();
  vi.stubGlobal("api", { update: { check, onEvent: () => unsubscribe } });
  const store = useUpdateStore(createPinia());
  expect(store.hasUpdate).toBe(false);
  expect(check).toHaveBeenCalledExactlyOnceWith(false);
  expect(config.isMobile).toBe(true);
  expect(config.isIOS).toBe(target === "ios");
  expect(config.isAndroid).toBe(target === "android");
  expect(config.INSTALL_TYPE).toBe(target === "ios" ? "ipa" : "apk");
  store.$dispose();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("桌面版仍从预加载桥接获取平台并使用桌面更新服务", async () => {
  vi.stubGlobal("api", { system: { platform: "win32", installType: "appx" } });
  const config = await import("@/utils/config");
  const { useUpdateStore } = await import("./update");
  const desktop = await import("./desktopUpdate");
  expect(config.isMobile).toBe(false);
  expect(config.isWin).toBe(true);
  expect(config.IS_APPX).toBe(true);
  expect(useUpdateStore).toBe(desktop.useUpdateStore);
});

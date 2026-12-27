import { beforeEach, expect, it, vi } from "vitest";
import { mobileVocalBalance, syncVocalSettings } from "./vocalBalance";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  enabled: true,
  keep: false,
  android: false,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  addPluginListener: mocks.listen,
  isTauri: () => true,
}));
vi.mock("./platform", () => ({
  get isAndroid() {
    return mocks.android;
  },
}));
vi.mock("./shims/store", () => ({
  store: {
    get: (key: string) => (key === "system.vocalSeparationEnabled" ? mocks.enabled : mocks.keep),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.android = false;
});

it("打开面板同步系统开关，调节和管理模型均走原生接口", async () => {
  const command = "plugin:native-audio|vocal_balance";
  await mobileVocalBalance.getState();
  await mobileVocalBalance.install();
  await mobileVocalBalance.cancelInstall();
  await mobileVocalBalance.setBalance(-1);
  await mobileVocalBalance.remove();
  mocks.enabled = false;
  await syncVocalSettings();
  expect(mocks.invoke.mock.calls).toEqual([
    [command, { action: "configure", enabled: true, keep: false }],
    [command, { action: "getState" }],
    [command, { action: "install" }],
    [command, { action: "cancelInstall" }],
    [command, { action: "setBalance", balance: -1 }],
    [command, { action: "remove" }],
    [command, { action: "configure", enabled: false, keep: false }],
  ]);
});

it("调节面板先于订阅关闭时忽略后续事件并释放监听", async () => {
  const unregister = vi.fn(),
    listener = vi.fn();
  mocks.listen.mockResolvedValue({ unregister });
  const close = mobileVocalBalance.onStateChanged(listener);
  close();
  mocks.listen.mock.calls[0][2]({ balance: 1 });
  await vi.waitFor(() => expect(unregister).toHaveBeenCalledOnce());
  expect(listener).not.toHaveBeenCalled();
});

it("Android 不注册 iOS 命令", async () => {
  mocks.android = true;
  await syncVocalSettings();
  expect(await mobileVocalBalance.getState()).toMatchObject({ component: "unsupported" });
  expect(mocks.invoke).not.toHaveBeenCalled();
});

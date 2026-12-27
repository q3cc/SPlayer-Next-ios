import { addPluginListener, invoke, isTauri } from "@tauri-apps/api/core";
import type { VocalBalanceApi, VocalBalanceState } from "@shared/types/vocalBalance";
import { isAndroid } from "./platform";
import { store } from "./shims/store";

const command = "plugin:native-audio|vocal_balance";

/** 将持久化的功能开关同步给原生播放器，关闭时立即恢复原声 */
export const syncVocalSettings = async (): Promise<void> => {
  if (isAndroid || !isTauri()) return;
  await invoke(command, {
    action: "configure",
    enabled: store.get("system.vocalSeparationEnabled") === true,
    keep: store.get("system.keepVocalBalanceOnTrackChange") !== false,
  });
};

/** 复用桌面调节面板，音频数据和模型均留在本机原生层 */
export const mobileVocalBalance: VocalBalanceApi = {
  /** 打开面板时同步跨启动保留的偏好 */
  async getState() {
    if (isAndroid || !isTauri()) {
      return { balance: 0, component: "unsupported", status: "idle", received: 0, total: 0 };
    }
    await syncVocalSettings();
    return invoke<VocalBalanceState>(command, { action: "getState" });
  },
  /** 滑块只改变混合比例 */
  setBalance: (balance) => invoke<void>(command, { action: "setBalance", balance }),
  /** 用户主动安装时才下载权重 */
  install: () => invoke<void>(command, { action: "install" }),
  /** 删除模型并停止分离 */
  remove: () => invoke<void>(command, { action: "remove" }),
  /** 中止安装 */
  cancelInstall: () => invoke<void>(command, { action: "cancelInstall" }),
  /** 监听注册可能晚于面板关闭，只注销本次持有的句柄 */
  onStateChanged(listener) {
    if (isAndroid || !isTauri()) return () => {};
    let active = true;
    const subscription = addPluginListener<VocalBalanceState>(
      "native-audio",
      "vocalBalanceState",
      (snapshot) => {
        if (active) listener(snapshot);
      },
    ).catch((error) => console.warn("[vocal] 无法订阅分离状态", error));
    return () => {
      active = false;
      void subscription.then((handle) => handle?.unregister()).catch(console.warn);
    };
  },
};

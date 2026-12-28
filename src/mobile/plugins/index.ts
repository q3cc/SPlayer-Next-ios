import { pluginMusicInfo, pluginSearchMode } from "@/utils/pluginSource";
import { requiredPluginGrant } from "@shared/utils/pluginHost";
import { pluginSearchSchema, normalizePluginSearch } from "@shared/utils/pluginSearch";
import localforage from "localforage";
import { open } from "@tauri-apps/plugin-dialog";
import { readTextFile } from "@tauri-apps/plugin-fs";
import type { LoadedScript } from "@shared/utils/pluginScript";
import { findMarketEntry, loadMarketScript, parseMobileScript, readMarket } from "./market";
import {
  looksLikeLx,
  reportsSchema,
  summarizeLxSource,
  verifiedPresets,
  fetchPreset,
  presetQuality,
} from "./lxManager";
import {
  ACTION_TIMEOUTS,
  HOST_API_LEVEL,
  PLUGIN_STORAGE_MAX_SIZE,
  PLUGIN_LOAD_TIMEOUT,
  REQUEST_DEFAULT_TIMEOUT,
  REQUEST_MAX_TIMEOUT,
} from "@shared/defaults/plugin-api";
import type {
  ActionIO,
  HostRequestOptions,
  PlaybackEventKind,
  PluginAction,
  PluginInfo,
  PluginGrant,
  PluginsApi,
  PluginMatchLyricArgs,
  PluginRegistration,
  SandboxIn,
  SandboxOut,
  MusicSearchCandidate,
  PluginMatchCommentArgs,
} from "@shared/types/plugin";
import type { NowPlayingSnapshot } from "@shared/types/nowPlaying";
import { pickBestCandidate } from "@main/apis/common/lyric/utils";
import { fetchPluginScript, requestPlugin } from "./network";
import { store } from "../shims/store";
import { pluginLog } from "../shims/logger";

interface SavedPlugin {
  info: PluginInfo;
  source: string;
}
interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface Runtime {
  worker: Worker;
  source: string;
  ready: Promise<void>;
  registration: Partial<PluginRegistration>;
  pending: Map<string, Pending>;
  requests: Set<AbortController>;
  restartAttempts: number;
}

const storage = localforage.createInstance({ name: "splayer", storeName: "plugins" });
const data = localforage.createInstance({ name: "splayer", storeName: "pluginData" });
const records = new Map<string, PluginInfo>();
const runtimes = new Map<string, Runtime>();
const listeners = new Set<(info: PluginInfo) => void>();
const MAX_PLUGINS = 16;
const restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
const RESTART_DELAYS = [2_000, 8_000, 30_000] as const;
let initialization: Promise<void> | undefined;
let sequence = 0;
let preview:
  | {
      managerId: string;
      token: string;
      script: LoadedScript;
      previous?: PluginInfo;
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
    }
  | undefined;

/** 最多暂存一个预览，取消、关闭、超时或停用管理器立即释放源码 */
const clearPreview = (): void => {
  if (preview) clearTimeout(preview.timer);
  preview = undefined;
};
let playbackSnapshotProvider: (() => Promise<NowPlayingSnapshot>) | undefined;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
/** 只有插件已声明且用户未关闭的权限才能使用 */
const canUse = (info: PluginInfo, grant: PluginGrant): boolean =>
  info.manifest.grant.includes(grant) && info.permissions?.[grant] !== false;

/** 加载用户针对当前插件的授权 */
const loadPermissions = (info: PluginInfo): void => {
  const saved = store.get("plugins.permissions")?.[info.manifest.id];
  info.permissions = Object.fromEntries(
    info.manifest.grant.map((grant) => [grant, saved?.[grant] ?? true]),
  );
};

const announce = (info: PluginInfo): void =>
  listeners.forEach((listener) => listener(structuredClone(info)));

/** 终止线程和待执行的重试，避免禁用或替换插件后旧线程重新启动 */
const stop = (id: string, error = new Error("插件已停止")): void => {
  if (preview?.managerId === id) clearPreview();
  const retry = restartTimers.get(id);
  if (retry !== undefined) {
    clearTimeout(retry);
    restartTimers.delete(id);
  }
  const runtime = runtimes.get(id);
  if (!runtime) return;
  runtimes.delete(id);
  runtime.worker.terminate();
  runtime.requests.forEach((controller) => controller.abort());
  runtime.pending.forEach((pending) => {
    clearTimeout(pending.timer);
    pending.reject(error);
  });
  runtime.pending.clear();
};

/** 校验插件当前授权，异步操作返回时再次验证，避免已撤销的授权继续生效 */
const hostCall = async (
  info: PluginInfo,
  runtime: Runtime,
  message: Extract<SandboxOut, { kind: "hostCall" }>,
): Promise<void> => {
  const { method, args, callId } = message;
  const id = info.manifest.id;
  try {
    const grant = requiredPluginGrant(method);
    /** 调用前和回传数据前都检查当前用户授权 */
    const checkPermission = (): void => {
      if (runtimes.get(id) !== runtime) throw new Error("插件已停止");
      if (grant && !canUse(info, grant)) {
        throw new Error(grant === "network" ? "插件缺少联网权限" : "插件缺少权限：" + grant);
      }
    };
    checkPermission();
    let result: unknown;
    if (method === "request") {
      if (runtime.requests.size >= 16) throw new Error("插件请求过多");
      const controller = new AbortController();
      const options = (args[1] ?? {}) as HostRequestOptions;
      const timeout = Math.min(
        Math.max(options.timeout ?? REQUEST_DEFAULT_TIMEOUT, 1_000),
        REQUEST_MAX_TIMEOUT,
      );
      const timer = setTimeout(() => controller.abort(), timeout);
      runtime.requests.add(controller);
      try {
        result = await requestPlugin(String(args[0]), options, controller.signal);
      } finally {
        clearTimeout(timer);
        runtime.requests.delete(controller);
      }
    } else if (method.startsWith("storage.")) {
      const prefix = id + ":";
      const key = prefix + String(args[0]);
      if (method === "storage.get") result = await data.getItem(key);
      else if (method === "storage.remove") await data.removeItem(key);
      else if (method === "storage.keys")
        result = (await data.keys())
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length));
      else if (method === "storage.set") {
        const encoded = JSON.stringify(args[1]);
        if (new TextEncoder().encode(encoded).length > 4 * 1024 * 1024)
          throw new Error("插件数据超过大小限制");
        const keys = (await data.keys()).filter((key) => key.startsWith(prefix));
        if (keys.length >= 128 && !keys.includes(key)) throw new Error("插件数据条目过多");
        const values = await Promise.all(keys.map((item) => data.getItem<unknown>(item)));
        const existingSize = values.reduce<number>(
          (size, value) =>
            size + (value == null ? 0 : new TextEncoder().encode(JSON.stringify(value)).length),
          0,
        );
        const oldValue = await data.getItem<unknown>(key);
        const oldSize =
          oldValue == null ? 0 : new TextEncoder().encode(JSON.stringify(oldValue)).length;
        if (
          existingSize - oldSize + new TextEncoder().encode(encoded).length >
          PLUGIN_STORAGE_MAX_SIZE
        )
          throw new Error("插件数据总量超过大小限制");
        await data.setItem(key, args[1]);
      }
    } else {
      const { callMobileHost } = await import("./host");
      checkPermission();
      result = await callMobileHost(method, args, info.manifest.name);
    }
    checkPermission();
    if (runtimes.get(id) === runtime)
      runtime.worker.postMessage({
        kind: "hostResult",
        pluginId: id,
        callId,
        ok: true,
        data: result,
      } satisfies SandboxIn);
  } catch (error) {
    if (runtimes.get(id) === runtime)
      runtime.worker.postMessage({
        kind: "hostResult",
        pluginId: id,
        callId,
        ok: false,
        error: { code: "PLUGIN_HOST_ERROR", message: errorText(error) },
      } satisfies SandboxIn);
  }
};

/**
 * 为已启用的插件启动唯一线程，仅在收到 ready 后清零自动重试次数
 * @param restartAttempts - 本次启动前已执行的自动重试次数
 */
const start = (info: PluginInfo, source: string, restartAttempts = 0): Runtime => {
  const id = info.manifest.id;
  stop(id);
  info.status = { state: "loading" };
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  const runtime: Runtime = {
    worker,
    source,
    ready: Promise.resolve(),
    registration: {},
    pending: new Map(),
    requests: new Set(),
    restartAttempts,
  };
  runtimes.set(id, runtime);
  runtime.ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error("插件加载超时")), PLUGIN_LOAD_TIMEOUT);
    runtime.pending.set("load", { resolve: () => resolve(), reject, timer });
  });
  const fail = (error: Error): void => {
    info.status = {
      state: "error",
      error: { code: "PLUGIN_SCRIPT_ERROR", message: error.message },
    };
    stop(id, error);
    announce(info);
  };
  worker.onerror = (event) => {
    event.preventDefault();
    if (runtimes.get(id) !== runtime) return;
    const error = new Error(event.message || "插件运行失败");
    const delay = RESTART_DELAYS[runtime.restartAttempts];
    if (info.enabled && delay !== undefined) {
      stop(id, error);
      info.status = { state: "loading" };
      const { source: script, restartAttempts: attempts } = runtime;
      const retry = setTimeout(() => {
        if (restartTimers.get(id) !== retry) return;
        restartTimers.delete(id);
        if (records.get(id) === info && info.enabled) start(info, script, attempts + 1);
      }, delay);
      restartTimers.set(id, retry);
      announce(info);
      return;
    }
    fail(error);
  };
  worker.onmessage = ({ data: message }: MessageEvent<SandboxOut>) => {
    if (runtimes.get(id) !== runtime) return;
    switch (message.kind) {
      case "hostReady": {
        const manifest = info.manifest;
        worker.postMessage({
          kind: "loadPlugin",
          pluginId: id,
          apiLevel: HOST_API_LEVEL,
          locale: document.documentElement.lang || "zh-CN",
          appVersion: __APP_VERSION__,
          source,
          userSettings: info.settingsValues ?? {},
          scriptInfo: {
            name: manifest.name,
            description: manifest.description ?? "",
            version: manifest.version,
            author: manifest.author ?? "",
            homepage: manifest.homepage ?? "",
          },
        } satisfies SandboxIn);
        // 源码发送后不再由消息闭包保留。
        source = "";
        break;
      }
      case "ready": {
        runtime.restartAttempts = 0;
        if (info.manifest.type === "source") info.manifest.protocol = message.protocol;
        info.status = { state: "ready", sources: message.sources, ...runtime.registration };
        const pending = runtime.pending.get("load");
        if (pending) {
          clearTimeout(pending.timer);
          runtime.pending.delete("load");
          pending.resolve(undefined);
        }
        announce(info);
        if (info.manifest.type === "control") void primePluginPlayback(id);
        break;
      }
      case "sourcesUpdate":
        if (info.status.state === "ready") {
          info.status.sources = message.sources;
          announce(info);
        }
        break;
      case "registered":
        runtime.registration = {
          sourceManager:
            info.manifest.type === "control" && info.manifest.grant.includes("ui")
              ? message.sourceManager
              : undefined,
          lxPresets:
            message.sourceManager === "lx"
              ? verifiedPresets(info.manifest, message.lxPresets)
              : undefined,
          events: message.events,
          controls: message.controls,
          settings: message.settings,
          menus: info.manifest.grant.includes("ui") ? message.menus : [],
        };
        if (info.status.state === "ready") {
          Object.assign(info.status, runtime.registration);
          announce(info);
        }
        break;
      case "result": {
        const pending = runtime.pending.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          runtime.pending.delete(message.requestId);
          if (message.ok) pending.resolve(message.data);
          else pending.reject(new Error(message.error?.message ?? "插件调用失败"));
        }
        break;
      }
      case "hostCall":
        void hostCall(info, runtime, message);
        break;
      case "fatal":
        fail(new Error(message.error.message));
        break;
      case "updateAvailable":
        if (info.manifest.lxPreset) break;
        info.updateInfo = message.info;
        announce(info);
        break;
      case "log":
        pluginLog[message.level](`[${id}]`, ...message.args);
        break;
    }
  };
  void runtime.ready.catch(() => {});
  announce(info);
  return runtime;
};

/** 从旧版持久化记录中识别 LX 音源，并恢复原有启用状态和授权 */
const initialize = (): Promise<void> => {
  initialization ??= (async () => {
    const ids = await storage.keys();
    for (const id of ids.slice(0, MAX_PLUGINS)) {
      const saved = await storage.getItem<SavedPlugin>(id);
      if (!saved) continue;
      const enabledMap = store.get("plugins.enabled");
      if (Object.prototype.hasOwnProperty.call(enabledMap, id))
        saved.info.enabled = enabledMap[id] === true;
      const persistedSettings = store.get(`plugins.perPlugin.${id}` as never) as
        Record<string, unknown> | undefined;
      if (persistedSettings) saved.info.settingsValues = persistedSettings;
      if (looksLikeLx(saved.source, saved.info.manifest)) saved.info.manifest.protocol = "lx";
      loadPermissions(saved.info);
      records.set(id, saved.info);
      saved.info.status = { state: saved.info.enabled ? "unloaded" : "disabled" };
      if (saved.info.enabled) start(saved.info, saved.source);
    }
    const updateTargets = [...records.values()].filter((info) => info.manifest.updateUrl);
    void Promise.resolve().then(() =>
      Promise.allSettled(updateTargets.map((info) => mobilePlugins.checkUpdate(info.manifest.id))),
    );
  })().catch((error) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
};

const call = async <A extends PluginAction>(
  id: string,
  action: A,
  params: ActionIO[A]["req"],
): Promise<ActionIO[A]["res"]> => {
  await initialize();
  const runtime = runtimes.get(id);
  if (!runtime) throw new Error("插件未启用");
  await runtime.ready;
  if (runtimes.get(id) !== runtime) throw new Error("插件已停止");
  if (runtime.pending.size >= 32) throw new Error("插件调用过多");
  const requestId = String(++sequence);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error("插件调用超时");
      stop(id, error);
      const info = records.get(id)!;
      info.status = {
        state: "error",
        error: { code: "PLUGIN_REQUEST_TIMEOUT", message: error.message },
      };
      announce(info);
    }, ACTION_TIMEOUTS[action]);
    runtime.pending.set(requestId, {
      resolve: (value) => resolve(value as ActionIO[A]["res"]),
      reject,
      timer,
    });
    runtime.worker.postMessage({
      kind: "call",
      pluginId: id,
      requestId,
      action,
      params: JSON.parse(JSON.stringify(params)),
    } satisfies SandboxIn);
  });
};

/** 保存已校验的脚本，限制同名市场插件的替换渠道并保留用户设置 */
const savePlugin = async ({
  source,
  manifest,
}: LoadedScript): Promise<{ ok: boolean; id?: string; error?: string }> => {
  try {
    const previous = records.get(manifest.id);
    if (previous?.manifest.marketSource && previous.manifest.marketSource !== manifest.marketSource)
      throw new Error("请从原插件市场更新，或先卸载同名插件");
    if (previous?.manifest.lxPreset && previous.manifest.lxPreset.key !== manifest.lxPreset?.key)
      throw new Error("预置音源请在管理器内更新，或先卸载后再导入");
    if (manifest.marketSource && previous) {
      if (manifest.type !== previous.manifest.type)
        throw new Error("更新文件插件类型不匹配，请重新安装");
      if (
        manifest.version.localeCompare(previous.manifest.version, undefined, { numeric: true }) < 0
      )
        throw new Error("已安装版本较新，请刷新市场");
    }
    manifest.installSource ??= "manual";
    if (looksLikeLx(source, manifest)) manifest.protocol = "lx";
    if (!previous && records.size >= MAX_PLUGINS)
      throw new Error("已安装插件过多，请先卸载不再使用的插件");
    if (previous) {
      manifest.installedAt = previous.manifest.installedAt;
      manifest.updatedAt = Date.now();
    }
    const info: PluginInfo = {
      manifest,
      enabled: previous?.enabled ?? true,
      status: { state: "unloaded" },
      settingsValues: previous?.settingsValues ?? {},
    };
    loadPermissions(info);
    await storage.setItem(manifest.id, { info, source } satisfies SavedPlugin);
    const enabledMap = { ...store.get("plugins.enabled"), [manifest.id]: info.enabled };
    store.set("plugins.enabled", enabledMap);
    stop(manifest.id);
    records.set(manifest.id, info);
    if (info.enabled) start(info, source);
    else {
      info.status = { state: "disabled" };
      announce(info);
    }
    return { ok: true, id: manifest.id };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
};

/** 手动导入时保留原有接口，加载错误通过卡片状态反馈 */
export const installMobilePlugin = async (
  raw: string,
): Promise<{ ok: boolean; id?: string; error?: string }> => {
  try {
    await initialize();
    return await savePlugin(parseMobileScript(raw));
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
};

/** 已安装的市场插件重新核验索引与摘要，手动导入沿用原脚本更新地址 */
const readUpdate = async (info: PluginInfo): Promise<LoadedScript | null> => {
  const { id, updateUrl, marketSource, type, protocol } = info.manifest;
  if (!updateUrl) throw new Error("插件未提供更新地址");
  const entry = marketSource && (await findMarketEntry(marketSource, id));
  if (records.get(id) !== info) throw new Error("插件状态已更改");
  if (
    entry &&
    entry.version.localeCompare(info.manifest.version, undefined, { numeric: true }) <= 0
  )
    return null;
  const script =
    marketSource && entry
      ? await loadMarketScript(marketSource, entry)
      : parseMobileScript(await fetchPluginScript(updateUrl));
  if (records.get(id) !== info) throw new Error("插件状态已更改");
  if (script.manifest.id !== id) throw new Error("更新文件与当前插件不匹配");
  if (
    (script.manifest.type ?? "source") !== (type ?? "source") ||
    (protocol === "lx" && !looksLikeLx(script.source, script.manifest))
  )
    throw new Error("更新文件插件类型不匹配，请重新安装");
  return script;
};

/** 预览、确认和分析均由宿主响应用户操作，插件不能主动枚举或安装其他脚本 */
const requireManager = (id: string): PluginInfo => {
  const info = records.get(id);
  if (
    !info?.enabled ||
    !canUse(info, "ui") ||
    info.status.state !== "ready" ||
    info.status.sourceManager !== "lx"
  )
    throw new Error("请先启用管理器并允许界面扩展");
  return info;
};

const findMatch = async ({
  pluginId,
  source,
  track,
}: PluginMatchLyricArgs): Promise<MusicSearchCandidate | null> => {
  const platforms: Record<string, string> = { netease: "wy", qqmusic: "tx", kugou: "kg" };
  if (platforms[track.source] === source)
    return {
      id: track.id,
      name: track.title,
      singer: track.artists.map((artist) => artist.name).join("/"),
      durationMs: track.duration,
    };
  const result = await call(pluginId, "musicSearch", {
    source,
    keyword: [track.title, ...track.artists.map((artist) => artist.name)].join(" "),
  });
  return (
    pickBestCandidate(
      result.list.map((item) => ({
        name: item.name,
        artist: item.singer ?? "",
        album: item.album,
        duration: item.durationMs,
        extra: item,
      })),
      track,
    )?.extra ?? null
  );
};

export const mobilePlugins: Required<PluginsApi> = {
  list: async () => {
    await initialize();
    return structuredClone([...records.values()]);
  },
  install: async (path) => {
    try {
      return await installMobilePlugin(await readTextFile(path));
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  pickAndInstall: async () => {
    try {
      const path = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "JavaScript", extensions: ["js"] }],
      });
      return typeof path === "string"
        ? mobilePlugins.install(path)
        : { ok: false, cancelled: true };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  installFromUrl: async (url) => {
    try {
      return await installMobilePlugin(await fetchPluginScript(url));
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  uninstall: async (id) => {
    try {
      await initialize();
      await storage.removeItem(id);
      const enabledMap = { ...store.get("plugins.enabled") };
      delete enabledMap[id];
      store.set("plugins.enabled", enabledMap);
      const perPlugin = { ...store.get("plugins.perPlugin") };
      delete perPlugin[id];
      const permissions = { ...store.get("plugins.permissions") };
      delete permissions[id];
      store.set("plugins.permissions", permissions);
      store.set("plugins.perPlugin", perPlugin);
      stop(id);
      records.delete(id);
      for (const key of await data.keys()) if (key.startsWith(id + ":")) await data.removeItem(key);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  setEnabled: async (id, enabled) => {
    await initialize();
    const saved = await storage.getItem<SavedPlugin>(id);
    if (!saved) throw new Error("插件未安装");
    saved.info.enabled = enabled;
    await storage.setItem(id, saved);
    store.set("plugins.enabled", { ...store.get("plugins.enabled"), [id]: enabled });
    const info = records.get(id)!;
    info.enabled = enabled;
    if (enabled) start(info, saved.source);
    else {
      stop(id);
      info.status = { state: "disabled" };
      announce(info);
    }
  },
  setSetting: async (id, key, value) => {
    await initialize();
    const info = records.get(id);
    const item =
      info?.status.state === "ready"
        ? info.status.settings?.find((item) => item.key === key)
        : undefined;
    if (!info || !item) throw new Error("插件设置不存在");
    if (
      (item.type === "switch" && typeof value !== "boolean") ||
      (item.type === "number" &&
        (typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < (item.min ?? -Infinity) ||
          value > (item.max ?? Infinity))) ||
      (item.type === "text" && typeof value !== "string") ||
      (item.type === "select" && !item.options?.some((option) => option.value === value))
    )
      throw new Error("插件设置值无效");
    const saved = await storage.getItem<SavedPlugin>(id);
    if (!saved) throw new Error("插件未安装");
    const settings = { ...info.settingsValues, [key]: value };
    saved.info.settingsValues = settings;
    await storage.setItem(id, saved);
    info.settingsValues = settings;
    store.set(`plugins.perPlugin.${id}` as never, settings);
    runtimes
      .get(id)
      ?.worker.postMessage({ kind: "settingsUpdate", pluginId: id, settings } satisfies SandboxIn);
    announce(info);
  },
  /** 按安装渠道检查更新，避免直接信任脚本中的第三方地址 */
  checkUpdate: async (id) => {
    try {
      await initialize();
      const info = records.get(id);
      if (!info?.manifest.updateUrl) throw new Error("插件未提供更新地址");
      const manifest = (await readUpdate(info))?.manifest ?? info.manifest;
      const hasUpdate =
        manifest.version.localeCompare(info.manifest.version, undefined, { numeric: true }) > 0;
      info.updateInfo = hasUpdate
        ? {
            version: manifest.version,
            log: manifest.changelog,
            updateUrl: info.manifest.updateUrl,
            updatedAt: Date.now(),
          }
        : null;
      announce(info);
      return { ok: true, hasUpdate, plugin: structuredClone(info) };
    } catch (error) {
      return { ok: false, hasUpdate: false, error: errorText(error) };
    }
  },
  /** 在写入前再次验证目标脚本的身份和类型 */
  applyUpdate: async (id) => {
    await initialize();
    const info = records.get(id);
    const fallbackUrl = info?.manifest.updateUrl;
    try {
      if (!info || !fallbackUrl) throw new Error("插件未提供更新地址");
      const script = await readUpdate(info);
      if (!script) throw new Error("当前已是最新版本");
      if (
        info.manifest.marketSource &&
        info.updateInfo?.version &&
        info.updateInfo.version !== script.manifest.version
      )
        throw new Error("市场版本已更改，请重新检查更新");
      const result = await savePlugin(script);
      return {
        ...result,
        plugin: result.ok ? structuredClone(records.get(id)!) : undefined,
        fallbackUrl,
      };
    } catch (error) {
      return { ok: false, error: errorText(error), fallbackUrl };
    }
  },
  /** 预置音源匹配已声明的音质，其他来源维持原来的解析行为 */
  resolveUrl: async ({ pluginId, source, quality, musicInfo }) => {
    await initialize();
    const info = records.get(pluginId);
    const requested = quality ?? "hq";
    const level =
      info?.manifest.lxPreset && info.status.state === "ready"
        ? presetQuality(requested, info.status.sources[source]?.qualities)
        : requested;
    const result = await call(pluginId, "musicUrl", {
      source,
      quality: level,
      musicInfo,
    });
    if (!["https:", "http:"].includes(new URL(result.url).protocol))
      throw new Error("插件返回了无效的播放链接");
    return level === requested ? result : { ...result, quality: result.quality ?? level };
  },
  invokeMenu: async ({ pluginId, menuId, track }) => {
    try {
      await initialize();
      const info = records.get(pluginId);
      if (!info || !canUse(info, "ui")) throw new Error("插件未声明菜单权限");
      return { ok: true, ...(await call(pluginId, "menuClick", { menuId, track })) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  matchLyric: async (args) => {
    try {
      const musicInfo = await findMatch(args);
      if (!musicInfo) return { ok: false };
      const data = await call(args.pluginId, "musicLyric", { source: args.source, musicInfo });
      return { ok: Boolean(data.lyric), data };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  matchCover: async (args) => {
    try {
      const musicInfo = await findMatch(args);
      if (!musicInfo) return { ok: false };
      const data = await call(args.pluginId, "musicPic", { source: args.source, musicInfo });
      return { ok: Boolean(data.url), data };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  matchComment: async (args: PluginMatchCommentArgs) => {
    try {
      const musicInfo = await findMatch(args);
      if (!musicInfo)
        return { ok: true, data: { list: [], total: 0, page: args.page, limit: args.limit } };
      const data = await call(args.pluginId, "musicComment", {
        source: args.source,
        musicInfo,
        type: args.type,
        page: args.page,
        limit: args.limit,
        cursor: args.cursor,
      });
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  /** 撤销权限时同时释放尚未确认的预览或已发出的网络请求 */
  setPermission: async (id, grant, enabled) => {
    await initialize();
    const info = records.get(id);
    if (!info?.manifest.grant.includes(grant) || typeof enabled !== "boolean")
      throw new Error("插件没有声明该权限");
    const permissions = store.get("plugins.permissions") ?? {};
    store.set("plugins.permissions", {
      ...permissions,
      [id]: { ...permissions[id], [grant]: enabled },
    });
    loadPermissions(info);
    if (!enabled && grant === "ui" && preview?.managerId === id) clearPreview();
    if (!enabled && grant === "network")
      runtimes.get(id)?.requests.forEach((controller) => controller.abort());
    announce(info);
  },
  /** 从指定内置市场安装选定版本 */
  installFromMarket: async (id, version, market = "official", sha256) => {
    try {
      await initialize();
      if (!version) throw new Error("请选择插件版本");
      const entry = await findMarketEntry(market, id, version, sha256);
      return await savePlugin(await loadMarketScript(market, entry));
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  /** 对本地或在线脚本做静态预览，确认时使用同一份内容，不进行二次下载 */
  previewLxImport: async (managerId, selection) => {
    await initialize();
    const manager = requireManager(managerId);
    clearPreview();
    let raw: string;
    const preset =
      typeof selection === "object" && manager.status.state === "ready"
        ? manager.status.lxPresets?.find((item) => item.key === selection.preset)
        : undefined;
    if (selection === undefined) {
      const path = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "LX", extensions: ["js", "txt"] }],
      });
      if (typeof path !== "string") return null;
      raw = await readTextFile(path);
    } else if (typeof selection === "string") {
      raw = await fetchPluginScript(selection.trim(), "error");
    } else {
      if (!preset) throw new Error("预置音源不存在，请刷新管理器");
      raw = await fetchPreset(preset);
    }
    if (manager !== requireManager(managerId)) throw new Error("管理器已更改");
    const script = parseMobileScript(raw);
    const { manifest } = script;
    if (!looksLikeLx(script.source, manifest)) throw new Error("未识别到落雪音源，请选择 LX 脚本");
    const { id, name, version, author } = manifest;
    const previous = records.get(id);
    if (previous && (previous.manifest.protocol !== "lx" || previous.manifest.marketSource))
      throw new Error("已有同名插件，无法通过音源管理器覆盖");
    if (previous && previous.manifest.lxPreset?.key !== preset?.key)
      throw new Error("已存在同名音源，请先在原列表中管理");
    if (preset) {
      if (manifest.version !== preset.version) throw new Error("预置音源版本不匹配");
      if (
        [...records.values()].some(
          (item) => item !== previous && item.manifest.lxPreset?.key === preset.key,
        )
      )
        throw new Error("预置音源标识已变更，请先移除旧版本");
      manifest.lxPreset = { key: preset.key, sha256: preset.sha256 };
      manifest.installSource = "preset";
      delete manifest.updateUrl;
    }
    const token = String(++sequence);
    const ttl = 120_000;
    clearPreview();
    preview = {
      managerId,
      token,
      script,
      previous,
      expiresAt: Date.now() + ttl,
      timer: setTimeout(clearPreview, ttl),
    };
    return {
      token,
      id,
      name,
      version,
      author,
      preset: preset?.name,
      previousVersion: previous?.manifest.version,
    };
  },
  /** 一次性确认或撤销预览，避免过期预览覆盖后来安装的插件 */
  finishLxImport: async (managerId, token, install) => {
    const saved = preview;
    if (!saved || saved.token !== token || saved.managerId !== managerId)
      return { ok: false, error: "预览已失效，请重新选择音源" };
    clearPreview();
    if (!install) return { ok: true };
    try {
      requireManager(managerId);
      if (Date.now() >= saved.expiresAt || records.get(saved.script.manifest.id) !== saved.previous)
        throw new Error("预览已失效，请重新选择音源");
      return await savePlugin(saved.script);
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  },
  /** 匿名分析现有 LX 记录，只有宿主掌握顺序与实际插件的对应关系 */
  inspectLxSources: async (managerId) => {
    await initialize();
    const manager = requireManager(managerId);
    const sources = [...records.values()].filter((info) => info.manifest.protocol === "lx");
    if (!sources.length) return [];
    const response = await call(managerId, "inspectSources", {
      items: sources.map(summarizeLxSource),
    });
    if (manager !== requireManager(managerId)) throw new Error("管理器已更改");
    const reports = reportsSchema.length(sources.length).parse(response);
    return sources.map((info, index) => ({ id: info.manifest.id, report: reports[index] }));
  },
  /** 原生插件自己搜索。LX 由宿主查询对应曲库，结果只绑定到所选脚本 */
  search: async (args) => {
    await initialize();
    const query = pluginSearchSchema.parse(args);
    const { pluginId, source, keyword, page, limit } = query;
    const runtime = runtimes.get(pluginId);
    const mode = pluginSearchMode(records.get(pluginId), source);
    if (!runtime || !mode) throw new Error("插件搜索源不可用");

    let result;
    if (mode === "native") {
      result = normalizePluginSearch(
        query,
        await call(pluginId, "musicSearch", { source, keyword, page, limit }),
      );
    } else {
      const { searchSongs } = await import("@/apis/search");
      const { items, total, hasMore } = await searchSongs(mode, keyword, (page - 1) * limit, limit);
      const tracks = items.filter((track) => track.source === mode);
      const originals = new Map(tracks.map((track) => [track.id, track]));
      result = normalizePluginSearch(query, {
        list: tracks.map((track) => ({
          ...pluginMusicInfo(track, source),
          album: track.album?.name,
          cover: track.cover,
          durationMs: track.duration,
        })),
        total,
        hasMore,
      });
      for (const track of result.items) {
        const original = originals.get(track.plugin!.musicInfo.id);
        if (!original) continue;
        track.fee = original.fee;
        track.quality = original.quality;
        track.explicit = original.explicit;
        track.artists = original.artists.map(({ name }) => ({ name }));
      }
    }
    if (
      runtime !== runtimes.get(pluginId) ||
      pluginSearchMode(records.get(pluginId), source) !== mode
    )
      throw new Error("插件搜索已取消");
    return result;
  },
  /** 单独读取所选市场，网络异常不影响另一个源 */
  market: async (market = "official") => {
    try {
      return { ok: true, ...(await readMarket(market)) };
    } catch (error) {
      return { ok: false, plugins: [], error: errorText(error) };
    }
  },
  onStatus: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/** 只转发插件订阅的播放事件，不创建额外高频轮询。 */
export const emitPluginPlayback = (event: PlaybackEventKind, data: unknown): void => {
  for (const [id, runtime] of runtimes) {
    const info = records.get(id);
    if (
      info?.enabled &&
      info.manifest.type === "control" &&
      info.status.state === "ready" &&
      runtime.registration.events?.includes(event)
    )
      runtime.worker.postMessage({ kind: "event", pluginId: id, event, data } satisfies SandboxIn);
  }
};

/** 注册播放快照提供者，控制插件就绪后立即收到当前状态。 */
export const setPluginPlaybackSnapshotProvider = (
  provider: () => Promise<NowPlayingSnapshot>,
): void => {
  playbackSnapshotProvider = provider;
};

/** 向单个刚就绪的控制插件补发当前播放快照。 */
export const primePluginPlayback = async (id: string): Promise<void> => {
  const runtime = runtimes.get(id);
  const info = records.get(id);
  const snapshot = playbackSnapshotProvider && (await playbackSnapshotProvider());
  if (!runtime || !info || !snapshot || info.status.state !== "ready") return;
  const send = (event: PlaybackEventKind, data: unknown): void => {
    if (runtime.registration.events?.includes(event))
      runtime.worker.postMessage({ kind: "event", pluginId: id, event, data } satisfies SandboxIn);
  };
  send("trackChange", { track: snapshot.track });
  send("lyricChange", { lines: snapshot.lyric });
  send("playStateChange", {
    state:
      snapshot.state === "playing"
        ? "playing"
        : snapshot.state === "stopped"
          ? "stopped"
          : "paused",
    position: snapshot.position,
  });
  const offset = snapshot.lyricOffsetMs;
  let index = -1;
  for (let i = 0; i < snapshot.lyric.length; i++) {
    if (snapshot.lyric[i].startTime <= snapshot.position + offset) index = i;
    else break;
  }
  if (index >= 0) send("lineChange", { index, position: snapshot.position });
};
